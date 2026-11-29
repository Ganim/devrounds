# P5-T21 Integrations, vault and issue-tracker screens

Lane `lane-p5-t21` from `main` at `c00c3a0`. Signed commits, no Co-Authored-By:

- c4bf29a Hub reads by a human member from the web, audited with no run; provider settings fields, outcome filter and live vault and hub topics (P5-T21)
- 67d07d7 Integrations, vault, hub calls and issues pages: write-only secret values, grants, provider settings, the hub audit and tracker issues read as the member (P5-T21)
- (this report)

## Criteria (added before coding, events 1196-1200)

1. From the web a human member adds and rotates a vault secret, grants or revokes it to a provider, job type or member, and removes it. The value is write-only: no route, page, log or audit row returns or renders it.
2. The integrations page lists every hub provider with its readiness (missing secrets, unready config, disabled). A human enables, disables and configures it there, and sees its tools with their risk and the last 24 h of calls.
3. The hub-call audit page lists calls newest first, filtered by tool, task, run and outcome, with argument digests, provider requests and error codes, never a value.
4. The issues page lists and opens the issues an issue-tracking provider reaches, through a read call by a human member that is audited like a run's hub call. Agents and non-read tools are refused.
5. The pages read in light and dark themes and refresh over the live stream when secrets, providers or hub calls change.

None is checked; the task stays `in_progress` for the controller.

## Migration

`0041_hub_member_reads` (the controller renumbers). It does three things:

- `hub_calls.run_id` and `machine_id` become nullable, with the check `(run_id is null) = (machine_id is null)`.
- It adds live triggers through 0035's `live_notify`. `secrets`, `secret_grants` and `providers` notify topic `vault`. `secret_uses` and `hub_calls` notify topic `hub`. All use project `''`.
- It exports `WATCHED`, and `contract.test.ts` now checks it next to 0035's.

## Decisions

- **Issues from the web are a hub read by the member, not a new tracker API.** `POST /api/hub/reads {tool, args, project?}` (member side of `api/hub-routes.ts`) runs the same `callTool` as a run's call: the same provider code, argument check, provider settings, vault read inside the control plane, redaction and `hub_calls` row. The difference is the caller, `memberReadCaller` in `engines/hub/calls.ts`. It has no run and no machine (both columns null in the audit), its member is the signed-in human, and its project is the page's. That project picks the project's secret over the tenant-wide one, as `resolveProviderSecret` does for runs (it now also handles a null project). The guards:
  - Human members only (DR453 "read a provider from the web"). Agents keep going through their run's hub token and job type policy.
  - Read tools only: new code **DR404** "Tool {tool} has risk {risk}; a member reads providers from the web with read tools only." It is refused before any secret is read, and audited as `refused`. It sits in the 40x block because it is not an executor, protocol or run error.
  - No Idempotency-Key, for the same reason `POST /calls` takes none: it changes nothing, and a stored replay would serve a 24 h old answer.
- **The web names no vendor.** The issues page takes every `engine: issue-tracking` provider that has read tools `<id>_list_issues` and `<id>_get_issue` (`trackersOf`). It reads the answer defensively into a `TrackerIssue` (`issueOf`), so a field a provider does not send shows as empty instead of breaking the page.
- **Each read is a real call to the provider's service, so it is never polled.** `useHubRead` keys its query outside `[project, ...]`, so neither live invalidation nor a `reset` refetches it. It has no `refetchInterval`, no refetch on focus, a 60 s `staleTime` and no retry, plus a Refresh button. The list waits (no call) while the provider is disabled, lacks a secret or is not ready, and links to its integrations panel instead.
- **Secret values.**
  - The value is typed in `SecretValueDialog`: a `type=password` input with `autoComplete="new-password"` and spellcheck off.
  - It is sent only by `useSecretValue`, a plain request, not `useWrite`. A TanStack mutation keeps its variables in the cache after it settles, so the value would outlive the form.
  - The form state is cleared on close and on success. No route returns a value (`SecretView` has none), so the page never has one to render. The secret panel's "Value" row says "write-only, never shown".
  - Set and rotate keep P4-T01's exemption from Idempotency-Key, which avoids storing a fingerprint over the value for 24 h. They still send `x-devrounds-action` (`secret.set` / `secret.rotate`), as every cookie write must. Remove, grant and revoke go through `write()` with an Idempotency-Key.
- **Provider settings.** `ProviderView` gains:
  - `configFields`: the configSchema's property names;
  - `defaults`;
  - `secrets`: the manifest's secret names.

  The panel draws one field per setting with the default as placeholder. It sends only the fields that are typed and differ from the default (`configChanges`), since PUT replaces the whole config. A cleared field therefore falls back to the default instead of being stored as `''`.
- **Hub audit.**
  - `listHubCalls` gains an `outcome` filter (also on `GET /api/hub/calls`). It left-joins machines so that member reads list, and `HubCallView.run`/`machine` are nullable.
  - The CLI `hub calls` line prints `member <name> (web)` for those.
  - The page keeps filters in the hash (`#/hub-calls?tool=&task=&run=&outcome=`) and shows 100 rows, then 100 more up to the route's 500. A row expands to show the argument digests (sha256 prefix, length, URL without query), the provider requests and the error code with its redacted data.
  - Each tool in a provider panel links to its filtered audit.
- **Live.** Topics `vault` (refreshes `secrets`, `secretUses`, `providers`) and `hub` (adds `hubCalls`). `hub` is throttled to one refetch per 5 s per tenant in `live/hub.ts`, like `machine`, because a busy agent run writes a row per tool call.
- **Routes and nav.** A new rail group `connect` (on phones, under More) with four pages:
  - `#/integrations` (`plug` icon), detail `#/integrations/:id`;
  - `#/vault` (`key-round`), detail `#/vault/<env>:<name>:<project>`;
  - `#/hub-calls` (`scroll-text`);
  - `#/issues` (`circle-dot`), detail `#/issues/<provider>:<identifier>`.

  Ids are built and parsed in `features/integrations/integrations.ts`, where environment and name never hold `:` (SecretName), so the project takes the rest.
- **Grant subjects.** The secret panel grants to a provider (select from `/api/providers`), a job type key (of the secret's project, or of the selected project for a tenant-wide secret) or a member name. Revoke sends the subject back the same way.
- **Themes.** Only primitives, semantic tones and tokens are used. `integrations.css` is layout only (flex/grid gaps, wrap), so light and dark follow the existing pairs. Outcome, risk and issue-state words map to tones in `integrations.ts`. An unknown word reads neutral.

## Results

| Check | Result |
| --- | --- |
| `pnpm typecheck` | pass |
| `rtk proxy pnpm exec biome check --error-on-warnings .` | pass (515 files) |
| `pnpm test` (private DB `devrounds_test_p5_t21`) | 641 pass, 0 fail |
| `node --test "web/src/**/*.test.ts"` | 28 pass, 0 fail |
| `node build.ts` (web/) | exit 0 |
| `pnpm gen:errors` | regenerated `docs/errors.md` (DR404) |
| cargo | not run: no Rust touched |
| Browser check of the pages | not run (no lane started, no live services) |

New tests:

- One case in `engines/hub/hub.test.ts`, on the real control plane and a fake tracker API. A human's web read returns the issue and audits `ok` with null run and machine. A write tool is DR404 and audited `refused`. An agent is DR453. The canary never appears in a row. `listHubCalls` lists the rows with null run and machine and filters by outcome. A leak or a bypass here would be silent and costly.
- `features/integrations/integrations.test.ts`: ids read back (a broken one opens "not found" with no error), the provider's secret is picked in the server's order (project first, then tenant-wide), config diffing, and defensive issue and tracker reading.
- `contract.test.ts` covers the 11 new endpoints and the two new topics.

## Risks

- **No visual check.** The pages were built from existing primitives but not rendered at 1280/390 in either theme.
- **Member reads cost a real tracker call each.** Opening the issues page, changing a filter and opening an issue each make one audited call. A filter typed key by key does not call per key (filters apply on Enter or blur), but a member clicking around fills `hub_calls` faster than runs do.
- **Job type grants across projects.** `GrantView` names a job type by key only. Revoking a tenant-wide secret's job type grant from the web assumes the selected project's job type. A grant made to another project's job type with the same key would answer DR201 and needs the CLI.
- **The secret value is in React state while the dialog is open.** It lives only in that component and is cleared on close and on success, but browser extensions and devtools can read page state. It is never in the query cache, a log, the URL or a response.
- **`providers` notifies `vault` with project ''.** Every project of the tenant refetches its provider list on a settings change (cheap, three providers).
- **The DR404 code** could collide with another lane's new 40x code. The controller renumbers at merge.

## Likely conflicts

These files have additive edits:

- `db/migrations/index.ts`, `db/schema.ts` (`HubCallsTable`)
- `errors/codes.ts`, `errors/words.ts`, `docs/errors.md`
- `engines/hub/{calls,settings,tokens}.ts`, `api/hub-routes.ts`, `secrets/service.ts`, `live/hub.ts`, `cli/commands.ts`
- `web/src/app/{routes.ts,main.tsx,Shell.tsx}`, `ui/icons.tsx`
- `data/{contract,resources,topics}.ts`, `contract.test.ts`
