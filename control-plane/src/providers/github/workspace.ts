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
// The mirror is the executor's, shared by the runs of one machine, project and repository; no run uses it as a
// repository and no command holding the token reads it:
// - stage: a bare `clone --shared` of the mirror in the run's staging directory, made just now by the executor;
// - fetch: the only command with the token, into that staging directory;
// - store: the mirror fetches the new objects from the staging directory, with no token in its environment;
// - checkout: a copy of the mirror (`--no-local --no-hardlinks`, objects re-indexed and fsck-checked on the way), so
//   the run's .git shares no object store with the mirror or with another run, and a container mounts only it.
// Every command names its repository (`--git-dir`, never a discovered .git), stops discovery at the workspaces
// directory, and gets through the environment config (which outranks a repository's own) hooks on a path that holds
// none, no fsmonitor, no credential helper or askpass, no system config, and only https and local paths as
// transports. Before each command series on the mirror the executor deletes every top-level entry outside `keep`,
// writes `config` afresh and deletes alternates (WorkspaceCheckout.keep/write/scrub). A native run shares the
// executor's OS user and can still race that reset; it has that user's access anyway (executor workspace.rs).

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
    GIT_CEILING_DIRECTORIES: '{workspaces}',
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
  // The run's own ref, so concurrent runs of one mirror never share a ref; remove drops it from the mirror. A branch or
  // tag name is resolved by the server, a 40-hex commit fetched by id (jobs/workspace.ts keeps the ref a plain source).
  const local = `refs/devrounds/runs/${run}`
  const git = (...args: string[]) => ({ program: 'git', args })
  const checkoutGit = ['--git-dir={checkout}/.git', '--work-tree={checkout}']
  return {
    // The ref format and object format are pinned: the executor writes `config` afresh before every use.
    init: [
      git(
        '-c',
        'init.defaultObjectFormat=sha1',
        '-c',
        'init.defaultRefFormat=files',
        'init',
        '--bare',
        '--quiet',
        '--template=',
        '{mirror}',
      ),
    ],
    stage: [git('clone', '--bare', '--shared', '--quiet', '--no-tags', '{mirror}', '{stage}')],
    fetch: [
      git('--git-dir={stage}', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url, `+${ref}:${local}`),
    ],
    store: [
      git(
        '--git-dir={mirror}',
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-write-fetch-head',
        '{stage}',
        `+${local}:${local}`,
      ),
    ],
    checkout: [
      git('clone', '--quiet', '--no-local', '--no-hardlinks', '--no-checkout', '--no-tags', '{mirror}', '{checkout}'),
      git(
        ...checkoutGit,
        '-c',
        'transfer.fsckObjects=true',
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-write-fetch-head',
        'origin',
        `+${local}:${local}`,
      ),
      git(...checkoutGit, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', local),
    ],
    remove: [git('--git-dir={mirror}', 'update-ref', '-d', local)],
    keep: ['objects', 'refs', 'packed-refs', 'HEAD'],
    write: { config: '[core]\n\trepositoryformatversion = 0\n\tbare = true\n' },
    scrub: ['objects/info/alternates', 'objects/info/http-alternates'],
    env: gitConfig(host),
    secretEnv: [
      {
        name: 'GIT_CONFIG_VALUE_0',
        value: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
      },
    ],
  }
}
