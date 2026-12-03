import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { MAX_TRANSCRIPT_CHARS, MAX_WAV_BYTES, polish, speechStatus, transcribe } from '../engines/speech/service.ts'
import type { Vault } from '../secrets/vault.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// Voice input for the session composer (engines/speech). GET / says whether each step has a provider ready, so the mic
// shows "not configured" before anyone records. POST /transcribe takes the recording as the raw body (`audio/wav`, the
// 16 kHz mono WAV the web encodes), POST /polish a raw transcript. Neither takes an Idempotency-Key, as POST
// /api/hub/reads does not: they change nothing, and a stored replay would keep the dictation in the database for a day.
// A retried request is billed again by the provider; the web never retries one on its own.

export const speechRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)
  // Only this plugin reads audio; the cap is the five-minute WAV plus nothing, so a larger body is DR101 unread.
  app.addContentTypeParser('audio/wav', { parseAs: 'buffer', bodyLimit: MAX_WAV_BYTES }, (_req, body, done) =>
    done(null, body),
  )

  app.get('/', (request) => speechStatus(memberCtx(db, request)))

  app.post(
    '/transcribe',
    {
      bodyLimit: MAX_WAV_BYTES,
      // The voice picker's transcriber (GET / transcribers); without it the first ready one.
      schema: {
        querystring: Type.Object({ provider: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9-]{0,63}$' })) }),
      },
    },
    (request) => {
      // Any other type never reaches here: a type no parser takes is DR101 from Fastify.
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)
      return transcribe(db, vault, memberCtx(db, request), body, request.query.provider)
    },
  )

  app.post(
    '/polish',
    {
      schema: {
        body: Type.Object(
          { text: Type.String({ minLength: 1, maxLength: MAX_TRANSCRIPT_CHARS }) },
          { additionalProperties: false },
        ),
      },
    },
    (request) => polish(db, vault, memberCtx(db, request), request.body.text),
  )
}
