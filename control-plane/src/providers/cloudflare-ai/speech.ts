import { Type } from '@sinclair/typebox'
import { SPEECH_CONTRACT, SPEECH_ENGINE, type SpeechProvider } from '../../engines/speech/contract.ts'
import { statusReason } from '../http-errors.ts'

// Speech to text through Cloudflare Workers AI, the Whisper large-v3-turbo model cx-env uses for dictation
// (cx-env src/voice/cloud.ts, checked against the Workers AI docs on 2026-10-25):
//   POST {url}/accounts/{account_id}/ai/run/{model}, `Authorization: Bearer <token>`,
//   JSON `{ audio: <base64 of the audio>, task, vad_filter, initial_prompt?, language? }`,
//   answer `{ success, errors, result: { text, transcription_info } }`.
// The docs do not list accepted containers, so the engine always sends 16 kHz mono WAV (engines/speech/contract.ts),
// which cx-env sends too. The token is vault secret `cloudflare-ai-token` (an API token with Workers AI read and edit)
// granted to provider `cloudflare-ai`; the account id is a setting. PRIVACY: the recording is uploaded to Cloudflare.

const SECRET = 'cloudflare-ai-token'
const DEFAULT_URL = 'https://api.cloudflare.com/client/v4'
const DEFAULT_MODEL = '@cf/openai/whisper-large-v3-turbo'

type Json = Record<string, unknown>

export const cloudflareAiSpeech: SpeechProvider = {
  manifest: {
    id: 'cloudflare-ai',
    engine: SPEECH_ENGINE,
    version: '1.0.0',
    contract: SPEECH_CONTRACT,
    capabilities: ['transcribe'],
    secrets: [{ name: SECRET }],
    tools: [],
  },
  configSchema: Type.Object(
    {
      url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      account_id: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_-]{8,64}$' })),
      model: Type.Optional(Type.String({ pattern: '^@cf/[a-z0-9._/-]{1,100}$' })),
      // Words Whisper should expect (product names, jargon), e.g. "worktree, PR, rebase".
      prompt: Type.Optional(Type.String({ maxLength: 500 })),
      // ISO 639-1 code of the spoken language; omitted, Whisper detects it.
      language: Type.Optional(Type.String({ pattern: '^[a-z]{2}$' })),
    },
    { additionalProperties: false },
  ),
  defaults: { url: DEFAULT_URL, model: DEFAULT_MODEL },
  // The free allocation and Whisper large-v3-turbo's price per audio minute, as cx-env src/voice/cloud.ts and
  // quota.ts read them off https://developers.cloudflare.com/workers-ai/platform/pricing/.
  dailyLimit: { units: 10_000, perAudioMinute: 46.63 },
  notReady: (config) => (typeof config.account_id === 'string' ? null : 'no account_id is set'),
  transcribe: async (audio, io) => {
    const { account_id: account, model, prompt, language } = io.config
    const token = await io.secret(SECRET)
    const base = String(io.config.url).replace(/\/+$/, '')
    const answer = await io.http({
      method: 'POST',
      url: `${base}/accounts/${String(account)}/ai/run/${String(model)}`,
      headers: { authorization: `Bearer ${token}` },
      body: {
        audio: audio.wav.toString('base64'),
        task: 'transcribe',
        vad_filter: true,
        ...(typeof prompt === 'string' && prompt !== '' ? { initial_prompt: prompt } : {}),
        ...(typeof language === 'string' ? { language } : {}),
      },
    })
    const body = (answer.body ?? {}) as Json
    if (answer.status >= 400 || body.success === false) {
      const first = (body.errors as Json[] | undefined)?.[0]
      return io.failure(statusReason(answer.status, first ?? answer.body))
    }
    const text = (body.result as Json | undefined)?.text
    if (typeof text !== 'string') return io.failure('the answer had no text')
    return text.trim()
  },
}
