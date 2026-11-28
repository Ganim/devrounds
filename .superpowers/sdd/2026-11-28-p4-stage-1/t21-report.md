# P4-T21 report: anthropic-api provider for judgment and triage jobs

Branch `lane-p4-t21`, from `main` at 830b9c3. Not pushed, not merged, gate not run, task not marked done. No call went to the real API and no real key was used.

## What shipped

The executor's session mode (P4-T03) has a second model client, `anthropic-api`. It is in `executor/crates/agent-session/src/anthropic/` and calls the Messages API itself over HTTP, using ureq, which was already in the workspace. The control plane registers a session provider of the same id in `control-plane/src/providers/anthropic-api/provider.ts`, so a job type picks it with `agent.runtime: anthropic-api`.

- Request (`wire.rs`): `POST /v1/messages` with `anthropic-version: 2026-10-21`. The body sets `stream: true`, `thinking: {type: "adaptive"}` (no `budget_tokens`), `max_tokens` 64000 and top-level `cache_control: {type: "ephemeral"}` (automatic caching). The default model is `claude-opus-5-5`; a job type's `agent.model` overrides it. Tools go out as `{name, description, input_schema}`. A json result's schema goes out as `output_config.format: {type: "json_schema", schema}`, so the final text matches it.
- Server-side fallback: the client sends `fallbacks: "default"` and the `server-side-fallback-2026-07-01` beta only for the models the docs list (Fable 5.2/5.1/5, Opus 5.5, Opus 5, Sonnet 5.5). It applies the documented history rule: thinking, redacted_thinking, connector_text and tool_use blocks before the last `fallback` block are dropped, and the `fallback` block itself stays.
- Stream (`wire.rs` `Accumulator`): SSE events fold into one reply. Usage comes from `message_start` and is overlaid by each `message_delta`, where usage is cumulative. Tool input is parsed when its block stops. Thinking and any unknown block are kept verbatim as `Block::Opaque` and echoed back on the next turn. An `error` event is retryable when it is overloaded_error, api_error or rate_limit_error.
- Stop reasons: end_turn, tool_use and stop_sequence continue the loop. max_tokens and model_context_window_exceeded end it as `limit`. `refusal` ends the session with outcome `error` and DR557 (with `stop_details.category`), and no tool runs. Anything else is fatal.
- Retries (`mod.rs`): up to 4 attempts with doubling delay. Retried: connection errors, 408/409/429/5xx (529 included), and retryable stream errors. `x-should-retry` and `retry-after` (capped at 60 s) are honoured. A final failure is DR556 with the status, `type: message` and `request-id`.
- Cost (`price.rs`): the per-model rates were read from the pricing page on 2026-11-28. The cost sums `usage.iterations` when fallback produced several attempts, because top-level usage covers only the last one. It covers the 5m/1h cache-write split, the Haiku 5.5 long-prompt tier and the 1.1x `inference_geo: "us"` multiplier. An unknown model has no price, so a session with `max_budget_usd` refuses it through the existing DR555 check.
- Credential: the manifest declares secret `anthropic-api-key`, delivered as `ANTHROPIC_API_KEY` through `secret_env`. The client reads it only from the run's env, which the session already strips from the tools. It is held in `Zeroizing<String>` and never appears in an error, a log line or a request body.
- Protocol: `agent_session.result_schema` is an optional field. It is set by `sessionSpec` from the launch and is in the Offer fixture shared by the Rust and TS protocol tests.
- Errors: DR556 (model call failed) and DR557 (model declined), in the 5x5 range next to DR555. `docs/errors.md` was regenerated.

## Criterion evidence

| Criterion | Evidence |
|-|-|
| 1. A triage job returns schema-valid JSON recorded as the run result | `executor/crates/agent-session/tests/anthropic.rs` `a_session_calls_a_tool_then_answers_with_schema_json` runs a full session against a local fake server: a tool turn, then a JSON answer. It asserts the request carries `output_config.format.schema`, the echoed thinking block and the tool_result. `control-plane/.../agent-runs.test.ts` "an anthropic-api triage run: ..." covers the control-plane side: the Offer carries the schema in `agent_session.result_schema`, and the JSON answer becomes the run's `json` result. Not done: a run on a real failure log against the real API (live smoke below). |
| 2. Tokens, cache reads and cost per run, counted against the budget | The Rust test asserts usage `{tokensIn 1100, tokensOut 60, cacheRead 3000, cacheWrite 2000}` and cost 0.0162 across two replies. `price.rs` unit tests cover the iteration sum, the Haiku long-prompt tier and an unknown model. The control-plane test asserts usage and cost land on the run. Budget accounting is the P4-T03 path, unchanged. |
| 3. Bulk triage of 50 items through the Batches API | Not done (out of the brief's scope). |
| 4. The key never leaves the vault | The Rust test asserts the key is absent from every request body and from the session's whole stdout and stderr. The control-plane test asserts the key reaches only `secret_env` and is absent from the Offer's job and from the run view. |

Also tested: a 529, then a broken stream, then success (3 requests, success); a 400 is DR556 with the request id and is not retried; a refusal ends `error` with no tool run, and its tokens still count; a missing key is DR555.

## Commands

Private DB `devrounds_test_p4_t21` (created by hand; `test-support/db.ts` does not create it).

| Command | Result |
|-|-|
| `pnpm typecheck` | pass (after reinstalling without the global virtual store, see risks) |
| `pnpm exec biome check --error-on-warnings .` | pass |
| `pnpm test` | 629 pass, 0 fail |
| `cargo clippy --workspace --all-targets -- -D warnings` | clean |
| `cargo fmt --all --check` | clean |
| `cargo test --workspace` | 292 pass, 0 fail (52 test binaries) |

## Risks and open points

- Live smoke not run. It needs vault secret `anthropic-api-key` (scope tenant or project, environment `default`), granted to provider `anthropic-api`, and a job type with `agent: {runtime: anthropic-api, result: {kind: json, schema: ...}}`. Run it on a real failure log with a small `max_budget_usd`.
- Batches API (criterion 3) is not built.
- Placement: the P6 design puts the anthropic-api provider in the control plane. Following the brief, it runs in the executor's session. The key therefore reaches the executor host, like the claude-code CLI's key, and stays out of the tools' env.
- Cap overshoot: the cap is checked between replies, so one reply can overshoot it. At most that is 64000 output tokens, about $1.28 on Opus 5.5.
- Effort is not exposed, so Opus 5.5 runs at the API default.
- `eager_input_streaming` is off on purpose: buffered tool input is validated as JSON by the API, and the session has no schema validator of its own.
- Haiku 4.5 and older models reject adaptive thinking. A job type naming one gets a 400 (DR556). Models outside the price table are unpriced, so a capped run refuses them.
- Long replies: a call can stream for minutes. The read timeout is 300 s idle per read. A job type's `stall_s` must be set high enough, because the session writes no event while one reply streams.
- Environment: with `pnpm_config_enable_global_virtual_store=true`, the worktree's `@fastify/websocket` had no `fastify` peer link, and `tsc` failed in `executor/gateway.ts`. This is not caused by this change; `main` typechecks in the main checkout. A reinstall with the global virtual store off fixed it.
