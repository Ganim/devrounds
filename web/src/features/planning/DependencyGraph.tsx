import { useMemo } from 'react'
import type { TaskView } from '../../data/contract.ts'
import { taskTone } from '../../lib/tones.ts'
import { Graph, type GraphEdge, type GraphNode, Text } from '../../ui/index.ts'

// Tasks of one phase, edge blocker -> blocked task. A blocker from another phase appears as a dashed node with no
// state, so the cross-phase wait is visible without loading every phase.
function taskGraph(tasks: TaskView[]): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const byKey = new Map(tasks.map((t) => [t.key, t]))
  const keys = new Set(tasks.map((t) => t.key))
  for (const t of tasks) for (const b of t.blockedBy) keys.add(b)
  const nodes = [...keys].sort().map((key): GraphNode => {
    const task = byKey.get(key)
    if (!task) return { id: key, label: `${key} (other phase)`, fill: 'ghost' }
    const moved = task.state !== 'todo' && task.state !== 'cancelled'
    return { id: key, label: `${key}  ${task.title}`, tone: taskTone(task.state), fill: moved ? 'solid' : 'soft' }
  })
  const edges = tasks.flatMap((t) => t.blockedBy.map((b) => ({ from: b, to: t.key })))
  return { nodes, edges }
}

export function DependencyGraph({ tasks }: { tasks: TaskView[] }) {
  const { nodes, edges } = useMemo(() => taskGraph(tasks), [tasks])
  if (edges.length === 0) return <Text muted>No dependencies between these tasks.</Text>
  return <Graph nodes={nodes} edges={edges} label="Dependencies between the tasks of this phase" />
}
