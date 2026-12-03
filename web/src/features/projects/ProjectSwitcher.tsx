import { type ReactNode, useState } from 'react'
import type { ProjectSummaryJson } from '../../data/contract.ts'
import { useDevicePref } from '../../data/prefs.ts'
import { useProjects } from '../../data/resources.ts'
import { cx } from '../../ui/cx.ts'
import { Icon, Mono, Popover } from '../../ui/index.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { LaunchSettings } from './LaunchSettings.tsx'
import { activityOf, avatarLook, avatarOf } from './projects.ts'
import './ProjectSwitcher.css'

// The project picker the V2 header's `.proj` opens (cx-env `v2Header`, `openProjects`; the avatar group is app/V2Shell.tsx).
// Switching changes only the device pref the API paths are built from (data/prefs.ts): the session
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

/**
 * The project name over the page title; a click lists the tenant's projects to switch to. `trigger` draws a caller's
 * own button instead (the V2 header's `.proj`), wired to `toggle`.
 */
export function ProjectSwitcher({
  name,
  onSwitch,
  trigger,
}: {
  name: string
  onSwitch: Switch
  trigger?: (open: boolean, toggle: () => void) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const current = useDevicePref('project')
  const { data } = useProjects()
  const projects = data?.projects ?? []
  const waiting = projects.filter((p) => p.key !== current).some((p) => p.waiting > 0)
  return (
    <>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        label="Projects"
        className="prj-popover"
        anchor={
          trigger ? (
            trigger(open, () => setOpen(!open))
          ) : (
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
              {waiting ? (
                <span className="prj-trigger__wait" title="A session waits for you in another project" />
              ) : null}
            </button>
          )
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
        {/* What "Novo terminal" opens in the active project: set here, never asked before a launch. */}
        <button
          type="button"
          className="prj-row"
          onClick={() => {
            setOpen(false)
            setAdvanced(true)
          }}
        >
          <V2Icon name="dots" />
          <span className="prj-row__text">
            <span className="prj-row__name">Configuração avançada</span>
            <span className="prj-row__meta">O que «Novo terminal» abre neste projeto</span>
          </span>
        </button>
      </Popover>
      <LaunchSettings open={advanced} onClose={() => setAdvanced(false)} />
    </>
  )
}
