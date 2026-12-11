import { createHash } from 'node:crypto'
import { type Static, type TSchema, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { canonical } from '../conventions/file.ts'
import { fail } from '../errors/error.ts'
import { EnvValues, JobArgs } from '../job-types/file.ts'
import { LINK_KIND } from '../planning/findings.ts'
import { type Issue, parseYamlFile } from '../yaml-file.ts'
import { CODE_LIMITS, type JsonSchema, schemaIssue as jsonSchemaIssue } from './code-node.ts'

// A flow document (P4 design §2.G 32): YAML for `devrounds flow set`, JSON in the API, stored as given in one row per
// version (flows/service.ts). Nodes are joined by `next` edges keyed by the label a node leaves with; `default`
// catches the other labels. A label with no edge parks the run, so an unexpected outcome stops for a person instead of
// ending as if it were planned. Cycles are allowed when each passes through a node with `max_visits`: one visit past it
// parks the run. New node kinds are added as new kinds; a document is versioned, never reshaped.
//
// Templates: `{{input.<name>}}` in a job's cwd, args, env and input values and in a park's reason, filled from the
// run's input; a pull_request node's repo and number may also read `{{data.<name>}}`, a field of the node before it
// (the pull request a ship job reported). The same fields may read the run's task: `{{task.key}}` and
// `{{task.link.<kind>}}`, the ref of its link of that kind (an issue of a tracker; the start refuses a task without
// one, or with two). `{{task.title}}` is free text a member or an outside tracker wrote, so it is read only where free
// text is the point: a park's reason and a job's prompt input, never a cwd, an argv or an env. The start snapshots what
// the document reads of the task into the run's input (taskSnapshot), checked like a webhook's input, so an edit to the
// task mid-run changes nothing later nodes get. Nothing else is evaluated: a flow names what it runs, it does not
// compute it.
//
// `requires_link: <kind>` makes a start refuse (DR322) a task without a link of that kind, so a flow built around an
// issue never runs on a task that has none; without it a flow runs on any task.
//
// The schemas below are also the node catalog the web editor renders (flows/catalog.ts): a schema's `description` is
// its help text and `references` names what a value points at (a node, a job type, a queue, a machine, a flow), so
// the editor's forms come from what the check accepts instead of a table kept beside it.
const NODE_ID = '^[a-z][a-z0-9_-]{0,63}$'
const NodeId = Type.String({ pattern: NODE_ID, references: 'node' })
const Label = Type.String({ pattern: NODE_ID })
const JobTypeKey = Type.String({
  minLength: 1,
  maxLength: 200,
  references: 'job_type',
  description: 'The job type it runs.',
})
const QueueKey = Type.String({
  minLength: 1,
  maxLength: 200,
  references: 'queue',
  description: "The queue its job waits in; the project's default queue when empty.",
})
const Next = Type.Record(Label, NodeId, {
  additionalProperties: false,
  maxProperties: 50,
  description: 'The node each label leads to; default catches the labels with no edge of their own.',
})
const MaxVisits = Type.Integer({
  minimum: 1,
  maximum: 1000,
  description: 'Visits before the run parks here; required on a node of a cycle.',
})
const Cwd = Type.String({ minLength: 1, maxLength: 1000, description: 'The directory its job runs in.' })
// 30 days: longer than any wait a flow needs (pr-round rechecks after 900 s), short enough to notice a typo.
const MAX_WAIT_S = 30 * 24 * 3600

export const JOB_OUTCOMES = ['done', 'failed', 'stopped'] as const

const FieldName = Type.String({ pattern: '^[A-Za-z0-9_]{1,64}$' })

// Runs `job_type` as a job of the flow run's task; the node leaves when the job ends (after the job type's own
// retries) with done (finished), failed or stopped, and data { run, exit_code, failure_class } of the job's last run.
// A run that reported its result (an agent job type with `result: reported`) leaves with the reported label instead,
// unless a person stopped it, and its data also carries `result` (the label) and the reported data's fields
// (flows/engine.ts settleFlowJob). `input` is an agent job type's prompt input (`{{input.<key>}}` of its prompt).
const JobNode = Type.Object(
  {
    kind: Type.Literal('job'),
    job_type: JobTypeKey,
    cwd: Cwd,
    // The limits shared with batches and POST /runs, plus the editor's help text.
    args: Type.Optional({ ...JobArgs, description: "Appended to the job type's command; needs its args_from_job." }),
    env: Type.Optional({ ...EnvValues, description: 'Variables the job sets; each name must be in its job_env.' }),
    input: Type.Optional(
      Type.Record(FieldName, Type.String({ maxLength: 4096 }), {
        additionalProperties: false,
        maxProperties: 50,
        description: "An agent job type's prompt input: what its prompt reads as {{input.<name>}}.",
      }),
    ),
    queue: Type.Optional(QueueKey),
    machine: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        references: 'machine',
        description: 'Pins its job to this machine.',
      }),
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  {
    additionalProperties: false,
    description: 'Runs a job type; leaves with done, failed, stopped or its reported label.',
  },
)

// Leaves with `done` once duration_s passed (the scheduler tick wakes it, so within its poll). With wake_on_fire it
// leaves earlier with `fired` when a trigger fire of the run's flow and source key is due (engines/webhooks/
// triggers.ts): that fire waits for this run to end and then starts the flow again on the newer event, so the edge
// for `fired` usually finishes the run.
const WaitNode = Type.Object(
  {
    kind: Type.Literal('wait'),
    duration_s: Type.Integer({ minimum: 1, maximum: MAX_WAIT_S, description: 'Seconds to wait.' }),
    wake_on_fire: Type.Optional(
      Type.Boolean({ description: "Leave early with fired when a trigger fire of the run's source key is due." }),
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  { additionalProperties: false, description: 'Waits; leaves with done, or fired when a newer event woke it.' },
)

// A JSON Schema of a code node's input or output: the subset flows/code-node.ts checks (findFlowIssue walks it).
const SchemaObject = Type.Unsafe<JsonSchema>(
  Type.Object({}, { additionalProperties: true, description: 'A JSON Schema (type, properties, items, enum, ...).' }),
)

// Runs `source` in a container on a machine that runs jobs, as a job of the engine job type devrounds.code-node
// (flows/code-node.ts): its default export gets `input` (templates rendered) and ctx.secret(name). Leaves like a job
// node, and its data also carries `result`, the value it returned; a value that does not match output_schema fails
// the run with output_invalid. Imports are node: builtins only, checked at save (flows/service.ts).
const CodeNode = Type.Object(
  {
    kind: Type.Literal('code'),
    language: Type.Union([Type.Literal('ts'), Type.Literal('js')], { description: 'ts runs through type stripping.' }),
    source: Type.String({
      minLength: 1,
      maxLength: CODE_LIMITS.sourceBytes,
      description: 'A module whose default export is async (input, ctx) => output.',
    }),
    cwd: Cwd,
    input: Type.Optional(
      Type.Record(FieldName, Type.String({ maxLength: 4096 }), {
        additionalProperties: false,
        maxProperties: 50,
        description: 'What the function gets as input, each value a template.',
      }),
    ),
    input_schema: Type.Optional(SchemaObject),
    output_schema: Type.Optional(SchemaObject),
    timeout_s: Type.Optional(
      Type.Integer({ minimum: 1, maximum: CODE_LIMITS.timeoutMax, description: 'Seconds before it is stopped (60).' }),
    ),
    memory_mb: Type.Optional(
      Type.Integer({ minimum: 64, maximum: CODE_LIMITS.memoryMax, description: 'Memory of its container (256).' }),
    ),
    network: Type.Optional(
      Type.Union([Type.Literal('none'), Type.Literal('egress')], { description: 'none unless it calls out.' }),
    ),
    secrets: Type.Optional(
      Type.Array(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }), {
        maxItems: 20,
        uniqueItems: true,
        description: 'Secrets it reads with ctx.secret(name); each needs a grant to this node.',
      }),
    ),
    queue: Type.Optional(QueueKey),
    machine: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        references: 'machine',
        description: 'Pins its job to this machine.',
      }),
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  {
    additionalProperties: false,
    description: 'Runs a code snippet in a container; leaves with done, failed or stopped.',
  },
)

// Removes one checkout of the run's task (P4 design §2.G 37; checkouts come from a run's reported worktree): the
// oldest not yet removed, of `branch` when given. Runs `job_type` with args [path, branch] in `cwd`, on the machine
// the checkout was reported from; the job type does the removal and owns its guards (a dirty tree, commits on no
// remote). Leaves with the job's labels (done marks the checkout removed), `none` when no checkout is left, or `busy`
// when an unfinished run works in it (its cwd is the checkout or under it), without running anything.
const CleanupNode = Type.Object(
  {
    kind: Type.Literal('cleanup'),
    job_type: { ...JobTypeKey, description: 'The job type that removes the checkout; it gets [path, branch] as args.' },
    cwd: Cwd,
    branch: Type.Optional(
      Type.String({ minLength: 1, maxLength: 300, description: 'Only a checkout of this branch; any when empty.' }),
    ),
    queue: Type.Optional(QueueKey),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  {
    additionalProperties: false,
    description: "Removes a checkout of the run's task; leaves with the job's labels, none or busy.",
  },
)

// `label` is the previous node's outcome, `data.<name>` a field of its data, `input.<name>` one of the run's input.
const Field = Type.String({
  pattern: '^(label|data\\.[A-Za-z0-9_]{1,64}|input\\.[A-Za-z0-9_]{1,64})$',
  description: "What it compares: label (the last node's outcome), data.<name> or input.<name>.",
})
const Literal = Type.Union([Type.String({ maxLength: 1000 }), Type.Number(), Type.Boolean(), Type.Null()])

// The first case whose field equals its literal gives the label; none gives `default`. Literal comparison only: the
// data passes through, so a branch after a branch reads the same node's result.
const BranchNode = Type.Object(
  {
    kind: Type.Literal('branch'),
    cases: Type.Array(
      Type.Object(
        {
          field: Field,
          equals: { ...Literal, description: 'The value it must equal: text, a number, true, false or null.' },
          label: { ...Label, description: 'The label the node leaves with when it does.' },
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 50, description: 'The first case that matches gives the label; none gives default.' },
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  { additionalProperties: false, description: 'Picks a label from the last outcome, its data or the input.' },
)

// What a person must answer to resume a run parked at a park node: a small subset of JSON Schema (an object of flat
// fields), checked by askType without a JSON Schema library. The answer becomes the data the next node reads.
const AskField = Type.Object(
  {
    type: Type.Union(
      [Type.Literal('string'), Type.Literal('number'), Type.Literal('integer'), Type.Literal('boolean')],
      { description: 'The kind of answer.' },
    ),
    description: Type.Optional(Type.String({ maxLength: 1000, description: 'The question, as the person reads it.' })),
    enum: Type.Optional(
      Type.Array(Literal, { minItems: 1, maxItems: 50, description: 'The only answers allowed, if any.' }),
    ),
    minLength: Type.Optional(Type.Integer({ minimum: 0 })),
    maxLength: Type.Optional(Type.Integer({ minimum: 0, maximum: 4096 })),
    minimum: Type.Optional(Type.Number()),
    maximum: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
)

export const AskSchema = Type.Object(
  {
    type: Type.Literal('object'),
    properties: Type.Record(FieldName, AskField, {
      additionalProperties: false,
      maxProperties: 50,
      description: 'One question per answer field, by its name.',
    }),
    // `keysOf` tells the editor the items name entries of `properties` (findFlowIssue checks it).
    required: Type.Optional(
      Type.Array(FieldName, { maxItems: 50, keysOf: 'properties', description: 'The questions that need an answer.' }),
    ),
  },
  { additionalProperties: false, description: 'What a person answers to resume the run.' },
)

export type AskSchema = Static<typeof AskSchema>

// Ends the run parked (it needs a person), with the reason and, optionally, what the person must answer (`ask`). With
// a `next` edge for `resumed` (or `default`) a human can resume it there (flows/service.ts resumeFlowRun).
const ParkNode = Type.Object(
  {
    kind: Type.Literal('park'),
    reason: Type.String({ minLength: 1, maxLength: 1000, description: 'Why the run stopped, as a person reads it.' }),
    ask: Type.Optional(AskSchema),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  { additionalProperties: false, description: 'Stops for a person; with an edge for resumed, a person resumes it.' },
)

const FinishNode = Type.Object(
  { kind: Type.Literal('finish') },
  { additionalProperties: false, description: 'Ends the run as done.' },
)

// join and race (P4-T20) open one branch per entry of `branches` at once: a path from the branch's first node that
// comes back by an edge to the join or race itself (so a branch is the nodes reachable from its first node before
// that edge). join leaves with `done` once every branch came back, its data { <branch label>: the label the branch's
// last node left with }. race leaves with the label of the first branch to come back, its data that branch's last
// data plus `outcome` (the label its last node left with); the other branches are cancelled at once: a job's live run
// is stopped (flows/stops.ts), a wait is dropped. A branch that parks parks the whole run and cancels the others.
// Branches do not nest, share no node and hold no finish (findFlowIssue), so each node belongs to at most one branch.
const Branches = Type.Record(Label, NodeId, {
  additionalProperties: false,
  minProperties: 2,
  maxProperties: 20,
  description: "Each branch's first node; its path must come back to this node by an edge.",
})

const JoinNode = Type.Object(
  {
    kind: Type.Literal('join'),
    branches: Branches,
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  { additionalProperties: false, description: 'Runs branches at once; leaves with done when all came back.' },
)

const RaceNode = Type.Object(
  {
    kind: Type.Literal('race'),
    branches: Branches,
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  { additionalProperties: false, description: 'Runs branches at once; leaves with the first one back.' },
)

// Links pull request `number` of `repo` at code host `provider` (a webhook source id, as triggers name it) to the
// run's task, creating its row when no delivery told of it yet, so the code host's events about it reach the task
// (triggers with `task: linked`). With `flow`, it also starts that flow for the task with the pull request as source
// key (`<provider>:<repo>#<number>`, a trigger's subject) and its fields as input. Leaves with `linked`, or with
// `started` or `running` (one was live already) when it starts a flow; data { provider, repo, number, flow_run }.
const PullRequestNode = Type.Object(
  {
    kind: Type.Literal('pull_request'),
    provider: Type.String({
      pattern: '^[a-z0-9][a-z0-9-]{0,63}$',
      description: 'The code host: its webhook source id, as triggers name it.',
    }),
    repo: Type.String({ minLength: 1, maxLength: 300, description: 'The repository, as the code host names it.' }),
    number: Type.String({ minLength: 1, maxLength: 200, description: 'The pull request number.' }),
    flow: Type.Optional(
      Type.String({
        pattern: '^[a-z][a-z0-9-]{0,99}$',
        references: 'flow',
        description: 'A flow to start for the pull request.',
      }),
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  {
    additionalProperties: false,
    description: "Links a pull request to the run's task; with flow, starts that flow for it.",
  },
)

// The correction loop (P4-T14, flows/correction.ts). A measure node reads the pull request linked to the run's task
// that no earlier run measured (a merged one first): none, open or closed (unmerged) while there is nothing to
// measure; once merged, pending until the after window is complete, then the verdict improved, not_improved or
// insufficient, written to measurements and as a plan event on the task. `indicator` (a template) names it from the
// registry (runs/measure.ts); empty, it is the task's source key, which is how a finding of the improvement report or
// of a patrol declares what it should lower. An improved finding is closed with the measurement as its reason.
const MeasureNode = Type.Object(
  {
    kind: Type.Literal('measure'),
    indicator: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 300,
        description: "The indicator to measure (runs/measure.ts); the task's source key when empty.",
      }),
    ),
    threshold_pct: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 100, description: 'How many percent lower it must get; 10 when empty.' }),
    ),
    min_days: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 30,
        description: 'Local days after the merge that complete it; 3 when empty.',
      }),
    ),
    min_samples: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 10000,
        description: 'Samples after the merge that complete it sooner; 20 when empty.',
      }),
    ),
    baseline_days: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 90, description: 'Days before the merge it compares with; 7 when empty.' }),
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  {
    additionalProperties: false,
    description: "Measures the indicator around the merge of the task's pull request; leaves with the verdict.",
  },
)

// After a not_improved measure of this run: opens the revert task of the measured pull request (an F- task with
// source key `revert:<task>:<repo>#<number>`), records it on the measurement and in the plan, and starts `flow` on it
// with input { commit, repo, number, finding, indicator } plus `input` (templates of the run's input, e.g. the checkout
// the revert job runs in). Leaves with started, or running when that flow already runs for the revert task.
const RevertNode = Type.Object(
  {
    kind: Type.Literal('revert'),
    flow: Type.String({
      pattern: '^[a-z][a-z0-9-]{0,99}$',
      references: 'flow',
      description: 'The flow that reverts the merge commit and opens its pull request.',
    }),
    input: Type.Optional(
      Type.Record(FieldName, Type.String({ maxLength: 4096 }), {
        additionalProperties: false,
        maxProperties: 40,
        description: "More input of that flow, from this run's input.",
      }),
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  {
    additionalProperties: false,
    description: 'Opens the revert task of a change that did not improve its indicator and starts its flow.',
  },
)

// A patrol's sweep (P4-T22, patrols/sweep.ts): reads the source of the armed version of patrol `patrol` (a template,
// `{{input.patrol}}` as the patrol's schedule starts it), opens one finding per source key (an open one is answered
// again, never doubled) and dispatches new findings within the patrol's permission level. Leaves with observed (level
// observe, something found), opened (at least one new finding) or quiet; what it did is the node run's data.
const PatrolNode = Type.Object(
  {
    kind: Type.Literal('patrol'),
    patrol: Type.String({
      minLength: 1,
      maxLength: 200,
      description: 'The patrol key; {{input.patrol}} when its schedule starts the run.',
    }),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  {
    additionalProperties: false,
    description: "Sweeps a patrol's source, opens deduplicated findings and dispatches fixes within its level.",
  },
)

// The kinds ported from cx-env's flow engine (F-0066; cx-env src/registry/flow-kind.ts, src/run/engine.ts). A node that
// suspends the run until something outside it happens (approval, map) has a deadline and must connect `timeout`, so it
// never holds the line forever (cx-env §15.6).
const DeadlineS = Type.Integer({
  minimum: 1,
  maximum: MAX_WAIT_S,
  description: 'Seconds before it leaves with timeout; connect the timeout edge.',
})

// Waits for a human member's approve (leaves with done) or reject (rejected) while the run stays running, or leaves
// with timeout past deadline_s; data { prompt, signal, actor, reason }. An agent cannot answer it (flows/service.ts
// signalFlowRun): an approval is a person's checkpoint.
const ApprovalNode = Type.Object(
  {
    kind: Type.Literal('approval'),
    prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: 'What the person approves.' })),
    deadline_s: DeadlineS,
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  {
    additionalProperties: false,
    description: 'Waits for a person to approve or reject; leaves with done, rejected or timeout.',
  },
)

// Starts one run of `flow` per item of `items` (a JSON array, or one item per non-empty line, after its templates are
// filled), at most `concurrency` at once, as runs of the same task; `input` is each child's input, whose templates may
// also read {{item}}, {{item.<name>}} and {{index}}. Leaves with done when every child ended done, red when one did
// not (parked or cancelled), or timeout past deadline_s (the children still running are cancelled); data
// { children: [{ run, index, state }] }. The scheduler tick starts and joins the children (flows/engine.ts pollMaps).
const MapNode = Type.Object(
  {
    kind: Type.Literal('map'),
    items: Type.String({
      minLength: 1,
      maxLength: 4096,
      description: 'The list: a JSON array or one item per line, e.g. {{data.items}}.',
    }),
    flow: Type.String({
      pattern: '^[a-z][a-z0-9-]{0,99}$',
      references: 'flow',
      description: 'The flow each item runs.',
    }),
    input: Type.Optional(
      Type.Record(FieldName, Type.String({ maxLength: 4096 }), {
        additionalProperties: false,
        maxProperties: 50,
        description: "Each child run's input; {{item}}, {{item.<name>}} and {{index}} read the item.",
      }),
    ),
    concurrency: Type.Integer({ minimum: 1, maximum: 50, description: 'Child runs at once.' }),
    deadline_s: DeadlineS,
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  { additionalProperties: false, description: 'Runs a flow for each item; leaves with done, red or timeout.' },
)

// Calls hub tool `action` (a connector: an issue tracker's comment, a chat message) with the arguments in `with`, as
// the member who started the run, for the run's task. Only read and write-internal tools (flows/warnings.ts checks the
// registry at flow set). The call runs from the scheduler tick outside any transaction; the node leaves with done and
// the tool's answer as data, and a failed call parks the run with the error.
const ActionNode = Type.Object(
  {
    kind: Type.Literal('action'),
    action: Type.String({
      pattern: '^[a-z][a-z0-9-]*_[a-z0-9_]+$',
      maxLength: 100,
      description: 'The connector tool it calls (<family>_<verb>).',
    }),
    with: Type.Optional(
      Type.Record(FieldName, Type.String({ maxLength: 10000 }), {
        additionalProperties: false,
        maxProperties: 50,
        description: "The tool's arguments.",
      }),
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  { additionalProperties: false, description: 'Calls a connector (issue tracker, chat); leaves with done.' },
)

// Queues a job of the run's task, as a job node does, and leaves with done at once, data { job }: the run never waits
// on it (cx-env's enqueue hands an item to a queue and goes on).
const EnqueueNode = Type.Object(
  {
    kind: Type.Literal('enqueue'),
    job_type: JobTypeKey,
    cwd: Cwd,
    args: Type.Optional({ ...JobArgs, description: "Appended to the job type's command; needs its args_from_job." }),
    env: Type.Optional({ ...EnvValues, description: 'Variables the job sets; each name must be in its job_env.' }),
    input: Type.Optional(
      Type.Record(FieldName, Type.String({ maxLength: 4096 }), {
        additionalProperties: false,
        maxProperties: 50,
        description: "An agent job type's prompt input: what its prompt reads as {{input.<name>}}.",
      }),
    ),
    queue: Type.Optional(QueueKey),
    machine: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        references: 'machine',
        description: 'Pins its job to this machine.',
      }),
    ),
    max_visits: Type.Optional(MaxVisits),
    next: Type.Optional(Next),
  },
  { additionalProperties: false, description: 'Queues a job and goes on without waiting for it; leaves with done.' },
)

/** Each node kind's schema: what findFlowIssue checks a node against, and what the node catalog lists. */
export const NODE_SCHEMAS = {
  job: JobNode,
  wait: WaitNode,
  branch: BranchNode,
  park: ParkNode,
  finish: FinishNode,
  join: JoinNode,
  race: RaceNode,
  pull_request: PullRequestNode,
  cleanup: CleanupNode,
  measure: MeasureNode,
  revert: RevertNode,
  patrol: PatrolNode,
  approval: ApprovalNode,
  map: MapNode,
  action: ActionNode,
  enqueue: EnqueueNode,
  code: CodeNode,
} as const
export type NodeKind = keyof typeof NODE_SCHEMAS

// The labels a node of each kind leaves with (flows/engine.ts proceed and settleFlowJob), before what its own fields
// add: a branch's case labels and default, a race's branch labels, a reported agent job's labels (nodeOutcomes).
export const KIND_OUTCOMES: Record<NodeKind, readonly string[]> = {
  job: JOB_OUTCOMES,
  wait: ['done', 'fired'],
  branch: ['default'],
  park: ['resumed'],
  finish: [],
  join: ['done'],
  race: [],
  pull_request: ['linked', 'started', 'running'],
  cleanup: [...JOB_OUTCOMES, 'none', 'busy'],
  measure: ['none', 'open', 'closed', 'pending', 'improved', 'not_improved', 'insufficient'],
  revert: ['started', 'running'],
  patrol: ['observed', 'opened', 'quiet'],
  approval: ['done', 'rejected', 'timeout'],
  map: ['done', 'red', 'timeout'],
  action: ['done'],
  enqueue: ['done'],
  code: JOB_OUTCOMES,
}

/**
 * The labels `node` can leave with. `reported` is its job type's reported result labels (an agent job type with
 * `result: reported`): the run's report replaces done. A wait leaves with fired only with wake_on_fire, and a
 * pull_request with started or running only when it starts a flow, linked otherwise.
 */
export function nodeOutcomes(node: FlowNode, reported?: { done: string[]; park: string[] }): string[] {
  switch (node.kind) {
    case 'job':
      return reported ? [...new Set([...reported.done, ...reported.park, 'failed', 'stopped'])] : [...JOB_OUTCOMES]
    case 'wait':
      return node.wake_on_fire ? ['done', 'fired'] : ['done']
    case 'branch':
      return [...new Set([...node.cases.map((c) => c.label), 'default'])]
    case 'race':
      return Object.keys(node.branches)
    case 'pull_request':
      return node.flow === undefined ? ['linked'] : ['started', 'running']
    default:
      return [...KIND_OUTCOMES[node.kind]]
  }
}

const FlowNode = Type.Union([
  JobNode,
  WaitNode,
  BranchNode,
  ParkNode,
  FinishNode,
  JoinNode,
  RaceNode,
  PullRequestNode,
  CleanupNode,
  MeasureNode,
  RevertNode,
  PatrolNode,
  ApprovalNode,
  MapNode,
  ActionNode,
  EnqueueNode,
  CodeNode,
])

// A flow's input schema (F-0067; cx-env FlowDef.input, its JSON Schema subset): a run's input is a map of strings here,
// so the subset is an object of string properties. Checked at a start and for each map child (inputIssue).
const InputProperty = Type.Object(
  {
    type: Type.Literal('string'),
    description: Type.Optional(Type.String({ maxLength: 1000 })),
    enum: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { minItems: 1, maxItems: 100 })),
    minLength: Type.Optional(Type.Integer({ minimum: 0, maximum: 4096 })),
    maxLength: Type.Optional(Type.Integer({ minimum: 0, maximum: 4096 })),
    pattern: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  },
  { additionalProperties: false },
)

export const InputSchema = Type.Object(
  {
    type: Type.Literal('object'),
    description: Type.Optional(Type.String({ maxLength: 1000 })),
    properties: Type.Optional(
      Type.Record(FieldName, InputProperty, { additionalProperties: false, maxProperties: 50 }),
    ),
    required: Type.Optional(Type.Array(FieldName, { maxItems: 50 })),
    additionalProperties: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false, description: "The run input's JSON Schema; a start that does not match it fails." },
)

export type InputSchema = Static<typeof InputSchema>

// cx-env MAX_FLOW_PRIORITY: below the scheduler's aging cap (60 points), so a job of any flow catches up by waiting.
export const MAX_FLOW_PRIORITY = 50

export const FlowDocument = Type.Object(
  {
    key: Type.String({ pattern: '^[a-z][a-z0-9-]{0,99}$' }),
    description: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, description: 'What the flow is for.' })),
    // Points every job of a run of this flow gets in the claim order (0073 claim_run): above other flows' jobs of the
    // same queue until they waited as many minutes.
    priority: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_FLOW_PRIORITY, description: 'Claim priority of its jobs, 0 to 50.' }),
    ),
    // Rendered over the input at a start; a running run with the same key refuses the start (DR314). Empty dedups none.
    dedup: Type.Optional(
      Type.String({ minLength: 1, maxLength: 500, description: 'One live run per key, e.g. {{input.tag}}.' }),
    ),
    input: Type.Optional(InputSchema),
    requires_link: Type.Optional(
      Type.String({ pattern: LINK_KIND, description: 'A link kind a task must have before a run starts (linear).' }),
    ),
    start: { ...NodeId, description: 'The node a run begins at.' },
    nodes: Type.Record(NodeId, FlowNode, { additionalProperties: false, minProperties: 1, maxProperties: 200 }),
  },
  { additionalProperties: false },
)

export type FlowDocument = Static<typeof FlowDocument>
export type FlowNode = Static<typeof FlowNode>
export type JobNode = Static<typeof JobNode>
export type BranchNode = Static<typeof BranchNode>
export type ParkNode = Static<typeof ParkNode>
export type PullRequestNode = Static<typeof PullRequestNode>
export type CleanupNode = Static<typeof CleanupNode>
export type MeasureNode = Static<typeof MeasureNode>
export type RevertNode = Static<typeof RevertNode>
export type PatrolNode = Static<typeof PatrolNode>
export type ApprovalNode = Static<typeof ApprovalNode>
export type MapNode = Static<typeof MapNode>
export type ActionNode = Static<typeof ActionNode>
export type EnqueueNode = Static<typeof EnqueueNode>
export type CodeNode = Static<typeof CodeNode>
export type BlockNode = Static<typeof JoinNode> | Static<typeof RaceNode>

export function isBlock(node: FlowNode): node is BlockNode {
  return node.kind === 'join' || node.kind === 'race'
}

/**
 * The TypeBox schema of an answer to `ask` (no ask: an empty answer). Every field not in `required` is optional and
 * no other field is accepted, so a typo in a field name fails instead of being dropped.
 */
export function askType(ask: AskSchema | undefined): TSchema {
  const required = new Set(ask?.required ?? [])
  const properties: Record<string, TSchema> = {}
  for (const [name, field] of Object.entries(ask?.properties ?? {})) {
    const { type, enum: values, ...limits } = field
    const base =
      values !== undefined
        ? Type.Union(values.map((v) => (v === null ? Type.Null() : Type.Literal(v))))
        : type === 'string'
          ? Type.String(limits)
          : type === 'number'
            ? Type.Number(limits)
            : type === 'integer'
              ? Type.Integer(limits)
              : Type.Boolean()
    properties[name] = required.has(name) ? base : Type.Optional(base)
  }
  return Type.Object(properties, { additionalProperties: false })
}

const TEMPLATE = /\{\{\s*([^}]*?)\s*\}\}/g
const INPUT_REF = /^input\.([A-Za-z0-9_]{1,64})$/
const DATA_REF = /^data\.([A-Za-z0-9_]{1,64})$/
const KEY_REF = /^task\.key$/
const TITLE_REF = /^task\.title$/
// A map child's input reads its item (`{{item}}`, `{{item.<name>}}` of an object item) and its place (`{{index}}`).
const ITEM_REF = /^item(?:\.([A-Za-z0-9_]{1,64}))?$/
const INDEX_REF = /^index$/
// The kind as LINK_KIND has it.
const LINK_REF = /^task\.link\.([a-z][a-z0-9_-]{0,63})$/
// What a snapshot holds, by the template that reads it (the expression is the input name: `task.key` and so on; a
// request's input names have no dot, so they never collide). Keys as AGENTS.md has them; a ref as a tracker or a code
// host writes one; a title of one line, bounded, as a prompt input can take.
const SAFE_TASK_KEY = /^(?:P\d-T\d{2}|[FT]-\d{4})$/
const SAFE_LINK_REF = /^[A-Za-z0-9][A-Za-z0-9._#/-]{0,127}$/
const SAFE_TITLE = /^\P{Cc}{1,1000}$/u

function errorOf(schema: TSchema, value: unknown, prefix: string): Issue | null {
  const first = Value.Errors(schema, value).First()
  return first ? { path: `${prefix}${first.path}` || '/', reason: first.message } : null
}

/** What the templates of a field may read beyond `{{input.<name>}}`, `{{task.key}}` and `{{task.link.<kind>}}`. */
export type TemplateUse = { data: boolean; title: boolean; item?: boolean }

// The fields of each kind that hold templates, in the order they are checked. Only a pull_request's repo and number
// read data: it comes from what a run reported, so it never reaches a job's argv, env or prompt. Only free text (a
// park's reason, a job's prompt input) reads the task's title. A field's value is a string, a list of strings (each
// item a template) or a map of strings (each value one). The node catalog lists the same table.
export const TEMPLATE_FIELDS: Partial<Record<NodeKind, Record<string, TemplateUse>>> = {
  job: {
    cwd: { data: false, title: false },
    args: { data: false, title: false },
    env: { data: false, title: false },
    input: { data: false, title: true },
  },
  park: { reason: { data: false, title: true } },
  pull_request: { repo: { data: true, title: false }, number: { data: true, title: false } },
  cleanup: { cwd: { data: false, title: false }, branch: { data: false, title: false } },
  measure: { indicator: { data: false, title: false } },
  // The flow it starts may put its input in an argv, so the title never goes there.
  revert: { input: { data: false, title: false } },
  patrol: { patrol: { data: false, title: false } },
  // A prompt is read by a person; a tool's arguments go to a connector's API, never to an argv.
  approval: { prompt: { data: true, title: true } },
  action: { with: { data: true, title: true } },
  enqueue: {
    cwd: { data: false, title: false },
    args: { data: false, title: false },
    env: { data: false, title: false },
    input: { data: false, title: true },
  },
  // The items and each child's input reach the child flow's argv, so they read only the input and the task (and the
  // item), never a run's reported data or the title.
  map: { items: { data: false, title: false }, input: { data: false, title: false, item: true } },
  // A code node's input reaches its function as JSON, never an argv, so it may read the previous node's data.
  code: { cwd: { data: false, title: false }, input: { data: true, title: true } },
}

type Templated = [path: string, text: string, readsData: boolean, freeText: boolean, readsItem: boolean]

// The strings of a node that hold templates, with their paths, whether they may read the previous node's data and
// whether they take free text (the task's title).
function templated(id: string, node: FlowNode): Templated[] {
  const out: Templated[] = []
  for (const [field, use] of Object.entries(TEMPLATE_FIELDS[node.kind] ?? {})) {
    const value = (node as Record<string, unknown>)[field]
    const at = `/nodes/${id}/${field}`
    const entries: [string, unknown][] =
      typeof value === 'string'
        ? [[at, value]]
        : Array.isArray(value)
          ? value.map((item, i) => [`${at}/${i}`, item])
          : value !== null && typeof value === 'object'
            ? Object.entries(value).map(([name, item]) => [`${at}/${name}`, item])
            : []
    for (const [path, text] of entries) {
      if (typeof text === 'string') out.push([path, text, use.data, use.title, use.item ?? false])
    }
  }
  return out
}

function edgesOf(node: FlowNode): [label: string, target: string][] {
  return 'next' in node && node.next ? Object.entries(node.next) : []
}

export type BranchOwner = { block: string; branch: string }

// The nodes reachable from `from` along `edges`, `from` included.
function reach(from: string, edges: (id: string) => string[]): Set<string> {
  const seen = new Set<string>([from])
  const todo = [from]
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    for (const target of edges(id)) {
      if (!seen.has(target)) {
        seen.add(target)
        todo.push(target)
      }
    }
  }
  return seen
}

// Each branch's nodes: from its first node along every edge, stopping at the edges back to its join or race.
function branchSets(
  doc: FlowDocument,
): { owner: BranchOwner; first: string; nodes: Set<string>; comesBack: boolean }[] {
  const sets = []
  for (const [block, node] of Object.entries(doc.nodes).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!isBlock(node)) continue
    for (const [branch, first] of Object.entries(node.branches).sort(([a], [b]) => (a < b ? -1 : 1))) {
      let comesBack = false
      const nodes = reach(first, (id) =>
        edgesOf(doc.nodes[id]).flatMap(([, target]) => {
          if (target !== block) return [target]
          comesBack = true
          return []
        }),
      )
      sets.push({ owner: { block, branch }, first, nodes, comesBack })
    }
  }
  return sets
}

/** The join or race branch each node belongs to; a node of no branch is not in it. Expects a valid document. */
export function branchOwners(doc: FlowDocument): Map<string, BranchOwner> {
  const owners = new Map<string, BranchOwner>()
  for (const { owner, nodes } of branchSets(doc)) for (const id of nodes) owners.set(id, owner)
  return owners
}

/** The nodes a run can reach from the start, along next edges and the branches of joins and races. */
export function reachableNodes(doc: FlowDocument): Set<string> {
  return reach(doc.start, (id) => {
    const node = doc.nodes[id]
    if (node === undefined) return []
    const next = edgesOf(node).map(([, target]) => target)
    return isBlock(node) ? [...next, ...Object.values(node.branches)] : next
  })
}

// The first problem of the document's joins and races, or null. A branch must come back to its block (or the block
// could never leave), must not nest another block, finish or hold the start, and no node may belong to two branches
// or to a branch and the path outside it: the engine reads a node's branch from where it was entered, so one node in
// two places would leave a branch it never opened.
function blockIssue(doc: FlowDocument): Issue | null {
  const owners = new Map<string, BranchOwner>()
  const sets = branchSets(doc)
  for (const { owner, first, nodes, comesBack } of sets) {
    const at = `/nodes/${owner.block}/branches/${owner.branch}`
    const where = `branch ${owner.branch} of ${owner.block}`
    if (first === owner.block) return { path: at, reason: `cannot be ${owner.block} itself` }
    if (!comesBack) return { path: at, reason: `never comes back to ${owner.block}: no node of the branch leads to it` }
    for (const id of [...nodes].sort()) {
      const node = doc.nodes[id]
      if (isBlock(node)) return { path: `/nodes/${id}/kind`, reason: `${node.kind} cannot be inside ${where}` }
      if (node.kind === 'finish') {
        return { path: `/nodes/${id}/kind`, reason: `finish cannot be inside ${where}; finish after ${owner.block}` }
      }
      if (node.kind === 'park' && node.next) {
        return {
          path: `/nodes/${id}/next`,
          reason: `a park inside ${where} cannot resume; come back to ${owner.block} and park after it`,
        }
      }
      if (id === doc.start) return { path: '/start', reason: `cannot be inside ${where}` }
      const other = owners.get(id)
      if (other) {
        return {
          path: `/nodes/${id}`,
          reason: `is in ${where} and in branch ${other.branch} of ${other.block}`,
        }
      }
      owners.set(id, owner)
    }
  }
  if (sets.length === 0) return null
  // The path outside the branches: a join or race leads on by its next edges only.
  const outside = reach(doc.start, (id) => edgesOf(doc.nodes[id]).map(([, target]) => target))
  for (const id of [...outside].sort()) {
    const owner = owners.get(id)
    if (owner) return { path: `/nodes/${id}`, reason: `is in branch ${owner.branch} of ${owner.block} and outside it` }
  }
  return null
}

// A cycle among the nodes without max_visits, as `a → b → a`, or null. Every cycle of the graph must pass through a
// node with max_visits, which is the same as the graph without those nodes having none. A join or race leads to its
// branches' first nodes too, and a branch's edge back to its block ends the branch rather than looping.
function unboundedCycle(doc: FlowDocument): string[] | null {
  const bounded = (id: string) => (doc.nodes[id] as { max_visits?: number }).max_visits !== undefined
  const owners = branchOwners(doc)
  const targets = (id: string): string[] => {
    const node = doc.nodes[id]
    const next = edgesOf(node)
      .map(([, target]) => target)
      .filter((target) => owners.get(id)?.block !== target)
    return isBlock(node) ? [...next, ...Object.values(node.branches)] : next
  }
  const state = new Map<string, 'open' | 'done'>()
  const stack: string[] = []
  const visit = (id: string): string[] | null => {
    if (bounded(id) || state.get(id) === 'done') return null
    if (state.get(id) === 'open') return [...stack.slice(stack.indexOf(id)), id]
    state.set(id, 'open')
    stack.push(id)
    for (const target of targets(id)) {
      const cycle = visit(target)
      if (cycle) return cycle
    }
    stack.pop()
    state.set(id, 'done')
    return null
  }
  for (const id of Object.keys(doc.nodes).sort()) {
    const cycle = visit(id)
    if (cycle) return cycle
  }
  return null
}

/** The first problem of a flow document, with its JSON path, or null. */
export function findFlowIssue(value: unknown): Issue | null {
  // Each node against its own kind first: a union's first error names no branch, so it would not say what is wrong.
  const nodes = (value as { nodes?: unknown } | null)?.nodes
  if (nodes !== null && typeof nodes === 'object' && !Array.isArray(nodes)) {
    for (const [id, node] of Object.entries(nodes)) {
      const kind = (node as { kind?: unknown } | null)?.kind
      if (typeof kind === 'string' && Object.hasOwn(NODE_SCHEMAS, kind)) {
        const issue = errorOf(NODE_SCHEMAS[kind as NodeKind], node, `/nodes/${id}`)
        if (issue) return issue
      } else {
        return { path: `/nodes/${id}/kind`, reason: `must be one of ${Object.keys(NODE_SCHEMAS).join(', ')}` }
      }
    }
  }
  const shape = errorOf(FlowDocument, value, '')
  if (shape) return shape
  const doc = value as FlowDocument
  if (!(doc.start in doc.nodes)) return { path: '/start', reason: `names no node (${doc.start})` }
  if (doc.dedup !== undefined) {
    for (const [, expr] of doc.dedup.matchAll(TEMPLATE)) {
      // Rendered before the run exists: only its input is known (cx-env DEDUP_ROOTS).
      if (!INPUT_REF.test(expr)) return { path: '/dedup', reason: `template {{${expr}}} must be {{input.<name>}}` }
    }
  }
  const schemaIssue = inputSchemaIssue(doc.input)
  if (schemaIssue) return schemaIssue
  for (const [id, node] of Object.entries(doc.nodes)) {
    for (const [label, target] of edgesOf(node)) {
      if (!(target in doc.nodes)) return { path: `/nodes/${id}/next/${label}`, reason: `names no node (${target})` }
    }
    if (isBlock(node)) {
      const firsts = new Map<string, string>()
      for (const [branch, first] of Object.entries(node.branches)) {
        const path = `/nodes/${id}/branches/${branch}`
        if (!(first in doc.nodes)) return { path, reason: `names no node (${first})` }
        const twin = firsts.get(first)
        if (twin !== undefined) return { path, reason: `starts at ${first}, as branch ${twin} does` }
        firsts.set(first, branch)
      }
    }
    for (const [path, text, readsData, freeText, readsItem] of templated(id, node)) {
      for (const [, expr] of text.matchAll(TEMPLATE)) {
        if (INPUT_REF.test(expr) || KEY_REF.test(expr) || LINK_REF.test(expr)) continue
        if ((readsData && DATA_REF.test(expr)) || (freeText && TITLE_REF.test(expr))) continue
        if (readsItem && (ITEM_REF.test(expr) || INDEX_REF.test(expr))) continue
        if (TITLE_REF.test(expr)) {
          return { path, reason: 'cannot read {{task.title}}: free text goes only to a park reason or a job input' }
        }
        const task = '{{task.key}}, {{task.link.<kind>}}'
        const allowed = readsData ? `{{input.<name>}}, {{data.<name>}}, ${task}` : `{{input.<name>}}, ${task}`
        return { path, reason: `template {{${expr}}} must be ${allowed}` }
      }
    }
    if (node.kind === 'approval' || node.kind === 'map') {
      // cx-env §15.6: a node that waits on the world names where its deadline goes, explicitly (default is not it).
      if (node.next?.timeout === undefined) {
        return {
          path: `/nodes/${id}/next/timeout`,
          reason: `is required: a ${node.kind} leaves with timeout at its deadline`,
        }
      }
    }
    if (node.kind === 'code') {
      if (Buffer.byteLength(node.source) > CODE_LIMITS.sourceBytes) {
        return { path: `/nodes/${id}/source`, reason: `is over ${CODE_LIMITS.sourceBytes} bytes` }
      }
      for (const field of ['input_schema', 'output_schema'] as const) {
        const issue = node[field] === undefined ? null : jsonSchemaIssue(node[field], `/nodes/${id}/${field}`)
        if (issue) return issue
      }
    }
    if (node.kind === 'map' && node.flow === doc.key) {
      return { path: `/nodes/${id}/flow`, reason: 'cannot be the flow itself: each child would start children forever' }
    }
    if (node.kind === 'park') {
      for (const [i, name] of (node.ask?.required ?? []).entries()) {
        if (!(name in (node.ask?.properties ?? {}))) {
          return { path: `/nodes/${id}/ask/required/${i}`, reason: `names no property (${name})` }
        }
      }
    }
  }
  const block = blockIssue(doc)
  if (block) return block
  const cycle = unboundedCycle(doc)
  if (cycle) {
    return {
      path: `/nodes/${cycle[0]}/max_visits`,
      reason: `is required on a node of the cycle ${cycle.join(' → ')}, so the loop is bounded`,
    }
  }
  return null
}

/** Parses a flow file; the first problem is DR101 with its path (e.g. `/nodes/build/next/done`). */
export function parseFlowFile(text: string): FlowDocument {
  return parseYamlFile<FlowDocument>(text, findFlowIssue)
}

/** SHA-256 (hex) of the document's canonical JSON: the same document with keys in another order has the same sha. */
export function flowSha(doc: FlowDocument): string {
  return createHash('sha256').update(canonical(doc)).digest('hex')
}

/** The input names the document's templates use, each with the first path that uses it. */
export function inputNames(doc: FlowDocument): Map<string, string> {
  const names = new Map<string, string>()
  // By node id: a stored document comes back from jsonb with its keys reordered.
  for (const [id, node] of Object.entries(doc.nodes).sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const [path, text] of templated(id, node)) {
      for (const [, expr] of text.matchAll(TEMPLATE)) {
        const name = INPUT_REF.exec(expr)?.[1]
        if (name !== undefined && !names.has(name)) names.set(name, path)
      }
    }
  }
  return names
}

/** What the document reads of the run's task: each template (`task.key`, ...) with the first path that reads it. */
export function taskReads(doc: FlowDocument): Map<string, string> {
  const reads = new Map<string, string>()
  for (const [id, node] of Object.entries(doc.nodes).sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const [path, text] of templated(id, node)) {
      for (const [, expr] of text.matchAll(TEMPLATE)) {
        const isTask = KEY_REF.test(expr) || TITLE_REF.test(expr) || LINK_REF.test(expr)
        if (isTask && !reads.has(expr)) reads.set(expr, path)
      }
    }
  }
  return reads
}

/**
 * The run input entries of the task values `doc` reads (`task.key`, `task.title`, `task.link.<kind>`), taken once at
 * the start. A value of an unsafe shape, or a link the task has none or two of, is DR101 at `/task`: it would reach a
 * job's argv, env or prompt, so it fails the start rather than becoming an empty argument.
 */
export function taskSnapshot(
  doc: FlowDocument,
  task: { key: string; title: string; links: { kind: string; ref: string }[] },
): Record<string, string> {
  const snapshot: Record<string, string> = {}
  const refuse = (reason: string): never => fail('DR101', { path: '/task', reason })
  for (const [expr, path] of taskReads(doc)) {
    const kind = LINK_REF.exec(expr)?.[1]
    if (kind !== undefined) {
      const refs = task.links.filter((l) => l.kind === kind).map((l) => l.ref)
      if (refs.length !== 1) {
        const has = refs.length === 0 ? `has no ${kind} link` : `has ${refs.length} ${kind} links`
        refuse(`${task.key} ${has}; ${path} reads {{${expr}}}, which needs one`)
      }
      if (!SAFE_LINK_REF.test(refs[0])) refuse(`the ${kind} link of ${task.key} is not a plain ref; ${path} reads it`)
      snapshot[expr] = refs[0]
    } else if (KEY_REF.test(expr)) {
      if (!SAFE_TASK_KEY.test(task.key)) refuse(`${task.key} is not a P, F or T task key; ${path} reads it`)
      snapshot[expr] = task.key
    } else {
      if (!SAFE_TITLE.test(task.title)) refuse(`the title of ${task.key} is not one line of at most 1000 characters`)
      snapshot[expr] = task.title
    }
  }
  return snapshot
}

/**
 * `text` with each `{{input.<name>}}` replaced by the input's value (the caller checked every name is set), each
 * `{{task.*}}` by the run's snapshot of it (in the input under that name; empty in a run started before snapshots)
 * and each `{{data.<name>}}` by that field of `data`, empty when it is missing or neither a string nor a number.
 */
export function render(text: string, input: Record<string, string>, data: Record<string, unknown> = {}): string {
  return text.replace(TEMPLATE, (_match, expr: string) => {
    const name = INPUT_REF.exec(expr)?.[1]
    if (name !== undefined) return input[name] ?? ''
    if (KEY_REF.test(expr) || TITLE_REF.test(expr) || LINK_REF.test(expr)) return input[expr] ?? ''
    const value = data[(DATA_REF.exec(expr) as RegExpExecArray)[1]]
    return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
  })
}

/** The label a branch node leaves with, reading the previous node's outcome and data and the run's input. */
export function branchLabel(
  node: BranchNode,
  last: { outcome: string | null; data: Record<string, unknown> },
  input: Record<string, string>,
): string {
  for (const c of node.cases) {
    const [root, name] = c.field.split('.')
    const value = root === 'label' ? last.outcome : root === 'data' ? last.data[name] : input[name]
    if ((value ?? null) === c.equals) return c.label
  }
  return 'default'
}

// The first problem of an input schema the shape check passed: a required name with no property, or a pattern that
// is no regular expression (each would refuse every start, so the document is refused instead).
function inputSchemaIssue(schema: InputSchema | undefined): Issue | null {
  if (schema === undefined) return null
  const properties = schema.properties ?? {}
  for (const [i, name] of (schema.required ?? []).entries()) {
    if (!(name in properties)) return { path: `/input/required/${i}`, reason: `names no property (${name})` }
  }
  for (const [name, property] of Object.entries(properties)) {
    if (property.pattern === undefined) continue
    try {
      new RegExp(property.pattern, 'u')
    } catch {
      return { path: `/input/properties/${name}/pattern`, reason: 'is not a regular expression' }
    }
  }
  return null
}

/**
 * The first problem of run input `input` against the flow's input schema (F-0067, cx-env schema.ts validateValue), as
 * a DR101 issue at `/input/<name>`; null when it matches or the flow declares none.
 */
export function inputIssue(schema: InputSchema | undefined, input: Record<string, string>): Issue | null {
  if (schema === undefined) return null
  const properties = schema.properties ?? {}
  for (const name of schema.required ?? []) {
    if (!Object.hasOwn(input, name)) return { path: `/input/${name}`, reason: 'is required by the flow input schema' }
  }
  for (const [name, value] of Object.entries(input)) {
    const property = properties[name]
    const path = `/input/${name}`
    if (property === undefined) {
      // A snapshot of the task (task.key, ...) is the engine's own entry, never the caller's.
      if (schema.additionalProperties === false && !name.includes('.'))
        return { path, reason: 'is not a field of this flow' }
      continue
    }
    if (property.enum !== undefined && !property.enum.includes(value)) {
      return { path, reason: `must be one of ${property.enum.map((v) => JSON.stringify(v)).join(', ')}` }
    }
    if (property.minLength !== undefined && value.length < property.minLength) {
      return { path, reason: `is shorter than ${property.minLength}` }
    }
    if (property.maxLength !== undefined && value.length > property.maxLength) {
      return { path, reason: `is longer than ${property.maxLength}` }
    }
    if (property.pattern !== undefined && !new RegExp(property.pattern, 'u').test(value)) {
      return { path, reason: `does not match ${property.pattern}` }
    }
  }
  return null
}

/** The rendered `dedup` key of a run of `doc` with `input`; null when the flow declares none or it renders empty. */
export function dedupKeyOf(doc: FlowDocument, input: Record<string, string>): string | null {
  if (doc.dedup === undefined) return null
  const key = render(doc.dedup, input).trim()
  return key === '' ? null : key.slice(0, 300)
}

// cx-env MAX_MAP_ITEMS: a map is a batch, not a stream.
export const MAX_MAP_ITEMS = 200

/**
 * The items of a map node: its `items` rendered from the run's input, read as a JSON array when it is one, else one
 * item per non-empty line. An item is a string or an object of strings and numbers (`{{item.<name>}}`). DR101-shaped
 * error text when the list is not usable.
 */
export function mapItems(text: string, input: Record<string, string>): { items: unknown[] } | { error: string } {
  const rendered = render(text, input).trim()
  let items: unknown[]
  if (rendered.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(rendered)
      if (!Array.isArray(parsed)) return { error: 'items is not a JSON array' }
      items = parsed
    } catch {
      return { error: 'items starts with [ but is not a JSON array' }
    }
  } else {
    items = rendered
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')
  }
  if (items.length > MAX_MAP_ITEMS) return { error: `items has ${items.length} entries (at most ${MAX_MAP_ITEMS})` }
  return { items }
}

/** A map child's input: each template of `node.input` filled from the run's input, the item and its index. */
export function childInput(
  templates: Record<string, string> | undefined,
  input: Record<string, string>,
  item: unknown,
  index: number,
): Record<string, string> {
  const scalar = (v: unknown) =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v ?? '')
  const fill = (text: string) =>
    text.replace(TEMPLATE, (match, expr: string) => {
      if (INDEX_REF.test(expr)) return String(index)
      const field = ITEM_REF.exec(expr)
      if (field === null) return render(match, input)
      if (field[1] === undefined) return scalar(item)
      const value = item !== null && typeof item === 'object' ? (item as Record<string, unknown>)[field[1]] : undefined
      return value === undefined ? '' : scalar(value)
    })
  return Object.fromEntries(Object.entries(templates ?? {}).map(([name, text]) => [name, fill(text)]))
}
