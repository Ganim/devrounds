# P4-T03 (criterion 2): session-mode runtime, AgentEvent, ToolExecutor

Branch `lane-p4-t03b`, rebased onto main at `1a3ac04`, which includes P4-T01, P5-T02, P5-T12, P4-T13, P2-T34 and conventions v3. Commits are signed and have no co-author line:

- `19e0909` Agent sessions in the executor: model client and tool executor seams, host tools scoped to the checkout
- `80c9688` Session-mode agent runtimes: provider mode, Offer agent_session, refuse on executors without the feature
- `1624238` A session run takes its model credential only from the Offer's secret_env
- `9b69531` Report (first version)
- `82eb9bc` Session runs keep the usd_per_run cap; box the Offer in ServerMessage
- This report's update follows those commits.

Migration: none.

## Decisions

- **Session process.** The session runs as a child process of the executor binary: `devrounds-executor agent-session <run dir>/agent-session.json`. `runs.rs prepare` rewrites program and args when `JobSpec.agent_session` is set, so the run loop supervises the session like any other run. Timeout, stop, stall, job object, orphan sweep and output shipping work without new code. Tool processes are started through `WindowsRunner` (sys-windows spawn), as the executor guard test requires.
- **Head outside, hands in (P6 design §G 26).** The loop, the model calls, the transcript and the credential live in the session process on the host. Only tool calls go through `ToolExecutor`. `HostToolExecutor` is the only implementation for now; P6-T03 adds a container one behind the same trait.
- **New crate.** `executor/crates/agent-session` holds `AgentEvent` (serde, camelCase, the same shape as `contract.ts`), `ModelClient` (an async trait with `complete(ModelRequest) -> Reply`), `ToolExecutor`, `Checkout`, `HostToolExecutor` and `run_session`.
- **Model client seam.** A `ModelClient` returns a vendor-neutral `Reply` (content blocks, usage, cost, stop reason), and the loop derives the AgentEvents from it. Every client therefore reports the same events, and a client such as P4-T21's anthropic-api only maps its wire format to `Reply`. `client_for` is the registry; today it refuses every client with DR555.
- **Credential.** It travels only through P4-T01's `secret_env`.
  - The Offer's `agent_session.credential_env` names the variable and never carries a value.
  - `registerAgentRuntime` ties that name to a manifest secret's `as`, and dispatch asks the vault for every manifest secret.
  - Dispatch (`credentialRefusal`) and the executor (`session_launch`) both refuse a session whose `credential_env` is not one of the run's `secret_env` names.
  - The session reads the variable for the client and removes it from the env before any tool runs.
- **Redaction.** The session's stdout goes to the run's `stdout.raw` like any run's, so the executor's redactor (built from `Offer.secret_env`) and the gateway's apply unchanged. The engine parses session lines after `redact`, as it does CLI lines.
- **Budget.** A session-mode dispatch originally dropped the run's per-run cap, because `launch.maxBudgetUsd` only reached the CLI command. Found in review and fixed in `82eb9bc`.
  - `agent_session` now carries `max_budget_usd`, the lower of the agent's `max_budget_usd` and the budget's `usd_per_run`.
  - The executor's loop ends the session with outcome `limit` once the reported cost reaches the cap, before it runs the tools the reply asks for.
  - A capped session whose client prices no reply ends with an error (DR555 on stderr) instead of running uncapped.
  - Job types may now set `max_budget_usd` on a session runtime.
- **Tools.** The tools are `shell` (Git sh, `-c`), `read_file`, `write_file` and `list_files`.
  - Every path goes through `Checkout::resolve`: lexical normalization, then canonicalization of the deepest existing ancestor, which must be inside the canonical root. This refuses `..`, absolute paths and junctions that point out (DR155).
  - A refusal goes back to the model as an error tool result and does not end the session.
  - Output is capped at 64 KiB, and `tool_timeout_s` stops a shell call.
- **Event lines.** The session writes `{"agent_event": AgentEvent}` on stdout. The engine parses it (`session.ts parseSessionLine`, checked against `AgentEventSchema`), so a session provider has no `parseLine`.
- **Provider mode.** `AgentRuntimeProvider` is a union of cli and session providers, discriminated by `mode`. claude-code is `cli`. Cli runtimes refuse `tools`, `max_turns` and `tool_timeout_s`. Session runtimes refuse `command` and `environment`.
- **Protocol.**
  - Feature `agent-session` is the 13th of FEATURES, after `adopt`. `JobSpec.agent_session` appears in the Offer fixture.
  - An executor without the feature is refused at dispatch (`sessionRefusal`), before any secret is resolved. The run fails with class `environment` through P4-T01's `refuseRun`, which also withdraws it and wakes its waiters.
  - The same check runs in `pendingOffers`.
- **Hand-over (P4-T13).** An adopted session run keeps working, so there is no DR554 refusal.
  - The session is an ordinary leader process of the run's job object, so its tool processes are in that job too.
  - It writes to `stdout.raw`, which the successor reads from the hand-over cursor, with the predecessor's redactor.
  - It already holds its credential in its own env and depends on nothing in its parent executor.
  - Refusing hand-over would block upgrades for as long as any session runs, and sessions are long. The cost of this choice is a risk listed below.
- **Offer boxing.** `ServerMessage::Offer` is `Box<Offer>`. With `secret_env` and `agent_session` the Offer passed clippy's `large_enum_variant` threshold, and lint allows are refused outside sys-windows. `AgentSession` implements `Eq` by hand, because the budget is an `f64` and JSON carries no NaN.
- **Error codes.** The new codes are DR155 (tool path outside the checkout) and DR555 (the agent session could not run), recorded in `words.ts` and `docs/errors.md`. AGENTS.md is main's, since its generated x5x block now names ranges.

## Criterion evidence

- **Shell, read and refusal.** `executor/crates/agent-session/tests/session.rs`, `a_session_runs_shell_and_file_tools_in_the_checkout_and_refuses_a_path_outside`.
  - A scripted model asks for a shell call that writes `out.txt` and prints the credential variable, a `read_file` inside the checkout, and a `read_file` of `../outside.txt`.
  - The shell call and the first read resolve inside the checkout; the outside read returns a DR155 error.
  - The session ends with a success result.
  - Neither the outside file nor the credential reaches the transcript.
  - The output equals `fixtures/session.jsonl` byte for byte.
- **Junction.** Same file, `a_junction_out_of_the_checkout_is_refused`: DR155 through a `mklink /J` junction.
- **Budget.** Same file, `a_capped_session_stops_at_its_budget`. With a cap of 0.5 and a reply costing 0.6, the session ends `limit` without running the requested tool or asking for a second turn. With an unpriced reply it ends `error`.
- **Control-plane session test.** `control-plane/src/engines/agent-runtime/agent-runs.test.ts`, the session test.
  - The job type has `max_budget_usd: 3` and a `usd_per_run: 2` budget.
  - The model key is a vault secret granted to the provider.
  - The Offer carries `agent_session` with `max_budget_usd: 2` and `secret_env` with `TEST_MODEL_KEY`.
  - The run ships `session.jsonl` plus a line printing the credential, and finishes with the fixture's session id, usage, cost, text result and tool events.
  - The stored log shows `[secret:test-model-key]` and never the value.
- **Old executor.** Same file, the old-executor test: the session run fails with class `environment`.
- **Manual smoke.** `devrounds-executor.exe agent-session <spec>` with an unknown client prints DR555 and exits 2. This was run before the rebase; the subcommand did not change since.

## Commands and results

All runs used the private DB `devrounds_test_p4_t03b` only; it needed no recreation after the rebase.

| Command | Result |
|-|-|
| `pnpm typecheck` | exit 0 |
| `rtk proxy pnpm exec biome check --error-on-warnings .` | 452 files, no fixes |
| `pnpm test` | 620 tests, 620 pass |
| `cargo build --release --workspace` | ok |
| `cargo clippy --workspace --all-targets -- -D warnings` | ok |
| `cargo fmt --all --check` | ok |
| `rtk proxy cargo test --workspace` | 285 passed, 0 failed, 1 ignored (already ignored on main) |

## Rebase resolutions

- **FEATURES** (Rust and TS) and the Hello fixture: main's 12 entries, then `agent-session`.
- **`runs.rs prepare`:** main's `prepare(&run, &job, &secrets, &run_dir, &env)`, then `session_launch` with the secrets.
- **`dispatch.ts`:**
  - Kept main's `DispatchContext`, `Refusal` and `refuseRun`; dropped this lane's `refuseOffer`.
  - Added `sessionRefusal`, `credentialRefusal` and `dispatchSecrets`, used by `claimedOffer` and `pendingOffers`.
- **`scheduler.ts`:** main's version, which already wakes changed runs.
- **`engine.ts`:** `redact(line.text)`, then `parseLine` or `parseSessionLine`.
- **Error files:** `codes.ts` and `words.ts` keep main's DR554 alongside DR555, and `docs/errors.md` is regenerated.
- **AGENTS.md:** main's, so no codes were added to the generated line.
- **Tests:** `handover.rs` JobSpec literal gained `agent_session: None`. The agent-runs harness now shares a KEK vault between the scheduler and the server.

## Risks

- **No model client yet.** Every session run ends with DR555 until P4-T21 adds one in `client_for`. If T21 calls the model from the control plane instead of the executor, the client seam needs a TS mirror.
- **Budget enforcement depends on the client.** The cap is only as good as the cost the client reports, and it is checked after each reply, so one reply can overshoot it. A client that reports no cost cannot run capped.
- **Executor image pinned by sessions.** A session process runs the executor image it was started from. During `devrounds-executor upgrade`, a session started by an executor running from the service exe keeps that file in use. The upgrade's copy onto the service exe then fails after its retries; the upgrade itself still completes, and the task's next start runs the old binary until the next upgrade. Fixing this means launching sessions from a non-service copy, or retrying the replace later. I did not do either in this lane.
- **Shell not contained.** On the host the shell tool runs with the run's env (minus the credential) and cwd at the checkout, but it can reach anything the executor user can. Path scoping covers only the file tools; containment is P6-T03.
- **Stall.** Stall detection reads CPU, and a long model call uses almost none, so a tight `stall_s` can stop a session that is only waiting on the model.
- **Old executors.** A session run on an executor without the feature fails instead of moving to another machine; a retry may land on the same machine again.
- **Test coverage.** The wiring from `runs.rs` to the subcommand, and the executor-side credential check, are covered only by code review and the manual smoke, not by a run-loop test.
- **Not supported yet.** A session job type cannot use an environment, and there is no resume or transcript persistence.
