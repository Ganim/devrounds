# P5: information architecture and redesign of the DevRounds screens

Date: 03/12/2026. Requested by Guilherme: redesign every DevRounds screen in the V2 patterns, focused on better UX and
UI, and group things so the menu stops being crowded. For example, settings should live in a Settings modal.

This spec covers the information architecture and the screens that DevRounds has and cx-env does not. Screens that are
already copies of the V2, or are being copied, keep their visual (spec `2026-12-03-p5-v2-shell-design.md`). Here they
can only change place in the menu or be grouped.

## 1. Inventory (main at 7174517)

Frequency is the expected use in a working day: **D** = daily or more, **S** = a few times a week, **R** = rare, or
only during setup.

The tables use route names as they appear in the code; in the text, screen names are in Portuguese. Some Portuguese
names used below: Terminais, Tarefas and Atividade are the V2 bar tabs; Plano and Execução are the new screens; Slots
de trabalho is the prepared work slots; Gatilhos is triggers, Fluxo is flows, Computador is the machine view.

| Route (`#/x`)                     | What it does                                                       | Freq. | V2 pair              | Today                                              |
| --------------------------------- | ------------------------------------------------------------------ | ----- | -------------------- | -------------------------------------------------- |
| `sessions`, `session`, `terminal` | Terminals of the agents                                            | D     | Terminais            | V2 copy (T46)                                      |
| `work`                            | Tasks by run state                                                 | D     | Tarefas              | V2 copy (T48)                                      |
| `issues`, `issue`                 | Agentes (triage) and Projetos (Linear)                             | D     | Agentes, Projetos    | V1 copy (T53, T54)                                 |
| `runs`, `run`                     | Runs                                                               | D     | Atividade            | T55 (V1)                                           |
| `messages`                        | Slack                                                              | D     | Slack                | V2 copy (T49)                                      |
| `mail`, `calendar`                | Mail and calendar                                                  | D     | Google               | V2 copy (T50)                                      |
| `metrics`                         | Rates and red checks                                               | S     | Métricas             | T64 in progress                                    |
| `notifications`                   | Push on this browser and its sources                               | R     | inside Configurações | V2Settings (T52)                                   |
| `integrations`, `integration`     | Hub providers by engine and provider detail                        | R     | Integrações          | V2 copy of the cards (T52); detail is the old page |
| `pulls`, `pull`                   | PRs                                                                | D     | PRs                  | T56 (V1)                                           |
| `flows`                           | Flow editor                                                        | S     | Fluxo                | T56 (V1)                                           |
| `triggers`, `trigger`             | Webhook triggers                                                   | R     | Gatilhos             | T56 (V1)                                           |
| `environments`, `environment`     | Worktrees                                                          | S     | Slots                | T57 (V1)                                           |
| `system`                          | Memory, disk, processes                                            | S     | Computador           | T57 (V1)                                           |
| `machines`                        | Room per machine (free − reserve − reserved)                       | S     | Computador           | old page, ⋯ DevRounds                              |
| `roadmap`, `phase`                | Phases with criteria and dependencies                              | S     | none                 | old page, ⋯ DevRounds                              |
| `board`, `task`                   | Plan tasks by state, task beside                                   | S     | none                 | old page, ⋯ DevRounds                              |
| `findings`                        | Tasks F-NNNN                                                       | S     | none                 | old page, ⋯ DevRounds                              |
| `gates`, `gate`                   | Gates and their checks                                             | D     | none                 | old page, ⋯ DevRounds                              |
| `batches`, `batch`                | Batches and their jobs                                             | R     | none                 | old page, ⋯ DevRounds                              |
| `jobs`                            | Jobs in flight and queued                                          | S     | none                 | old page, ⋯ DevRounds                              |
| `balance`                         | Runs per period and job type, queues, machines, learned needs      | R     | none                 | old page, ⋯ DevRounds                              |
| `overview`                        | Waiting on a person, what got worse, measured fixes, agent budgets | S     | none                 | old page, ⋯ DevRounds                              |
| `queues`                          | Pause, resume, priority and caps per queue                         | R     | none                 | old page, ⋯ DevRounds                              |
| `schedules`                       | Recurring jobs: pause, resume, fire now                            | R     | none                 | old page, ⋯ DevRounds                              |
| `monitors`, `monitor`             | Patrols in natural language, compile, arm                          | R     | none                 | old page, ⋯ DevRounds                              |
| `conventions`                     | Rules and versions to approve or reject                            | R     | none                 | old page, ⋯ DevRounds                              |
| `visual`                          | Visual baselines to approve                                        | S     | none                 | old page, ⋯ DevRounds                              |
| `artifacts`                       | What runs uploaded                                                 | R     | none                 | old page, ⋯ DevRounds                              |
| `browser`                         | The person's own browser on a machine's hub                        | R     | none                 | old page, ⋯ DevRounds                              |
| `vault`, `secret`                 | Secrets (no value is ever listed)                                  | R     | none                 | old page, ⋯ DevRounds                              |
| `history`                         | The newest 200 events                                              | R     | none                 | old page, ⋯ DevRounds                              |
| `hubCalls`                        | Audit of hub calls                                                 | R     | none                 | old page, ⋯ DevRounds                              |

Today the ⋯ menu has three blocks: the V2 items (5), "Ainda no painel atual" (7), and "DevRounds" with **20 loose
links** in English. Below a phone's width it becomes a long list. The old rail (`#/x`) still exists until T59.

## 2. Decisions (taken without waiting for approval)

1. **The bar does not change.** Its order stays Terminais · Tarefas · Agentes · Projetos · Atividade, followed by Slack
   and Google pinned, then ⋯. It is the V2 bar, and Guilherme's habit comes from it.
2. **The ⋯ menu keeps the V2 items in their order, minus Configurações and Integrações.** Both go to the modal
   (decision 4). After a divider it gets one block, "DevRounds", with **2 screens** instead of 20:
   - Plano
   - Execução

   At the end come "Configurações" (gear icon, opens the modal) and "Sair".
3. **Everything set once and forgotten goes to the Settings modal.** The rule for deciding: if a person opens it to
   _change how DevRounds behaves_, it is a setting. If they open it to _follow the work_, it is a screen.
4. **Configurações is a modal over the current screen, not a screen.**
   - The hash `#configuracoes/<section>` opens it at that section. `#configuracoes` alone opens it at the last section
     seen (a device pref).
   - Closing it returns to the hash that was under it.
   - The aliases `#settings`, `#integrations` and the old `#/notifications`, `#/vault`, `#/integrations`,
     `#/monitors`, `#/queues`, `#/schedules`, `#/conventions`, `#/history` and `#/hub-calls` redirect into it.

   This departs from the V2, where Configurações is a screen. It follows the request. The V2 content of the sections
   (Slots de trabalho, Integrações) keeps its DOM, and its diff is measured on the section region (§5).
5. **There is no scroll on the modal frame.** On desktop it has two columns: the section list on the left, fixed, and
   the content on the right, with its own scroll. On a phone it is a full-height sheet: the list comes first, a tap
   opens the section, and Back returns to the list.
6. **A detail inside a section opens in place, never as a second modal.** This covers a secret, a provider and a patrol.
   It opens as a drill-in in the right column, with "‹ Segredos" at the top. The hash goes deeper
   (`#configuracoes/segredos/<id>`).
7. **The DevRounds screens are grouped by question, not by table.**
   - **Plano** answers "what is planned and how far along it is". It merges roadmap, phase, board, task and findings.
   - **Execução** answers "what is running in the system and what needs my eye". It merges gates, batches, jobs,
     balance, visual and the rest of overview.
8. **Overview disappears as a screen.**
   - "Aguardando você" (rules, baselines and budget holds to decide) becomes items in the notification dock, under a
     DevRounds source, with a one-click action in the item itself.
   - "O que piorou" and "Correções medidas" go to Execução › Balanço.
   - Agent budgets go to Configurações › Orçamentos.
9. **Machines goes into Computador** (T57) as a machine selector at the top of Computador, which shows room per machine.
   **Browser** becomes the "Abrir navegador" button on Computador's machine card. The `#/browser` route remains for
   links. **Artifacts** stops being a menu item: it opens from a run's or a gate's detail ("Artefatos (n)"), filtered
   by it. The `#/artifacts` route remains.
10. **Every text is in Portuguese, and no CLI command appears on screen.** Each action is one click with an
    optimistic toast. An action reserved to a person (DR453) shows its button only to a human member; it is never
    disabled with a hint pointing at the CLI. Empty states use T60's `EmptyState`.

## 3. New menu

```
Barra:  Terminais · Tarefas · Agentes · Projetos · Atividade | [Slack] [Google] | ⋯

⋯  Métricas
   PRs
   Fluxo
   Gatilhos
   Slots
   Computador
   ──────────────
   DEVROUNDS
   Plano
   Execução
   ──────────────
   ⚙ Configurações
   Sair
```

On a phone, Agentes, Atividade, Slack and Google move to the top of ⋯, as they do today (`V2_PHONE_MORE`,
`V2_PINNED`). The "Ainda no painel atual" heading goes away: a V1 copy is a screen like any other.

Leaving the menu:

| Item          | Where it goes                         |
| ------------- | ------------------------------------- |
| Configurações | Modal                                 |
| Integrações   | Modal                                 |
| Roadmap       | Plano                                 |
| Board         | Plano                                 |
| Findings      | Plano                                 |
| Gates         | Execução                              |
| Batches       | Execução                              |
| Jobs          | Execução                              |
| Balance       | Execução                              |
| Visual        | Execução                              |
| Overview      | Dock, Execução and modal (decision 8) |
| Machines      | Computador                            |
| Browser       | Computador                            |
| Artifacts     | Run and gate details                  |
| Queues        | Modal                                 |
| Schedules     | Modal                                 |
| Monitors      | Modal                                 |
| Conventions   | Modal                                 |
| Vault         | Modal                                 |
| History       | Modal › Registros                     |
| Hub calls     | Modal › Registros                     |
| Notifications | Modal                                 |
| Calendar      | Already Google › Agenda               |

## 4. Configurações modal

```
desktop (≥900px): .dlg.cfg-modal  min(1120px, 100%-48px) × min(86dvh, 780px)
┌───────────────────────────────────────────────────────────────────────┐
│ Configurações                                         projeto ▾    ✕  │
├──────────────────┬────────────────────────────────────────────────────┤
│ PROJETO          │ Slots de trabalho                                   │
│ › Projeto        │ Worktrees já preparadas para começar sem esperar.  │
│   Slots          │ ┌slcard┐ ┌slcard┐ ┌slcard┐                         │
│   Convenções     │                                                     │
│ CONEXÕES         │   (only this column scrolls)                       │
│   Integrações    │                                                     │
│   Provedores     │                                                     │
│   Segredos       │                                                     │
│ AUTOMAÇÃO        │                                                     │
│   Patrulhas      │                                                     │
│   Agendamentos   │                                                     │
│   Filas          │                                                     │
│   Orçamentos     │                                                     │
│ VOCÊ             │                                                     │
│   Notificações   │                                                     │
│   Conta e acesso │                                                     │
│ REGISTROS        │                                                     │
│   Eventos        │                                                     │
│   Chamadas do hub│                                                     │
└──────────────────┴────────────────────────────────────────────────────┘

phone (<900px): full-height sheet
┌─────────────────────────┐   ┌─────────────────────────┐
│ Configurações        ✕  │   │ ‹ Configurações         │
│ PROJETO                 │ → │ Segredos          + Novo│
│ Projeto              ›  │   │ ┌card┐                  │
│ Slots de trabalho  3 ›  │   │ ┌card┐                  │
│ …                       │   │                         │
└─────────────────────────┘   └─────────────────────────┘
```

- The frame uses the V2 dialog vocabulary: `.dlg`, `.dlg-head`, the hairline separator, the glass of `.intcard`, and
  `.cfg-sec` with its `header h2 + p` for each section. A list item shows a counter or a state on the right (3 slots,
  "1 com erro" in red, "2 aguardando").
- The project selector in the header applies to the sections marked _per project_: Projeto, Slots, Convenções,
  Patrulhas and Agendamentos.
- The sections are a registry, `web/src/app/settings-sections.ts`: id, label, group, icon, per-project, a component
  loaded on demand, and a counter hook. Each component lives in its own feature (§6), so each section's task touches
  only its folder.

### Sections

| Group     | Section (hash)                        | Content and actions (one click)                                                                                                                   | Comes from                                |
| --------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Projeto   | Projeto (`projeto`)                   | Name and repository (read only). Defaults for "Novo terminal": agent, model, effort, machine, job type. Each field saves on change, with a toast. | LaunchSettings, part of V2Settings        |
| Projeto   | Slots de trabalho (`slots`)           | V2 `.slg` › `.slcard` cards: start, stop, hand to a task, discard. Profile selector in `.cfg-ctl`.                                                | P5-T63 (now in the modal)                 |
| Projeto   | Convenções (`convencoes`)             | Rules as cards (block/warn); a proposed version with a diff and Aprovar, or Rejeitar with a reason inline.                                        | ConventionsPage                           |
| Conexões  | Integrações (`integracoes`)           | The T52 card grid, as is (`.intg`). "Conectar" in one click.                                                                                      | V2Integrations                            |
| Conexões  | Provedores do hub (`provedores`)      | List per engine, showing what is missing and calls in 24 h; drill-in with ProviderPanel.                                                          | IntegrationsPage, ProviderPanel           |
| Conexões  | Segredos (`segredos`)                 | Cards with name, scope, version, grants and last use; "Novo segredo" opens a field in place; drill-in with grants and rotation.                   | VaultPage, SecretPanel, SecretValueDialog |
| Automação | Patrulhas (`patrulhas`)               | Request box ("Descreva o que vigiar"); patrol cards with state, last run and findings; drill-in with change-by-text, arm, pause.                  | MonitorsPage, MonitorPanel, PatrolSheet   |
| Automação | Agendamentos (`agendamentos`)         | Cards: next run, pause/resume toggle, "Rodar agora".                                                                                              | SchedulesPage                             |
| Automação | Filas e capacidade (`filas`)          | One card per queue: pause toggle, priority and caps in inline fields that save on blur.                                                           | QueuesPage                                |
| Automação | Orçamentos dos agentes (`orcamentos`) | Bar of spent vs budget per agent, editable value, release a hold.                                                                                 | budgets block of OverviewPage             |
| Você      | Notificações (`notificacoes`)         | This browser (turn on/off) and sources with toggles.                                                                                              | V2Settings, NotificationsPage             |
| Você      | Conta e acesso (`conta`)              | Who I am, my tokens (create, revoke, last use), members (human only), Sair.                                                                       | admin.ts (existing routes)                |
| Registros | Eventos (`eventos`)                   | The newest 200 events, filter by kind, compact timeline.                                                                                          | HistoryPage                               |
| Registros | Chamadas do hub (`chamadas`)          | Hub audit with the "recusada" and "falhou" filters.                                                                                               | HubCallsPage                              |

## 5. DevRounds screens

Both screens use the V2 screen vocabulary: `h1` + `.count` in the header, a `.seg` for the tabs, and glass cards. A
detail opens in a V2 modal (`.dlg`, like the Tarefas card) on desktop, and in a sheet on a phone. It never opens in the
old aside.

### Plano (`#plano`, tabs `#plano/fases`, `#plano/quadro`, `#plano/achados`)

```
Plano   P5 · 41/66 tarefas                          [Fases|Quadro|Achados]
┌ Fases ─────────────────────────────────────────────────────────────────┐
│ P5 Interface   ███████░░ 41/66   3 critérios abertos    bloqueia: P6   │
│ P6 Nuvem       ░░░░░░░░░  0/14   aguardando P5                         │
└────────────────────────────────────────────────────────────────────────┘
Quadro: kanban todo · em andamento · bloqueada · feita (as in Tarefas), filter by phase in a chip.
Achados: F- cards, open first, with source and "Abrir tarefa".
```

- A phase or task opens the detail modal, with criteria (check with evidence, by a human), dependencies (a small
  graph) and history.
- Phone: the tabs become a horizontal `.seg`, and the kanban becomes a list grouped by state.
- The old routes `#/`, `#/phase/:key`, `#/board`, `#/board/:task` and `#/findings` redirect to it.

### Execução (`#execucao`, tabs `gates`, `visual`, `lotes`, `jobs`, `balanco`)

```
Execução   2 gates rodando · 1 baseline aguardando   [Gates|Visual|Lotes|Jobs|Balanço]
Gates:   cards (key, lane, state, duration, red check); filters in chips; a card opens the modal with checks,
         log of the red check and "Artefatos (n)".
Visual:  proposal beside baseline and diff; Aprovar / Rejeitar (reason inline), human only.
Lotes:   cards with jobs per state; modal with the jobs.
Jobs:    in flight and in the queue, per machine; cancel in one click.
Balanço: runs per period and job type (bars), "O que piorou ontem", "Correções medidas".
```

- The old routes `#/gates`, `#/gates/:id`, `#/visual`, `#/batches`, `#/batches/:id`, `#/jobs`, `#/balance` and
  `#/overview` redirect to it.
- The badge on the "Execução" item in ⋯ counts visuals waiting plus failed gates in the last 24 h.

## 6. Tasks (independent files)

| Task   | Scope                                                                                                                                                                                                | Files (only these)                                                                                                                                                                                                                                                                                | Blocked by |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| P5-T67 | Menu (§3), Settings modal frame (§4) with the section registry and **stub** components for the 14 sections, hashes and redirects (decision 4), `#plano` and `#execucao` registered pointing to stubs | `web/src/app/V2Shell.tsx`, `app/routes.ts`, `app/routes.test.ts`, `app/main.tsx`, `app/SettingsModal.tsx` (new), `app/settings-sections.ts` (new), `ui/v2/settings.css` (new), and stubs `features/*/Settings*.tsx`, `features/planning/PlanScreen.tsx`, `features/execution/ExecutionScreen.tsx` | —          |
| P5-T68 | Projeto, Notificações and Conta e acesso sections                                                                                                                                                    | `features/projects/SettingsProject.tsx`, `features/projects/LaunchSettings.tsx`, `features/notifications/*` (except push.ts if not needed), `features/account/*` (new)                                                                                                                            | T67        |
| P5-T63 | Slots de trabalho section (already exists; rescoped into the modal)                                                                                                                                  | `features/slots/*` (new) + control-plane slots                                                                                                                                                                                                                                                    | T67        |
| P5-T69 | Integrações, Provedores and Segredos sections                                                                                                                                                        | `features/integrations/{V2Integrations,IntegrationsPage,ProviderPanel,VaultPage,SecretPanel,SecretValueDialog,SettingsConnections}.tsx`, `integrations.css`, `v2-integrations.css`                                                                                                                | T67        |
| P5-T70 | Patrulhas section                                                                                                                                                                                    | `features/monitors/*`                                                                                                                                                                                                                                                                             | T67        |
| P5-T71 | Agendamentos, Filas and Orçamentos sections                                                                                                                                                          | `features/schedules/*`, `features/queues/*`, `features/overview/SettingsBudgets.tsx` (new; extracts budgets from OverviewPage)                                                                                                                                                                    | T67        |
| P5-T72 | Convenções and Registros sections (Eventos, Chamadas do hub)                                                                                                                                         | `features/conventions/*`, `features/history/*`, `features/integrations/HubCallsPage.tsx`                                                                                                                                                                                                          | T67        |
| P5-T73 | Plano screen                                                                                                                                                                                         | `features/planning/*`, `features/findings/*`                                                                                                                                                                                                                                                      | T67        |
| P5-T74 | Execução screen, overview into the dock, Artefatos from details                                                                                                                                      | `features/execution/*`, `features/gates/*`, `features/batches/*`, `features/jobs/*`, `features/balance/*`, `features/artifacts/*`, `features/overview/OverviewPage.tsx` (removes it), `control-plane/src/notifications/dock.ts`                                                                   | T67, T71   |

Conditions on these tasks:

- Machines and Browser in Computador stay with **P5-T57**, which is still open.
- P5-T59 (removing the old rail) now depends on T67–T74 instead of T58.
- `web/src/data/*` is shared. A task that needs a new resource hook adds it to `data/resources.ts` in a commit by
  itself and rebases before the merge; that is the only shared file allowed.

Acceptance criteria, for each section and screen:

1. Desktop at 1280×800 and phone at 390×844, light and dark. Live prints, read only.
2. Every action is one click and returns a toast. No text in English and no CLI command on screen.
3. Empty state from T60 with an action that solves it.
4. The old hash redirects with its filters.
5. A section that copies V2 DOM (Slots, Integrações) has a diff of at most 0.5% without a mask, on the region of the
   section against the same region of the V2.
6. T67 adds a meta-test: every `RouteName` with `nav` is reachable through the bar, the ⋯ menu, the modal, or a link
   from a screen, and the ⋯ menu has at most 12 entries.

## 7. Effect on the tracker

| Task   | Change                                                                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P5-T58 | Cancelled. "DevRounds-only screens in ⋯ with the V1 kit" is replaced by T67–T74; those screens are not V1 copies, and moving them loose into ⋯ is what crowded the menu. |
| P5-T63 | Rescoped. The same slots, as the Slots de trabalho section of the modal; the diff is measured on the region.                                                             |
| P5-T59 | Now blocked by T67–T74 instead of T58.                                                                                                                                   |
| P5-T01 | Now blocked by T67–T74.                                                                                                                                                  |
