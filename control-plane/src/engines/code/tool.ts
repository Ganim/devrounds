import { Value } from '@sinclair/typebox/value'
import type { Kysely } from 'kysely'
import type { Database, FailureClass, RunState } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import {
  CODE_LIMITS,
  CODE_NODE_JOB_TYPE,
  CODE_NODE_JOB_TYPE_FILE,
  type CodeJob,
  codeNodeFiles,
  forbiddenImport,
} from '../../flows/code-node.ts'
import { withDefaults } from '../../job-types/file.ts'
import { writeJobType } from '../../job-types/service.ts'
import { resolver } from '../../jobs/enqueue.ts'
import { checkRunFiles, insertJobFiles } from '../../jobs/files.ts'
import { toolRefusal } from '../../policy/hub.ts'
import { waitForRun } from '../../runs/dispatch.ts'
import { type LogCtx, readRunLog } from '../../runs/log-store.ts'
import { notifyScheduler } from '../../scheduler/notify.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { audit } from '../hub/calls.ts'
import { argsDigest } from '../hub/digest.ts'
import type { HubCaller } from '../hub/tokens.ts'
import { CODE_RUN_LIMITS, CODE_RUN_TOOL, type CodeRunArgs, CodeRunInput } from './contract.ts'

// The hub tool `code_run` (P7-T07, P7 design §2.C 17): an agent runs a TypeScript or JavaScript snippet as a child run
// of its own run (runs.parent_run_id), on the code node's runner (flows/code-node.ts): a container with no network and
// no secrets, whatever the calling run has. Family `code` is served here, not by a provider (engines/hub/contract.ts
// ENGINE_FAMILIES), so the job type's hub block decides it like any tool and each call leaves its hub_calls row.

export type CodeRunAnswer = {
  run: string
  state: RunState
  exit_code: number | null
  failure_class: FailureClass | null
  failure_summary: string | null
  result: unknown
  log_tail: string
}

/**
 * Calls `code_run` for `caller` and audits it in hub_calls, refused calls included. DR404 for a caller without a run,
 * DR455 when the job type's hub block does not list family `code`, DR101 for arguments the schema refuses, DR108 for
 * an import that is not a `node:` builtin. A snippet that fails is an answer (its state and class), not an error.
 */
export async function callCodeRun(
  db: Kysely<Database>,
  logsRoot: string,
  caller: HubCaller,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<CodeRunAnswer> {
  const started = performance.now()
  let answer: CodeRunAnswer | undefined
  let error: DevRoundsError | null = null
  let raw: unknown
  try {
    answer = await runSnippet(db, logsRoot, caller, args, signal)
  } catch (err) {
    if (err instanceof DevRoundsError) error = err
    else {
      raw = err
      error = new DevRoundsError('DR501')
    }
  }
  await audit(db, caller, {
    provider: null,
    tool: CODE_RUN_TOOL.name,
    risk: CODE_RUN_TOOL.risk,
    error,
    durationMs: Math.round(performance.now() - started),
    argsDigest: argsDigest(args),
    requests: [],
  })
  if (raw !== undefined) throw raw
  if (error) throw error
  return answer as CodeRunAnswer
}

async function runSnippet(
  db: Kysely<Database>,
  logsRoot: string,
  caller: HubCaller,
  raw: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<CodeRunAnswer> {
  const { name, risk } = CODE_RUN_TOOL
  const { runId: parentRunId, projectId } = caller
  if (parentRunId === null || projectId === null) fail('DR404', { tool: name, risk })
  const refusal = toolRefusal(caller.scope, CODE_RUN_TOOL)
  if (refusal !== null) fail('DR455', { tool: name, reason: refusal })
  const wrong = Value.Errors(CodeRunInput, raw).First()
  if (wrong) fail('DR101', { path: `/args${wrong.path}`, reason: wrong.message })
  const args = raw as CodeRunArgs
  if (Buffer.byteLength(args.source) > CODE_LIMITS.sourceBytes) {
    fail('DR101', { path: '/args/source', reason: `over ${CODE_LIMITS.sourceBytes} bytes` })
  }
  const module = forbiddenImport(args.source)
  if (module !== null) fail('DR108', { node: name, module })
  const timeout = args.timeout_s ?? CODE_LIMITS.timeoutDefault
  const code: CodeJob = {
    flow: null,
    node: name,
    network: 'none',
    memory_mb: CODE_LIMITS.memoryDefault,
    timeout_s: timeout,
    secrets: [],
    output_schema: null,
  }
  const files = checkRunFiles(
    codeNodeFiles({ node: name, language: args.language, source: args.source, input: args.input ?? {}, secrets: [] }),
  )
  const runId = await withTenant(db, caller.tenantId, async (trx) => {
    // The child works in its parent's directory and counts toward its parent's task.
    const parent = await trx
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .select('j.cwd')
      .where('r.id', '=', parentRunId)
      .executeTakeFirstOrThrow()
    await writeJobType(trx, caller.tenantId, projectId, withDefaults(CODE_NODE_JOB_TYPE_FILE))
    const values = await resolver(trx, projectId)({ jobTypeKey: CODE_NODE_JOB_TYPE, cwd: parent.cwd })
    const base = { tenant_id: caller.tenantId, project_id: projectId }
    const job = await trx
      .insertInto('jobs')
      .values({
        ...base,
        created_by: caller.memberId,
        ...values,
        task_id: caller.taskId,
        code_node: JSON.stringify(code),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await insertJobFiles(trx, caller.tenantId, job.id, files)
    const child = await trx
      .insertInto('runs')
      .values({ ...base, job_id: job.id, job_type_id: values.job_type_id, parent_run_id: parentRunId })
      .returning('id')
      .executeTakeFirstOrThrow()
    await notifyScheduler(trx, caller.tenantId)
    return child.id
  })
  const ctx = { db, tenantId: caller.tenantId, logsRoot }
  const view = await waitForRun(ctx, runId, Math.min(timeout + 120, CODE_RUN_LIMITS.waitMax), { signal })
  return {
    run: runId,
    state: view.state,
    exit_code: view.outcome.exitCode,
    failure_class: view.outcome.failureClass,
    failure_summary: view.outcome.failureSummary,
    result: view.result?.data ?? null,
    log_tail: await logTail(ctx, runId),
  }
}

// The last CODE_RUN_LIMITS.logTailBytes of the run's log, read from its last two segments only.
async function logTail(ctx: LogCtx, runId: string): Promise<string> {
  const last = await withTenant(ctx.db, ctx.tenantId, (trx) =>
    trx
      .selectFrom('log_segments')
      .select('first_seq')
      .where('run_id', '=', runId)
      .orderBy('first_seq', 'desc')
      .limit(2)
      .execute(),
  )
  const from = last.at(-1)
  if (from === undefined) return ''
  let text = ''
  let cursor: bigint | null = BigInt(from.first_seq)
  while (cursor !== null) {
    const page = await readRunLog(ctx, runId, { cursor, maxBytes: 64 * 1024 })
    text = (text + page.lines.map((line) => `${line.text}\n`).join('')).slice(-CODE_RUN_LIMITS.logTailBytes * 2)
    cursor = page.nextCursor
  }
  const bytes = Buffer.from(text, 'utf8')
  return bytes.subarray(Math.max(0, bytes.length - CODE_RUN_LIMITS.logTailBytes)).toString('utf8')
}
