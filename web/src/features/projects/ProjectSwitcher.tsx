import { useState } from 'react'
import type { ProjectSummaryJson } from '../../data/contract.ts'
import { useLiveConnected } from '../../data/live.ts'
import { useDevicePref } from '../../data/prefs.ts'
import { useProjects } from '../../data/resources.ts'
import { cx } from '../../ui/cx.ts'
import { Dot, Icon, Mono, Popover } from '../../ui/index.ts'
import { activityOf, avatarLook, avatarOf } from './projects.ts'
import './ProjectSwitcher.css'

// The header's project switcher and live status, and the rail's avatar stack (cx-env `v2Header`, `v2ProjectsHtml`,
// `openProjects`). Switching changes only the device pref the API paths are built from (data/prefs.ts): the session
// cookie is per member, not per project, so no new sign-in. Projects are created outside the view
// (`devrounds-admin project add`, `devrounds plan import`), so there are no create or rename dialogs here.

type Switch = (project: ProjectSummaryJson) => void

function Avatar({ project, all, index }: { project: ProjectSummaryJson; all: ProjectSummaryJson[]; index: number }) {
  return (
    <span className={cx('prj-avatar', avatarLook(index))} aria-hidden="true">
      {avatarOf(project, all)}
    </span>
  )
}

/** The online count on an avatar; it turns blue and glows while a session waits for a person (cx-env `.cnt.wait`). */
function Count({ project }: { project: ProjectSummaryJson }) {
  if (project.online === 0) return null
  return <span className={cx('prj-count', project.waiting > 0 && 'is-waiting')}>{project.online}</span>
}

/** The project name over the page title; a click lists the tenant's projects to switch to. */
export function ProjectSwitcher({ name, onSwitch }: { name: string; onSwitch: Switch }) {
  const [open, setOpen] = useState(false)
  const current = useDevicePref('project')
  const { data } = useProjects()
  const projects = data?.projects ?? []
  const waiting = projects.filter((p) => p.key !== current).some((p) => p.waiting > 0)
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      label="Projects"
      className="prj-popover"
      anchor={
        <button
          type="button"
          className="prj-trigger"
          aria-haspopup="dialog"
          aria-expanded={open}
          title="Switch project"
          onClick={() => setOpen(!open)}
        >
          {name}
          <Icon name="chevrons-up-down" />
          {/* Another project has a session waiting: the switcher says so before it is opened. */}
          {waiting ? <span className="prj-trigger__wait" title="A session waits for you in another project" /> : null}
        </button>
      }
    >
      <div className="prj-list">
        {projects.map((p, i) => {
          const on = p.key === current
          const activity = activityOf(p)
          return (
            <button
              key={p.key}
              type="button"
              aria-current={on ? 'true' : undefined}
              className={cx('prj-row', on && 'is-on')}
              onClick={() => {
                setOpen(false)
                if (!on) onSwitch(p)
              }}
            >
              <span className="prj-row__avatar">
                <Avatar project={p} all={projects} index={i} />
                <Count project={p} />
              </span>
              <span className="prj-row__text">
                <span className="prj-row__name">
                  {p.name} <Mono>{p.key}</Mono>
                </span>
                <span className="prj-row__meta">{activity || 'Nothing running'}</span>
              </span>
              {on ? <Icon name="check" className="prj-row__check" /> : null}
            </button>
          )
        })}
        {data && projects.length === 0 ? <div className="prj-empty">No projects in this tenant.</div> : null}
      </div>
      <div className="prj-hint">
        New projects: <Mono>devrounds-admin project add</Mono> or <Mono>devrounds plan import</Mono>.
      </div>
    </Popover>
  )
}

/** The rail's avatar group, one per project, the selected one ringed and on top; nothing with a single project. */
export function ProjectStack({ onSwitch }: { onSwitch: Switch }) {
  const current = useDevicePref('project')
  const { data } = useProjects()
  const projects = data?.projects ?? []
  if (projects.length < 2) return null
  return (
    <div className="prj-stack">
      {projects.map((p, i) => {
        const on = p.key === current
        const activity = activityOf(p)
        const tip = `${p.name}${activity ? ` · ${activity}` : ''}${on ? ' · selected' : ''}`
        return (
          <button
            key={p.key}
            type="button"
            className={cx('prj-stack__item', on && 'is-on')}
            aria-current={on ? 'true' : undefined}
            aria-label={tip}
            title={tip}
            onClick={() => {
              if (!on) onSwitch(p)
            }}
          >
            <Avatar project={p} all={projects} index={i} />
            <Count project={p} />
          </button>
        )
      })}
    </div>
  )
}

/**
 * The live dot (cx-env "ao vivo"): green while the event stream is up, with the selected project's online sessions;
 * "Reconnecting" while it is down and the pages poll.
 */
export function LiveStatus() {
  const connected = useLiveConnected()
  const current = useDevicePref('project')
  const { data } = useProjects()
  const project = data?.projects.find((p) => p.key === current)
  const online = project?.online ?? 0
  const activity = project ? activityOf(project) : ''
  const tip = connected
    ? `Live: updates arrive as they happen${activity ? ` · ${activity}` : ''}`
    : 'Reconnecting: pages refresh every 30 s meanwhile'
  return (
    <span className="prj-live" title={tip} role="status">
      <Dot tone={connected ? 'ok' : 'warn'} live={connected} />
      <span className="prj-live__label">
        {connected ? `${online} online` : 'Reconnecting'}
        {connected && project && project.waiting > 0 ? (
          <span className="prj-live__wait"> · {project.waiting} waiting</span>
        ) : null}
      </span>
    </span>
  )
}
