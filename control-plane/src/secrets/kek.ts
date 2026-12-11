import { spawn } from 'node:child_process'
import { createHmac, randomBytes, scrypt as scryptCallback } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { fail } from '../errors/error.ts'
import { restrictToOwner } from '../owner-only.ts'
import { KEY_BYTES, open, packWrapped, seal, unpackWrapped } from './crypto.ts'

const scrypt = promisify(scryptCallback) as (
  password: Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>

/**
 * The key encryption key: wraps and unwraps the per-tenant data keys and is never stored in Postgres. `provider`
 * and `ref` go on each kek_data_keys row: `ref` is a fingerprint of the key, so a data key wrapped by another KEK
 * answers DR505 instead of a failed tag. P6 adds `kek/cloud-kms` behind the same shape.
 */
export type Kek = {
  provider: string
  ref: string
  wrap(dataKey: Buffer, aad: Buffer): Buffer
  unwrap(wrapped: Buffer, aad: Buffer): Buffer
}

export const DPAPI_PROVIDER = 'kek/dpapi-local'
export const FILE_PROVIDER = 'kek/file'

// HMAC under the key itself: identifies it without revealing anything about its bytes.
function fingerprint(key: Buffer): string {
  return createHmac('sha256', key).update('devrounds kek ref v1').digest('hex').slice(0, 32)
}

/**
 * A KEK over 32 bytes held in this process. Node cannot lock pages in memory, so the bytes live in one unpooled
 * Buffer for the life of the process (a swapped page could reach the page file; accepted for the local control plane).
 */
export function kekFromBytes(bytes: Buffer, provider = DPAPI_PROVIDER): Kek {
  if (bytes.length !== KEY_BYTES) fail('DR505')
  const key = Buffer.alloc(KEY_BYTES)
  bytes.copy(key)
  return {
    provider,
    ref: fingerprint(key),
    wrap: (dataKey, aad) => packWrapped(seal(key, aad, dataKey)),
    unwrap: (wrapped, aad) => open(key, aad, unpackWrapped(wrapped)),
  }
}

// Entropy DPAPI mixes into the blob: another program of the same user calling Unprotect without it gets nothing.
const DPAPI_ENTROPY = 'devrounds-kek-v1'

// Windows PowerShell 5.1 ships with every Windows; the bytes travel as base64 on stdin and stdout, never on argv.
const DPAPI_SCRIPT = (op: 'Protect' | 'Unprotect') =>
  'Add-Type -AssemblyName System.Security; ' +
  '$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
  `$e = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}'); ` +
  `$out = [Security.Cryptography.ProtectedData]::${op}($in, $e, [Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
  '[Convert]::ToBase64String($out)'

/** DPAPI CurrentUser Protect or Unprotect of `bytes`; DR505 off Windows or when DPAPI refuses (another user, profile). */
async function dpapi(op: 'Protect' | 'Unprotect', bytes: Buffer): Promise<Buffer> {
  if (process.platform !== 'win32') fail('DR505')
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DPAPI_SCRIPT(op)], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const out: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
  // stderr is drained and dropped: PowerShell's error text may quote its input.
  child.stderr.resume()
  const code = await new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', resolve)
    child.stdin.end(bytes.toString('base64'))
  })
  if (code !== 0) fail('DR505')
  const result = Buffer.from(Buffer.concat(out).toString('utf8').trim(), 'base64')
  if (result.length === 0) fail('DR505')
  return result
}

/** The DPAPI-protected KEK at `path`, or null when the file does not exist; DR505 when it cannot be unprotected. */
export async function loadDpapiKek(path: string): Promise<Kek | null> {
  let blob: Buffer
  try {
    blob = await readFile(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  const bytes = await dpapi('Unprotect', blob)
  try {
    return kekFromBytes(bytes)
  } finally {
    bytes.fill(0)
  }
}

/**
 * The cloud KEK (P6 §2R R4): the 32 raw bytes in a Docker secret mounted read-only, where DPAPI does not exist. Its
 * ref is the same fingerprint, so data keys wrapped by the DPAPI KEK on Guilherme's machine open unchanged after the
 * bytes move (`kek rewrap --to file`); only rows written afterwards record `kek/file` as their provider.
 */
export async function loadFileKek(path: string): Promise<Kek | null> {
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  try {
    return kekFromBytes(bytes, FILE_PROVIDER)
  } finally {
    bytes.fill(0)
  }
}

/**
 * Writes the DPAPI KEK at `kekPath` as raw bytes to `out` (DR101 when it exists), for the cloud secret; returns its
 * ref. The file is the key itself: it goes to the Docker secret and Infisical by hand and is deleted here after.
 */
export async function rewrapDpapiKekToFile(kekPath: string, out: string): Promise<string> {
  let blob: Buffer
  try {
    blob = await readFile(kekPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') fail('DR505')
    throw err
  }
  const bytes = await dpapi('Unprotect', blob)
  try {
    if (bytes.length !== KEY_BYTES) fail('DR505')
    await writeFile(out, '', { mode: 0o600, flag: 'wx' }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'EEXIST') fail('DR101', { path: out, reason: 'already exists' })
      throw err
    })
    await restrictToOwner(out)
    await writeFile(out, bytes)
    return fingerprint(bytes)
  } finally {
    bytes.fill(0)
  }
}

// Created empty and restricted to the owner before the blob goes in, then renamed into place, like the CLI config.
// The empty placeholder at `path` claims the name first ('wx'): a KEK in place is never replaced, as the secrets it
// wrapped would become unreadable.
async function writeKekFile(path: string, bytes: Buffer): Promise<void> {
  const blob = await dpapi('Protect', bytes)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, '', { mode: 0o600, flag: 'wx' }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'EEXIST')
      fail('DR101', { path, reason: 'already holds a key encryption key; it is never replaced' })
    throw err
  })
  const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(temp, '', { mode: 0o600, flag: 'wx' })
    await restrictToOwner(temp)
    await writeFile(temp, blob)
    await rename(temp, path)
  } catch (err) {
    await rm(temp, { force: true })
    await rm(path, { force: true })
    throw err
  }
}

/** Creates a new random KEK at `path` (DR101 when one exists) and returns its ref. */
export async function initDpapiKek(path: string): Promise<string> {
  const bytes = randomBytes(KEY_BYTES)
  try {
    await writeKekFile(path, bytes)
    return fingerprint(bytes)
  } finally {
    bytes.fill(0)
  }
}

// The recovery export: the KEK under a key derived from a passphrase only the human keeps (scrypt, N 2^17), so the
// file alone, or with a database dump, decrypts nothing. 16 characters is the floor for a passphrase that guards it.
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
const MIN_PASSPHRASE = 16
const EXPORT_FORMAT = 'devrounds-kek-recovery'
const EXPORT_AAD = Buffer.from('devrounds kek recovery v1')

type RecoveryFile = {
  format: typeof EXPORT_FORMAT
  version: 1
  ref: string
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  nonce: string
  ciphertext: string
}

function checkPassphrase(passphrase: string): Buffer {
  if (passphrase.length < MIN_PASSPHRASE) {
    fail('DR101', { path: 'passphrase', reason: `must be at least ${MIN_PASSPHRASE} characters` })
  }
  return Buffer.from(passphrase, 'utf8')
}

/** Writes the KEK at `kekPath` to `to` under `passphrase` (DR101 when `to` exists); returns its ref. */
export async function exportDpapiKek(kekPath: string, to: string, passphrase: string): Promise<string> {
  const secret = checkPassphrase(passphrase)
  let blob: Buffer
  try {
    blob = await readFile(kekPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') fail('DR505')
    throw err
  }
  const bytes = await dpapi('Unprotect', blob)
  const salt = randomBytes(16)
  const derived = await scrypt(secret, salt, KEY_BYTES, SCRYPT)
  try {
    const sealed = seal(derived, EXPORT_AAD, bytes)
    const file: RecoveryFile = {
      format: EXPORT_FORMAT,
      version: 1,
      ref: fingerprint(bytes),
      kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64') },
      nonce: sealed.nonce.toString('base64'),
      ciphertext: sealed.ciphertext.toString('base64'),
    }
    await writeFile(to, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: 'wx' }).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST') fail('DR101', { path: to, reason: 'already exists' })
        throw err
      },
    )
    await restrictToOwner(to)
    return file.ref
  } finally {
    bytes.fill(0)
    derived.fill(0)
  }
}

/**
 * Restores the KEK of recovery file `from` to `kekPath` (DR101 when one is there), protected for the current Windows
 * user; returns its ref. A wrong passphrase is DR101: the tag does not verify.
 */
export async function importDpapiKek(kekPath: string, from: string, passphrase: string): Promise<string> {
  const secret = checkPassphrase(passphrase)
  let file: RecoveryFile
  try {
    file = JSON.parse(await readFile(from, 'utf8')) as RecoveryFile
  } catch (err) {
    return fail('DR101', { path: from, reason: `is not a recovery export (${(err as Error).message})` })
  }
  if (file?.format !== EXPORT_FORMAT || file.version !== 1 || file.kdf?.name !== 'scrypt') {
    fail('DR101', { path: from, reason: 'is not a version 1 recovery export' })
  }
  const { N, r, p } = file.kdf
  const derived = await scrypt(secret, Buffer.from(file.kdf.salt, 'base64'), KEY_BYTES, {
    N,
    r,
    p,
    maxmem: SCRYPT.maxmem,
  })
  let bytes: Buffer
  try {
    bytes = open(derived, EXPORT_AAD, {
      nonce: Buffer.from(file.nonce, 'base64'),
      ciphertext: Buffer.from(file.ciphertext, 'base64'),
    })
  } catch {
    return fail('DR101', { path: 'passphrase', reason: 'does not open this recovery export' })
  } finally {
    derived.fill(0)
  }
  try {
    const ref = fingerprint(bytes)
    if (ref !== file.ref) fail('DR101', { path: from, reason: 'its key does not match its recorded ref' })
    await writeKekFile(kekPath, bytes)
    return ref
  } finally {
    bytes.fill(0)
  }
}
