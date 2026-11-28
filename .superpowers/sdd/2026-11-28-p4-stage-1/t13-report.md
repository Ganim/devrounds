# P4-T13 report: executor hand-over on upgrade

Branch `lane-p4-t13` (worktree `devrounds-lanes/p4-t13`), rebased onto `main` at 9a06820 (P4-T12, P4-T03, P4-T01, P5-T02).

## What it does

`devrounds-executor upgrade <binary> [--unsigned]` replaces the running executor without stopping its runs:

1. It checks the signature (`--unsigned` skips the check) and copies the binary to `<home>/bin/devrounds-executor-<ms>.exe`, so a running image is never overwritten.
2. It asks the running `run` over its private pipe (`\\.\pipe\devrounds-executor-<hash of home>`, current-user DACL, no remote clients) to start `<copy> supervise --take-over`.
3. The new supervisor starts `run --supervised --take-over`, which sends `take_over`. The old `run` refuses it unless the caller is a child of the supervisor it started. It then stops taking Offers and drops unspawned runs without events, as for a withdrawal. For each running run it does a final drain: `UnitLog::finish`, segments into the outbox, no seal. It duplicates the job and leader handles into the new process and writes the `handover` rows (store schema 2) in one transaction. It replies, waits for the confirmation and exits with code 4. Its supervisor exits on code 4.
4. The new `run` waits for the home lock (30 s) and takes the hand-over rows; a row is always taken, so a stale one never survives a start. It adopts each run that has both a row and handles: no `RunStarted`, the timeout counts from the leader's FILETIME start, and the output reads on from the cursor (offsets, shipped_through, tail, steps). Every other run goes to the orphan pass. It connects with `Hello.adopted` (feature `adopt`; the control plane logs it), then serves the pipe. The new supervisor takes `supervise.lock` once the old one is gone.
5. `upgrade` waits until a new pid answers `status` as connected. It then copies the binary over `<home>/bin/devrounds-executor.exe`, so the task's next start runs it, and deletes older upgrade copies. `service install|uninstall` now also stops processes running from those copies.

Secrets (P4-T01): a run's Offer values are zeroed once it spawns, so the successor cannot rebuild its redactor from them and re-fetches nothing. The old `run` puts each run's redaction forms (`Redactor::to_handover`: form and marker pairs) into the `Handed` reply on the pipe, next to the handles. They stay in memory, cross only the current-user pipe to the verified successor, and never go into the store's `handover` row: its cursor holds only tail lines and step names, which are already redacted. `HandedHandles`' Debug prints only the form count. The successor rebuilds the redactor (`Redactor::from_handover`) and redacts the adopted run's segments, steps, tail and summary as the old process did. So runs with `secret_env` are handed over, not refused. The exposure does not change: the run's own environment already holds the values for the same user.

DR554 `Hand-over refused: {reason}.` is in codes.ts, words.ts, docs/errors.md and AGENTS.md. There is no control-plane migration.

## Commits

dacfa86 handles, pipe, store schema 2 · 3353ed5 fmt · 91adf5e runner adopt · 0afcad2 run-loop hand-over/adopt · 69cc9d5 Hello.adopted · 717f80e `upgrade` + DR554 · e5b5885 fmt · 919fb25 `upgrade` creates `<home>/bin` · 5396e48 e2e upgrade scenario · 376e8dc adopted runs keep redacting.

## Tests

- `cargo build --release --workspace`: OK.
- `cargo test --workspace`: all pass, including `executor/tests/handover.rs` (one RunStarted, Exited 0, contiguous seq, lines 1..80 once each) and the store schema-2 test.
- `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings`: clean.
- After the rebase: `pnpm typecheck` and `biome check --error-on-warnings .` clean; `pnpm test` (private DB devrounds_test_p4_t13) 605/605; `cargo test --workspace` passed twice.
- `pnpm e2e`: PASS (243 s after the rebase). Two earlier post-rebase runs failed in the conventions scenario with DR312 (the check result reached the control plane before RunStarted) while another lane loaded the machine; offer→admitted and admitted→started took 1-3 s in those runs. That race is in the conventions scenario, not in T13 code, and it passed on rerun. The upgrade scenario ran a 300-line/15 s job, upgraded mid-run, and the run finished under the new pid with every line once; the machine stayed connected.
- After the rebase onto 9a06820: `cargo build --release --workspace`, `clippy -D warnings` and `fmt --check` clean. `cargo test --workspace` passed twice. `pnpm typecheck` and `biome check --error-on-warnings .` clean, `pnpm test` 615/615. `pnpm e2e` PASS on the first run (240 s): conventions passed without DR312, and the upgrade run finished under the new pid with all 300 lines once each.
- `devrounds gate run` was not run, as instructed. The live executor and scheduled tasks were not touched.

## Rebase onto main ece9ee8

- runs.rs: main's `Launch { output, environment }` is kept and `follow` takes it next to the new `Start`; `RunStarted` carries `environment` on a spawned run, and an adopted run passes `environment: None` (its `RunStarted` came from the old process). The stall watch and the hand-over arm sit side by side in the `select!`, and the `Ending` keeps `stall_summary`.
- FEATURES (protocol lib.rs, protocol.ts, Hello.json): 11 entries, ending `environment`, `stall`, `adopt`.
- executor lib.rs: `mod environment` and `pub mod handover` (both `#[cfg(windows)]`); e2e job-type list has `lane.yaml` and `upgrade.yaml`.
- tests/handover.rs: JobSpec gains `environment_probe: None, stall_s: None`.
- No store schema collision: main did not touch the executor store schema, so it stays at 2. No migration.

## Rebase onto main 9a06820 (P4-T01 vault, P5-T02 SSE)

- output.rs: `OutputTail::spawn(…, redactor, resume)`, both kept.
- runs.rs: `run_once` builds the redactor from `Offer.secret_env` and returns `Outcome`, redacting the ending of `Outcome::Ended`. `run_offer` takes the redactor. `Launch` carries `output`, `environment` and `redactor`. A spawned run's `RunStarted.environment` goes through `redacted_reading`. `follow` passes the redactor to the tail and to `hand`, which stores it in `Handed`. `adopt` takes the predecessor's `Redactor` and redacts the ending.
- FEATURES: 12 entries, ending `environment`, `stall`, `secret-env`, `adopt` (protocol lib.rs, protocol.ts, Hello.json).
- e2e imports: `basename, join` from node:path plus main's `Readable`.
- tests/handover.rs: the Offer carries a secret, and the fixture (new `--print-prefix-var`) starts every line with it. The test asserts that all 80 lines arrive as `[secret:handover-key]line N`, that no event carries the value and that the store record holds none. With an empty redactor on the successor it fails.
- P5-T02 (migration 0035) did not conflict; T13 still has no migration.

## Live-upgrade procedure (controller)

1. Merge, build release, sign the exe (Authenticode).
2. One-time: the live executor predates T13 and has no pipe, so `upgrade` returns DR554. While idle, run `service install` once with the new exe.
3. Start a synthetic run of about 10 minutes that prints periodically (e.g. `roadmap/fixtures/job-types/upgrade.yaml` with a longer count).
4. `devrounds-executor upgrade <signed exe>`.
5. Check that the run finishes and is not orphaned, the log seq is contiguous with no duplicate lines, the control-plane log shows one session switch plus "executor took over running runs", the processes run from `bin\devrounds-executor-<ms>.exe`, and `bin\devrounds-executor.exe` has been replaced.

## Risks

- Task Scheduler's job object may end the successor if breakaway is denied (the fallback spawns without breakaway). Must be checked live.
- Kaspersky may kill the stamped copy if it is unsigned; `--unsigned` is for tests only.
- Adopted runs are not counted by admission until they end. Footprint p50/p95 cover only the time after the hand-over.
- A partial line at the moment of hand-over is split into two records.
- Hand-over during the 5-minute trigger window can race a trigger. The last hand-over is not shown in GET /api/machines.
