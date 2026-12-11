// Redaction of resolved secret values from run output: the control plane's second fence, after the executor's
// (executor/crates/executor/src/redact.rs, which computes the same forms). Each value is searched for as written and
// in the encodings a program commonly prints it in: percent-encoded, JSON-escaped, hex, and base64 (standard and URL
// alphabets) at each of the three byte alignments it can take inside a longer base64 string, so `user:token` encoded
// whole is caught as well. A value split across lines, or in an encoding not listed, is not; the canary test in
// scripts/e2e decides what this covers.

export type Resolved = { name: string; value: string }

// Shorter forms are dropped: a base64 run of a few characters matches ordinary text. Values are at least 12
// characters (DR105), so every form of a real value is longer.
const MIN_FORM = 8
const UNRESERVED = /[A-Za-z0-9\-._~]/

function percentEncoded(bytes: Buffer): string {
  let out = ''
  for (const byte of bytes) {
    const char = String.fromCharCode(byte)
    out += byte < 0x80 && UNRESERVED.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

// The characters of the base64 of `bytes` that do not depend on what comes before or after them, when `bytes` starts
// `shift` bytes into a 3-byte group.
function base64Core(bytes: Buffer, shift: number, alphabet: 'base64' | 'base64url'): string {
  const encoded = Buffer.concat([Buffer.alloc(shift), bytes])
    .toString(alphabet)
    .replace(/=+$/, '')
  const start = Math.ceil((shift * 8) / 6)
  const end = Math.floor(((shift + bytes.length) * 8) / 6)
  return encoded.slice(start, end)
}

/** Every form of `value` searched for, longest first. */
export function forms(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8')
  const found = new Set<string>([
    value,
    percentEncoded(bytes),
    JSON.stringify(value).slice(1, -1),
    bytes.toString('hex'),
    bytes.toString('hex').toUpperCase(),
  ])
  for (const alphabet of ['base64', 'base64url'] as const) {
    for (const shift of [0, 1, 2]) found.add(base64Core(bytes, shift, alphabet))
  }
  return [...found].filter((form) => form.length >= MIN_FORM).sort((a, b) => b.length - a.length)
}

export type Redactor = (text: string) => string

/** What `redactor` returns for nothing to redact, so a caller can skip work that would change nothing. */
export const NO_REDACTION: Redactor = (text) => text

/** Replaces every form of every value with `[secret:<name>]`; NO_REDACTION when there is nothing to redact. */
export function redactor(resolved: readonly Resolved[]): Redactor {
  const pairs = resolved
    .flatMap(({ name, value }) => forms(value).map((form) => ({ form, marker: `[secret:${name}]` })))
    .sort((a, b) => b.form.length - a.form.length)
  if (pairs.length === 0) return NO_REDACTION
  return (text) => {
    let out = text
    for (const { form, marker } of pairs) if (out.includes(form)) out = out.split(form).join(marker)
    return out
  }
}

// Every string inside `value`, redacted whole. Strings, not the JSON text: a short value replaced in JSON text could
// break its syntax, and a string's raw form is what the redactor knows.
export function redactValue<T>(value: T, redact: Redactor): T {
  if (redact === NO_REDACTION) return value
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return redact(item)
    if (Array.isArray(item)) return item.map(walk)
    if (typeof item === 'object' && item !== null && !Buffer.isBuffer(item)) {
      return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]))
    }
    return item
  }
  return walk(value) as T
}
