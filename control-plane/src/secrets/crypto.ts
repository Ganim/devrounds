import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { fail } from '../errors/error.ts'

// AES-256-GCM with a fresh 96-bit random nonce per encryption and a 128-bit tag, the one cipher of the vault: values
// under a data key, data keys under the key encryption key (kek.ts). Random nonces are safe for 2^32 encryptions per
// key; a data key is retired long before, after 2^24 (service.ts DATA_KEY_MAX_ENCRYPTIONS).

export const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16

export type Sealed = { ciphertext: Buffer; nonce: Buffer }

/** `plaintext` under `key`, bound to `aad`; ciphertext is the encrypted bytes followed by the tag. */
export function seal(key: Buffer, aad: Buffer, plaintext: Buffer): Sealed {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  return { ciphertext, nonce }
}

/**
 * The plaintext of `sealed`, or DR501 when the tag does not verify: another key, another AAD (a ciphertext copied into
 * another row or tenant) or changed bytes. The cause stays out of the error, so nothing about the bytes leaks.
 */
export function open(key: Buffer, aad: Buffer, sealed: Sealed): Buffer {
  const { ciphertext, nonce } = sealed
  if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) fail('DR501')
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  decipher.setAAD(aad)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_BYTES))
  try {
    return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_BYTES)), decipher.final()])
  } catch {
    return fail('DR501')
  }
}

export type ValueAddress = {
  tenantId: string
  projectId: string | null
  name: string
  environment: string
  version: number
}

/**
 * The AAD of a secret value: `tenant_id | project_id | name | environment | version`, an empty project for a
 * tenant-wide secret. Names and environments cannot hold `|` (0034_secrets.ts), so no two addresses share an AAD.
 */
export function valueAad(a: ValueAddress): Buffer {
  return Buffer.from(['v1', a.tenantId, a.projectId ?? '', a.name, a.environment, String(a.version)].join('|'))
}

/** The AAD of a data key under the KEK: its tenant and id, so a wrapped key copied to another row fails to unwrap. */
export function dataKeyAad(tenantId: string, dataKeyId: string): Buffer {
  return Buffer.from(['dk1', tenantId, dataKeyId].join('|'))
}

/** A wrapped key as kek_data_keys.wrapped_key keeps it: nonce, then ciphertext and tag. */
export function packWrapped(sealed: Sealed): Buffer {
  return Buffer.concat([sealed.nonce, sealed.ciphertext])
}

export function unpackWrapped(wrapped: Buffer): Sealed {
  return { nonce: wrapped.subarray(0, NONCE_BYTES), ciphertext: wrapped.subarray(NONCE_BYTES) }
}
