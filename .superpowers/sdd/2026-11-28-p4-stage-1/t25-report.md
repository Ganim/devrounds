# P4-T25 report: conventions regex budget test and gate-check timeout under load

Branch `lane-p4-t25` (worktree `devrounds-lanes/p4-t25`), from main at 0685c99. Commits are signed and have no
co-author line. Migration: none. Rust: not touched.

## Flake 1: examples budget blamed the wrong rule

Reproduced before the fix: with 48 burn threads (`burn.mjs`, 32 logical CPUs), 6 of 11 runs of
`examples-check.test.ts` failed. Each failure had the same diff: the issue was at `/rules/0/check/forbid` (the
harmless `TODO` rule) instead of `/rules/1`. The reason text matched.

The cause was in the product code, `control-plane/src/conventions/examples-check.ts`, which got two things wrong:

- The budget timer started at the worker's `online` event, which fires before the worker has loaded
  `examples-worker.ts` and `examples.ts`. Under load the module loading used up the 100 ms, and rule 0 got the blame.
- The blamed rule came from the result messages the parent had already handled. If the parent's event loop wakes
  with both the timer and the rule-0 result pending, Node runs timers before it handles the message port, so rule 0
  still gets blamed.

The fix:

- The worker posts `{ ready: true }` once its modules have loaded, and the parent starts the timer on that message.
  A slow start now only adds time and never uses up the budget.
- The worker writes the index of the rule it is on to a shared `Int32Array` (`Atomics.store`) before running the
  rule. The parent reads it with `Atomics.load` when the budget runs out or the worker dies, so a queued message can
  no longer shift the blame.

The test is unchanged: same 100 ms budget, same `deepEqual`, same event-loop tick check. The comment in
`examples.ts` was updated because the budget no longer depends on how fast the worker starts.

## Flake 2: gate-check 120 s timeout in the e2e

In the failed P4-T23 run 1, check `a` of gate 2 should run 4 s. It ended with `failureClass: timeout`,
`durationMs: 148120` and `exitCode: 0`. `exit::outcome` reports code 0 only for a leader that exited on its own: a
job terminated while the leader was still running reports SIGKILL, and a Ctrl-C reports SIGINT. 148 s is about
120 s plus the 16 s stop bound plus the outbox latency. So the leader exited normally, but the executor did not see
its exit report before the 120 s timer fired.

I found no executor bug by reading `runs.rs` and `runner-windows/src/unit.rs` (supervise, track, sweep), and the
executor home of that run was already deleted, so the cause is not proven. Plausible causes are file writes held up
by a CPU-starved antivirus filter, or a starved supervisor task.

The fix is in `roadmap/fixtures/job-types/gate-check.yaml`: `timeout_s` went from 120 to 600, with a comment giving
the reason. 600 s is 150 times the longest check. A check that really hangs still fails its gate with class
`timeout`, so a hang still shows up, only up to 8 minutes later.

## Validation (private DB devrounds_test_p4_t25, e2e port 4997)

| Command | Result |
|-|-|
| `pnpm typecheck` | exit 0 |
| `rtk proxy pnpm exec biome check --error-on-warnings .` | 482 files, no fixes |
| `pnpm test` (no load) | 633 tests, 633 pass |
| `examples-check.test.ts` x11, 48 threads, before the fix | 6 fail (blamed `/rules/0`) |
| `examples-check.test.ts` x20, 48 threads, after the fix | 20 pass, 0 fail |
| `pnpm e2e`, started with 48 threads for 1500 s | PASS, 1790 s total; see below |
| cargo checks | not run, no Rust touched |

Only one load run was allowed for the e2e, and it did not test the gate under load. The worktree's
`cargo build --release` was cold and took 1500 s under the burn, so every scenario, the gate at 1630 s included, ran
after the burn had ended. The e2e passes with the change, but the 600 s timeout has not been run at full CPU. All
burn processes were stopped; none is left.

`devrounds gate run` was not run; nothing was merged or pushed and no live service was touched.

## Risks

- The cause of the 120 s gate-check timeout is not known. If it is an executor problem (a leader's exit report
  arriving late), the longer timeout makes it rarer and does not fix it. Opening a finding for it is recommended
  (not done here, because that needs the live control plane).
- The gate-check timeout at full CPU is untested, for the reason above. A load run needs a warm release build first.
- The examples budget can still blame rule 0 if the worker thread gets no CPU for the whole budget between `ready`
  and starting rule 1. That never happened in 20 runs at 100 ms, and the production budget is 1000 ms.
