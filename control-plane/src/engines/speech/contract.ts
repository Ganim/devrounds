import type { TObject } from '@sinclair/typebox'
import type { HubIo } from '../hub/contract.ts'
import type { ProviderManifest } from '../manifest.ts'

// The speech engine's contract (P5-T24, voice input in the composer). A member records a note in the browser; the
// control plane turns it into text through a provider and, when one is ready, cleans the dictation up through another.
// Both steps run here, with the vault value read through `io.secret`, so the browser never sees a key. The text goes
// back into the composer for the member to review; nothing is sent on its own.
//
// A provider declares the steps it serves as capabilities: `transcribe` (audio to text) and `polish` (a raw transcript
// to clean text). Its settings live in the providers table like a hub provider's (`devrounds provider set
// speech/<id> --config ...`), its secrets are granted to its id (`devrounds secret grant <name> --provider <id>`).
// Adding one is a module under providers/<id>/ listed in engines/registry.ts; the engine never names a vendor.

export const SPEECH_ENGINE = 'speech'
export const SPEECH_CONTRACT = 1
export const SPEECH_STEPS = ['transcribe', 'polish'] as const
export type SpeechStep = (typeof SPEECH_STEPS)[number]

/**
 * The audio the engine hands a transcriber: always 16 kHz mono 16-bit PCM WAV with the canonical 44-byte header (the
 * browser converts its recording, web/src/features/sessions/wav.ts), so every provider gets one unambiguous container and the engine
 * knows the exact duration before anything is sent.
 */
export type SpeechAudio = { wav: Buffer; seconds: number }

export type SpeechProvider = {
  manifest: ProviderManifest
  // Settings (providers.config): names, models and addresses, never a secret.
  configSchema: TObject
  defaults: Record<string, unknown>
  // Whether the audio stays on the member's own machines (a Whisper the tenant runs) instead of a vendor's cloud: the
  // composer's voice picker names a transcriber "nuvem" or "local" by it. Absent is cloud.
  local?: boolean
  // A metered free tier the vendor resets at 00:00 UTC (Workers AI: 10,000 neurons a day): the engine adds each
  // transcription's cost to speech_usage, and the voice picker shows "N de M hoje" as cx-env did. The engine never
  // refuses a call on it; the vendor does, and the member then picks the local transcriber.
  dailyLimit?: { units: number; perAudioMinute: number }
  // What the tenant's settings still lack (DR315), e.g. an account id.
  notReady?(config: Record<string, unknown>): string | null
  // Present exactly when the manifest lists the capability of the same name (the registry checks).
  transcribe?(audio: SpeechAudio, io: HubIo): Promise<string>
  polish?(transcript: string, io: HubIo): Promise<string>
}
