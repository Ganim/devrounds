import type { HubIo, WorkspaceCheckout } from '../../engines/hub/contract.ts'
import { fail } from '../../errors/error.ts'
import { apiBase, DEFAULT_API_URL, installationToken } from './app.ts'

// A workspace checkout from GitHub (P6-T13): git commands the executor runs against its mirror of the repository.
//
// The credential is an installation token minted for this one repository with contents read only, sent as an HTTP
// Authorization header through git's environment config (GIT_CONFIG_COUNT/KEY/VALUE): never in argv, never in the
// remote URL, never written to the mirror's config. Only GIT_CONFIG_VALUE_0 holds it, and it travels as a secret
// (secretEnv), so the executor hands it to the fetch alone, keeps it out of the run's environment and redacts it from
// the run's output. Without the App there is no workspace: the tenant's `github-token` reaches every repository it
// can, and it never leaves the control plane.
//
// The run is not trusted with the mirror. It gets its own clone (`clone --shared`: a fresh .git in the checkout whose
// objects come from the mirror's), so its git commands write there, never in the mirror; the fetch with the token is
// the only command that runs in the mirror besides `update-ref -d`. Every command also gets, through the same
// environment config (which outranks a repository's own), hooks pointed at a path that holds none, no fsmonitor, no
// credential helper or askpass, no system config, and only https and local paths as transports. A run on the machine
// can still write into the mirror's directory, so the executor restores `config` to its state right after init and
// deletes `hooks` and `info` before every command that uses the mirror (WorkspaceCheckout.pristine/scrub).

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

// Key 0 is the credential (secretEnv GIT_CONFIG_VALUE_0); the rest hold for every command.
function gitConfig(host: string): Record<string, string> {
  const pairs: [string, string][] = [
    ['credential.helper', ''],
    ['core.askPass', ''],
    // A path that holds no hooks on any platform, so no hook a run planted in a repository runs.
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
    ['protocol.allow', 'never'],
    ['protocol.https.allow', 'always'],
    // The run's clone reads the mirror by its path.
    ['protocol.file.allow', 'always'],
  ]
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: String(pairs.length + 1),
    GIT_CONFIG_KEY_0: `http.${host}/.extraheader`,
  }
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index + 1}`] = key
    env[`GIT_CONFIG_VALUE_${index + 1}`] = value
  })
  return env
}

export async function githubCheckout(io: HubIo, repo: string, ref: string, run: string): Promise<WorkspaceCheckout> {
  if (io.config.app_id === undefined) {
    fail('DR315', {
      provider: 'github',
      reason:
        'a workspace needs the GitHub App, whose token reads one repository; the tenant token never goes to a machine',
    })
  }
  const token = await installationToken(io, repo, Date.now(), CHECKOUT_PERMISSIONS)
  const host = gitHost(io)
  const url = `${host}/${repo}.git`
  // The run's own ref in the mirror, so concurrent runs of one mirror never share FETCH_HEAD and gc keeps the
  // objects the run's clone borrows until remove drops it. A branch or tag name is resolved by the server, a 40-hex
  // commit fetched by id (jobs/workspace.ts keeps the ref a plain refspec source).
  const local = `refs/devrounds/runs/${run}`
  const git = (...args: string[]) => ({ program: 'git', args })
  return {
    init: [git('init', '--bare', '--quiet', '{mirror}')],
    fetch: [git('-C', '{mirror}', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url, `+${ref}:${local}`)],
    checkout: [
      git('clone', '--quiet', '--shared', '--no-checkout', '--no-tags', '{mirror}', '{checkout}'),
      git('-C', '{checkout}', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', `+${local}:${local}`),
      git('-C', '{checkout}', '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', local),
    ],
    remove: [git('-C', '{mirror}', 'update-ref', '-d', local)],
    pristine: ['config'],
    scrub: ['hooks', 'info'],
    env: gitConfig(host),
    secretEnv: [
      {
        name: 'GIT_CONFIG_VALUE_0',
        value: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
      },
    ],
  }
}
