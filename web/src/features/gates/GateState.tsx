import type { Tone } from '../../lib/tones.ts'
import { Badge } from '../../ui/index.ts'

const GATE: Record<string, Tone> = { running: 'info', passed: 'ok', failed: 'danger', cancelled: 'idle' }

export const gateTone = (state: string): Tone => GATE[state] ?? 'neutral'

export const GateState = ({ state }: { state: string }) => <Badge tone={gateTone(state)}>{state}</Badge>
