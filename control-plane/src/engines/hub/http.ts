import { fail } from '../../errors/error.ts'
import type { HttpAnswer, HttpRequest, ProviderRequest } from './contract.ts'

// The only way a hub provider reaches its service (contract.ts HubIo.http). Bounded so one slow or huge answer cannot
// hold a request of the control plane: a timeout per request, a cap on the answer, a cap on requests per call.
// Redirects are refused, so a credential header is never replayed to another host. What each request was (method, URL
// without its query, status, time) is kept for the call's audit row; nothing of its headers or bodies.

export const REQUEST_TIMEOUT_MS = 30_000
export const MAX_ANSWER_BYTES = 4 * 1024 * 1024
export const MAX_REQUESTS_PER_CALL = 10

/** `url` with scheme, host and path only: a query or fragment may carry a value. */
export function auditUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return '<invalid url>'
  }
}

/**
 * Whether `base` may be a provider's address: https anywhere, http only to this machine (a local service or a test's
 * fake one), so a credential never crosses a network in clear.
 */
export function baseUrlProblem(base: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    return 'is not a URL'
  }
  if (parsed.protocol === 'https:') return null
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname)
  return parsed.protocol === 'http:' && loopback ? null : 'must be https (http only to 127.0.0.1)'
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel()
      throw new Error(`answer over ${MAX_ANSWER_BYTES} bytes`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * A request function for one call, recording into `log`. `failure` is the call's DR506; a network error, a timeout
 * or an oversized answer end the call with it, naming only what kind of failure it was.
 */
export function httpFor(
  log: ProviderRequest[],
  failure: (reason: string) => never,
  maxRequests = MAX_REQUESTS_PER_CALL,
) {
  return async (request: HttpRequest): Promise<HttpAnswer> => {
    if (log.length >= maxRequests) failure(`more than ${maxRequests} requests in one call`)
    const entry: ProviderRequest = { method: request.method, url: auditUrl(request.url), status: null, ms: 0 }
    log.push(entry)
    const started = performance.now()
    const headers: Record<string, string> = { accept: 'application/json', ...request.headers }
    if (request.form !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded'
    else if (request.bytes !== undefined) headers['content-type'] = 'application/octet-stream'
    else if (request.body !== undefined) headers['content-type'] = 'application/json'
    const timeoutMs = Math.max(REQUEST_TIMEOUT_MS, request.timeoutMs ?? 0)
    let text: string
    let status: number
    let retryAfterS: number | undefined
    try {
      const response = await fetch(request.url, {
        method: request.method,
        headers,
        body:
          request.form !== undefined
            ? new URLSearchParams(request.form).toString()
            : request.bytes !== undefined
              ? new Uint8Array(request.bytes)
              : request.body === undefined
                ? undefined
                : JSON.stringify(request.body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      status = response.status
      entry.status = status
      // Seconds only; the HTTP-date form is rare on APIs and is left out.
      const retry = Number(response.headers.get('retry-after') ?? Number.NaN)
      if (Number.isInteger(retry) && retry >= 0) retryAfterS = retry
      text = await readCapped(response)
    } catch (err) {
      const name = (err as Error).name
      const reason =
        name === 'TimeoutError'
          ? `no answer within ${timeoutMs / 1000} s`
          : (err as Error).message.startsWith('answer over')
            ? (err as Error).message
            : 'the request failed before an answer (network, TLS or a redirect)'
      return failure(reason)
    } finally {
      entry.ms = Math.round(performance.now() - started)
    }
    const retry = retryAfterS === undefined ? {} : { retryAfterS }
    if (text === '') return { status, body: null, ...retry }
    try {
      return { status, body: JSON.parse(text), ...retry }
    } catch {
      // A non-JSON answer (an HTML error page) is kept as text for the provider's error, never parsed further.
      return { status, body: text.slice(0, 2000), ...retry }
    }
  }
}

/** DR101 for a provider base URL setting that baseUrlProblem refuses. */
export function checkBaseUrl(path: string, base: unknown): void {
  if (base === undefined) return
  const problem = typeof base === 'string' ? baseUrlProblem(base) : 'must be a string'
  if (problem !== null) fail('DR101', { path, reason: problem })
}
