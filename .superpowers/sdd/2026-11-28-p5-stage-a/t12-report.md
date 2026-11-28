# P5-T12 report (stage A, port existing pages onto the new structure)

Branch `lane-p5-t12` from `main` (ece9ee8). Started with `devrounds task start P5-T12`. Not done, not
pushed, no criterion check recorded (record it at merge with the merged commits as evidence).

## What changed

- Every page in `web/src/features/` (roadmap, phase, balance, history, conventions, machines, queues, jobs, runs, run)
  is built on `ui/` primitives and patterns only: Table, Badge, Segmented, Select, Input/Field, Card, Banner,
  EmptyState, ProgressBar, LogView, Pager, plus the new pieces below. No feature has a `style` prop, a feature CSS
  file or a legacy class name (`muted`, `pill`, `mono`, `card`, `error`, `toggle`, `filters`, `evidence`, `link`...).
- `ui/legacy.css` is deleted; `style.css` imports tokens.css and base.css only. Nothing needed it after the port: the
  Login form moved onto Card/Field/Input/Button (`app/login.css` centres it), the boot "Loading..." is a Spinner, and
  the legacy resets in `shell.css` (`main`, `nav a.active`) and `Table.css` (border, background, th transform) went
  with it.
- New in `ui/` (exported from `ui/index.ts`, shown in the gallery under "Page layout" and "Graph (lazy)"):
  - primitives: `Stack` (vertical flow with a token gap, `as="ul"` for bullet-less lists), `Text` (`muted`, `small`,
    no margins), `CodeBlock` (a command or failure summary, `tone="danger"`).
  - patterns: `Section` (heading + actions + muted meta line, `level={3}` nests), `Toolbar` (filter row that wraps),
    `KeyValues` (a record's label/value pairs in a table-like frame), `Graph` (dagre + React Flow, lazy).
  - `ProgressBar` segments take tone `rest` (todo = plain surface); bars in a table cell keep 140 px min width.
  - `Table`: `dr-nowrap` cell class beside `dr-num` (both one line), for dates and durations.
  - `LogView`: `height` is now a maximum, so a 3-line log does not draw a 480 px box.
- `web/build.ts`: one esbuild call for both entries with `splitting: true` and `chunks/[name]-[hash]`. React Flow and
  dagre load on first graph render. Initial JS: app.js 78 KB + shared chunks 254 KB minified (about 102 KB gzip), before
  a single bundle; GraphCanvas chunk 300 KB loads on the phase page only. CSS stays one file per entry (Graph.tsx,
  loaded eagerly, imports React Flow's stylesheet).
- `features/inline-style.test.ts`: fails a `style={...}` or `style:` in features/ unless it is an object literal whose
  keys are all geometry (width/height and min/max, top/left/right/bottom, transform, flexBasis, gridColumn/Row); a
  spread, a custom property or a non-literal style fails too. Checked against main's pages: it reports the 11 inline
  styles they had (marginTop, marginRight, the graph node's fontSize/padding/background/color/border...).

## Decisions

1. Tables stay tables. Runs, jobs, machines and balance are tabular with 7-12 columns; ListCard would drop columns or
   links (phase blocked-by links cannot sit inside a card link). The Table frame scrolls sideways on a phone, as T09
   accepted. Card lists are for the new pages (P5-T13+), not a port.
2. Empty lists show `EmptyState` instead of an empty table header plus a muted line (history, jobs, runs, machines,
   queues). Visual change only.
3. Severity and state tones: conventions `block` danger, `warn` warn, else idle; `active` ok, `proposed` info; machine
   connected ok / offline idle (with a dot); job state through `runTone`; task graph nodes solid in their tone when
   started, soft tint for todo/cancelled, dashed ghost for other-phase blockers. Same mapping the legacy `.pill` and
   graph colors had.
4. Feature links use `#/runs/<id>`, and the runs list carries its filters (`#/runs/<id>?state=..`), so the list beside
   the aside keeps them without the shell's per-load memory. The `/run/:id` alias stays: README (now updated to
   `#/runs/<id>`) and old bookmarks used it.
5. Run log through `LogView` (windowed, follows the tail, no wrapping, horizontal scroll) instead of `pre.log`; "more"
   is a ghost Button.
6. Dates are still absolute (`when()`), not the relative `<Time>`: that would change what the pages say.
7. Graph is a generic `ui/patterns` piece (nodes with id/label/tone/fill, edges), the task-to-node mapping stays in
   `features/planning/DependencyGraph.tsx`, so ui never sees TaskView.
8. No `data/` change at all (parallel T02/T15).

## Checks

- `rtk proxy pnpm exec biome check --error-on-warnings .`: 433 files, clean.
- `pnpm typecheck`: ok (also at the first commit alone).
- `node --test "web/src/**/*.test.ts" "scripts/**/*.test.ts"`: 38/38 (2 new).
- `node build.ts`: ok.
- Control-plane DB tests not run: no control-plane change, so no private test DB was created.
- Visual: `web/dist` served on 127.0.0.1:4988 by `t12-out/serve.mjs` (T07's server: GETs only, forwarded with the CLI
  token, session stubbed); Playwright (cx-env's playwright-core 1.61, Edge headless). `shots.mjs`: 15 routes (roadmap,
  phase P5 and P1, balance, history, conventions, machines, queues, jobs, runs, runs?state=failed, a run, a failed run
  with filters, the `#/run/<id>` alias, the sign-in form) x {1280, 390 mobile emulation} x {dark, light} = 60 pages:
  no page errors, no console errors, no horizontal overflow, no danger banner, no spinner left after 3 s, theme
  applied, graph nodes present on P5. `interact.mjs`: state and job-type filters write the hash, run links keep the
  filters, the run opens in the aside with its log, Esc returns to the filtered list, jobs last-run link opens the
  run, balance Daily/Weekly, queue link filters runs and "clear" removes it, phone row opens the bottom sheet
  (390x776) and Esc closes it: 12/12 ok. The preview server was stopped afterwards (4988 refuses).
- The live control plane restarted once during the first run (ECONNREFUSED on 4992, back within minutes); the serve
  script now answers 502 instead of crashing, and the full run was repeated afterwards.
- Screenshots and scripts: `.superpowers/sdd/2026-11-28-p5-stage-a/t12-out/` (ignored, not committed).

## Risks and likely conflicts

- `web/src/ui/index.ts` (new exports) and `web/build.ts` (splitting, outdir): P5-T15 adding a System page may add
  exports or touch the build; conflicts there are line-level. P5-T02 should not conflict (no data/ change here).
- `app/main.tsx` (Spinner import, boot markup) and `app/routes.ts` (one comment) may touch lines T15 edits when it adds
  its route.
- `features/` pages were rewritten whole; any lane editing a page in parallel (none planned) would conflict fully.
- The inline-style test is regex/brace based: a `style` built in a helper outside features/ or passed through a
  primitive prop is not seen. Features may still add a `.css` file; nothing forbids it yet (add a rule if it happens).
- Splitting: `web/dist/chunks/` must be served, which fastify-static does (wildcard default); a deploy that copies only
  top-level files would break the phase graph.
- Toolbar: the Select and the Input have slightly different heights, so their labels do not line up exactly.
- The graph in the 420 px aside is cramped (fitView zooms out); widen the aside or open it full width later.
