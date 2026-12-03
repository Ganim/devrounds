# DevRounds P5 — the web becomes a copy of the cx-env V2 panel

Date: 03/12/2026. Phase: P5 (Interface). Replaces the visual layer and navigation decided in
`2026-11-28-p5-interface-design.md` §3; that spec's parity table (§2) still lists the functions, this one fixes how
they look and where they live.

## 1. Why

Guilherme (03/12): "sua interface ainda está péssima... vc copiou o cx-env errado... atualmente eu só trabalho na
versão V2 do cx-env e vc copiou a V1... precisa mudar", then: "a v2 já foi bastante polida... vc deveria fazer uma
cópia perfeita dele".

The P5 spec read `page-v2.html` for **functions**, but the DevRounds web kept a light admin shell: a left rail with
~35 items, one page per resource, English copy. The panel he works in every day is the V2: a dock at the bottom, the
Terminais screen as cards in sections, sessions opened as a modal over the screen, Portuguese copy. P5-T01 ("a full
working day on DevRounds") cannot pass until the web is that panel.

## 2. Source of truth

- Visual and behaviour: `C:/Users/Guilherme/Code/Clickmax/cx-env/src/ui/page-v2.html` at cx-env `7d69dd2`
  (02/12/2026; 15 740 lines: CSS lines 14-3356, markup 3356-3413, script 3413-15738). Served by the cx-env daemon at
  `https://cx-env.clickmax.localhost/` (`/v2/`); `page.html` (V1, 9 674 lines) at `/v1/`.
- The V2 is itself unfinished: only some screens were redesigned. `V2_TABS` (line 4365) and `V2_MORE` (line 4397) send
  the others to `/v1/#…`:

  | Dock/menu entry                           | V2 target                                             | Redesigned in V2? |
  | ----------------------------------------- | ----------------------------------------------------- | ----------------- |
  | Terminais                                 | `#terminals` (`terminalsScreen`, `terminalPanel`)     | yes               |
  | Tarefas                                   | `#tarefas` (`kb*`, `bt*`)                             | yes               |
  | Agentes                                   | `/v1/#architect`                                      | no (V1)           |
  | Projetos                                  | `/v1/#linear`                                         | no (V1)           |
  | Atividade                                 | `/v1/#trace`                                          | no (V1)           |
  | Slack (pinned)                            | `#slack` (`slackScreen`)                              | yes               |
  | Google (pinned)                           | `#google` (`googleScreen`)                            | yes               |
  | ⋯ Métricas, Configurações, Integrações    | `#metricas`, `#configuracoes`, `#integrations`        | yes               |
  | ⋯ PRs, Fluxo, Gatilhos, Slots, Computador | `/v1/#prs`, `#flow`, `#triggers`, `#slots`, `#system` | no (V1)           |

  On a phone the bar keeps Terminais, Tarefas, Slack/Google move into ⋯, and Agentes/Atividade too (`V2_PHONE_MORE`).
- Screenshots taken 03/12 (hub browser, 1280×800, light; dark from Guilherme's prints, 3440 wide):
  `.superpowers/sdd/2026-12-03-v2-redesign/shots/` — `v2-01-terminais-light-desktop`, `v2-02-tarefas-light-desktop`,
  `v2-04-session-modal-dark-wide`, `v2-05-terminais-dark-wide`, `v2-06-google-light-desktop`,
  `v2-07-slack-light-desktop`, `v1-03-architect-agentes-dark-desktop`, and the DevRounds counterparts
  `dr-01-sessions-light-desktop`, `dr-02-work-board-light-desktop`, `dr-06-mail-light-desktop`. Phone shots are taken
  per task (the hub browser has a fixed viewport); each task's criterion requires them.

## 3. What the V2 is (extracted, not restated in full — read the file at the line given)

- **Theme.** `html[data-ui="v2"]`, light by default, dark by `localStorage['devrounds.theme']` (line 11; the V2 was
  already named for DevRounds). Background `--v2-bg` (pastel blue→lilac→peach gradient, fixed) in light; deep
  blue-violet glass in dark. Glass surfaces (`.glass`), 0.8px borders, large radii (cards ~16-18px, dock pill 9999px),
  soft shadows, blur. Tokens at `:root` lines 16 and 1075 (plus `--ln-*` for the Linear-styled screen).
- **Header** (`v2Header`): `workspace / <project> ▾` switcher; right side `● N trabalhando + M em segundo plano`, CPU
  and RAM rings (`meterRing`, link to Computador), theme toggle.
- **Title row** (`v2Title`): big title + muted count ("Terminais · 6 sessões conectadas"), actions on the right.
- **Dock** (`v2NavHtml`): floating glass pill bar bottom-centre; work tabs, divider, pinned apps, `⋯` menu
  (`.v2menu.glass.navmore`); tab memory per pill in `sessionStorage['cx-env.tab-memory']` (line ~4372).
- **Corners**: bottom-left avatar bubbles of running agents with counts (`bubble`); bottom-right integration bubbles
  (Linear unread, Slack unread, Reuniões próximas) that expand into lists.
- **Terminais** (`terminalsScreen`, `sectionBlock`, `terminalPreview`, `terminalChips`): sections (drag handle, name,
  count, routine chip "Rotina · 2 · todo dia", `+ Terminal`, `⋯`), wide cards with status dot, `⋯`, the last exchange
  rendered as markdown, footer "Ociosa ctx 13% · US$ 1,47" / "Em segundo plano · 1 subagente"; empty section
  "Arraste terminais para cá ou abra um novo."; Architect strip; "Fechados (N)" with Reabrir/Descartar and
  "Reabrir todos"/"Descartar todos".
- **Session modal** (`terminalPanel`, `subtasksFold`, `v2AnimateOpen`, `v2Collapse`, `v2ExpandedChanged`): opens from
  the card with an animation, header (name, state line "● Em segundo plano · 1 subagente · monorepo", trash, restart,
  locate, close), "Subtarefas · 1 rodando de 1" fold, conversation, footer with model picker ("Claude Opus 5.5 ▾"),
  voice picker ("Whisper nuvem ▾", `voicePick`), "ctx 18% · US$ 25,71", composer (attach, text, mic, send). Expanded
  mode (`body.v2-expanded`, scrim).
- **Tarefas** (`kb*`, `bt*`): "N tarefas em movimento", chips "Na fila", "Aprovadas", columns Execução / Revisão /
  Correção / PR aberta / Aguardando aprovação, "Personalizar colunas" editor, card drawer with stepper and timeline
  slides, conflicts bar, bulk bar.
- **Slack**, **Google** (E-mail | Agenda, "Nova reunião", mailbox list, search, reader), **Métricas**,
  **Configurações**, **Integrações** (`int*` cards and dialogs).
- **V1 screens** reached from the V2 (Agentes/Architect, Projetos/Linear, Atividade/Rastro, PRs, Fluxo/Esteira,
  Gatilhos, Slots, Computador, Worktrees, Fila): `page.html` look (dark rail + right panel), see `v1-03`.

## 4. Decisions

1. **Copy, do not reinterpret.** CSS, markup structure, class names, animations, icons, Portuguese copy, shortcuts and
   phone behaviour come from `page-v2.html`/`page.html` as they are. The only thing that changes is the data layer
   (DevRounds endpoints, SSE, contract types). No "improvement" of spacing, icons or words.
2. **React components that emit the V2 DOM, not the V2 script.** Each V2 render function becomes a React component
   producing the same elements and class names. Rejected: serving `page-v2.html` with an adapter that fakes cx-env's
   snapshot and routes. It would be pixel-equal on day one, but it freezes cx-env's data model and daemon API into
   DevRounds and bypasses the contract/SSE layer and its tests. Cost if wrong: the components stay; only the CSS file
   is shared, so switching to the adapter later means deleting components, not rewriting data.
3. **The V2 CSS is vendored verbatim** as `web/src/ui/v2/v2.css` (and `web/src/ui/v1/v1.css` from `page.html` for the
   V1-styled screens), with a header naming the cx-env file and sha. This is the minimal exception to two meta-tests:
   `ui/tokens.test.ts` (colors only in `ui/tokens.css`) and `features/inline-style.test.ts`. Both tests get an explicit
   allowlist entry for `ui/v1/` and `ui/v2/` with this spec as the reason; everywhere else they keep applying. The old
   `ui/tokens.css` stays only for screens not yet moved, and is deleted at the end (P5-T59).
4. **Navigation is the V2's.** The left rail (`app/Shell.tsx`) is replaced by the V2 header + dock. Dock: Terminais,
   Tarefas, Agentes, Projetos, Atividade | Slack, Google | ⋯. ⋯ holds Métricas, Configurações, Integrações, then the
   V1 group (PRs, Fluxo, Gatilhos, Slots, Computador), then a "DevRounds" group for screens with no V2 equivalent
   (§5). Routes keep the V2 hashes (`#terminals`, `#terminal/<id>`, `#tarefas`, `#slack`, `#google`, `#metricas`,
   `#configuracoes`, `#integrations`, `#architect`, `#linear`, `#trace`, `#prs`, `#fluxo…`, `#gatilhos`, `#slots`,
   `#system`); old DevRounds hashes redirect.
5. **Screens the V2 sends to V1 are copied from V1**, inside the same page (no second app): they render with the V1
   shell styling, as the user sees them today, until cx-env redesigns them; then DevRounds follows (decision 9).
6. **DevRounds-only screens** (Roadmap, Board, Balance, History, Conventions, Findings, Overview, Machines,
   Environments, Queues, Jobs, Runs, Artifacts, Visual, Browser, Gates, Batches, Schedules, Monitors, Messages, Vault,
   Hub calls, Issues, Notifications) live in the ⋯ "DevRounds" group and use the V1 screen kit (title row, list rows,
   right panel). No new visual language.
7. **Functions the V2 has and DevRounds lacks become backend tasks**, never cuts: context % per session, model and
   voice pickers per session, subagent count and "em segundo plano", Architect triage, Linear-style project views,
   integration bubbles (Linear/Slack/Reuniões unread counts), tab memory, closed-terminal reopen/discard in bulk.
8. **Proof = side-by-side pixel diff with the same data.** A mirror fixture: a script reads the cx-env panel's
   snapshot (its SSE/JSON) for a given moment, seeds a private DevRounds test DB with the same entities, and renders
   both at 1280×800 and 390×844, light and dark, with the hub/headless browser. `pixelmatch` with threshold 0.1, and
   at most 0.5% differing pixels after masking regions whose data legitimately differs (clock times, meters, ids).
   Every task's criterion is this diff plus the four screenshots in its shots folder.
9. **Drift.** The V2 keeps changing in cx-env. The vendored CSS records the sha; a daily patrol (P4-T22 machinery,
   `observe` level) reports commits touching `src/ui/page-v2.html` or `page.html` after that sha, and each becomes a
   sync task. cx-env is the design workbench until P5-T01 passes; after the cut-over DevRounds is the source.
10. **P5-T37 and P5-T38 move inside the V2 screens**: the conversation stored on the control plane is the session
    modal's conversation (P5-T46); optimize memory / restart executor are the Computador screen's actions (P5-T56).
    P5-T42 (slash list, context %) becomes part of P5-T47.

## 5. Screen map (current DevRounds → V2 home)

| DevRounds today                                                                                                                           | V2 home                                           | Task          |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------- |
| Sessions, Session panel, Terminal                                                                                                         | Terminais + session modal                         | T45, T46, T47 |
| Work board, Board-task modal                                                                                                              | Tarefas (+ drawer)                                | T48           |
| Messages (Slack)                                                                                                                          | Slack                                             | T49           |
| Mail, Calendar                                                                                                                            | Google                                            | T50           |
| dock bubbles (Mail/Calendar/Messages)                                                                                                     | corner bubbles (Linear/Slack/Reuniões) + avatars  | T51           |
| Metrics, Integrations, (settings spread)                                                                                                  | ⋯ Métricas, Integrações, Configurações            | T52           |
| Issues (Linear), task triage                                                                                                              | Agentes (Architect, V1) and Projetos (Linear, V1) | T53, T54      |
| Runs, History                                                                                                                             | Atividade (Rastro, V1)                            | T55           |
| Pull requests, Flows, Triggers, Monitors                                                                                                  | ⋯ PRs, Fluxo/Esteira, Gatilhos (V1)               | T56           |
| System, Machines, Environments, Queues, Jobs                                                                                              | ⋯ Computador, Slots, Worktrees, Fila (V1)         | T57           |
| Roadmap, Balance, Conventions, Findings, Overview, Artifacts, Visual, Browser, Gates, Batches, Schedules, Vault, Hub calls, Notifications | ⋯ DevRounds group, V1 kit                         | T58           |
| Login                                                                                                                                     | V2 login card (same glass card)                   | T44           |

## 6. Out of scope

- Changing any V2 behaviour, copy or look (requests go to cx-env first, decision 9).
- English copy: the V2 is Portuguese; i18n is not in P5.
- P5-T39 (browser drawer devtools) and P5-T40 (executor watch/unwatch) keep their scope; they render inside the V1
  kit screens they belong to.
