import { useEffect, useRef, useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { useSpeech } from '../../data/resources.ts'
import { MAX_SECONDS, toWav } from './wav.ts'

// Voice input for the composer, after cx-env's mic (page-v2.html, src/voice/*): tap to record, tap to stop; the
// recording is transcribed by the control plane (POST /api/speech/transcribe), then polished when a polisher is ready,
// and the text goes into the draft for review. Nothing is sent from here.

export type VoicePhase = 'idle' | 'recording' | 'transcribing' | 'polishing' | 'error'

export type VoiceState = {
  phase: VoicePhase
  seconds: number
  // Input level, 0..1, for the meter.
  level: number
  // Nothing above the floor for SILENCE_MS: the mic is probably muted or the wrong device.
  silent: boolean
  error: string | null
  // What "Try again" redoes after an error; null when there is nothing to redo.
  retry: 'transcribe' | 'polish' | null
  // A transcript waiting to be used (its polish failed); kept in localStorage so a reload does not lose the words.
  raw: string | null
}

// cx-env's numbers: shorter than this is a slip of the finger, and a quiet mic for 2 s gets a warning.
const MIN_MS = 600
const SILENCE_MS = 2000
const SILENCE_LEVEL = 0.02
const TICK_MS = 100
const RAW_KEY = 'devrounds.voice.raw'
const MIME_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']

const IDLE: VoiceState = { phase: 'idle', seconds: 0, level: 0, silent: false, error: null, retry: null, raw: null }

const readRaw = () => {
  try {
    return localStorage.getItem(RAW_KEY)
  } catch {
    return null
  }
}
const writeRaw = (text: string | null) => {
  try {
    if (text === null) localStorage.removeItem(RAW_KEY)
    else localStorage.setItem(RAW_KEY, text)
  } catch {
    // Storage off (private mode): the transcript still lives in state until the page goes.
  }
}

const micError = (err: unknown) => {
  const name = (err as DOMException)?.name
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return "Microphone access is blocked. Allow it in the browser's site settings and try again."
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found.'
  if (name === 'NotReadableError') return 'The microphone is in use by another app.'
  return `The microphone could not start: ${(err as Error)?.message ?? String(err)}`
}

const apiError = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code} ${e.message}` : String(e?.message ?? err)
}

type Recording = {
  recorder: MediaRecorder
  stream: MediaStream
  audio: AudioContext
  timer: ReturnType<typeof setInterval>
  chunks: Blob[]
  startedAt: number
  // The draft the words belong to, fixed at the start: switching sessions while it transcribes must not move them.
  target: string
  cancelled: boolean
}

// Stops the clock, the tracks (the browser's mic light) and the recorder; a cancelled one's onstop then does nothing.
function releaseRecording(rec: { current: Recording | null }, cancel = false) {
  const r = rec.current
  if (!r) return
  rec.current = null
  if (cancel) r.cancelled = true
  clearInterval(r.timer)
  for (const track of r.stream.getTracks()) track.stop()
  void r.audio.close()
  if (r.recorder.state !== 'inactive') r.recorder.stop()
}

/**
 * The recorder behind the composer's mic. `onText(target, text)` receives the final text for the draft `target` was
 * when recording started; `polishReady` false skips the polish step (no polisher configured).
 */
export function useVoice({
  target,
  polishReady,
  onText,
}: {
  target: string
  polishReady: boolean
  onText: (target: string, text: string) => void
}) {
  const speech = useSpeech()
  const [state, setState] = useState<VoiceState>(() => {
    const raw = readRaw()
    return raw ? { ...IDLE, phase: 'error', error: 'A transcript was not used yet.', retry: 'polish', raw } : IDLE
  })
  const rec = useRef<Recording | null>(null)
  // The last recording as WAV, for "Try again" after a failed transcription.
  const wav = useRef<{ blob: Blob; target: string } | null>(null)
  // Bumped on cancel and on each new step, so a late answer from an abandoned step changes nothing.
  const generation = useRef(0)
  const latest = useRef({ onText, polishReady, target })
  latest.current = { onText, polishReady, target }

  const release = () => releaseRecording(rec)

  const deliver = (to: string, text: string) => {
    writeRaw(null)
    setState(IDLE)
    latest.current.onText(to, text)
  }

  const polish = async (to: string, raw: string) => {
    const run = ++generation.current
    if (!latest.current.polishReady) return deliver(to, raw)
    writeRaw(raw)
    setState({ ...IDLE, phase: 'polishing', raw })
    try {
      const { text } = await speech.polish(raw)
      if (run === generation.current) deliver(to, text.trim() || raw)
    } catch (err) {
      if (run !== generation.current) return
      setState({ ...IDLE, phase: 'error', error: `Polish failed: ${apiError(err)}`, retry: 'polish', raw })
    }
  }

  const transcribe = async (blob: Blob, to: string) => {
    const run = ++generation.current
    setState({ ...IDLE, phase: 'transcribing' })
    try {
      const { text } = await speech.transcribe(blob)
      if (run !== generation.current) return
      wav.current = null
      if (text.trim() === '') {
        setState({ ...IDLE, phase: 'error', error: 'No speech was heard in the recording.' })
        return
      }
      await polish(to, text.trim())
    } catch (err) {
      if (run !== generation.current) return
      setState({ ...IDLE, phase: 'error', error: `Transcription failed: ${apiError(err)}`, retry: 'transcribe' })
    }
  }

  const finish = async (r: Recording, mimeType: string) => {
    const length = Date.now() - r.startedAt
    if (r.cancelled) return
    if (length < MIN_MS) {
      setState({ ...IDLE, phase: 'error', error: 'That was too short to transcribe.' })
      return
    }
    const run = ++generation.current
    setState({ ...IDLE, phase: 'transcribing' })
    let blob: Blob
    try {
      blob = await toWav(new Blob(r.chunks, { type: mimeType }))
    } catch (err) {
      if (run === generation.current)
        setState({ ...IDLE, phase: 'error', error: `The recording could not be read: ${(err as Error).message}` })
      return
    }
    if (run !== generation.current) return
    wav.current = { blob, target: r.target }
    await transcribe(blob, r.target)
  }

  const start = async () => {
    if (rec.current) return
    if (!globalThis.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setState({ ...IDLE, phase: 'error', error: 'Voice input needs a secure page (HTTPS or localhost).' })
      return
    }
    if (typeof MediaRecorder === 'undefined') {
      setState({ ...IDLE, phase: 'error', error: 'This browser cannot record audio.' })
      return
    }
    generation.current++
    wav.current = null
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (err) {
      setState({ ...IDLE, phase: 'error', error: micError(err) })
      return
    }
    const mimeType = MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type)) ?? ''
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    const audio = new AudioContext()
    const analyser = audio.createAnalyser()
    analyser.fftSize = 1024
    audio.createMediaStreamSource(stream).connect(analyser)
    const samples = new Float32Array(analyser.fftSize)
    let loudAt = Date.now()
    const r: Recording = {
      recorder,
      stream,
      audio,
      chunks: [],
      startedAt: Date.now(),
      target: latest.current.target,
      cancelled: false,
      // The meter, the clock, the silence warning and the length cap, ten times a second.
      timer: setInterval(() => {
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (const s of samples) sum += s * s
        const level = Math.min(1, Math.sqrt(sum / samples.length) * 4)
        const now = Date.now()
        if (level >= SILENCE_LEVEL) loudAt = now
        const seconds = (now - r.startedAt) / 1000
        setState((prev) =>
          prev.phase === 'recording' ? { ...prev, seconds, level, silent: now - loudAt >= SILENCE_MS } : prev,
        )
        if (seconds >= MAX_SECONDS) stop()
      }, TICK_MS),
    }
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) r.chunks.push(event.data)
    }
    recorder.onstop = () => {
      void finish(r, recorder.mimeType || mimeType)
    }
    rec.current = r
    recorder.start(1000)
    setState({ ...IDLE, phase: 'recording' })
  }

  const stop = () => {
    // release() stops the recorder; its onstop event then transcribes.
    release()
  }

  const cancel = () => {
    generation.current++
    releaseRecording(rec, true)
    setState((prev) => (prev.raw ? prev : IDLE))
  }

  const retry = () => {
    if (state.retry === 'polish' && state.raw) void polish(latest.current.target, state.raw)
    else if (state.retry === 'transcribe' && wav.current) void transcribe(wav.current.blob, wav.current.target)
  }

  const takeRaw = () => {
    if (state.raw) deliver(latest.current.target, state.raw)
  }

  const discard = () => {
    generation.current++
    wav.current = null
    writeRaw(null)
    setState(IDLE)
  }

  // Esc stops a recording without transcribing, wherever focus is; capture phase so a panel's own Esc waits.
  useEffect(() => {
    if (state.phase !== 'recording') return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      cancel()
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  })

  // The mic light goes off when the composer goes away or the tab is left for another page.
  useEffect(() => {
    const onHide = () => {
      generation.current++
      releaseRecording(rec, true)
    }
    addEventListener('pagehide', onHide)
    return () => {
      removeEventListener('pagehide', onHide)
      onHide()
    }
  }, [])

  const canRetry = state.retry === 'transcribe' ? wav.current !== null : state.retry === 'polish' && state.raw !== null
  return { state, start, stop, cancel, retry, takeRaw, discard, canRetry }
}
