import type { TObject } from '@sinclair/typebox'
import type { ArtifactVisibility } from '../../db/schema.ts'
import type { ProviderManifest } from '../manifest.ts'

// The storage engine's contract (P4-T07, P4 design §2.E 27): where the bytes of an artifact live. The engine
// (artifacts.ts) owns the rows, the rules (which kinds may be unlisted, how long each lives) and the object keys; a
// provider only puts, reads and deletes the objects under the key it is given.
//
// A provider declares the visibilities it serves as capabilities: `private` (bytes the control plane serves to the
// tenant's members) and `unlisted` (bytes the control plane serves to anyone holding the exact URL `<publicUrl>/a/<key>`,
// never a bucket's own public address, so the bucket stays private and the URL stays under the server's expiry). Both
// need `get`. The engine picks, per visibility, the first provider in the registry's order that is enabled and ready. Settings live in
// the providers table (`devrounds provider set storage/<id> --config ...`), secrets are granted to the provider's id
// (`devrounds secret grant <name> --provider <id>`). Adding one is a module under providers/<id>/ listed in
// engines/registry.ts; nothing here names a vendor.

export const STORAGE_ENGINE = 'storage'
export const STORAGE_CONTRACT = 1
export const VISIBILITIES: readonly ArtifactVisibility[] = ['private', 'unlisted']

/** One request with a raw body, bounded like a hub call's (artifacts.ts storageRequest). */
export type BytesRequest = {
  method: 'GET' | 'PUT' | 'DELETE' | 'HEAD'
  url: string
  headers?: Record<string, string>
  body?: Buffer
  // Largest answer body kept; the default only fits an error message, so a GET of an object names its own cap.
  maxAnswerBytes?: number
}

// `body` is the answer's bytes, capped; a status >= 400 comes back as an answer for the provider to turn into DR506.
export type BytesAnswer = { status: number; body: Buffer }

/** What a storage provider reaches the world through. */
export type StorageIo = {
  // The provider's settings for the tenant (`config` checked against its configSchema, defaults filled).
  config: Record<string, unknown>
  // The control plane's own directory for a provider that keeps objects on this machine (server config
  // `artifactsRoot`, ~/.devrounds/artifacts by default). A tenant never sets it: a path is not a tenant's to choose.
  dataDir: string
  // The value of vault secret `name` (one of the manifest's), granted to this provider; DR201 or DR403 otherwise.
  secret(name: string): Promise<string>
  request(request: BytesRequest): Promise<BytesAnswer>
  // DR506 naming the provider and the operation.
  failure(reason: string): never
}

export type StorageProvider = {
  manifest: ProviderManifest
  configSchema: TObject
  defaults: Record<string, unknown>
  // What the tenant's settings still lack (DR315), e.g. a bucket name.
  notReady?(config: Record<string, unknown>): string | null
  put(key: string, bytes: Buffer, contentType: string, io: StorageIo): Promise<void>
  // Present exactly when the manifest lists capability `private` or `unlisted` (the registry checks). DR201 kind
  // `artifact` when the object is gone.
  get?(key: string, io: StorageIo): Promise<Buffer>
  // Deleting an object that is already gone is not an error: the sweep retries until the row goes.
  delete(key: string, io: StorageIo): Promise<void>
}
