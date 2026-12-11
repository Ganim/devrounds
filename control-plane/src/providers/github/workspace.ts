import type { HubIo, WorkspaceCheckout } from '../../engines/hub/contract.ts'
import { apiBase, DEFAULT_API_URL, installationToken } from './app.ts'
import { TOKEN_SECRET } from './rest.ts'

// A workspace checkout from GitHub (P6-T13): git commands the executor runs against its mirror of the repository.
//
// The credential is an installation token minted for this one repository with contents read only (or, without the
// App, the tenant's `github-token`), sent as an HTTP Authorization header through git's environment config
// (GIT_CONFIG_COUNT/KEY/VALUE): never in argv, never in the remote URL, never written to the mirror's config. Only
// GIT_CONFIG_VALUE_0 holds it, and it travels as a secret (secretEnv), so the executor keeps it out of the run's own
// environment and redacts it from the run's output. `credential.helper` is emptied so a helper the machine has set
// up is neither asked nor told about the token.

export const CHECKOUT_PERMISSIONS: Readonly<Record<string, 'read'>> = Object.freeze({
  contents: 'read',
  metadata: 'read',
})

// The web host git talks to: github.com for the public API, the API's own host for GitHub Enterprise (`/api/v3`).
export function gitHost(io: HubIo): string {
  const base = apiBase(io)
  if (base === DEFAULT_API_URL) return 'https://github.com'
  return base.replace(/\/api\/v3$/, '')
}

export async function githubCheckout(io: HubIo, repo: string, ref: string, run: string): Promise<WorkspaceCheckout> {
  const token =
    io.config.app_id === undefined
      ? await io.secret(TOKEN_SECRET)
      : await installationToken(io, repo, Date.now(), CHECKOUT_PERMISSIONS)
  const host = gitHost(io)
  const url = `${host}/${repo}.git`
  // The run's own ref in the mirror, so concurrent runs of one mirror never share FETCH_HEAD. A branch or tag name is
  // resolved by the server, a 40-hex commit fetched by id (jobs/workspace.ts keeps the ref a plain refspec source).
  const local = `refs/devrounds/runs/${run}`
  const git = (...args: string[]) => ({ program: 'git', args })
  return {
    init: [git('init', '--bare', '--quiet', '{mirror}')],
    fetch: [git('-C', '{mirror}', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url, `+${ref}:${local}`)],
    checkout: [git('-C', '{mirror}', 'worktree', 'add', '--quiet', '--detach', '{checkout}', local)],
    remove: [
      git('-C', '{mirror}', 'worktree', 'remove', '--force', '{checkout}'),
      git('-C', '{mirror}', 'update-ref', '-d', local),
      git('-C', '{mirror}', 'worktree', 'prune'),
    ],
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `http.${host}/.extraheader`,
      GIT_CONFIG_KEY_1: 'credential.helper',
      GIT_CONFIG_VALUE_1: '',
    },
    secretEnv: [
      {
        name: 'GIT_CONFIG_VALUE_0',
        value: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
      },
    ],
  }
}
