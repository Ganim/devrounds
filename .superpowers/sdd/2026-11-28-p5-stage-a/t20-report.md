# P5-T20 Environments and worktrees view

Lane `lane-p5-t20` from `main` at `abe710c`. No migration, no protocol or executor change.

## Criteria (added before coding, events 1168-1170)

1. The Environments page lists, per machine, every worktree the project's runs and gates used: path, last run, last gate (head, dirty), what is running there now, and the lane its latest environment reading saw with each unit's state and URLs.
2. A worktree's panel starts a run of any project job type pinned to that machine and cwd, so lane and worktree actions (start, stop, remove a worktree) are tenant job types and the engine names no tool.
3. The page refreshes on run and gate events over the live stream and reads in light and dark themes.

## Decisions

- **Source of the inventory.** P4-T12 gave DevRounds one reading per run: `runs.environment`, the lane the probe saw just before the run started. DevRounds never scans a machine's disk, so a worktree here is what its runs and gates used: a machine plus a cwd, keyed by `normalizeCwd` (the gate lock's key), so `C:/x` and `c:\x\` are one worktree. The newest spelling is shown, so a `run start --cwd` copied from the page lands in the same worktree. A worktree no run touched is not listed. That is the gap to cx-env's scan (row 48).
- **Server.** `control-plane/src/environments/inventory.ts` (`environmentsView`) and `GET /api/projects/:key/environments` in `view-routes.ts`. Per project, inside `withTenant` via `run(ctx)`. Each worktree carries its run count, live runs (offered, admitted, running; up to 20), last run, last gate, the latest environment reading with the run that read it, and last activity. The answer also lists the project's job type keys for the panel. Live worktrees sort first, then by last activity; the list stops at 200.
- **Actions are runs (parity rows 47-48).** cx-env's slot actions (start, stop, restart services, preserve, kill, regenerate) and worktree delete/sweep are tool-specific. Here the panel's "Run here" starts any project job type with `POST /runs`, pinned to the worktree's machine and cwd. That is the same route as `devrounds run start --machine`, sent with `x-devrounds-action: run.start` and an Idempotency-Key. A tenant defines `lane-stop`, `worktree-remove` and the rest as job types, and the engine names none (manifesto §4). Recorded decision for P5 criterion 4: per-slot preserve/regenerate and the bulk delete with pause/resume/cancel are dropped as engine features. Bulk cleanup is a batch of such runs (`devrounds batch submit`), and a "remove" job type owns its own safety checks.
- **Web.** `#/environments` (Operate group, `git-branch` icon, under More on phones) and `#/environments/:id` (detail beside the list). The id is `<machine id>:<cwd key>`, percent-encoded in the hash. The list groups worktrees by machine as ListCards: a status dot (live, or the last run's tone), the path and branch, a meta line, and a lane state badge. The panel reads the same query as the list, so the two never disagree. It shows key values, the lane card (provider, mode, when read and by which run, error, units table), running runs and "Run here". The `run` and `gate` live topics refresh `environments`.
- **Unit URLs.** These come from probe output on the machine, so only `http:`/`https:` URLs become links (`safeUrl`). Anything else, such as a `javascript:` URL, renders as text.
- **Themes.** Only primitives and semantic tokens are used, and the panel CSS is layout only, so light and dark both follow the existing token pairs. Lane and unit states map to tones in `features/environments/worktrees.ts`. An unknown provider word reads neutral.

## Results

| Check | Result |
| --- | --- |
| `pnpm typecheck` | pass |
| `rtk proxy pnpm exec biome check --error-on-warnings .` | pass (481 files) |
| `pnpm test` (private DB `devrounds_test_p5_t20`) | 630 pass, 0 fail |
| `node --test "web/src/**/*.test.ts"` | 25 pass, 0 fail |
| `node build.ts` (web/) | exit 0 |
| cargo clippy / fmt / test | not run: no Rust touched |

New test: `control-plane/src/environments/inventory.test.ts`. It covers spelling merge, live first, the latest lane reading, the run count, job types and tenant isolation. A broken merge or a tenant leak here would be silent and costly. `contract.test.ts` covers the two new endpoints (`environments`, `startRun`) against registered routes.

Setup note: `pnpm install` with the global virtual store on (`pnpm_config_enable_global_virtual_store=true` in this shell) broke `@fastify/websocket` type augmentation (gateway.ts TS2353). Reinstalling with it off fixed it. No repo change.

## Risks

- **Seen, not scanned.** A worktree that no run or gate used is missing. One removed from disk stays listed until it falls out of the 200 most recent. The lane shown is the last reading, and its age is on the card.
- **Query cost.** Three of the queries aggregate over all placed runs of the project (index `runs_project_queued` covers the project filter, not the group). That is fine at today's volume. A large project would want a time window or a materialized last-seen table.
- **Unpinned actions.** "Run here" can start any job type in any listed worktree. A destructive job type relies on its own checks. The panel's only guard is that the live runs are visible right above the button.
- **Project scope.** A cwd used by two projects shows in each project's view separately.

## Likely conflicts

`web/src/app/routes.ts`, `main.tsx`, `Shell.tsx` (`NAV_ICONS`), `ui/icons.tsx`, `data/contract.ts`, `data/resources.ts`, `data/topics.ts` and `api/view-routes.ts`. All are additive.
