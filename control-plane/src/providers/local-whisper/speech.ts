import { Type } from '@sinclair/typebox'
import { baseUrlProblem } from '../../engines/hub/http.ts'
import { SPEECH_CONTRACT, SPEECH_ENGINE, type SpeechProvider } from '../../engines/speech/contract.ts'
import { statusReason } from '../http-errors.ts'

// Speech to text on the tenant's own machine (P5-T61): the faster-whisper server of scripts/whisper/whisper_server.py,
// run as the `whisper` service job type (roadmap/fixtures/job-types/whisper.yaml), the same Whisper large-v3 cx-env runs
// as its local sidecar. Wire: `POST {url}/transcribe?prompt=&language=` with the WAV as raw bytes, answer `{ text }`.
// The recording never leaves the machines the tenant runs, so the voice picker shows it as "Local", and there is no
// key and no daily limit. A first call after the server unloaded the model waits for the weights to load again.
//
// The url has no default: a control plane whose machine runs no such server must not show a local transcriber as
// ready, and in the cloud (P6) the server's address is not the control plane's loopback.

// The first call loads ~3 GB of weights (cx-env waits as long), and a CPU-only machine transcribes slower than real time.
const TRANSCRIBE_TIMEOUT_MS = 180_000

export const localWhisperSpeech: SpeechProvider = {
  manifest: {
    id: 'local-whisper',
    engine: SPEECH_ENGINE,
    version: '1.0.0',
    contract: SPEECH_CONTRACT,
    capabilities: ['transcribe'],
    secrets: [],
    tools: [],
  },
  configSchema: Type.Object(
    {
      // The server's address, e.g. http://127.0.0.1:4988 (http only to this machine, https anywhere).
      url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      // Words Whisper should expect (product names, jargon), e.g. "worktree, PR, rebase".
      prompt: Type.Optional(Type.String({ maxLength: 500 })),
      // ISO 639-1 code of the spoken language; omitted, the server detects it, leaning to Portuguese as cx-env does.
      language: Type.Optional(Type.String({ pattern: '^[a-z]{2}$' })),
    },
    { additionalProperties: false },
  ),
  defaults: {},
  local: true,
  notReady: (config) => {
    if (typeof config.url !== 'string') return 'no url is set: run the whisper service and set its address'
    const problem = baseUrlProblem(config.url)
    return problem === null ? null : `url ${problem}`
  },
  transcribe: async (audio, io) => {
    const { prompt, language } = io.config
    const query = new URLSearchParams()
    if (typeof prompt === 'string' && prompt !== '') query.set('prompt', prompt)
    if (typeof language === 'string') query.set('language', language)
    const base = String(io.config.url).replace(/\/+$/, '')
    const answer = await io.http({
      method: 'POST',
      url: `${base}/transcribe${query.size > 0 ? `?${query}` : ''}`,
      bytes: audio.wav,
      timeoutMs: TRANSCRIBE_TIMEOUT_MS,
    })
    if (answer.status >= 400) return io.failure(statusReason(answer.status, answer.body))
    const text = (answer.body as Record<string, unknown> | null)?.text
    if (typeof text !== 'string') return io.failure('the answer had no text')
    return text.trim()
  },
}
