# P4-T13 report: executor hand-over on upgrade

Branch `lane-p4-t13` (worktree `devrounds-lanes/p4-t13`), from `main` at efc601f.

## What it does

`devrounds-executor upgrade <binary> [--unsigned]` replaces the running executor without stopping its runs:

1. It checks the signature (`--unsigned` skips the check) and copies the binary to `<home>/bin/devrounds-executor-<ms>.exe`, so a running image is never overwritten.
2. It asks the running `run` over its private pipe (`\\.\pipe\devrounds-executor-<hash of home>`, current-user DACL, no remote clients) to start `<copy> supervise --take-over`.
3. The new supervisor starts `run --supervised --take-over`, which sends `take_over`. The old `run` refuses it unless the caller is a child of the supervisor it started. It then stops taking Offers and drops unspawned runs without events, as for a withdrawal. For each running run it does a final drain: `UnitLog::finish`, segments into the outbox, no seal. It duplicates the job and leader handles into the new process and writes the `handover` rows (store schema 2) in one transaction. It replies, waits for the confirmation and exits with code 4. Its supervisor exits on code 4.
4. The new `run` waits for the home lock (30 s) and takes the hand-over rows; a row is always taken, so a stale one never survives a start. It adopts each run that has both a row and handles: no `RunStarted`, the timeout counts from the leader's FILETIME start, and the output reads on from the cursor (offsets, shipped_through, tail, steps). Every other run goes to the orphan pass. It connects with `Hello.adopted` (feature `adopt`; the control plane logs it), then serves the pipe. The new supervisor takes `supervise.lock` once the old one is gone.
5. `upgrade` waits until a new pid answers `status` as connected. It then copies the binary over `<home>/bin/devrounds-executor.exe`, so the task's next start runs it, and deletes older upgrade copies. `service install|uninstall` now also stops processes running from those copies.

DR554 `Hand-over refused: {reason}.` is in codes.ts, words.ts, docs/errors.md and AGENTS.md. There is no control-plane migration.

## Commits

85b6e7e handles, pipe, store schema 2 · 2894fa5 fmt · 3a68b13 runner adopt · 1ddf4e7 run-loop hand-over/adopt · 8505351 Hello.adopted · 309f7cb `upgrade` + DR554 · 061513e fmt · 77750b6 `upgrade` creates `<home>/bin` · c139d6b e2e upgrade scenario.

## Tests

- `cargo build --release --workspace`: OK.
- `cargo test --workspace`: all pass, including `executor/tests/handover.rs` (one RunStarted, Exited 0, contiguous seq, lines 1..80 once each) and the store schema-2 test.
- `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings`: clean.
- control-plane `pnpm typecheck`, `pnpm lint`: clean. `pnpm test` (private DB devrounds_test_p4_t13): 559/559.
- `pnpm e2e`: PASS (276 s). The upgrade scenario ran a 300-line/15 s job, upgraded mid-run, and the run finished under the new pid with every line once; the machine stayed connected.
- `devrounds gate run` was not run, as instructed. The live executor and scheduled tasks were not touched.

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
- Merge with current main (f89f07b) conflicts in control-plane/src/executor/protocol.ts, executor/crates/executor/src/{lib.rs,runs.rs}, executor/crates/protocol/{src/lib.rs,fixtures/Hello.json} and scripts/e2e/executor.e2e.ts; codes.ts, words.ts and docs/errors.md auto-merge.
