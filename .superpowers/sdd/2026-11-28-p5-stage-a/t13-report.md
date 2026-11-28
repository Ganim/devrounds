# P5-T13 report: ops pages

Branch `lane-p5-t13` (worktree `devrounds-lanes/p5-t13`, from `main` at 2829b02). Signed commits:

- cf12e10 Add gate and batch lists, a run retry route and schedule definitions in the view
- 49c7319 Add gates, batches, schedules, metrics and findings pages with run, queue and schedule actions

## Criteria added (unchecked; checked at merge)

1. From the web view a member stops a live run, retries an ended run, pauses or resumes a schedule and changes a queue's priority and caps; each write carries x-devrounds-action and Idempotency-Key and runs the same service as the CLI.
2. GET /gates and GET /batches list a project's rows newest first with keyset paging, and POST /runs/:id/retry answers DR201 for a run of another project (test).
3. Gates, schedules, batches, metrics and findings each have a web page (gate and batch detail in the aside) that renders at 1280 and 390 px in dark and light with no console error.

## What shipped

Control plane (no migration):

- `GET /gates` (filters `state`, `gate` key; keyset paging) and `GET /batches` (keyset paging) in `api/view-routes.ts`, each row with its jobs counted by state.
- `POST /runs/:id/retry` in `api/run-routes.ts` calls the existing `retryRun` (`runs/record.ts`). `retryRun` takes an optional `projectKey` and loads the run view first, so another project's run answers DR201.
- `ScheduleView` now carries `cwd`, `queue` and `machine`. `PUT /schedules/:key` replaces the whole definition, so the web needs them to pause or resume without losing fields.

Web:

- New pages: `#/gates` (state filter, `?gate=` filter from Metrics), `#/gates/:id` (aside: failure summaries, head/dirty/batch/times, checks table that explains why a queued check waits), `#/batches`, `#/batches/:id` (aside: jobs table), `#/schedules` (pause/resume), `#/metrics`, `#/findings`.
- Actions: Retry/Stop on the run page (Stop asks to confirm), queue edit dialog on Queues (priority, concurrency, per-machine cap), batch links from Jobs.
- Live refresh: the `job`, `run`, `queue` and `gate` topics in `data/topics.ts` now also refresh the new queries.
- Supporting changes: a `ToastProvider` mounted in `main.tsx`, new Lucide icons, and `lib/ops.ts` count helpers with 3 tests.

## Decisions

- Findings live in the plan group, after Conventions. They are planning tasks (F-NNNN with a source key), and the page reads `plan.unphased`, so it adds no route.
- Metrics shows window totals plus trends per period, using the existing `/indicators` and `/indicators/gates`. Per job type percentiles stay on Balance, so the page does not duplicate them.
- Schedule creation and editing stay in the CLI (`schedule set` takes a file-like definition). The web only toggles `enabled`, sending the full definition with action `schedule.pause` or `schedule.resume`, and updates optimistically.
- Stop uses the Button's built-in second-click confirm, as cx-env's destructive buttons do. Retry navigates to the new attempt.
- Every new route is in the `more` placement on phone. The bottom bar is unchanged.

## Results

- `pnpm typecheck`: pass.
- `rtk proxy pnpm exec biome check --error-on-warnings .`: clean, 460 files.
- `pnpm test` on the private DB `devrounds_test_p5_t13`: 622/622 pass.
- `node --test "web/src/**/*.test.ts"`: 23/23 pass.
- `node build.ts`: ok, `app.js` 101 KB.
- Playwright with Edge headless against a local control plane on the private DB (port 4989; script refuses any other DB):
  - 13 routes × 1280/390 × dark/light: no overflow, no left spinner, no error box, theme applied.
  - The only console error is `/favicon.ico` 404. It is pre-existing: web has no favicon on main.
  - Interactions all pass: schedule pause, persist across reload, resume; queue cap validation and save; retry opens attempt 2; stop, after the confirm, shows Retry; failed-gate filter, aside, and Esc back to the filtered list; Metrics gate link filters Gates.
  - Every write carried `x-devrounds-action` and an `Idempotency-Key`.
- Wide tables (gate checks in the aside, run trend at 390 px) scroll horizontally inside their card, as other tables do.

## Gaps (no backend feature, rendered what exists)

- No queue pause. It needs a column plus a `claim_run` change. Queue actions are limited to priority and caps.
- No run "prioritize" and no schedule "fire now".
- Retry has no CLI verb. The new route reuses `retryRun`; a `devrounds run retry` verb would be a follow-up.
- PR delivery metrics depend on P4-T11; Metrics covers runs, gates and checks only.

## Likely conflicts with P5-T14 / P5-T15 / P4

- Shared files with additive edits:
  - `web/src/app/routes.ts`: new route entries.
  - `web/src/data/contract.ts`: new types and endpoints.
  - `web/src/data/resources.ts`: new hooks.
  - `web/src/app/Shell.tsx`: `NAV_ICONS` and `detailTitle`.
  - `web/src/app/main.tsx`: `PAGES`, `selectedId`, and the `ToastProvider` wrap. P5-T14 may also mount one.
  - `web/src/ui/icons.tsx`: added icons.
- `web/src/data/topics.ts`: query names were appended to existing topic arrays, so these lines were changed rather than added.
- Modified existing pages: `RunPage.tsx`, `QueuesPage.tsx`, `JobsPage.tsx`.
- Service changes: `retryRun` signature (optional 3rd param, backward compatible) and `ScheduleView` gains three keys. Both affect `schedule list` JSON consumers additively.
