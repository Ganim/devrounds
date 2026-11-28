# P5-T14 report (plan board: tasks kanban and task panel)

Branch `lane-p5-t14` from `main` (2829b02), worktree `devrounds-lanes/p5-t14`. `devrounds task start P5-T14` done
(event 1144). Not done, not pushed, no criterion checked (check at merge with the merged commits as evidence).

## Criteria added (events 1141-1143)

1. On the board (#/board) a phase's tasks sit in state columns; dragging a card to another column, or the arrow keys
   on its grip, moves the task through POST /tasks/:key/transition with an optimistic update, and a refused move
   (DR301, DR302, DR303, DR104) puts the card back and shows the server's text.
2. Column order, collapsed columns and the order of cards within a column are member prefs (board.*), so they show
   the same on another device.
3. The task panel (#/board/<task>, aside or bottom sheet) shows and checks criteria with evidence, adds links, renames
   the task (PATCH /tasks/:key) and lists the task's events and runs; checked at 1280 and 390 px in dark and light.

## Commits

- `ce48c66` Filter events by task and runs by task for the web task panel
- `f73f743` Plan board: tasks kanban by state with drag moves, member-pref layout and a task panel
- (README commit with this report)

## What changed

- Control plane (additive, no migration): `GET /events?taskKey=<key>` (`listEvents` filter) and
  `GET /runs?task=<key>` (`listRuns` joins the job's task). An unknown key lists nothing. Tests: one new test in
  `api.test.ts`, two assertions in the existing run filter test.
- `web/src/data/planning.ts` (new, not resources.ts, to keep that shared file untouched): `usePlanWrites()` with
  transition, rename (PATCH /tasks/:task), criterion check and link add, each a `useWrite` with an optimistic update of
  the cached plan and refresh of plan, events and runs. `contract.ts`: four write endpoints, `PATCH` in the method union,
  `MutationJson`. No topics.ts change: `plan` already refreshes plan and events, `run` refreshes runs.
- `web/src/lib/board.ts` (+ test): column order normalisation, card sort by the member order, `moveCard` that keeps
  the order of keys not on screen (other phases), collapse toggle.
- `features/planning/BoardPage.tsx`: Toolbar (phase select, Columns dialog), Kanban of state columns, ListCard cards
  (key + title, assignee, criteria x/y, blocked by, criteria progress edge, "Move to" menu). Columns dialog:
  SortableList of columns with a Toggle per column. Prefs `board.columns` `{order, collapsed}` and `board.cards`
  `{state: keys[]}` through `useMemberPref`.
- `features/planning/TaskPanel.tsx`: header with rename button, state select, facts (KeyValues), criteria with Check
  (evidence kind + value dialog), links with Add dialog, runs (newest 10) and events (newest 50) of the task.
- `features/planning/task-writes.tsx`: `useTaskMove` (transition; DR104 opens a reason dialog and resends; any other
  refusal reverts and toasts code + text + hint), `TextDialog`.
- `ui/`: Kanban columns can be `collapsed` (narrow, vertical title, still a drop target) with an `onToggle` chevron;
  the row is flex instead of grid so a collapsed column is narrow. ListCard `wrap` (title/meta wrap instead of
  ellipsis). Icons `kanban`, `pencil`.
- `app/`: routes `board` (`/board`, nav plan group, phone "More") and `task` (`/board/:task`, master board); PAGES
  entries; `ToastProvider` mounted around the app (it was not mounted before). Shell nav icon for board.
- `PhasePage.tsx`: `Links` exported for the panel. README: board and task panel paragraph.

## Decisions

1. No rule is copied to the web. Allowed moves, DR302/DR303/DR304 and the reason requirement stay in
   `planning/rules.ts`; the board sends the move and reacts to the answer. DR104 opens the reason dialog and resends,
   so blocking, cancelling and reopening ask for a reason only because the server said so. Cost: one refused request
   before the dialog on those moves.
2. Columns are the five task states. Columns from runs/PRs (cx-env's process/PR stage columns, bulk bar, column
   drawer) belong to P5-T18 with P4-T10/P4-T11 data; "configurable columns" here is order + collapse.
3. Card order is a member pref per state column, not a server concept; a moved column's list is rewritten with the
   keys on screen and keeps, after them, keys of other phases.
4. Default scope: the first open phase with work in progress, else the first open phase; `?phase=all` and
   `?phase=none` (unphased findings) are in the select. The scope is in the URL, so the board beside an open task keeps
   it (shell memory).
5. Board is in the phone "More" sheet: the bar holds 4 entries (routes.test) and changing it is a nav decision outside
   this task.
6. Rename sends the fixed reason "Renamed on the board" (editTask requires one); the event shows the old and new
   title in its data.
7. The card's status square is dropped (the column says the state) so titles have room; titles wrap.
8. A failed pref save toasts "Board layout not saved"; a refused transition also puts the card order back.

## Checks

- `pnpm typecheck` ok. `rtk proxy pnpm exec biome check --error-on-warnings .` 456 files clean.
- `pnpm test` on the private DB `devrounds_test_p5_t14`: 620/620. `node --test "web/src/**/*.test.ts"`: 22/22.
- `node build.ts` (web/) ok: app.js 95 KB.
- Flows against a local control plane on the private DB (`t14-out/local-server.ts`, port 4997, real Better Auth
  session, cookie writes with `x-devrounds-action`), Playwright (cx-env playwright-core, Edge) `t14-out/flows.mjs`:
  36/36 ok. Drag todo->in progress moves it; todo->done refused DR301, done with an open criterion DR303, start with an
  open blocker DR302, each card back with the server text in a toast; drag to blocked asks the reason and blocks;
  ArrowRight on a grip moves to the next column, ArrowUp reorders, `board.cards` saved; collapse and column reorder
  saved in `board.columns` and shown the same in a fresh browser context (another device); card opens
  `#/board/<task>` with the card selected; panel lists runs and events; criterion checked with note evidence, a bad
  commit evidence refused DR101; link added; rename updates the panel, the card and the events; state select to blocked
  asks the reason, Esc leaves the task as it was; Esc closes the panel; `?phase=all` shows other phases; phone 390 px
  dark and light: no page-wide overflow, card tap opens the sheet; no page or console errors.
- Live data preview (`t14-out/serve-live.mjs` on 4995, GETs only, writes refused locally): board, all phases and two
  task panels at 1280 and 390 px, dark and light: 16/16 ok (cards present, theme applied, no overflow, no spinner
  left). The live server does not have the new filters yet, so the panel's runs/events sections there answer DR101
  until this merges.
- Both servers stopped afterwards. Screenshots and scripts: `.superpowers/sdd/2026-11-28-p5-stage-a/t14-out/`
  (ignored, not committed).

## Likely conflicts

- `web/src/app/routes.ts` (RouteName union and ROUTES), `app/main.tsx` (PAGES, imports, ToastProvider wrap),
  `app/Shell.tsx` (NAV_ICONS): P5-T13 adds routes and may mount ToastProvider too; keep one provider.
- `web/src/data/contract.ts` (endpoints, Endpoint method union): T13 adds ops writes there.
- `web/src/ui/icons.tsx`, `ui/patterns/Kanban.*`, `ui/patterns/ListCard.*`: line-level.
- `control-plane/src/api/view-routes.ts` (runs querystring) and `api/routes.ts` (events querystring): T13 may touch
  the runs list for run actions.
- `README.md` web view paragraph.

## Risks

- The Kanban row is now flex; the gallery's Kanban sample still renders (not checked visually in the gallery).
- With 200+ tasks in `?phase=all` every card renders; fine at today's size, windowing later if the plan grows.
- `board.cards` grows with every key ever ordered; prune when it nears the 64 KiB pref limit.
