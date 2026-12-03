import type { MachineJson } from '../../data/contract.ts'
import { useMachines } from '../../data/resources.ts'
import { formatBytes, when } from '../../lib/format.ts'
import { Badge, EmptyState, Loading, Table, Text } from '../../ui/index.ts'

// Room is what the scheduler can still place on the machine: free − reserve − reserved (scheduler/scheduler.ts).
const room = (m: MachineJson): number | null =>
  m.freeBytes === null || m.reserveBytes === null ? null : m.freeBytes - m.reserveBytes - m.reservedBytes

export function MachinesPage() {
  const machines = useMachines()
  const rows = machines.data ?? []
  return (
    <Loading data={machines.data} error={machines.error}>
      {rows.length === 0 ? (
        <EmptyState
          art="machine"
          title="Nenhuma máquina conectada"
          text="As máquinas conectadas rodam os terminais, os gates e o navegador do projeto."
          action={{ label: 'Ver sistema', icon: 'server', href: '#/system' }}
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Machine</th>
              <th>Session</th>
              <th>OS / executor</th>
              <th className="dr-num">Free</th>
              <th className="dr-num">Reserved</th>
              <th className="dr-num">Reserve</th>
              <th className="dr-num">Room</th>
              <th>Report at</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => (
              <tr key={m.id}>
                <td>
                  <strong>{m.name}</strong>
                </td>
                <td>
                  <Badge tone={m.connected ? 'ok' : 'idle'} dot>
                    {m.connected ? 'connected' : 'offline'}
                  </Badge>
                </td>
                <td>
                  <Text as="span" muted>
                    {m.os} · {m.executorVersion}
                  </Text>
                </td>
                <td className="dr-num">{formatBytes(m.freeBytes)}</td>
                <td className="dr-num">{formatBytes(m.reservedBytes)}</td>
                <td className="dr-num">{formatBytes(m.reserveBytes)}</td>
                <td className="dr-num">{formatBytes(room(m))}</td>
                <td className="dr-nowrap">
                  <Text as="span" muted>
                    {m.reportAt ? when(m.reportAt) : 'no report yet'}
                  </Text>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Loading>
  )
}
