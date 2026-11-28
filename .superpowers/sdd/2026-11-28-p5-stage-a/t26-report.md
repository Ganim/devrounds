# P5-T26 Human feedback on a run

Lane `lane-p5-t26` from `main` at `0685c99`. Signed commits:

- 69c8280 Human feedback on a run: one verdict per member, shown on the run page and counted in the indicators (P5-T26)
- (this report)

Criterion: feedback given on a run shows in indicators.

## Migration

`0038_run_feedback` (the controller renumbers at merge; 0036/0037 belong to other lanes). Table `run_feedback`:
`tenant_id`, `run_id`, `member_id`, `rating` (`good` | `bad`), `note` (1-2000 chars or null), `created_at`,
`updated_at`. Primary key `(tenant_id, run_id, member_id)`. Composite FKs to `runs (tenant_id, id)` and
`members (tenant_id, id)`, plus an index for the member FK. RLS is enabled and forced through `isolate()`. A
`live_notify('run', '', 'run_id')` trigger is added, so a verdict refreshes the run page and Metrics over the live
stream. `WATCHED` in 0035 is unchanged, since the trigger lives in 0038.

## Decisions

- **Shape.** Good or bad, plus an optional note. Each member has one verdict per run and can edit it. A PUT replaces
  the member's verdict and a DELETE takes it back. Both are idempotent, so a repeated clear does nothing.
- **Who rates.** Human members only (DR453 "Only a human member can rate a run"). An agent rating its own run would
  grade the work it is measured on.
- **When.** Only ended runs (`TERMINAL`). A live run answers DR351. The run page shows the section only for ended runs.
- **Scope.** Reads and writes go through `loadRunView(trx, runId, projectKey)`. A run in another project or tenant
  answers DR201, as `GET /runs/:id` does. No new error code was added.
- **Routes.** `GET|PUT|DELETE /api/projects/:key/runs/:id/feedback` in `api/run-routes.ts`. They use member auth.
  Writes go through `mutateIdempotent`, which handles `Idempotency-Key`, the cookie guard and the action header
  (`run.feedback.set` / `run.feedback.clear`). The GET answer is `{ run, entries[] }`, with the caller's own entry
  first (`mine: true`).
- **Indicators.** `IndicatorRow` gains `rated` and `ratedBad`, counted per local period and job type over the same
  ended, non-cached runs as the other figures. `rated` counts runs with at least one verdict. `ratedBad` counts runs
  where at least one member said bad, so a complaint is never outvoted. The share is `ratedBad / rated`. The
  `devrounds indicators` CLI line now shows `rated bad X/Y`.
- **Web.**
  - The run page has a Feedback section under the outcome card. It has Good and Bad buttons with thumbs icons (the
    selected one is primary or danger, with `aria-pressed`), a note textarea, and "Save note" when the note changed.
    Clicking the selected rating again clears it. Other members' verdicts are listed below.
  - Metrics gains a "Rated bad" stat ring and a Feedback table per job type: runs, rated, rated bad with %, and a
    progress bar with the same warn/danger thresholds. Each job type links to `#/runs?jobType=`.
  - Only tokens and existing primitives are used, so light and dark follow the existing pairs.
- **No CLI verb** for rating, the same as retry in P5-T13. The route is enough for an agent-free flow, and a
  `devrounds run rate` verb can come later.

## Results

| Check | Result |
| --- | --- |
| `pnpm typecheck` | pass |
| `rtk proxy pnpm exec biome check --error-on-warnings .` | pass (485 files) |
| `pnpm test` (private DB `devrounds_test_p5_t26`) | 634 pass, 0 fail |
| `node --test "web/src/**/*.test.ts"` | 25 pass, 0 fail |
| `node build.ts` (web/) | exit 0 |
| cargo | not run: no Rust touched |
| Browser check of the pages | not run (no lane started) |

New test: one case in `control-plane/src/runs/indicators.test.ts`. It covers per-job-type `rated`/`ratedBad`,
any-bad semantics, an edit replacing the verdict, note trimming, clear, DR453 for an agent, DR351 for a queued run,
and DR201 across tenants. The existing full-row assertion gained `rated: 0, ratedBad: 0`. `contract.test.ts` covers
the three new endpoints and the `run` topic mapping.

## Risks

- **Verdicts follow the run's finish period.** A verdict given days later raises the count of the period the run
  ended in, so a past period's figures can change after the fact.
- **Cached runs.** These can be rated, but the indicators skip them, as they do for every other figure.
- **Any-bad rule.** One member who rates everything bad sets the share. Per-member counts are not shown in Metrics,
  only on the run page.
- **The live trigger sends with project ''.** Every project of the tenant refetches `run` queries on a verdict
  (cheap, and the same as `run_steps`/`run_results`).
- **No visual check in a browser.** The UI was built from existing primitives, but it was not rendered at 1280/390 in
  either theme.

## Likely conflicts

These files have additive edits: `db/migrations/index.ts`, `db/schema.ts`, `api/run-routes.ts`,
`runs/indicators.ts` (+ test), `cli/commands.ts` (indicators line), `web/src/data/contract.ts`, `resources.ts`,
`topics.ts`, `ui/icons.tsx`, `features/runs/RunPage.tsx` and `features/metrics/MetricsPage.tsx`.
