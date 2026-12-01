import { type Static, Type } from '@sinclair/typebox'
import type { ArtifactKind, ArtifactVisibility } from '../../db/schema.ts'

// The hub tool a run uploads an artifact with (P4 design §2.E 27: "upload is by the run through the hub, never with
// storage keys on the machine"). It belongs to the machine family `artifact` (engines/hub/contract.ts
// MACHINE_FAMILIES): the hub process reads the file on the machine and sends its bytes to POST /api/artifacts with its
// own token and the run's, and the control plane applies the job type's policy, the visibility rules and the storage
// provider (artifacts.ts). The control plane lists it in tools/list (engines/hub/calls.ts) for runs whose job type
// names the family, so the listing and the policy are one decision.

export const ARTIFACT_KINDS: readonly ArtifactKind[] = [
  'screenshot',
  'video',
  'trace',
  'har',
  'diff',
  'baseline',
  'file',
]
export const ARTIFACT_VISIBILITIES: readonly ArtifactVisibility[] = ['private', 'unlisted']
// A video or a trace of a long session is tens of megabytes; past this it belongs in the project's own storage.
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024

const fields = {
  path: Type.String({
    minLength: 1,
    maxLength: 1000,
    description: "Absolute path of the file, inside this run's working directory.",
  }),
  kind: Type.Union(
    ARTIFACT_KINDS.map((kind) => Type.Literal(kind)),
    { description: 'What the file is; a screenshot must be a PNG, JPEG, WebP or GIF image.' },
  ),
  name: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 120,
      description: 'Name shown in the gallery and in an unlisted URL; the file name by default.',
    }),
  ),
}

// What the hub accepts; the control plane decides whether this run may ask for `unlisted`.
export const ArtifactPutInput = Type.Object(
  {
    ...fields,
    visibility: Type.Optional(
      Type.Union(
        ARTIFACT_VISIBILITIES.map((v) => Type.Literal(v)),
        {
          description:
            'private (default): only members of the tenant see it. unlisted: public to anyone with the URL for 15 ' +
            'days, for images in a pull request body; PNG, JPEG, WebP or GIF screenshots and image diffs only.',
        },
      ),
    ),
  },
  { additionalProperties: false },
)

// What a run that may not publish is shown: no visibility to choose.
const PrivateInput = Type.Object(fields, { additionalProperties: false })

export type ArtifactPutArgs = Static<typeof ArtifactPutInput>

const DESCRIPTION =
  'Uploads a file of this run (screenshot, video, trace, HAR, diff, baseline, other) to the artifact gallery of its ' +
  'task. Returns its id and, when unlisted, its public URL. HAR files and traces are always private.'

// One tool, two risks. A private artifact stays inside the tenant (write-internal). An unlisted one is public at its
// URL, so that call is publish-external: the job type must name artifact_put in hub.allow_publish, which only a human
// sets (policy/hub.ts toolRefusal), and tools/list offers `unlisted` only then (engines/hub/calls.ts).
export const ARTIFACT_TOOL = {
  name: 'artifact_put',
  risk: 'write-internal',
  description: DESCRIPTION,
  input: PrivateInput,
} as const

export const ARTIFACT_PUBLISH_TOOL = {
  name: 'artifact_put',
  risk: 'publish-external',
  description: DESCRIPTION,
  input: ArtifactPutInput,
} as const
