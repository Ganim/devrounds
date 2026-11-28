# P5-T02 SSE live UI: report

Branch `lane-p5-t02` (worktree `devrounds-lanes/p5-t02`), from `main` at `ece9ee8`.

## Design

- Source of events: Postgres triggers, not `notifyLive()` calls in writers. Migration `0035_live_notify` adds one
  plpgsql function `live_notify()` and an `AFTER INSERT OR UPDATE OR DELETE FOR EACH ROW` trigger on 28 tables. It
  sends `pg_notify('devrounds_live', {tenant, project, topic, key})`. Writes come from services, SQL functions
  (`claim_run`, `expired_offers`) and admin commands, and a writer cannot forget a trigger. NOTIFY goes out on commit
  and is dropped on rollback. Postgres folds equal payloads within a transaction, so bulk writes send one event per
  distinct key; `key` is null wherever the client doesn't narrow by it.
- Topics: `plan`, `job`, `run` (key run id), `log` (key run id, from `log_segments`), `queue`, `machine` (key machine
  id), `gate`, `conventions`, `flow`, plus `reset` from the hub. Tables no page reads send nothing: members, tokens,
  pairing codes, idempotency keys, learned needs, budgets, member prefs.
- Fan-out: `control-plane/src/live/hub.ts` `LiveHub` holds one LISTEN connection. It reuses `scheduler/wake.ts`
  `listen()` (its warn message no longer says "scheduler") and keys subscribers by tenant, so the tenant filter is the
  isolation boundary. A null project reaches every project of the tenant. `machine` is throttled to one event per
  machine per 5 s, trailing, so the last change always goes out. After a LISTEN reconnect the hub broadcasts `reset`,
  because NOTIFYs sent while the connection was down are lost.
- Machine connect/disconnect lives only in memory, so `Sessions.watch()` (gateway) publishes `machine` directly to the
  hub.
- Endpoint: `GET /api/projects/:key/live`, the project-prefixed form, so `contract.ts` and the contract test cover it.
  It uses the same member auth as every route (cookie or Bearer), and the tenant and project are fixed at open. An
  unknown or other-tenant project answers DR201 before the hijack. Headers: `text/event-stream`,
  `cache-control: no-cache, no-transform` (so a proxy doesn't compress it), `x-accel-buffering: no`, `connection:
  keep-alive`. It sends `retry: 3000` and a `: ping` every 15 s. Every 60 s it re-checks the caller through
  `memberOf()` (factored out of `authenticateMembers`) and ends the stream on failure or a tenant change. A `preClose`
  hook ends open streams so `app.close()` does not hang.
- No Last-Event-ID replay. Events carry only keys, and a client that (re)opens invalidates every query of its project,
  so a replay buffer would only save a few GETs.
- Web: `data/live.ts` keeps one EventSource per tab for the selected project (`useLive()` in `App`). Events are
  coalesced over 250 ms, then `invalidateQueries([project, name])` runs for each name `data/topics.ts` maps the topic
  to. Every open (the first one too) invalidates all queries of the project. When the browser gives up (CLOSED), the
  client reconnects with backoff from 1 s up to 30 s. `log` events drive the run-log live tail in `useRunLog`: it
  fetches new lines only when everything stored is already shown.
- Polling: the 10 s default is gone. `useEndpoint` polls every 30 s only while the stream is down
  (`useLiveConnected()`). Kept because a dead stream (proxy, server restart, LISTEN down) would otherwise freeze the
  view with no error. This matches design call 5.
- Queue "oldest wait" was computed from render time and moved with the 10 s poll. It now uses `useNow()`, the shared
  10 s clock already used by `<Time>`.

## Deferred

- Pushing the content of `LogChunk` (design call 5's exception, `GET /runs/:id/logs/live`): the gateway still drops
  `LogChunk`. The tail updates per stored segment, which is coarser than line by line. This needs gateway work beyond
  this task.

## Migration

`0035_live_notify` (function + 28 triggers, no tables). Renumbered to 0035 at merge (after 0034_secrets); a lane DB that ran 0036 must
merge before 0036 is applied to a database that keeps it (Kysely refuses a migration named below one already applied).

## Tests and checks (private DB `devrounds_test_p5_t02`)

- `control-plane/src/live/live.test.ts`: real triggers, LISTEN and HTTP stream. Tenant B writes (pairs a machine, adds
  a project), then tenant A pairs a machine, and A's stream holds exactly A's event. With the tenant filter removed
  the test fails, showing B's machine and plan events. A second test checks that another tenant's project answers
  DR201.
- `web/src/contract.test.ts`: every topic in `0035` WATCHED has an entry in `data/topics.ts`.
- `pnpm typecheck` passes. `biome check --error-on-warnings .` is clean. `pnpm test`: 608/608 pass.
  `node --test "web/src/**/*.test.ts"`: 18/18 pass. `node build.ts` passes.
- Live proof: `serve` ran on 127.0.0.1:4997 against the private DB with a scratch HOME and two bootstrapped tenants,
  curl `-N` on both streams. After B's `POST /phases`, A's stream showed only `retry`/`: open`, and B's stream got
  `{"topic":"plan","key":null}`. After A's write, A's stream got its event. The response headers were as listed
  above.

## Risks

- Not exercised in a browser (EventSource → invalidate path) or through the devlanes proxy. The headers are set so a
  proxy does not buffer, but I did not confirm on :4992.
- Row triggers add a `to_jsonb(row)` and a NOTIFY to every write of the watched tables. `machines` gets one per
  report (about every 10 s per machine) and `runs` one per update.
- A recheck that fails transiently (DB blip) ends the stream; the client reconnects.

## Likely conflicts

- `web/src/data/resources.ts`, `query.tsx`, `contract.ts` (P5-T12/T15 if they add endpoints or hooks).
- `web/src/features/queues/QueuesPage.tsx`, `ui/primitives/Time.tsx` and `ui/index.ts` (P5-T12 is porting pages to
  primitives).
- `web/src/app/main.tsx` (one line, P5-T15 adds the System page).
- `control-plane/src/api/server.ts` (route registration) and `migrations/index.ts` (0034/0035 entries).
