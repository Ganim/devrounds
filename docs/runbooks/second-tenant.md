# A second tenant on the cloud control plane

How the operator gives a second person their own tenant on `devrounds.holven.cloud` and how that person runs their
first gate on their own machine (P6 design §F 23, §H). The first tenant's machines never serve the second tenant: an
executor belongs to the tenant whose human paired it.

Admin commands run as a one-shot container of the deployed image on the VPS, against the owner and app database URLs
(cloud-cutover.md "Deploy"). They print a token or password once; send it out of band and never paste it into a log,
a chat with an agent or a ticket.

## Operator

1. `devrounds-admin bootstrap --tenant <tenant> --project <key> --name <project name> --human <member>`. Prints the
   human token once. Check: `devrounds-admin tenant list` lists the tenant with one member.
2. `devrounds-admin login create --tenant <tenant> --member <member> --email <email>`. Prints the web password once.
3. Deliver the token and the password out of band (in person, or a password manager share), each in its own message.
   If either leaks, `devrounds-admin token revoke <id>` or `login remove` and create a new one.
4. Optional limits: `devrounds-admin tenant limit set --tenant <tenant> --key <limit> --max <n>`; defaults apply
   otherwise (`tenant limit show`).

## Second person

1. `devrounds login --url https://devrounds.holven.cloud --token <token> --project <key>` on their own computer.
2. `devrounds machine pair-code --name <machine>`; on the machine, `devrounds-executor pair --url
   https://devrounds.holven.cloud --code <code>` within 10 minutes, then install it as a service
   (`devrounds-executor service install`; on Linux the `devrounds-executor*.service` unit). Check: `devrounds machine
   list` shows the machine connected. On a host that already runs another tenant's executor, the unit gets its own
   Unix user, home, `XDG_RUNTIME_DIR` and subuid range: job commands run as the unit's user, so a shared user could
   read the other executor's `machine-token` and `podman exec` into its containers.
3. First gate: `devrounds gate run <gate.yaml> --cwd <absolute checkout path> --machine <machine> --wait`. From Git
   Bash on Windows, prefix `MSYS_NO_PATHCONV=1` when the path is a Linux one, or Git Bash rewrites `/srv/...` into
   `C:/Program Files/Git/srv/...` and every check fails with "is not an absolute path".

## Checking isolation

`pnpm e2e:cross-tenant` with `DEVROUNDS_E2E_URL`, `DEVROUNDS_E2E_TOKEN_A`, `DEVROUNDS_E2E_TOKEN_B` and
`DEVROUNDS_E2E_PROJECT_A` (the script's header) calls every route of A's project as B and must exit 0. Pick a project key of A that B does
not have: keys are unique per tenant, so a shared key makes the script refuse to run (exit 2) instead of reporting
B's own project as a leak. Use short-lived tokens for B and revoke them afterwards.

## As run (2026-12-11)

Tenant `linux-lab`, machine `linux-1` (Linux executor on the VPS, checkout `/srv/devrounds/work/devrounds`), operated
by the agent with a second member under Guilherme's standing authorization (§F 23: no second person was available).
Gate f81477de (lint, lint-executor) passed there as `linux-lab`. The full DevRounds gate (7d8b0dd6) timed out in
typecheck and test: the 4-core VPS was at load 96, most of it orphaned `docker` CLI plugins the executor's docker
poll leaked (fixed in sys-linux spawn), so keep second-tenant proofs light on that host. Its conventions check read
`DEVROUNDS_URL` from `/etc/devrounds-executor.env`, still linux-lab's pre-cutover tunnel `http://127.0.0.1:14992`;
it now names `https://devrounds.holven.cloud` (`conventions show` answers there as linux-lab). The cross-tenant e2e passed for projects `clickmax` (9 routes refused,
51 identifiers absent) and `openholt` (7 routes refused). The probe member's tokens were revoked afterwards.
`linux-1` runs as user `devrounds`; tenant guilherme's pool host (`devrounds-executor-guilherme.service`, machine
`vps-pools`) shared that user until the P6 review moved it to `devrounds-pools` (home `/srv/devrounds-pools`, runtime
dir `/run/devrounds-pools`, subuids 300000-365535), checked with a `pool-proof` run on the `ci` pool.
