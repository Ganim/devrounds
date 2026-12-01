import { Button, Spinner } from '../../ui/index.ts'
import type { useVoice } from './useVoice.ts'

const clock = (seconds: number) => {
  const s = Math.floor(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/**
 * The voice recorder's line above the composer field: the clock and level while recording, a spinner while the
 * control plane transcribes or polishes, and the way out of an error. The line is a live region, so a screen reader
 * hears each state change; the clock itself is hidden from it (it would be read every tick).
 */
export function VoiceBar({ voice }: { voice: ReturnType<typeof useVoice> }) {
  const { state } = voice
  if (state.phase === 'idle') return null
  return (
    <div className={`session-voice session-voice--${state.phase}`} role="status" aria-live="polite">
      {state.phase === 'recording' ? (
        <>
          <span className="session-voice__dot" aria-hidden="true" />
          <span className="session-voice__clock" aria-hidden="true">
            {clock(state.seconds)}
          </span>
          <span className="session-voice__meter" aria-hidden="true">
            <span style={{ transform: `scaleX(${Math.max(0.04, state.level)})` }} />
          </span>
          <span className="session-voice__text">
            {state.silent ? 'Nothing heard: is the microphone muted?' : 'Recording. Esc cancels.'}
          </span>
          <Button size="sm" variant="ghost" onClick={voice.cancel}>
            Cancel
          </Button>
          <Button size="sm" onClick={voice.stop}>
            Stop
          </Button>
        </>
      ) : state.phase === 'transcribing' || state.phase === 'polishing' ? (
        <>
          <Spinner size="sm" label={state.phase === 'transcribing' ? 'Transcribing' : 'Polishing'} />
          <span className="session-voice__text">
            {state.phase === 'transcribing' ? 'Transcribing…' : 'Polishing the transcript…'}
          </span>
          <Button size="sm" variant="ghost" onClick={voice.cancel}>
            Cancel
          </Button>
        </>
      ) : (
        <>
          <span className="session-voice__text">{state.error}</span>
          {state.raw ? (
            <Button size="sm" onClick={voice.takeRaw}>
              Use raw transcript
            </Button>
          ) : null}
          {voice.canRetry ? (
            <Button size="sm" variant="ghost" onClick={voice.retry}>
              {state.retry === 'polish' ? 'Polish again' : 'Try again'}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={voice.discard}>
            {state.raw || voice.canRetry ? 'Discard' : 'Dismiss'}
          </Button>
        </>
      )}
    </div>
  )
}
