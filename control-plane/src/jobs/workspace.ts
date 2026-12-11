import { type Static, Type } from '@sinclair/typebox'
import { fail } from '../errors/error.ts'

/**
 * A job's workspace (P6-T13): the repository (owner/name at the project's repository provider) and the ref (a
 * branch, a tag or a 40-hex commit) the machine checks out for the run, in place of a cwd that must already exist on
 * it. The machine keeps one mirror of the repository and makes a throwaway checkout per run (workspaces/checkout.ts).
 * The ref pattern refuses what a fetch refspec would read as something else: a leading `-` (an option), `:` (a
 * destination), `+` (forced), whitespace and `..`.
 */
export const JobWorkspace = Type.Object(
  {
    repo: Type.String({ pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$', maxLength: 200 }),
    ref: Type.String({ pattern: '^(?!-)(?!.*\\.\\.)[A-Za-z0-9_./-]+$', minLength: 1, maxLength: 200 }),
  },
  { additionalProperties: false },
)

export type JobWorkspace = Static<typeof JobWorkspace>

/**
 * The cwd a job is stored with: its own, or '' for a workspace job, whose directory only exists once its run starts.
 * Exactly one of the two is given (DR101 at `path`).
 */
export function jobCwd(cwd: string | undefined, workspace: JobWorkspace | undefined, path: string): string {
  if (workspace !== undefined) {
    if (cwd !== undefined && cwd !== '') fail('DR101', { path, reason: 'cwd and workspace exclude each other' })
    return ''
  }
  if (cwd === undefined || cwd === '') return fail('DR101', { path: `${path}/cwd`, reason: 'is required' })
  return cwd
}
