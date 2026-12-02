import type { SystemMachineJson } from '../../data/contract.ts'
import { useSystem } from '../../data/resources.ts'
import { formatBytes } from '../../lib/format.ts'
import { Ring } from '../../ui/index.ts'
import { levelTone } from './memory.ts'
import './HeaderMeters.css'

// The header's machine meters (cx-env `machineMeters`): CPU and RAM of each connected machine, live with each report
// (the `machine` topic), and Docker when the executor reports containers memory. A link to the System page, where the
// same figures are explained. A machine without a session shows nothing: its last report is not "now".

// More than this many connected machines would crowd the title row; the System page lists them all.
const MAX_MACHINES = 2

type Meter = { key: string; label: string; share: number; tip: string }

function metersOf(machine: SystemMachineJson): Meter[] {
  const f = machine.figures
  if (!f || f.totalBytes <= 0) return []
  const used = f.totalBytes - f.availableBytes
  const meters: Meter[] = [
    {
      key: 'cpu',
      label: 'CPU',
      share: f.cpuPercent / 100,
      tip: `${machine.name} · CPU ${Math.round(f.cpuPercent)} %`,
    },
    {
      key: 'ram',
      label: 'RAM',
      share: used / f.totalBytes,
      tip: `${machine.name} · memory ${formatBytes(used)} of ${formatBytes(f.totalBytes)}`,
    },
  ]
  // The executor's "containers" category: Docker Desktop's VM, WSL and the docker processes.
  const containers = machine.memory?.categories.find((c) => c.category === 'containers')
  if (containers && containers.bytes > 0) {
    meters.push({
      key: 'docker',
      label: 'Docker',
      share: containers.bytes / f.totalBytes,
      tip: `${machine.name} · Docker and VMs ${formatBytes(containers.bytes)} of ${formatBytes(f.totalBytes)}`,
    })
  }
  return meters
}

export function HeaderMeters() {
  const system = useSystem()
  const machines = (system.data?.machines ?? []).filter((m) => m.connected && m.figures).slice(0, MAX_MACHINES)
  if (machines.length === 0) return null
  return (
    <a className="hdr-meters" href="#/system" title="Machine resources (opens System)">
      {machines.map((machine) => (
        <span key={machine.id} className="hdr-meters__machine">
          {metersOf(machine).map((m) => (
            <span key={m.key} className="hdr-meter" title={m.tip}>
              <Ring value={m.share} tone={levelTone(m.share)} label={m.tip}>
                {Math.round(Math.min(1, Math.max(0, m.share)) * 100)}
              </Ring>
              <span className="hdr-meter__label">{m.label}</span>
            </span>
          ))}
        </span>
      ))}
    </a>
  )
}
