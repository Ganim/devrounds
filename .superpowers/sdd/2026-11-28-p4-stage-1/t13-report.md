# P4-T13 report: executor hand-over on upgrade

Branch `lane-p4-t13` (worktree `devrounds-lanes/p4-t13`), rebased onto `main` at ece9ee8 (P4-T12, P4-T03).

## What it does

`devrounds-executor upgrade <binary> [--unsigned]` replaces the running executor without stopping its runs:

1. It checks the signature (`--unsigned` skips the check) and copies the binary to `<home>/bin/devrounds-executor-<ms>.exe`, so a running image is never overwritten.
2. It asks the running `run` over its private pipe (`\\.\pipe\devrounds-executor-<hash of home>`, current-user DACL, no remote clients) to start `<copy> supervise --take-over`.
3. The new supervisor starts `run --supervised --take-over`, which sends `take_over`. The old `run` refuses it unless the caller is a child of the supervisor it started. It then stops taking Offers and drops unspawned runs without events, as for a withdrawal. For each running run it does a final drain: `UnitLog::finish`, segments into the outbox, no seal. It duplicates the job and leader handles into the new process and writes the `handover` rows (store schema 2) in one transaction. It replies, waits for the confirmation and exits with code 4. Its supervisor exits on code 4.
4. The new `run` waits for the home lock (30 s) and takes the hand-over rows; a row is always taken, so a stale one never survives a start. It adopts each run that has both a row and handles: no `RunStarted`, the timeout counts from the leader's FILETIME start, and the output reads on from the cursor (offsets, shipped_through, tail, steps). Every other run goes to the orphan pass. It connects with `Hello.adopted` (feature `adopt`; the control plane logs it), then serves the pipe. The new supervisor takes `supervise.lock` once the old one is gone.
5. `upgrade` waits until a new pid answers `status` as connected. It then copies the binary over `<home>/bin/devrounds-executor.exe`, so the task's next start runs it, and deletes older upgrade copies. `service install|uninstall` now also stops processes running from those copies.

DR554 `Hand-over refused: {reason}.` is in codes.ts, words.ts, docs/errors.md and AGENTS.md. There is no control-plane migration.

## Commits

a9cb30a handles, pipe, store schema 2 · 2cc62b1 fmt · c0d437b runner adopt · 3f291ff run-loop hand-over/adopt · 9301696 Hello.adopted · 8959b82 `upgrade` + DR554 · 135c11f fmt · 915b362 `upgrade` creates `<home>/bin` · 24cf9f8 e2e upgrade scenario.

## Tests

- `cargo build --release --workspace`: OK.
- `cargo test --workspace`: all pass, including `executor/tests/handover.rs` (one RunStarted, Exited 0, contiguous seq, lines 1..80 once each) and the store schema-2 test.
- `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings`: clean.
- After the rebase: `pnpm typecheck` and `biome check --error-on-warnings .` clean; `pnpm test` (private DB devrounds_test_p4_t13) 605/605; `cargo test --workspace` passed twice.
- `pnpm e2e`: PASS (243 s after the rebase). Two earlier post-rebase runs failed in the conventions scenario with DR312 (the check result reached the control plane before RunStarted) while another lane loaded the machine; offer→admitted and admitted→started took 1-3 s in those runs. That race is in the conventions scenario, not in T13 code, and it passed on rerun. The upgrade scenario ran a 300-line/15 s job, upgraded mid-run, and the run finished under the new pid with every line once; the machine stayed connected.
- `devrounds gate run` was not run, as instructed. The live executor and scheduled tasks were not touched.

## Rebase onto main ece9ee8

- runs.rs: main's `Launch { output, environment }` is kept and `follow` takes it next to the new `Start`; `RunStarted` carries `environment` on a spawned run, and an adopted run passes `environment: None` (its `RunStarted` came from the old process). The stall watch and the hand-over arm sit side by side in the `select!`, and the `Ending` keeps `stall_summary`.
- FEATURES (protocol lib.rs, protocol.ts, Hello.json): 11 entries, ending `environment`, `stall`, `adopt`.
- executor lib.rs: `mod environment` and `pub mod handover` (both `#[cfg(windows)]`); e2e job-type list has `lane.yaml` and `upgrade.yaml`.
- tests/handover.rs: JobSpec gains `environment_probe: None, stall_s: None`.
- No store schema collision: main did not touch the executor store schema, so it stays at 2. No migration.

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
