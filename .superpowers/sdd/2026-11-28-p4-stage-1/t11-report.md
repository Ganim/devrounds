# P4-T11 report: GitHub App and webhooks

Branch `lane-p4-t11`, rebased on main 9ecb632, worktree `C:/Users/Guilherme/Code/devrounds-lanes/p4-t11`.

## Design

The control plane opens no inbound route. A relay (Cloudflare Worker + Durable Object SQLite, `providers/webhook-relay/worker/`) receives GitHub deliveries, checks X-Hub-Signature-256 to drop noise and queues them for 7 days. `serve` runs `WebhookLoop` (`engines/webhooks/loop.ts`): every 10 s it pulls each tenant's relay with vault secret `webhook-relay-token`, verifies every signature again on the raw body with vault secret `github-webhook-secret`, ingests the delivery in one tenant transaction, and only then acks. Dedup is the unique `(tenant, provider, delivery_id)`. A delivery whose signature fails (a relay that forged or altered it) is stored without its body, never applied or routed.

Ingest (`intake.ts`) applies installation changes to `vcs_installations` and pull request state to `pull_requests` (only for repositories a human linked to a project with `vcs repo link`). An older `updated_at` never overwrites a newer state, check suites reset on a new head, and CI is aggregated per suite. Then triggers route the event (`triggers.ts`). A trigger is a project document `{key, flow, on: {provider, event, actions, where}, task: linked|finding|<task key>, throttle_per_h}`, set by a human only, and it acts as that member. Each fire is a savepoint; a live run for the subject is recorded `running` (DR314), a fire over the hourly throttle `throttled`, other errors `failed` with the code. Flow input gets only values matching `SAFE_INPUT`, so a PR title never reaches argv.

Every 10 min the loop reconciles: for each linked repository the source lists open PRs and each PR's check suites, and synthesizes the events a lost delivery would have carried (`opened`, `synchronize`, `reopened`, `edited`, `closed`, `check_suite completed/requested` with the aggregate as `conclusion`). The delivery ids come from the state they describe, so a repeated pass stores nothing. Triggers therefore fire on dropped deliveries too.

Engine and provider split: `engines/webhooks/contract.ts` defines `WebhookRelay` and `WebhookSource`. GitHub lives in `providers/github/{webhooks,app,rest}.ts` and the relay client in `providers/webhook-relay/provider.ts`, both registered in `engines/registry.ts`. P4-T15/T17 add events or read `pull_requests` without touching the engine.

GitHub App (`providers/github/app.ts`): `APP_PERMISSIONS`/`APP_EVENTS` are the whole design §2.G 34 grant, pinned by `app.test.ts`. The provider uses the App when `config.app_id` is set, else a PAT (`github-token`). RS256 JWT from vault secret `github-app-private-key`; installation tokens are minted per repository with exactly `APP_PERMISSIONS` and cached in-process. `devrounds vcs app --webhook-url ...` prints the manifest; `--check` compares it with the registered App.

Surface: API `/api/webhooks/{deliveries,status}`, `/api/vcs/{repos,app}`, `/api/projects/:key/{triggers,pull-requests}`. CLI `trigger set|list`, `webhook deliveries|status`, `vcs repo link|repos|prs|app`.

Migration `0040_webhooks` (after main's 0038_model_batches and 0039_hub_member_reads). It adds the tables webhook_deliveries, webhook_status, vcs_installations, vcs_repos, pull_requests, triggers and trigger_fires, all with forced RLS, composite FKs and FK indexes, plus the security-definer `webhook_relay_tenants` and `vcs_repo_tenants`. No new error codes: DR101, DR201, DR314, DR315, DR403, DR453 and DR506 are reused.

## Deviation

The user-to-server GH_TOKEN for runs is deferred to P4-T15. It needs an OAuth device flow plus HTTP calls during the claim transaction, and T15 is where runs first use it.

## Validation (private DB devrounds_test_p4_t11)

| Command | Result |
|-|-|
| `pnpm typecheck` | ok |
| `rtk proxy pnpm exec biome check --error-on-warnings .` | clean (537 files) |
| `pnpm test` | 650/650 passed |
| Rust | not touched |

New tests:
- `providers/github/app.test.ts`: the manifest equals the design set; the installation token is narrowed to one repo and the manifest permissions; the JWT verifies with the public key; the cache sends no second request.
- `engines/webhooks/webhooks.test.ts`: the real relay handler, fake signed deliveries and a fake GitHub API. Covered:
  - The relay refuses a bad signature and an unauthenticated pull with 401.
  - Pull, store and ack work, and a re-sent delivery is stored once.
  - A relay-forged delivery is kept unverified and is not routed.
  - The trigger starts a flow run and the PR state and CI are applied.
  - There is no inbound route (404).
  - The throttle yields started, running, throttled.
  - Reconciliation catches a dropped merge and a dropped CI failure, and fires the trigger; a second pass is a no-op.

## Risks

- The Worker code (`index.ts`, `SqliteRelayStore`) is only typechecked; the handler logic is tested under Node with the memory store. First deploy should be smoke-tested with a ping delivery.
- `webhook_deliveries` has no retention prune yet; bodies of unlinked repos' deliveries accumulate.
- Secrets read by the intake are cached 5 min per tenant/provider/name: a rotated, revoked or ungranted secret takes up to 5 min to take effect.
- Reconciliation costs 1 + one request per open PR + one per vanished PR per repository per pass (cap 250); repos with more than 100 open PRs leave the oldest to deliveries.
- `provider list` shows github lacking whichever credential path (PAT or App) is unused.
- Several `serve` processes would each pull; dedup keeps it correct, but requests double.
- A trigger keeps acting as the member who set it; removing that member is not handled specially.

## Live setup (Guilherme)

1. `devrounds-admin migrate` (applies 0040).
2. Deploy the relay: `cd control-plane/src/providers/webhook-relay/worker && wrangler deploy`. Then set the Worker secrets with `wrangler secret put WEBHOOK_SECRET` and `wrangler secret put RELAY_TOKEN`, using random values of at least 12 characters.
3. `devrounds vcs app --webhook-url https://<relay>/hooks/github` and register the App from that manifest (private, on your account). Install it on the repositories. Download its private key.
4. Vault:
   - `secret set github-app-private-key`, `github-webhook-secret` (same as the Worker's WEBHOOK_SECRET) and `webhook-relay-token` (same as RELAY_TOKEN).
   - `secret grant` the first two to provider `github`, the relay token to provider `relay`.
5. Providers:
   - `devrounds provider set vcs/github --config app_id=<id>`
   - `devrounds provider set webhooks/relay --config url=https://<relay>`
6. `devrounds vcs repo link <owner/name> --project <key>` per repository.
7. Write `trigger set <file.yaml>` documents for the flows.
8. Check with `devrounds vcs app --webhook-url ... --check`, `devrounds webhook status`, `devrounds vcs repos`.
