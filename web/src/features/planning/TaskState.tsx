import { type Progress, type Segment, segments } from '../../lib/segments.ts'
import { taskTone } from '../../lib/tones.ts'
import { Badge, type BarSegment, ProgressBar } from '../../ui/index.ts'

export const STATE_LABEL: Record<string, string> = {
  todo: 'todo',
  in_progress: 'in progress',
  blocked: 'blocked',
  done: 'done',
  cancelled: 'cancelled',
  open: 'open',
  delivered: 'delivered',
}

/** The state of a phase, task or criterion. */
export const StatePill = ({ state }: { state: string }) => (
  <Badge tone={taskTone(state)}>{STATE_LABEL[state] ?? state}</Badge>
)

// Todo is the plain rest of the bar and cancelled the idle grey, so neither reads as progress.
const SEGMENT_TONE: Record<Segment['state'], BarSegment['tone']> = {
  done: 'ok',
  in_progress: 'info',
  blocked: 'danger',
  todo: 'rest',
  cancelled: 'idle',
}

export function StackedBar({ progress }: { progress: Progress }) {
  const parts = segments(progress)
  return (
    <ProgressBar
      label={parts.map((s) => `${STATE_LABEL[s.state]}: ${s.count}`).join(', ') || 'no tasks'}
      segments={parts.map((s) => ({
        key: s.state,
        value: s.widthPct,
        tone: SEGMENT_TONE[s.state],
        title: `${STATE_LABEL[s.state]}: ${s.count}`,
      }))}
    />
  )
}
