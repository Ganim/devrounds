# P4-T21b report: bulk triage through the Message Batches API

Branch `lane-p4-t21b`, rebased onto `main` at c00c3a0 (after P4-T02 0036, P5-T26 0037 and P4-T25). Not pushed, not merged, gate not run. No call went to the real API and no real key was used. The API in tests is a fake HTTP server on loopback.

Criterion 3: "A bulk triage of 50 items goes through the Batches API and lands each result on its run".

## What shipped

The per-run session client stays in the executor. Batches are a control-plane concern, as the brief placed them.

- Job type: `agent.model_batch: true` (contract.ts). `findAgentIssue` accepts it only for a session runtime with `batches` and capability `model-batch`. Such a job type must have no `tools`, and its result kind must be `text` or `json`, never `reported`. A batch request gets one model reply, so no turn comes back for a tool or a `devrounds run result` call.
- Migration `0038_model_batches`:
  - table `model_batches` (state submitting | in_progress | ended | failed, external id, request count, expiry, next poll, error).
  - `runs.model_batch_id`. The placed-run check (0017) now also allows a running run with no machine when it has a batch.
  - `model_batch_tenants()`, security definer, read across tenants by each tick.
  - `claim_run`: 0033's copy plus "a model_batch job type is never offered to a machine".
- Provider `control-plane/src/providers/anthropic-api/batches.ts`, on `@anthropic-ai/sdk` ^1.14.0 (new dependency).
  - It uses `messages.batches.create / retrieve / results`. `results` fetches `results_url` as JSONL, and each line is paired by `custom_id`, which is the run id.
  - Request params are the executor session's first turn: model (default claude-opus-5-5), `thinking: adaptive`, top-level `cache_control`, system, user prompt, and `output_config.format` json_schema for a json result.
  - It leaves out what a batch refuses: `stream` and `fallbacks`.
  - A per-run cap lowers `max_tokens` to what the cap pays for at the dearest batch output rate. A capped run on an unpriced model is refused before it is sent.
  - Answer mapping:
    - `succeeded`: text blocks are joined. stop_reason end_turn or stop_sequence is end; max_tokens or model_context_window_exceeded is limit; refusal (with `stop_details.category`) is refused.
    - `errored`: retryable for api_error, overloaded_error, rate_limit_error and timeout_error.
    - `expired` and `canceled` carry nothing.
  - Call failures are DR556 with an extra `status`.
  - `price.ts` holds batch cost (50% of every token category, plus the Haiku 5.5 long tier and the US 1.1x). Its table is a copy of `price.rs`, and `price.test.ts` parses the Rust file and fails if they differ.
- Engine `control-plane/src/engines/agent-runtime/batches.ts` (`ModelBatches`, started and stopped by `main.ts` on the scheduler poll interval; a batch is polled every 60 s).
  - Submit, in one tenant transaction:
    - Lock the queued batch runs that may start (not_before passed, dependencies finished, not over the daily budget), at most 1000.
    - Resolve each run's secrets through the same path as an Offer (`batchLaunch` in runs/dispatch.ts). This checks the grants and writes the secret_uses rows that later redact the answer.
    - Group the runs by project, provider and credential, write each batch as `submitting`, and move its runs queued → running (new `batch` transition, `started_at`).
    - A refusal fails the run before anything is sent (new `refuse` transition).
    - After the commit, the HTTP submit runs. On success the batch becomes `in_progress`. On failure the batch fails, and its runs fail as environment for a 4xx (except 408 and 429) and as infra otherwise. The summary is a redacted DR556 that names the HTTP status.
  - Poll:
    - The credential is read back through the batch's runs' secret_uses (`runSecretValue`, current version).
    - Once the batch has ended, each answer lands in its own transaction, under the run's lock:
      - usage and cost go on the run, with `usage_source` result.
      - end + json that parses, or end + text: the result is stored through `storeRunResult`, which results.ts now shares with `reportResult`. It is redacted with the run's secrets the same way, has `reported_by` null, and the run finishes.
      - limit: limit. refused: unclassified with DR557. An error: infra if retryable, environment otherwise. expired or canceled: infra.
      - Then settleJob runs (retry policy, dependents, gates) and the scheduler is notified.
    - A run that got no answer fails as infra, and the batch becomes `ended`.
    - Landing is idempotent: a run that already ended only gets its cost recorded, and only if it has none.
  - A batch left `submitting` for more than 30 min (the control plane died mid-call) fails its runs as infra.
- Stop: a run in a batch has no machine, so `prepareStop` cancels it at once. Its answer, when it comes, only records its cost.
- `unplacedReasons` gives a queued batch run no "no machine" reason.

## Criterion evidence

`control-plane/src/engines/agent-runtime/batches.test.ts` (isolated DB `<test db>_model_batches`, real SDK, fake API):

| Check | Evidence |
|-|-|
| 50 items go through the Batches API in one batch | 50 jobs via `submitBatch` of a `model_batch` triage job type. One tick sends one POST `/v1/messages/batches` with 50 requests whose custom_ids are exactly the 50 run ids. Params: model, prompt per item, `output_config.format` schema, no `stream`. The bearer token is the vault key. Each run is `running` with no machine. |
| Each result lands on its own run | The results come back in shuffled order. Each finished run's result is `{label: json, data: {value: {class, evidence: "failure <its own item>"}}}`. Usage is 1000/200 tokens and cost is 0.004 USD, which is Opus 5.5 at half rate. A tick before the batch ends lands nothing, and a tick after it lands changes nothing and sends nothing new. |
| Mixed outcomes | A refusal fails as unclassified with `DR557 ... cyber`. overloaded_error fails as infra, and so does an expired request. A run stopped while in the batch stays stopped and gets only its cost. The batch row ends as `ended` with 50 requests. |
| Key stays in the vault | The key is absent from all 50 run views. An answer that echoes the key is stored as `found [secret:anthropic-api-key] in the log`. |
| Refused submit | A 401 fails all 3 runs as environment, with `DR556 ... HTTP 401` and no key in the view. |

`price.test.ts` checks that the TS table equals `price.rs` and checks the batch cost and cap arithmetic.

## Migrations

`0038_model_batches` only. It was renamed from 0037 after the heads-up; it follows `0036_hub` and `0037_run_feedback` on main. Its `claim_run` is 0033's plus one line. Neither 0036 nor 0037 touches `claim_run`.

## Commands

Private DB `devrounds_test_p4_t21b`, created by hand. It was dropped and recreated after each rebase, because a DB that ran 0038 before 0037 existed would refuse the new order.

| Command | Result |
|-|-|
| `pnpm typecheck` | pass |
| `pnpm exec biome check --error-on-warnings .` | pass (509 files) |
| `pnpm test` | 641 pass, 0 fail (on 1c86e5f; after the last rebase onto c00c3a0, which only touched conventions, typecheck, biome and the batches, price and conventions tests were rerun: 70 pass) |
| `cargo clippy --workspace --all-targets -- -D warnings` | clean |
| `cargo fmt --all --check` | clean |
| `cargo test --workspace` | 296 pass, 0 fail (52 binaries); executor unchanged by this lane |

## Risks and open points

- A daily agent budget is checked when runs are sent, not between them. One batch can pass the budget by its own size, at most 1000 runs × each run's cap. Queue concurrency caps and memory needs do not apply to batch runs, which have no machine.
- A crash between the provider accepting the batch and the `in_progress` write leaves a billed batch whose answers are never read. Its runs fail as infra after 30 min. Recording the provider id needs the response, so this gap cannot be closed without an idempotency key, and the API has none.
- Stopping every run of a batch does not cancel the batch at the provider (no `cancel` call). The answers still arrive and only their cost is recorded.
- Latency: an answer can take up to 24 h, and the expiry is stored. A request that expires fails as infra, and a job whose retry_on includes infra is retried in the next batch.
- The credential used to poll is the current version of the secret the runs used. A key rotated to another account while a batch is in flight cannot read that batch: each poll fails, logs a warning and retries 60 s later, with no limit.
- The price table is duplicated in TS, guarded by `price.test.ts`. Batch cost uses the top-level usage only, and a batch sends no `fallbacks`, so there are no iterations.
- The SDK sends the key as `Authorization: Bearer` (1.14.0), not as `x-api-key`. The fake server accepts that. The live API is assumed to accept it as the SDK's default.
- Live smoke not run. It needs vault secret `anthropic-api-key` granted to provider `anthropic-api`, and a job type with `agent: {runtime: anthropic-api, model_batch: true, result: {kind: json, schema: ...}}`. Then submit a batch file of items and wait for the poll.
- New dependency: `@anthropic-ai/sdk` ^1.14.0 in control-plane.
