# P5-T15 System view: memory by category, consumers, admission

Lane `lane-p5-t15` from `main` at `ece9ee8`. No migration: the report is stored whole in `machines.last_report` (jsonb).

## Decisions

- **Source of the numbers.** The executor reads the whole process table with one `NtQuerySystemInformation(SystemProcessInformation)` call (`sys-windows/src/usage.rs::process_memory`). Each process is measured by `WorkingSetPrivateSize`, the counter behind Task Manager's Memory column. The call needs no process handles, so it also covers protected and system processes. The 208-byte x64 layout of the entry is asserted at compile time.
- **Categories.** There are four structural categories that the engine owns:
  - `executor`: the executor process, plus its supervisor parent when that parent has the same image name.
  - `runs`: every descendant of the executor.
  - `system`: session 0, meaning services and the kernel's own processes.
  - `apps`: everything else.

  The data categories come from rules in `executor/crates/executor/memory-categories.json`, which is embedded in the binary: `agents` and `lanes` (whole process trees), `containers`, `browsers`, `node` and `editors` (image name). A home can replace the rules with `<home>/memory-categories.json`. A file that does not parse is logged and the embedded rules stay in force. Engine code contains no tool names (manifesto §4/§5).
- **Classification precedence** (first match wins):
  1. executor
  2. a descendant of the executor (runs)
  3. the nearest tree rule on the process or an ancestor
  4. an image rule
  5. session 0 (system)
  6. apps

  A parent link is trusted only when the parent started no later than the child. This guards against Windows reusing a pid. The walk stops at 64 levels and on cycles.
- **Payload.** `MachineReport.memory` holds `{categories[{category, bytes, processes}], top[{name, category, bytes, processes}]}`. The top list has 12 entries, with processes grouped by category and lowercase image name. It is about 1 KB per report.
- **Cadence.** Figures are still read every 5 s. Memory by category is read on every second reading, so every 10 s, which is the report interval. Each report therefore carries a reading no older than about 10 s. Between readings the last one is kept.
- **Protocol flag.** The feature name is `memory-categories` in `FEATURES`, and the field is optional on both sides (serde default, skipped when none; `Type.Optional` in TypeBox). An old executor omits it. The control plane stores `memory: null` and the page says the executor should be upgraded. This follows the `acked_through` precedent: the executor always sends the field, and the control plane does not need to check the feature before reading it.
- **API.** `GET /api/system` (member auth, tenant RLS) returns `{machines[{id, name, executorVersion, reportAt, connected, figures, memory, admission{freeBytes, reserveBytes, reservedBytes, roomBytes, waiting[]}}], queued}`. Room is free − kept free − reserved by runs that are offered or admitted. `waiting` lists those runs with their project, job type, need and latest `run_delays` row. `queued` counts runs that no machine has taken yet. The server code is `control-plane/src/machines/system.ts` and `control-plane/src/api/system-routes.ts`.
- **Web.** A new System page (`web/src/features/system/`) is reached at the `#/system` route. It sits in the Operate nav group with a `gauge` icon, and on phones it is under More, because the phone bar already holds 4 entries. Each machine section shows:
  - rings for memory, CPU and commit, with cx-env's thresholds (warn from 75 %, danger from 90 %)
  - runs running and the executor's private bytes
  - memory by category as a segmented bar and a table, ending with "Kernel, drivers and cache" (in use − Σ processes) and "Available"
  - the top consumers
  - admission (free, kept free, reserved, room) and the runs waiting, with their delay reason and position in line

  The page uses only primitives from `web/src/ui`, data from `useSystem()`, and layout-only CSS on top of tokens. Categories map to the existing tones instead of a new series palette, so tokens.test still holds. Category labels live in `features/system/memory.ts`. A category the page does not know shows its raw name with the neutral tone.

## Task Manager comparison

**Method.** The release executor from this lane (`executor/target/release/devrounds-executor.exe`) was run by hand with `run`, not as the service, in a throwaway test home. It was paired with a control plane started on port 4994 against the lane's private test DB (`devrounds_test_p5_t15`). For each sample, the script waited for a new report on `/api/system` and then read Windows' own numbers right away. Windows' numbers were:

- `Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate` (Task Manager's Memory column), keyed by `IDProcess`, without the `_Total` instance
- `Win32_Process` for the parent, session and creation time

Those were classified independently in JS with the same rules file. The run used no live server, live executor or Scheduled Task, and Kaspersky did not interfere. The script was not committed; it lived in the session scratchpad.

Six consecutive reports were taken on 2026-11-28 between 20:28:29 and 20:29:19 UTC, with 95.8 GB of RAM and about 70.5 GB in use. In each cell the value in parentheses is the process count.

Sample 3 (typical):

| Category | Executor report | Windows (WorkingSetPrivate) | Diff |
| --- | ---: | ---: | ---: |
| containers | 5452 MB (20) | 5452 MB (20) | -0.0 % |
| system | 5126 MB (169) | 5123 MB (169) | 0.1 % |
| browsers | 3838 MB (117) | 3828 MB (117) | 0.3 % |
| apps | 2089 MB (203) | 2086 MB (210) | 0.2 % |
| agents | 1821 MB (71) | 1850 MB (73) | -1.6 % |
| node | 666 MB (11) | 666 MB (11) | -0.1 % |
| lanes | 139 MB (6) | 139 MB (6) | 0.0 % |
| editors | 27 MB (4) | 27 MB (4) | 0.2 % |
| executor | 4 MB (1) | 2 MB (1) | +2 MB |
| runs | 1 MB (1) | 1 MB (1) | 0.0 % |
| all processes | 19162 MB | 19174 MB | -0.1 % |

Diff per category across all six samples:

| Category | s1 | s2 | s3 | s4 | s5 | s6 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| containers | 0.2 % | -0.0 % | -0.0 % | 0.0 % | -0.0 % | -0.0 % |
| system | -0.0 % | 0.9 % | 0.1 % | 0.0 % | -0.0 % | 0.1 % |
| browsers | 1.7 % | -0.1 % | 0.3 % | -0.4 % | -0.0 % | -1.3 % |
| apps | 1.5 % | -3.6 % | 0.2 % | -0.3 % | 3.9 % | 1.5 % |
| agents | 1.3 % | -1.7 % | -1.6 % | -1.6 % | **20.9 %** | -1.4 % |
| node | **58.7 %** | 5.0 % | -0.1 % | -0.1 % | **19.6 %** | -0.3 % |
| lanes | 0.0 % | 0.0 % | 0.0 % | 0.0 % | 0.0 % | 0.0 % |
| editors | -0.0 % | 0.0 % | 0.2 % | 0.1 % | -0.1 % | 0.0 % |
| executor | +2 MB | +2 MB | +2 MB | +2 MB | +2 MB | +2 MB |
| runs | 0.0 % | 0.0 % | 0.0 % | 0.0 % | 0.0 % | 0.0 % |
| all processes | 4.0 % | -0.1 % | -0.1 % | -0.3 % | 3.3 % | -0.2 % |

**Result.** In samples 2, 3, 4 and 6, every category is within 10 % of Windows and the total is within 0.3 %. Samples 1 and 5 differ only in `node` and `agents`, and the process counts differ too (node 20 vs 15 in sample 1, agents 80 vs 89 in sample 5). Processes started and exited during the up to 10 s between the executor's reading and the Windows reading. This is a gap between two snapshots, not a classification error: the same processes carry the same bytes. The `executor` row is a constant 2 MB above Windows. It is the executor's own private working set measured while it reads, which includes the 1 MB process-table buffer. That is absolute noise at this scale and not a percentage worth reading.

An earlier run read `system` at -80 %. That was a bug in the measurement script: the perf class's `_Total` instance carries `IDProcess` 0, so the script added the sum of every process to pid 0. Excluding `_Total` fixed it, and the executor code did not change.

## Results

| Check | Result |
| --- | --- |
| `pnpm typecheck` | pass |
| `rtk proxy pnpm exec biome check --error-on-warnings .` | pass |
| `pnpm test` (private DB `devrounds_test_p5_t15`) | 606 pass, 0 fail |
| `node --test "web/src/**/*.test.ts"` | 17 pass |
| `node build.ts` (web/) | exit 0 |
| `cargo build --release --workspace` | pass |
| `cargo clippy --workspace --all-targets -- -D warnings` | clean |
| `cargo fmt --all --check` | clean |
| `cargo test --workspace` | all pass, 1 ignored (pre-existing) |

New tests (each passes the `writing-tests` bar: silent and costly if broken):

- `sys-windows` `process_table_reads_every_process` checks the FFI layout against `process_usage` and pid 4.
- `executor` `memory.rs` has 3 unit tests: precedence, the supervisor, and the pid-reuse/cycle guard.
- `control-plane` `system-routes.test.ts` covers the shape, room, the latest delay, queued and tenant isolation.

Fixtures `Hello.json` and `MachineReport.json` gained the feature and a `memory` object, and both sides' fixture tests cover them.

### After the rebase onto main `830b9c3`

The conflicts were resolved by keeping main's side and adding this task's lines. `FEATURES` is now 14 in Rust and TS: main's 13, then `memory-categories`. This also covers `Hello.json`, the `handover` import and the `HOME_WAIT` constant in `serve.rs`, and the secrets route next to the system route in `server.ts`. In `main.tsx` and `resources.ts`, the P5-T13 pages sit alongside the System page.

After the rebase:

- typecheck: pass
- biome `--error-on-warnings`: pass (475 files)
- `pnpm test` on the private DB: 629 pass
- web tests: 25 pass
- web build: exit 0
- clippy `-D warnings`: clean
- fmt: clean
- `cargo test --workspace`: 289 pass, 0 fail

## Risks

- **Tool names in the data file.** The rules file names agent, browser and container images. This is data, overridable per home, and not engine code, but it will need updates as tools change.
- **Orphaned runs.** Runs are found through the ppid tree. A run whose executor died, and which an orphan sweep has not yet reaped, falls into a rule category or into `apps`.
- **Snapshot gap.** A reading is at most about 10 s older than the report. Process churn is attributed with that delay, as seen in samples 1 and 5.
- **Repeated tones.** Ten categories share the tone set, so some categories have the same color. The table labels tell them apart.
- **Run link.** The run link in the admission table opens `#/runs/<id>`. That resolves within the selected project only, so a waiting run of another project needs a project switch.
- **The `_Total` pitfall.** Any future perf-counter comparison must exclude `_Total`.

## Likely conflicts

- **P4-T13 (rebase):**
  - `FEATURES` in `protocol/src/lib.rs` and `protocol.ts`; the array length changes
  - `fixtures/Hello.json`
  - the `MachineReport` literals in `executor/tests/connection.rs` and `replay.rs` (`memory: None`)
  - `serve.rs` (the `Figures` struct, now `Clone`)
- **P5-T12 (feature pages):** `routes.ts`, `main.tsx`, `Shell.tsx` (`NAV_ICONS`), `ui/icons.tsx`, `data/contract.ts` and `data/resources.ts`. All additive one-liners.
- **P5-T02 (SSE):** `control-plane/src/api/server.ts`, the register line and its comment.
