import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { restrictDirToOwner } from '../../owner-only.ts'

// The browser binary of the browser/playwright provider (P4 design §2.D 23, spike P4-T04): one Chrome Headless Shell
// revision pinned per DevRounds release, the one this release's playwright-core expects, installed into a DevRounds-
// owned directory (~/.devrounds/browsers, never the user's shared ms-playwright cache) by `devrounds-hub browser
// install`, and checked before every launch.
//
// The check is a pinned digest, not Authenticode. Chrome for Testing and its headless shell ship unsigned (measured
// 01/12/2026: Get-AuthenticodeSignature says NotSigned for chrome-headless-shell.exe of revisions 1243, 1254 and 1255
// and chrome.exe of 1254), so WinVerifyTrust would answer "unsigned" for the genuine binary and could not tell it from
// a tampered one. Instead this release pins the SHA-256 of the whole installed tree (every file's path and content,
// SHA-256 each, see treeDigest) as downloaded from the provider's CDN over HTTPS on 01/12/2026. An agent runs as the
// same Windows user and can write the directory, so the digest is recomputed before each browser start: a changed
// executable, DLL, resource pack or a file added next to them (a DLL planted for the loader's search order) is refused
// with DR560 and the browser does not start. What stays open: a swap between the check and the start (milliseconds;
// the process then runs as that user, who could run the swapped binary anyway). A signed binary (system Chrome) would
// use Authenticode instead; that is a `browser/cdp` provider, not this one.

export const BINARY = 'chrome-headless-shell'
// What playwright-core 1.65.2 (package.json, pinned exactly) downloads; bumping it is a new pin below.
export const REVISION = '1255'
const PINS: Record<string, { dir: string; exe: string; digest: string; files: number }> = {
  'win32-x64': {
    dir: `chromium_headless_shell-${REVISION}/chrome-headless-shell-win64`,
    exe: 'chrome-headless-shell.exe',
    digest: 'e6b3445b6b8b9f37133e2b8d20c2ea5475fa312b4eb5fff15493527e5d007188',
    files: 288,
  },
}
// Written by the browser itself into its own directory at run time; never part of the pin.
const RUNTIME_FILES = new Set(['debug.log'])

/** Where this machine's browsers live: DEVROUNDS_BROWSERS_DIR, else ~/.devrounds/browsers. */
export function browsersDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.DEVROUNDS_BROWSERS_DIR || join(homedir(), '.devrounds', 'browsers')
}

const platformKey = () => `${process.platform}-${process.arch}`

function pin() {
  return (
    PINS[platformKey()] ??
    fail('DR560', { binary: BINARY, path: browsersDir(), reason: `this release pins no build for ${platformKey()}` })
  )
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * The SHA-256 over every file under `dir`: one line `<relative path>\0<sha256 of its bytes>\n` per file, paths with
 * `/` and sorted, RUNTIME_FILES at the top level left out. A link or junction anywhere is refused, so the tree is what
 * is on disk here. Answers the digest and the file count.
 */
export async function treeDigest(dir: string): Promise<{ digest: string; files: number }> {
  const lines: string[] = []
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const path = join(at, entry.name)
      const rel = relative(dir, path).replaceAll('\\', '/')
      if (entry.isSymbolicLink() || (await lstat(path)).isSymbolicLink()) throw new Error(`${rel} is a link`)
      if (entry.isDirectory()) await walk(path)
      else if (!(at === dir && RUNTIME_FILES.has(entry.name))) lines.push(`${rel}\0${await fileDigest(path)}\n`)
    }
  }
  await walk(dir)
  lines.sort()
  return { digest: createHash('sha256').update(lines.join('')).digest('hex'), files: lines.length }
}

/**
 * The executable of the pinned browser under `root` when its tree matches the pin, else DR560 naming what failed:
 * not installed, a playwright-core that expects another revision, or a changed tree.
 */
export async function verifiedBinary(root: string = browsersDir()): Promise<string> {
  const { dir, exe, digest } = pin()
  const binaryDir = join(root, dir)
  const refuse = (reason: string): never => fail('DR560', { binary: BINARY, path: binaryDir, reason })
  const expected = await expectedRevision()
  if (expected !== REVISION)
    refuse(`the installed playwright-core expects revision ${expected}, this release pins ${REVISION}`)
  const found = await lstat(binaryDir).catch(() => null)
  if (!found) refuse('it is not installed; run `devrounds-hub browser install`')
  if (!found?.isDirectory() || found.isSymbolicLink()) refuse('it is not a plain directory')
  let actual: string
  try {
    actual = (await treeDigest(binaryDir)).digest
  } catch (err) {
    return refuse(`it cannot be read (${(err as Error).message})`)
  }
  if (actual !== digest) refuse(`its files differ from the pinned build (sha256 ${actual.slice(0, 16)}…)`)
  return join(binaryDir, exe)
}

// The chromium-headless-shell revision the installed playwright-core downloads and drives.
async function expectedRevision(): Promise<string> {
  const require = createRequire(import.meta.url)
  const browsers = JSON.parse(
    await readFile(join(dirname(require.resolve('playwright-core/package.json')), 'browsers.json'), 'utf8'),
  ) as { browsers: { name: string; revision: string }[] }
  return browsers.browsers.find((b) => b.name === 'chromium-headless-shell')?.revision ?? 'none'
}

/**
 * Installs the pinned browser under `root` with playwright-core's own installer (no other browser, no system
 * dependencies), makes `root` owner-only, removes other revisions of the shell there, and verifies the result. Answers
 * the executable and the removed directories. DR560 when the download fails or does not match the pin.
 */
export async function installBrowser(
  root: string = browsersDir(),
  log: (line: string) => void = () => undefined,
): Promise<{ exe: string; removed: string[] }> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  await restrictDirToOwner(root)
  // The installer skips a revision whose directory exists, so a changed copy is removed first and downloaded again.
  const current = await verifiedBinary(root).catch(() => null)
  if (current === null) await rm(join(root, `chromium_headless_shell-${REVISION}`), { recursive: true, force: true })
  const require = createRequire(import.meta.url)
  const cli = join(dirname(require.resolve('playwright-core/package.json')), 'cli.js')
  const code = await new Promise<number>((done, reject) => {
    const child = spawn(process.execPath, [cli, 'install', 'chromium-headless-shell', '--no-progress'], {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: root },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const relay = (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) if (line.trim()) log(line)
    }
    child.stdout.on('data', relay)
    child.stderr.on('data', relay)
    child.on('error', reject)
    child.on('close', (exit) => done(exit ?? 1))
  }).catch((err: Error) => {
    throw new DevRoundsError('DR560', {
      binary: BINARY,
      path: root,
      reason: `the installer did not start (${err.message})`,
    })
  })
  if (code !== 0) fail('DR560', { binary: BINARY, path: root, reason: `the installer exited with ${code}` })
  const removed: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^chromium_headless_shell-\d+$/.test(entry.name)) {
      if (entry.name !== `chromium_headless_shell-${REVISION}`) {
        await rm(join(root, entry.name), { recursive: true, force: true })
        removed.push(entry.name)
      }
    }
  }
  return { exe: await verifiedBinary(root), removed }
}
