import { useState } from 'react'
import type { SystemMachineJson } from '../../data/contract.ts'
import { useSystem } from '../../data/resources.ts'
import { formatBytes } from '../../lib/format.ts'
import type { Tone } from '../../lib/tones.ts'
import {
  Badge,
  Banner,
  Button,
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
import { atLeast, checkLabel, unused, verdictLabel, verdictTone, WORKTREES_SHOWN } from './disk.ts'
import { categoryLabel, categoryTone, FREE, levelTone, memoryRows } from './memory.ts'
import './SystemPage.css'

// The System view (cx-env "Computador": rings, "Para onde foi a RAM", top consumers; and its admission gate). One
// section per machine, from GET /api/system. Memory figures are private working set, what Task Manager shows.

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
          <EmptyState
            art="machine"
            title="Nenhuma máquina conectada"
            text="Conecte o computador onde o código roda: os terminais, os gates e o navegador do projeto usam ele."
          />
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
        {/* The room per machine left the menu (P5 IA spec, decision 9); P5-T57 brings it inside this screen. */}
        <a href="#/machines">Espaço livre por máquina</a>
      </header>
      {figures ? <Meters machine={machine} /> : null}
      <div className="sys-machine__grid">
        <MemoryCard machine={machine} />
        <ConsumersCard machine={machine} />
        <AdmissionCard machine={machine} />
        <ProjectsCard machine={machine} />
        <HealthCard machine={machine} />
        <DiskCard machine={machine} />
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

// The memory of the runs running here, per project (feature run-jobs: each run's job as the kernel counts it).
function ProjectsCard({ machine }: { machine: SystemMachineJson }) {
  const projects = machine.projects
  return (
    <Card className="sys-card">
      <h3>By project</h3>
      {projects.length === 0 ? (
        <p className="sys-muted">{machine.figures === null ? 'No report yet.' : 'No run of a project runs here.'}</p>
      ) : (
        <Table dense>
          <thead>
            <tr>
              <th>Project</th>
              <th className="dr-num">Runs</th>
              <th className="dr-num">Memory</th>
              <th className="dr-num">Peak</th>
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => (
              <tr key={p.projectKey}>
                <td>
                  <Mono>{p.projectKey}</Mono>
                </td>
                <td className="dr-num">{p.runs}</td>
                <td className="dr-num">{formatBytes(p.privateBytes)}</td>
                <td className="dr-num">{formatBytes(p.peakBytes)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  )
}

function HealthCard({ machine }: { machine: SystemMachineJson }) {
  const { verdict, checks } = machine.health
  return (
    <Card className="sys-card">
      <div className="sys-card__head">
        <h3>Health</h3>
        <Badge tone={verdictTone(verdict)} dot>
          {verdictLabel(verdict)}
        </Badge>
      </div>
      <Table dense>
        <tbody>
          {checks.map((c) => (
            <tr key={c.key}>
              <td>
                {checkLabel(c.key)}
                <div className="sys-muted">{c.detail}</div>
              </td>
              <td className="dr-num">
                <Badge tone={verdictTone(c.verdict)}>{verdictLabel(c.verdict)}</Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Card>
  )
}

// Volumes, the watched paths (a VM's disk image) and the worktrees on disk, from the executor's own scan. A worktree
// no run used is listed here only: the Environments page knows worktrees through runs.
function DiskCard({ machine }: { machine: SystemMachineJson }) {
  const [all, setAll] = useState(false)
  const disk = machine.disk
  if (disk === null) {
    return (
      <Card className="sys-card sys-card--wide">
        <h3>Disk</h3>
        <p className="sys-muted">
          {machine.figures === null
            ? 'No report yet.'
            : 'No disk scan yet. The executor scans a minute after it starts; an older executor does not scan, so upgrade it to see volumes, VM disks and worktrees.'}
        </p>
      </Card>
    )
  }
  const idle = unused(disk)
  const worktrees = all ? disk.worktrees : disk.worktrees.slice(0, WORKTREES_SHOWN)
  return (
    <Card className="sys-card sys-card--wide">
      <div className="sys-card__head">
        <h3>Disk</h3>
        <span className="sys-muted">
          scanned <Time at={disk.scanned_at} /> in {(disk.duration_ms / 1000).toFixed(1)} s
          {disk.complete ? '' : ' · cut by its budget, sizes with + are lower bounds'}
        </span>
      </div>
      {disk.volumes.map((v) => {
        const share = v.total_bytes > 0 ? (v.total_bytes - v.free_bytes) / v.total_bytes : 0
        // The bar takes the verdict of the volume's health check, so the two never disagree.
        const check = machine.health.checks.find((c) => c.key === `volume:${v.root}`)
        return (
          <div key={v.root} className="sys-volume">
            <span className="sys-volume__label">
              <Mono>{v.root}</Mono>{' '}
              <span className="sys-muted">
                {formatBytes(v.free_bytes)} free of {formatBytes(v.total_bytes)}
              </span>
            </span>
            <ProgressBar label={`${v.root} in use`} value={share} tone={verdictTone(check?.verdict ?? 'ok')} />
          </div>
        )
      })}
      {disk.paths.length > 0 ? (
        <Table dense>
          <thead>
            <tr>
              <th>Watched</th>
              <th>Path</th>
              <th className="dr-num">Size</th>
            </tr>
          </thead>
          <tbody>
            {disk.paths.map((p) => (
              <tr key={p.path}>
                <td>
                  <Badge tone={categoryTone(p.name)}>{categoryLabel(p.name)}</Badge>
                </td>
                <td>
                  <Mono>{p.path}</Mono>
                </td>
                <td className="dr-num">{atLeast(formatBytes(p.bytes), p.complete)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      ) : null}
      <div className="sys-card__head">
        <h3>Worktrees on disk</h3>
        <span className="sys-muted">
          {disk.worktrees.length} found
          {idle.count > 0 ? ` · ${idle.count} no run used, ${formatBytes(idle.bytes)}` : ''}
        </span>
      </div>
      {disk.worktrees.length === 0 ? (
        <p className="sys-muted">
          None found. The executor lists the git worktrees of the repositories its runs used, and the folders under the
          roots of <Mono>disk-watch.json</Mono> in its home.
        </p>
      ) : (
        <>
          <Table dense>
            <thead>
              <tr>
                <th>Worktree</th>
                <th>Branch</th>
                <th>Used by</th>
                <th className="dr-num">Size</th>
              </tr>
            </thead>
            <tbody>
              {worktrees.map((w) => (
                <tr key={w.path}>
                  <td>
                    <Mono>{w.path}</Mono>
                  </td>
                  <td>{w.branch ? <Mono muted>{w.branch}</Mono> : <span className="sys-muted">not git</span>}</td>
                  <td>
                    {w.runs === 0 ? (
                      <Badge tone="warn">no run</Badge>
                    ) : (
                      <span className="sys-muted">
                        {w.runs} {w.runs === 1 ? 'run' : 'runs'} · <Time at={w.lastRunAt} />
                      </span>
                    )}
                  </td>
                  <td className="dr-num">{atLeast(formatBytes(w.bytes), w.complete)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          {disk.worktrees.length > WORKTREES_SHOWN ? (
            <div>
              <Button size="sm" variant="ghost" onClick={() => setAll(!all)}>
                {all ? 'Show the largest' : `Show all ${disk.worktrees.length}`}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Card>
  )
}
