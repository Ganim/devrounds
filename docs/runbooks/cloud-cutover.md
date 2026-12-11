# Cutover of Guilherme's tenant to the cloud control plane

The control plane moves from his PC to the services VPS (P6 design §2R R1-R9). Every step below names how to check
it; stop at the first one that fails and follow "Rollback". The live switch has not happened yet: the steps marked
"needs the owner" wait on Guilherme.

## Before the day

1. Needs the owner: the host name (`devrounds.holven.cloud` proposed, §7R 1) and its proxied CNAME in Cloudflare.
2. Needs the owner: the resource fence (§7R 2) and the KEK file risk (§7R 3, R4).
3. Holt-infra: `apps/devrounds/compose.yml` from `deploy/control-plane.compose.yml` (mem_limit 768m, network
   `dokploy-network`, port not published, `/srv/devrounds` bind, KEK as Docker secret `devrounds-kek`), the Traefik
   router from `deploy/traefik-dynamic.yml`, and `trustProxy` = Traefik's address on `dokploy-network` with
   `clientIpHeader: cf-connecting-ip`. Check: `GET /api/health` through the host answers and reports `kek: file`.
4. Postgres on `postgres-central` (R3): role `devrounds_owner` (LOGIN BYPASSRLS CREATEROLE NOSUPERUSER), database
   `devrounds` owned by it, CONNECT revoked from PUBLIC, then `devrounds-admin owner init` and `migrate` in a
   one-shot container of the image.
5. Rehearse the restore (below) against the scratch database the day before.

## Restore drill (rehearsed 2026-12-11)

1. On the PC: `docker exec devrounds-postgres pg_dump -U postgres -Fc devrounds > drill.dump`. Note
   `select max(id) from plan_events` before the dump and after the exports below; equal means no plan write slipped
   in between.
2. Export every project of every tenant from the live database with `planning/export.ts exportPlan`, connected as a
   role without BYPASSRLS, and sha256 each file. `devrounds plan export` gives the same bytes for its project.
3. Copy the dump to the VPS, `create database <scratch>`, `pg_restore --no-owner --no-acl -d <scratch>`.
4. Create a login role without BYPASSRLS on the scratch database (select on `public` and `auth`, execute on
   `public` functions) and export the same projects through an SSH tunnel. Connected as a superuser, RLS is bypassed
   and the second tenant's `devrounds` export returns the first tenant's plan: the comparison must run under RLS.
5. Every sha256 must match the live export. Then drop the scratch database, the role and the dump.

Result on 2026-12-11: 204 MB dump, restore 144 s into `devrounds-postgres-test` (DevRounds' own Postgres 17 on the
VPS, not `postgres-central`), no pg_restore errors, plan_events 2546 on both sides, 5 projects in 2 tenants byte-equal
(devrounds plan 273374 bytes).

## The switch (needs the owner for the date)

1. Freeze: stop the DevRounds scheduled task on the PC (no run in `running`; `devrounds run list --state running`
   empty). The PC executor keeps its runs directory.
2. Backup: `pg_dump -Fc` as in the drill, kept in `~/.devrounds/backups/`.
3. KEK (R9): `devrounds-admin kek rewrap --to file --out <path>` on the PC; put the file in the Dokploy secret and
   Infisical `prod:/devrounds/kek` over SSH; delete the local file.
4. Data: `pg_restore --no-owner --role devrounds_owner` into `devrounds` through the tunnel to the bridge
   `127.0.0.1:5433`; `rsync` `~/.devrounds/logs` and `artifacts` to `/srv/devrounds`.
5. Start the Dokploy app; `GET https://<host>/api/health` reports the version and `kek: file`.
6. Byte-equal check: the plan exports of step 2 of the drill, taken before step 1, equal those of the cloud
   (P6-T01 criterion 2).
7. Repoint: `devrounds-executor repoint --url https://<host>` on guilherme-pc; the linux-1 executor on the VPS
   points at `http://control-plane:4992` inside `dokploy-network` or through Traefik, and its SSH reverse tunnel to
   the PC (`127.0.0.1:14992`) is retired. CLI `devrounds login` against the host; the GitHub App webhook URL.
8. Secrets go only over an encrypted link (DR373): a machine on plain http to a non-loopback address gets no run with
   secrets or a hub token. Check one secret-carrying run on each machine.

## Ports (P6-T01 criterion 5, probed 2026-12-11 from the PC)

DevRounds publishes nothing: 4992, 15433 (its test Postgres) and 14992 (the linux-1 tunnel) bind 127.0.0.1 only.
The host itself answers from outside on 22 (key only, password refused), and also on 465, 993 and 2465 (Stalwart),
2993 and 21115-21117 (RustDesk): published Docker ports bypass ufw. 80/443 did not answer from the PC's address,
consistent with `docker-user-fw` admitting only Cloudflare. The criterion "only 22, 80, 443 answer" therefore fails
on services that are not DevRounds'; changing them is the owner's decision.

## Rollback (48 h)

Stop the Dokploy app, restore the PC's scheduled task (its database is untouched since the freeze), repoint the
executors back to `http://127.0.0.1:4992`. Plan changes made in the cloud in between are exported with
`devrounds plan export` and imported on the PC.
