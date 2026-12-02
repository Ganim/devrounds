import type { ProjectSummaryJson } from '../../data/contract.ts'

// Pure helpers of the project switcher and the header's live status (cx-env `v2ProjectsHtml`, `v2Header`).

const first = (name: string) => name.trim().charAt(0).toUpperCase()

/**
 * The avatar letters of `project`: its initial, or its first two letters when another project shares the initial
 * (cx-env: Clickmax and Collage would both read "C").
 */
export function avatarOf(project: ProjectSummaryJson, all: ProjectSummaryJson[]): string {
  const name = project.name.trim() || project.key
  const clash = all.some((o) => o.key !== project.key && first(o.name || o.key) === first(name))
  return (clash ? name.slice(0, 2).replace(/^./, (c) => c.toUpperCase()) : first(name)) || '?'
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** "3 sessions online · 1 waiting for you · 2 runs running", only the parts that are not zero. */
export function activityOf(project: ProjectSummaryJson): string {
  return [
    project.online > 0 ? plural(project.online, 'session online', 'sessions online') : '',
    project.waiting > 0 ? `${project.waiting} waiting for you` : '',
    project.running > 0 ? plural(project.running, 'run running', 'runs running') : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

// cx-env turns one wallpaper gradient to a different angle per position, so neighbours in the stack read apart; the
// angles are the `prj-avatar--N` classes of ProjectSwitcher.css.
const LOOKS = 5
export const avatarLook = (index: number): string => `prj-avatar--${index % LOOKS}`
