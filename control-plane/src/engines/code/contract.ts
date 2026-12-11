import { type Static, Type } from '@sinclair/typebox'
import { CODE_LIMITS } from '../../flows/code-node.ts'

// The hub tool `code_run` (P7-T07): its name, arguments and limits, which tools/list shows (engines/hub/calls.ts).
// engines/code/tool.ts runs it.

export const CODE_RUN_LIMITS = {
  timeoutMax: 120,
  logTailBytes: 4096,
  // The longest the call waits for the child (its timeout plus two minutes to be placed): the hub gives up on a call
  // at 330 s (hub/server.ts DEFAULT_TIMEOUT_MS), so the answer always comes back before that.
  waitMax: 300,
} as const

export const CodeRunInput = Type.Object(
  {
    language: Type.Union([Type.Literal('ts'), Type.Literal('js')], {
      description: 'ts runs through Node type stripping (no build step); js is an ES module.',
    }),
    source: Type.String({
      minLength: 1,
      maxLength: CODE_LIMITS.sourceBytes,
      description:
        'An ES module whose `export default async function (input)` returns JSON. Imports: node: builtins only.',
    }),
    input: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), { description: 'The object the default export receives.' }),
    ),
    timeout_s: Type.Optional(
      Type.Integer({ minimum: 1, maximum: CODE_RUN_LIMITS.timeoutMax, description: 'Seconds; 60 by default.' }),
    ),
  },
  { additionalProperties: false },
)
export type CodeRunArgs = Static<typeof CodeRunInput>

export const CODE_RUN_TOOL = {
  name: 'code_run',
  risk: 'write-internal',
  description:
    'Runs a snippet in a container with no network and no secrets, as a child run of this run. Returns its state, ' +
    'the value its default export returned (result) and the last 4 KiB of its log. A run still queued when the ' +
    'wait ends comes back with its state; it goes on and ends at its timeout.',
  input: CodeRunInput,
} as const
