# P4-T03 (criterion 2): session-mode runtime, AgentEvent, ToolExecutor

Branch `lane-p4-t03b`, from main at `ece9ee8`. Commits (signed, no co-author line):

- `ef83936` Agent sessions in the executor: model client and tool executor seams, host tools scoped to the checkout
- `01f3b14` Session-mode agent runtimes: provider mode, Offer agent_session, refuse on executors without the feature

Migration: none.

## Decisions

- The session runs as a child process of the executor binary: `devrounds-executor agent-session <run dir>/agent-session.json`. `runs.rs prepare` rewrites program and args when `JobSpec.agent_session` is set, so the run loop supervises the session like any run. Timeout, stop, stall, job object, orphan sweep and output shipping work without new code. Tool processes are spawned through `WindowsRunner` (sys-windows spawn), as the executor guard test requires.
- The head stays outside and the hands go in (P6 design §G 26). The loop, the model calls, the transcript and the credential live in the session process on the host. Only tool calls go through `ToolExecutor`. `HostToolExecutor` is the only implementation for now; P6-T03 adds a container one behind the same trait.
- New crate `executor/crates/agent-session`: `AgentEvent` (serde, camelCase, the same shape as `contract.ts`), `ModelClient` (async trait, `complete(ModelRequest) -> Reply`), `ToolExecutor`, `Checkout`, `HostToolExecutor` and `run_session`.
- `ModelClient` returns a vendor-neutral `Reply` (content blocks, usage, cost, stop reason), and the loop derives the AgentEvents. Every client then reports the same events, and a client (P4-T21 anthropic-api) only maps its wire format to `Reply`. `client_for` is the registry; today it refuses every client with DR555.
- Credentials: no new secret path. The Offer carries `credential_env`, the name of the env var from the provider manifest, and never a value. `registerAgentRuntime` requires that name to match a manifest secret's `as`, so P4-T01's `secret_env` delivers it. The session reads the variable for the client and removes it from the env before any tool runs. The test checks that a shell tool sees it empty.
- Tools: `shell` (Git sh, `-c`), `read_file`, `write_file` and `list_files`. Every path goes through `Checkout::resolve`: lexical normalization, then canonicalization of the deepest existing ancestor, which must be inside the canonical root. This refuses `..`, absolute paths and junctions that point out (DR155). A refusal goes back to the model as an error tool result rather than ending the session. Output is capped at 64 KiB, and `tool_timeout_s` stops a shell call.
- Event line on stdout: `{"agent_event": AgentEvent}`. The engine parses it (`session.ts parseSessionLine`, checked against `AgentEventSchema`), so a session provider has no `parseLine`. `AgentEvent` and `Tokens` are now TypeBox schemas, and the TS type is derived from them.
- Provider mode: `AgentRuntimeProvider = CliRuntimeProvider | SessionRuntimeProvider`, discriminated by `mode`. claude-code is `cli`. A session provider declares `credentialEnv` and `model(launch)`, and its job types get `SESSION_PROGRAM` as their program.
- Agent block: `tools`, `max_turns` and `tool_timeout_s` apply only to session runtimes and are refused on cli runtimes. Session runtimes refuse `max_budget_usd` (not enforced in the loop yet), `command` and `environment`.
- Protocol: feature `agent-session` (Rust and TS FEATURES, Hello fixture) and `JobSpec.agent_session` (Offer fixture). Placement does not know a run's needs, so an executor without the feature is handled at the claim: `claimedOffer` fails the run with class `environment` and `NO_AGENT_SESSION_SUMMARY` instead of sending an Offer it would misrun. The scheduler then emits `runEvents 'changed'` after the commit and goes on claiming for that machine.
- Resume: session providers have no `resume` capability, so `resumeOf` and `agentCommand` skip it. There is no transcript persistence yet.
- `JobSpec.agent_session` is `Option<Box<AgentSession>>`, because clippy's large_enum_variant flagged `ServerMessage::Offer`.
- New codes: DR155 (tool path outside the checkout) and DR555 (the agent session could not run), added to `words.ts`, `docs/errors.md` and the AGENTS.md x5x list.

## Criterion evidence

- `executor/crates/agent-session/tests/session.rs`, `a_session_runs_shell_and_file_tools_in_the_checkout_and_refuses_a_path_outside`: a scripted fake model asks for a shell call that writes `out.txt` and prints the credential variable, a `read_file` inside the checkout, and a `read_file` of `../outside.txt`. Shell and read resolve inside the checkout, and the outside read returns a DR155 error result. The session ends with a `result` success event, exit 0. Neither the outside file's content nor the credential appears in the transcript. The output must equal `fixtures/session.jsonl` byte for byte.
- Same file, `a_junction_out_of_the_checkout_is_refused`: reads and writes through a `mklink /J` junction to outside are refused with DR155.
- `control-plane/src/engines/agent-runtime/agent-runs.test.ts`, the session-provider Offer test: the Offer carries `agent_session` (client, model, credential_env, tools, max_turns), and the run ships the same `session.jsonl` the Rust test checks. The run finishes with the fixture's sessionId, usage 250/30, cost 0.75, text result, event kinds and call_3's error tool_result, all through the existing output ingestion.
- Same file, the old-executor test: a session run claimed for an executor whose Hello lacks `agent-session` fails with class `environment` and the summary.
- Manual: `target/release/devrounds-executor.exe agent-session agent-session.json` with client `anthropic-api` prints `DR555 {"reason":"this executor has no model client anthropic-api"}` and exits 2.

## Commands and results

Run against the private DB `devrounds_test_p4_t03b` only.

- `pnpm typecheck`: exit 0
- `rtk proxy pnpm exec biome check --error-on-warnings .`: 418 files, no fixes
- `pnpm test`: 607 tests, 607 pass, 0 fail
- `cargo build --release --workspace`: ok
- `cargo clippy --workspace --all-targets -- -D warnings`: ok, after boxing `agent_session`
- `cargo fmt --all --check`: ok
- `rtk proxy cargo test --workspace`: 274 passed, 0 failed, 1 ignored (already ignored before this change)

## Conflicts with P4-T01 and P4-T13

- `executor/crates/protocol/src/lib.rs` FEATURES (`[&str; 11]`, `agent-session` last) and `control-plane/src/executor/protocol.ts` FEATURES. Both lanes append a feature, so take the union and fix the array length.
- `executor/crates/protocol/fixtures/Hello.json` (features) and `Offer.json` (job). P4-T01 likely adds `secret_env` to the same job.
- `executor/crates/core/src/job.rs` JobSpec, plus every JobSpec literal in `executor/tests/*.rs` and `store/tests/store.rs`, which gained `agent_session: None`. A new JobSpec field in P4-T01 touches the same lines.
- `executor/crates/executor/src/runs.rs prepare`, which applies the session launch after isolation, and the `executor/Cargo.toml` dependencies.
- `bins/devrounds-executor/src/main.rs`, the new `agent-session` arm.
- `control-plane/src/runs/dispatch.ts` (`offerOf`, `claimedOffer` signature) and `scheduler.ts #placeTenant`.
- `contract.ts` provider types: a new provider in another lane must add `mode: 'cli'`.
- `errors/codes.ts`, `words.ts` and `docs/errors.md`, when new codes land.
- The executor crate's `lib.rs` is unchanged; the session code lives in the new crate.

## Risks

- No model client ships yet. Every session run ends with DR555 until P4-T21 adds one in `client_for`. If T21 calls the model from the control plane rather than the executor, the client seam needs a TS mirror.
- `usd_per_run` and `max_budget_usd` are not enforced inside a session. `max_turns` is the only bound besides timeout.
- On the host, the shell tool is not contained. It runs with the run's env (minus the credential) and cwd at the checkout, but it can reach anything the executor user can. Path scoping only covers the file tools. Containment is P6-T03.
- Stall detection reads CPU, and a long model call is near zero CPU, so a tight `stall_s` can stop a session that is waiting on the model.
- An old executor's session run fails rather than being placed on another machine. A retry, if `retry_on` covers `environment`, may land on the same machine again.
- The `runs.rs` to subcommand wiring is covered only by the manual smoke, not by an automated run-loop test.
- A session job type cannot use an environment yet.
