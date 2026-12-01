import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Type } from '@sinclair/typebox'
import { STORAGE_CONTRACT, STORAGE_ENGINE, type StorageProvider } from '../../engines/storage/contract.ts'
import { fail } from '../../errors/error.ts'
import { restrictDirToOwner } from '../../owner-only.ts'

// Private artifacts on the control plane's own disk (P4 design §2.E 27): one file per object under the server's
// artifactsRoot (~/.devrounds/artifacts), whose access list grants only the account that runs `serve`, inherited by
// every file below it. The control plane serves the bytes to the tenant's members (api/artifact-routes.ts); nothing
// here is reachable from outside. No settings and no secrets.

// The engine's keys are `<tenant id>/<32 hex>`; anything else (a `..`, a drive letter) is refused before a path is
// built, so a key can never leave the root.
const KEY = /^[0-9a-f-]{36}\/[0-9a-f]{32}$/

// One access-list setup per root per process: icacls is a process start, and the entry is inherited afterwards.
const prepared = new Map<string, Promise<void>>()

function prepare(root: string): Promise<void> {
  let done = prepared.get(root)
  if (!done) {
    done = (async () => {
      await mkdir(root, { recursive: true, mode: 0o700 })
      await restrictDirToOwner(root)
    })()
    // A failed setup is tried again by the next put, not cached.
    done.catch(() => prepared.delete(root))
    prepared.set(root, done)
  }
  return done
}

function pathOf(root: string, key: string): string {
  if (!KEY.test(key)) fail('DR501', { reason: `storage key ${key} is not an engine key` })
  const [tenant, object] = key.split('/')
  return join(root, tenant, object)
}

export const localFsStorage: StorageProvider = {
  manifest: {
    id: 'local-fs',
    engine: STORAGE_ENGINE,
    version: '1.0.0',
    contract: STORAGE_CONTRACT,
    capabilities: ['private'],
    secrets: [],
    tools: [],
  },
  configSchema: Type.Object({}, { additionalProperties: false }),
  defaults: {},
  put: async (key, bytes, _contentType, io) => {
    // A store that cannot be made owner-only takes nothing; DR506 names the step instead of a bare failure.
    await prepare(io.dataDir).catch((err: Error) =>
      io.failure(`cannot restrict ${io.dataDir} to its owner: ${err.message}`),
    )
    const path = pathOf(io.dataDir, key)
    await mkdir(dirname(path), { recursive: true })
    // Written beside and renamed, so a reader never sees half a file.
    const temp = `${path}.part`
    await writeFile(temp, bytes, { flag: 'wx' })
    await rename(temp, path)
  },
  get: async (key, io) => {
    try {
      return await readFile(pathOf(io.dataDir, key))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') fail('DR201', { kind: 'artifact', key })
      throw err
    }
  },
  delete: async (key, io) => {
    // The tenant's directory stays: another artifact of it may be written there at any moment.
    await rm(pathOf(io.dataDir, key), { force: true })
  },
}
