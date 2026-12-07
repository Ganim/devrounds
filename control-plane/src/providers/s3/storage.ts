import { createHash, createHmac } from 'node:crypto'
import { Type } from '@sinclair/typebox'
import { STORAGE_CONTRACT, STORAGE_ENGINE, type StorageProvider } from '../../engines/storage/contract.ts'
import { MAX_ARTIFACT_BYTES } from '../../engines/storage/tool.ts'
import { fail } from '../../errors/error.ts'
import { statusReason } from '../http-errors.ts'

// Unlisted artifacts in an S3-compatible bucket (P4 design §2.E 27): Cloudflare R2 first, any service speaking the S3
// object API with Signature Version 4 works. The bucket stays private: an unlisted object is read by the control
// plane and served at `<publicUrl>/a/<key>` (api/artifact-routes.ts), so a pull request body can show it, the 15-day
// expiry holds the moment the row expires rather than when the sweep runs, and no bucket setting can make it public.
// The key's 128-bit random prefix is what keeps the URL from being guessed. The engine deletes expired objects; a
// bucket lifecycle rule of 15 days is the second line, set by a human on the bucket.
//
// Settings: `url` (the S3 API endpoint, e.g. https://<account>.r2.cloudflarestorage.com), `bucket` and `region` (R2:
// `auto`). Secrets: `s3-access-key-id` and `s3-secret-access-key` (an R2 API token with Object Read & Write on this
// bucket only), granted to provider `s3`. The machine never sees them: runs upload through the hub.
//
// Requests are path-style (`<url>/<bucket>/<key>`) and signed here with SigV4 over node:crypto instead of an SDK: the
// whole need is PUT, GET and DELETE of one object, about forty lines, where the AWS SDK adds megabytes to a process with a
// memory budget and a third-party signer adds a dependency for the same forty lines. Reference: AWS "Create a signed
// AWS API request" (sigv4-create-signed-request), the S3 PutObject/DeleteObject API.

const KEY_ID = 's3-access-key-id'
const SECRET_KEY = 's3-secret-access-key'
const SERVICE = 's3'

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
// RFC 3986 unreserved characters stay; everything else is percent-encoded, per segment (SigV4 canonical URI for S3).
const encodeSegment = (segment: string) =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

// S3 errors are XML (`<Error><Code>AccessDenied</Code><Message>...</Message></Error>`); the code and message suffice.
function s3Message(body: Buffer): string {
  const text = body.toString('utf8')
  const code = /<Code>([^<]{1,100})<\/Code>/.exec(text)?.[1]
  const message = /<Message>([^<]{1,300})<\/Message>/.exec(text)?.[1]
  return [code, message].filter(Boolean).join(': ')
}

type Signed = { url: string; headers: Record<string, string> }

/** The URL and headers of one SigV4-signed request for object `key`. */
function signRequest(input: {
  method: string
  endpoint: string
  bucket: string
  key: string
  region: string
  keyId: string
  secret: string
  payload: Buffer
  now: Date
}): Signed {
  const base = new URL(input.endpoint.replace(/\/+$/, ''))
  const path = `${base.pathname.replace(/\/+$/, '')}/${[input.bucket, ...input.key.split('/')].map(encodeSegment).join('/')}`
  const amzDate = input.now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const day = amzDate.slice(0, 8)
  const payloadHash = sha256(input.payload)
  const headers: Record<string, string> = {
    host: base.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  const names = Object.keys(headers).sort()
  const canonical = [
    input.method,
    path,
    '',
    ...names.map((name) => `${name}:${headers[name]}`),
    '',
    names.join(';'),
    payloadHash,
  ].join('\n')
  const scope = `${day}/${input.region}/${SERVICE}/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.secret}`, day), input.region), SERVICE), 'aws4_request')
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex')
  const { host: _host, ...sent } = headers
  return {
    url: `${base.protocol}//${base.host}${path}`,
    headers: {
      ...sent,
      authorization: `AWS4-HMAC-SHA256 Credential=${input.keyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
    },
  }
}

export const s3Storage: StorageProvider = {
  manifest: {
    id: 's3',
    engine: STORAGE_ENGINE,
    version: '1.0.0',
    contract: STORAGE_CONTRACT,
    capabilities: ['unlisted'],
    secrets: [{ name: KEY_ID }, { name: SECRET_KEY }],
    tools: [],
  },
  configSchema: Type.Object(
    {
      url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      bucket: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9.-]{1,62}$' })),
      region: Type.Optional(Type.String({ pattern: '^[a-z0-9-]{1,40}$' })),
    },
    { additionalProperties: false },
  ),
  defaults: { region: 'auto' },
  notReady: (config) => {
    for (const name of ['url', 'bucket']) {
      if (typeof config[name] !== 'string') return `no ${name} is set`
    }
    return null
  },
  put: async (key, bytes, contentType, io) => {
    const signed = await sign(io, 'PUT', key, bytes)
    const answer = await io.request({
      method: 'PUT',
      url: signed.url,
      headers: { ...signed.headers, 'content-type': contentType },
      body: bytes,
    })
    if (answer.status >= 300) io.failure(statusReason(answer.status, s3Message(answer.body)))
  },
  get: async (key, io) => {
    const signed = await sign(io, 'GET', key, Buffer.alloc(0))
    const answer = await io.request({
      method: 'GET',
      url: signed.url,
      headers: signed.headers,
      maxAnswerBytes: MAX_ARTIFACT_BYTES,
    })
    if (answer.status === 404) fail('DR201', { kind: 'artifact', key })
    if (answer.status >= 300) io.failure(statusReason(answer.status, s3Message(answer.body)))
    return answer.body
  },
  delete: async (key, io) => {
    const signed = await sign(io, 'DELETE', key, Buffer.alloc(0))
    const answer = await io.request({ method: 'DELETE', url: signed.url, headers: signed.headers })
    if (answer.status >= 300 && answer.status !== 404) {
      io.failure(statusReason(answer.status, s3Message(answer.body)))
    }
  },
}

async function sign(
  io: Parameters<StorageProvider['put']>[3],
  method: string,
  key: string,
  payload: Buffer,
): Promise<Signed> {
  return signRequest({
    method,
    endpoint: String(io.config.url),
    bucket: String(io.config.bucket),
    key,
    region: String(io.config.region),
    keyId: await io.secret(KEY_ID),
    secret: await io.secret(SECRET_KEY),
    payload,
    now: new Date(),
  })
}
