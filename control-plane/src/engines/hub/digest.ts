import { createHash } from 'node:crypto'
import { auditUrl } from './http.ts'

// hub_calls.args_digest (P4 design §2.B 13): what a call was given, without the values. Each top-level argument keeps
// its name, the SHA-256 of its value (strings as UTF-8, anything else as JSON) and the value's length, so two calls
// with the same arguments are seen to match and a reader can check a value they already know, but no value can be
// read back. An http(s) URL also keeps scheme, host and path; its query and fragment never.

export type ArgDigest = { sha256: string; length: number; url?: string }

const URL_LIKE = /^https?:\/\//i

export function argsDigest(args: Record<string, unknown>): Record<string, ArgDigest> {
  const digest: Record<string, ArgDigest> = {}
  for (const [name, value] of Object.entries(args)) {
    const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null')
    const entry: ArgDigest = { sha256: createHash('sha256').update(text).digest('hex'), length: text.length }
    if (typeof value === 'string' && URL_LIKE.test(value)) entry.url = auditUrl(value)
    digest[name] = entry
  }
  return digest
}
