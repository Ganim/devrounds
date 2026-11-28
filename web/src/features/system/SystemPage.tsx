import type { SystemMachineJson } from '../../data/contract.ts'
import { useSystem } from '../../data/resources.ts'
import { formatBytes } from '../../lib/format.ts'
import type { Tone } from '../../lib/tones.ts'
import {
  Badge,
  Banner,
  Card,
  Dot,
  EmptyState,
  Loading,
  Mono,
  ProgressBar,
  type Stat,
  StatStrip,
  Table,
  Time,
} from '../../ui/index.ts'
import { categoryLabel, categoryTone, FREE, memoryRows } from './memory.ts'
import './SystemPage.css'

// The System view (cx-env "Computador": rings, "Para onde foi a RAM", top consumers; and its admission gate). One
// section per machine, from GET /api/system. Memory figures are private working set, what Task Manager shows.

// cx-env's ring thresholds (`level()` in page-v2.html): warn from 75 %, danger from 90 %.
const levelTone = (share: number): Tone | undefined => (share >= 0.9 ? 'danger' : share >= 0.75 ? 'warn' : undefined)

const percent = (share: number) => `${Math.round(share * 100)} %`

const DELAY_REASON: Record<string, string> = {
  memory: 'waiting for memory',
  memory_critical: 'memory critical',
  concurrency: 'waiting for a start slot',
}

export function SystemPage() {
  const system = useSystem()
  const machines = system.data?.machines ?? []
  return (
    <Loading data={system.data} error={system.error}>
      <div className="sys-page">
        {system.data && system.data.queued > 0 ? (
          <Banner tone="info">
            {system.data.queued} {system.data.queued === 1 ? 'run waits' : 'runs wait'} for a machine with room; the
            scheduler places them as memory frees up.
          </Banner>
        ) : null}
        {machines.length === 0 ? (
          <EmptyState title="No machines paired" icon="server">
            Pair one with <Mono>devrounds machine pair-code --name &lt;machine&gt;</Mono>.
          </EmptyState>
        ) : null}
        {machines.map((m) => (
          <MachineSection key={m.id} machine={m} />
        ))}
      </div>
    </Loading>
  )
}

function MachineSection({ machine }: { machine: SystemMachineJson }) {
  const { figures } = machine
  return (
    <section className="sys-machine" aria-label={machine.name}>
      <header className="sys-machine__head">
        <Dot tone={machine.connected ? 'ok' : 'idle'} live={machine.connected} />
        <h2>{machine.name}</h2>
        <span className="sys-muted">
          executor {machine.executorVersion} ·{' '}
          {machine.reportAt ? (
            <>
              report <Time at={machine.reportAt} />
            </>
          ) : (
            'no report yet'
          )}
        </span>
      </header>
      {figures ? <Meters machine={machine} /> : null}
      <div className="sys-machine__grid">
        <MemoryCard machine={machine} />
        <ConsumersCard machine={machine} />
        <AdmissionCard machine={machine} />
      </div>
    </section>
  )
}

function Meters({ machine }: { machine: SystemMachineJson }) {
  const f = machine.figures
  if (!f) return null
  const inUse = f.totalBytes - f.availableBytes
  const memoryShare = f.totalBytes > 0 ? inUse / f.totalBytes : 0
  const commitShare = f.commitLimitBytes > 0 ? f.commitBytes / f.commitLimitBytes : 0
  const pressureTone: Tone | undefined =
    f.pressure === 'critical' ? 'danger' : f.pressure === 'warn' ? 'warn' : levelTone(memoryShare)
  const stats: Stat[] = [
    {
      key: 'memory',
      label: `Memory${f.pressure === 'normal' ? '' : ` · ${f.pressure}`}`,
      value: formatBytes(inUse),
      of: `/ ${formatBytes(f.totalBytes)}`,
      ring: { value: memoryShare, tone: pressureTone },
    },
    {
      key: 'cpu',
      label: 'CPU',
      value: `${Math.round(f.cpuPercent)} %`,
      ring: { value: f.cpuPercent / 100, tone: levelTone(f.cpuPercent / 100) },
    },
    {
      key: 'commit',
      label: 'Commit',
      value: formatBytes(f.commitBytes),
      of: `/ ${formatBytes(f.commitLimitBytes)}`,
      ring: { value: commitShare, tone: levelTone(commitShare) },
    },
    { key: 'running', label: 'Runs running', value: f.running },
    { key: 'executor', label: 'Executor', value: formatBytes(f.executorPrivateBytes), of: 'private' },
  ]
  return <StatStrip stats={stats} label={`${machine.name} meters`} />
}

function MemoryCard({ machine }: { machine: SystemMachineJson }) {
  const rows = memoryRows(machine)
  const total = machine.figures?.totalBytes ?? 0
  return (
    <Card className="sys-card sys-card--wide">
      <h3>Memory by category</h3>
      {rows === null ? (
        <p className="sys-muted">
          {machine.figures === null
            ? 'No report yet.'
            : 'This executor does not report memory by category; upgrade it to see the breakdown.'}
        </p>
      ) : (
        <>
          <ProgressBar
            label="Memory by category"
            segments={rows.map((r) => ({
              key: r.key,
              value: r.bytes,
              tone: r.tone,
              title: `${r.label} · ${formatBytes(r.bytes)}`,
            }))}
          />
          <Table dense>
            <thead>
              <tr>
                <th>Category</th>
                <th className="dr-num">Processes</th>
                <th className="dr-num">Memory</th>
                <th className="dr-num">Share</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td>
                    <span className="sys-legend">
                      <Dot tone={r.tone} />
                      {r.key === FREE ? <span className="sys-muted">{r.label}</span> : r.label}
                    </span>
                  </td>
                  <td className="dr-num">{r.processes ?? ''}</td>
                  <td className="dr-num">{formatBytes(r.bytes)}</td>
                  <td className="dr-num">{total > 0 ? percent(r.bytes / total) : ''}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </>
      )}
    </Card>
  )
}

function ConsumersCard({ machine }: { machine: SystemMachineJson }) {
  const top = machine.memory?.top ?? []
  return (
    <Card className="sys-card">
      <h3>Top consumers</h3>
      {top.length === 0 ? (
        <p className="sys-muted">No reading.</p>
      ) : (
        <Table dense>
          <thead>
            <tr>
              <th>Program</th>
              <th>Category</th>
              <th className="dr-num">Processes</th>
              <th className="dr-num">Memory</th>
            </tr>
          </thead>
          <tbody>
            {top.map((c) => (
              <tr key={`${c.category}/${c.name}`}>
                <td>
                  <Mono>{c.name}</Mono>
                </td>
                <td>
                  <Badge tone={categoryTone(c.category)}>{categoryLabel(c.category)}</Badge>
                </td>
                <td className="dr-num">{c.processes}</td>
                <td className="dr-num">{formatBytes(c.bytes)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  )
}

function AdmissionCard({ machine }: { machine: SystemMachineJson }) {
  const a = machine.admission
  const stats: Stat[] = [
    { key: 'free', label: 'Free', value: formatBytes(a.freeBytes) },
    { key: 'reserve', label: 'Kept free', value: formatBytes(a.reserveBytes) },
    { key: 'reserved', label: 'Reserved by runs', value: formatBytes(a.reservedBytes) },
    { key: 'room', label: 'Room for new runs', value: formatBytes(a.roomBytes) },
  ]
  return (
    <Card className="sys-card">
      <h3>Admission</h3>
      <StatStrip stats={stats} label={`${machine.name} admission`} />
      {a.waiting.length === 0 ? (
        <p className="sys-muted">No run waits at the start gate.</p>
      ) : (
        <Table dense>
          <thead>
            <tr>
              <th>Run</th>
              <th>State</th>
              <th className="dr-num">Need</th>
              <th>Since</th>
            </tr>
          </thead>
          <tbody>
            {a.waiting.map((w) => (
              <tr key={w.runId}>
                <td>
                  <a href={`#/runs/${encodeURIComponent(w.runId)}`}>
                    <Mono>{w.jobType}</Mono>
                  </a>{' '}
                  <span className="sys-muted">{w.projectKey}</span>
                </td>
                <td>
                  {w.state === 'admitted' ? (
                    <Badge tone="info">starting</Badge>
                  ) : (
                    <Badge
                      tone={w.delay?.reason === 'memory_critical' ? 'danger' : 'warn'}
                      notes={[w.delay ? `#${w.delay.position} in line` : null]}
                    >
                      {w.delay ? (DELAY_REASON[w.delay.reason] ?? w.delay.reason) : 'offered'}
                    </Badge>
                  )}
                </td>
                <td className="dr-num">{formatBytes(w.needBytes)}</td>
                <td>
                  <Time at={w.delay?.at ?? w.offeredAt} />
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  )
}
