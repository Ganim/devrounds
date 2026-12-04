# Esteira engine port: cx-env node kinds and flow fields (F-0066, F-0067, P5-T116)

Guilherme's decision (04/12): port the cx-env concepts the DevRounds flow engine lacks, so the Esteira build mode is a
copy of cx-env V2 backed by real engine semantics. No palette item or panel field without an engine behind it, and the
0.5% no-mask pixel criterion stays. Reference: cx-env working tree (`src/registry/flow-kind.ts`, `src/run/engine.ts`,
`src/ui/canvas/App.tsx`, `Inspector.tsx`).

## Calls

### Node kinds (F-0066)

Existing documents are never reshaped: the twelve DevRounds kinds keep their fields and behavior; four kinds are added.

- `approval` (Aprovação): cx's approval. `prompt` (template, optional), `deadline_s` (required, as cx's
  `timeouts.deadlineSec` for every deadline type) and a `next.timeout` edge (required, cx §15.6). The node stays open
  with `wake_at` = its deadline; the run stays running. A human member approves or rejects it (`POST
  /flow-runs/:id/approve|reject`, `devrounds flow approve|reject <run>`; an agent gets DR453, as cx's SIGNAL_FORBIDDEN)
  and it leaves with `done` or `rejected`, data `{ prompt, signal, actor, reason }`; the scheduler tick leaves it with
  `timeout` past the deadline, and a signal after the deadline is DR319 (cx SIGNAL_NOT_WAITING). Not mapped onto
  park/resume: a park ends the run and frees its source key, an approval keeps the run live and has a deadline.
- `map` (Subfluxo em lote): cx's map. `items` (a template; renders to a JSON array, or one item per non-empty line),
  `flow` (the child flow), `input` (child input templates, which may also read `{{item}}`, `{{item.<name>}}` and
  `{{index}}`), `concurrency`, `deadline_s` and a required `next.timeout`. Children are flow runs of the same task with
  `parent_node_run_id` and `map_index` (0073), checked like starts before any is created (input schema, dedup). The
  scheduler tick polls open maps (`due_flow_maps`, 0073): it starts children up to `concurrency` and, when none is
  left running, leaves with `done` (all done) or `red` (cx's outcome), data `{ children }`; past the deadline it stops
  the children and leaves with `timeout`. Ending or cancelling the parent cancels its running children. A child's end
  only wakes the scheduler, so a child never locks its parent (no lock cycle with a parent's cancel).
- `action` (Ação): cx's action is a named connector call with `with` input; DevRounds' connectors are the hub tools
  (engines/hub), so `action` names a hub tool (`<family>_<verb>`, e.g. the issue tracker's comment or a chat message:
  "Linear, aviso" stays true) and `with` its arguments (templates). The engine names no vendor: the document does.
  Checked at `flow set` against the tool registry; only `read` and `write-internal` tools (a flow never publishes
  externally on its own, as a job type's hub `max_risk`). Runs outside any transaction, from the scheduler tick:
  the node opens `due` (wake_at now), the tick marks it `calling`, commits, calls the tool as the run's creator with the
  run's task, then leaves with `done` (data = the tool's answer) or parks the run with the error. A node found
  `calling` after a crash parks the run (the call may or may not have happened; a person reruns it), instead of
  calling twice.
- `enqueue` (Enfileirar): cx submits an item to a queue and leaves `done` at once. DevRounds' queues hold jobs, so
  enqueue queues a job (job_type, cwd, args, env, input, queue, machine, as a job node) of the run's task and leaves
  `done` with `{ job }` without waiting for it; the run never settles on it.

Palette (pixels and grouping copied from cx): Agentes (Agente, Comando), Lógica (Condição, Aguardar, Subfluxo em lote),
Pessoas (Aprovação), Ações (Ação, Enfileirar, Parar). The DevRounds-only kinds are not dropped: cx itself puts the
variants of a family behind its item and chooses them in the inspector (Ação's action select). Same here: the
inspector's first field ("Tipo") switches a node between the kinds of its palette item: Comando also holds Limpeza
(cleanup); Subfluxo em lote holds Juntar (join) and Corrida (race), the other parallel constructs; Ação holds Pull
request, Medir, Reverter, Patrulha; Parar holds Fim (finish). Nothing new is invented on the canvas; cards keep their
kind's label.

### Flow fields (F-0067)

Document fields (versioned with the flow, as cx's FlowDef; no table column): `description`, `priority` (0..50, cx
MAX_FLOW_PRIORITY), `dedup` (a template over `{{input.<name>}}` only, cx DEDUP_ROOTS), `input` (JSON Schema, cx's subset
restricted to what a DevRounds input is: an object of string properties with `enum`, `minLength`, `maxLength`,
`pattern`, `description`, plus `required` and `additionalProperties: false`). Columns where the engine needs them:

- priority: `jobs.priority` (0073). Every job a flow run queues carries its flow's priority; `claim_run` orders by
  queue priority, the existing promote, then `jobs.priority + least(minutes queued, 60)` (cx's aging, cap 60 above the
  50 ceiling, so a job of any flow catches up by waiting), then FIFO. With priority 0 everywhere the order equals the
  old FIFO, so live flows keep their placement.
- dedup: `flow_runs.dedup_key` (0073) with a unique index over live runs; a start, resume, rerun or map child whose
  rendered key a running run holds is DR314 (the existing "one run per key" answer). An empty render dedups nothing.
  Source-key dedup stays as it is.
- input: checked at start (DR101 at `/input/<name>`), and for each map child before any child exists.
- delete (Excluir fluxo): `flows.deleted_at` (0073) on every version, keeping runs' history. cx's guard is "a built-in
  cannot be deleted" plus the catalog re-check (another definition still pointing at it) and live work as a risk.
  DevRounds has no built-ins, so the guard is the catalog re-check: DR343 while a trigger, schedule, patrol or another
  flow's latest version (pull_request, revert, map) names it, and a running run makes the plan need `force`, as other
  risky plans do. It goes through the Esteira plan/apply (action `delete`, a null document), human-only like apply;
  `flow set` of a deleted key starts its versions after the last one.

Panel: Descrição, Início | Prioridade, Deduplicação, Entrada (JSON Schema), Versões, Excluir fluxo, as cx.
Vínculo exigido (DevRounds-only, still working) goes after Excluir fluxo, below the cx block, so the cx part of the
panel is pixel for pixel cx's.

Header: the flow select gets cx's width so the version badge and mode toggle sit where cx's do.

## Tests (writing-tests bar)

Engine semantics that are costly and silent when broken: approval approve/reject/timeout and the agent refusal, map
fan-out with concurrency and done/red, dedup on start, input schema on start, priority order in claim_run, delete
guard. One test each in the existing engine/service test files.
