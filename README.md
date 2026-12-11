# DevRounds

Multi-tenant AI dev platform. Read `MANIFESTO.md` for the principles and `AGENTS.md` for the invariants.

```
pnpm install
pnpm db:up      # Postgres 17 on localhost:15433 (databases devrounds, devrounds_test)
pnpm test
pnpm typecheck
pnpm lint
```

`pnpm test` (`scripts/test.ts`) runs two test files per usable CPU, at most 8 (`--test-concurrency`). Each file opens its own pools, so the default (one per
CPU, 31 here) peaked at 50 Postgres connections and two suites at once exhausted `max_connections` 100 (53300, F-0072).
8 peaks at 24 connections in 82 s; 4 would peak at 16 but takes 125 s. Under a CPU quota (linux-1, 200%) the count
follows the quota, 4 there, since 8 files on two CPUs failed a different timing-bound test each gate (F-0121).

`docker/init.sql` creates the databases and the `devrounds_owner` role (BYPASSRLS, CREATEROLE, not a superuser; it owns
them) only when the `devrounds_pg` volume is new. `devrounds-admin migrate` and the test suite connect as that role, never
as `postgres`. On an existing volume, the suite creates the role by itself on its first run and drops the test databases
the superuser left (they are rebuilt); a database you keep moves once with
`devrounds-admin owner init --superuser-url postgres://postgres:<password>@127.0.0.1:15433/<database>`, which hands it
to the owner role and writes the owner URL to `server.json`. Set `DEVROUNDS_TEST_BOOTSTRAP_DATABASE_URL` when the
cluster's superuser is not `postgres:postgres`.

Run the control plane on this machine (Windows):

```
pnpm -F web build                  # web/dist is gitignored; without it the server serves no roadmap view
devrounds-admin init               # ~/.devrounds/server.json
devrounds-admin migrate            # also adds authSecret (session cookies) to server.json; run it before serve
devrounds-admin service install    # scheduled task DevRounds: supervisor + server on 127.0.0.1:4992
```

Guilherme's tenant runs on the services VPS since 2026-12-11 (P6-T01): `https://devrounds.holven.cloud`, the Dokploy
project "DevRounds" (holt-infra `apps/devrounds/compose.yml`), database `devrounds` on `postgres-central`. The PC's
scheduled task stays installed but disabled, for the rollback in `docs/runbooks/cloud-cutover.md`. A deploy builds
the image on the PC from `main` and never on the VPS:

```
docker build -f docker/control-plane.Dockerfile -t devrounds-control-plane:<sha> .
docker save devrounds-control-plane:<sha> | gzip | ssh vps 'gunzip | docker load'
# then Dokploy compose.update with IMAGEM=devrounds-control-plane:<sha> and compose.deploy (runbook "Deploy")
```

Migrations run before the deploy in a one-shot container of the new image, under `~/.devrounds/deploy.lock`.

Then create the tenant and an agent token, log the agent CLI in and load the roadmap:

```
devrounds-admin bootstrap --tenant <name> --project devrounds --name DevRounds --human <name>   # prints a human token once
devrounds-admin token create --tenant <name> --member <agent> --kind agent                      # prints an agent token once
devrounds login --url http://127.0.0.1:4992 --token <agent token> --project devrounds
devrounds plan import roadmap/snapshot.yaml
devrounds-admin login create --tenant <name> --member <human> --email <email>                  # prints a web password once
```

Sign-in accepts the loopback origins only. To open the web view through a local https proxy (devlanes), add its
origin to server.json, for example `"webOrigins": ["https://devrounds.clickmax.localhost"]`, or set
`DEVROUNDS_WEB_ORIGINS` (comma-separated), then restart serve.

### Behind a TLS proxy (container)

`docker/control-plane.Dockerfile` builds the control plane image (build from the repository root; the lane never
publishes it). The path is client, Cloudflare, Traefik, `serve`, and `deploy/control-plane.compose.yml` is the
example. Settings, each in `server.json` or as the variable:

| Field            | Variable                     | Meaning                                                                                                         |
| ---------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `host`           | `DEVROUNDS_HOST`             | Listen address, default `127.0.0.1`. The image sets `0.0.0.0` and never publishes the port.                     |
| `publicUrl`      | `DEVROUNDS_PUBLIC_URL`       | Public origin (`https://host`). Unlisted artifact URLs are built on it, and sign-in from it is allowed.         |
| `trustProxy`     | `DEVROUNDS_TRUST_PROXY`      | Exact address of Traefik on the docker network (comma-separated for several). Never a range.                    |
| `clientIpHeader` | `DEVROUNDS_CLIENT_IP_HEADER` | Header Traefik forwards with the real client address, `cf-connecting-ip` behind Cloudflare. Needs `trustProxy`. |

The client address (pairing lock buckets, sign-in rate limits) is that header only when the request's socket is one of
the `trustProxy` addresses; from any other socket the header is ignored and the socket's own address is the client.
Fastify's own `trustProxy` stays off, so `X-Forwarded-For` is never read.

An unlisted artifact (a screenshot or diff meant for a pull request body) is served by the control plane at
`<publicUrl>/a/<key>`, with no login; its 128-bit key is the capability and the URL stops at the row's 15 day expiry.
The S3 bucket behind it stays private, and the provider no longer takes `public_url`; an unlisted upload answers DR315
while `publicUrl` is unset.

Cloudflare closes a proxied connection after 100 s without a byte. The event streams and the executor socket write every
15 s, and the Traefik entrypoint must not time them out: set `writeTimeout=0` and an `idleTimeout` above 10 minutes.
The image has no KEK provider yet (the DPAPI file is Windows only), so secrets answer DR505 in a container until the
cloud KEK provider lands.

A tenant can hold several projects: `devrounds-admin project add --tenant <name> --key <key> --name <project name>`.

Each tenant has limits (requests a minute, queued jobs, machines, log bytes and storage bytes a day, machine minutes).
A tenant with no row gets the defaults in `control-plane/src/tenancy/limits.ts`. Only the operator changes them:
`devrounds-admin tenant limit set --tenant <name> --key <limit> --max <n>`, `tenant limit show`, `tenant usage`. A tenant
reads its own use with `devrounds usage`; past a limit the API answers DR367 with the limit, what was used and the max.
Every `devrounds` command except `login` takes `--project <key>` to use that project for one invocation instead of
the configured one; a key outside the token's tenant answers DR201.

Finding tasks track something a tool found (a lint rule, a flaky test, a failing check). `devrounds task open-finding
--source-key <key> --title <text>` (`POST /findings`) opens an unphased task keyed `F-` plus 4 digits, the next after
the highest such key, and prints `opened F-0003 <title>`; while a task of that source key is open (not done or
cancelled) it prints `already open F-0001 <source key>` and writes nothing. Reopening a closed task of a key that
another open task holds answers DR309. Plan files carry the key as `source_key`, set only when import creates the task.

Work tasks are the project's own numbers for work, keyed `T-` plus 4 digits the same way (`POST /work-tasks`). `devrounds
task new --title <text>` opens one linked to no issue. `devrounds task from-issue --kind <kind> --ref <ref> --title
<text>` opens the task of an issue of an outside tracker (e.g. `--kind linear --ref FLOWS-123`): source key
`<kind>:<ref>` and a link of that kind and ref; while it is open the same issue prints `already open T-0001` and writes
nothing. Flows run on a work task with `devrounds flow run <flow> --task T-0001`. A flow template reads the task as
`{{task.key}}` and `{{task.link.<kind>}}`, and `{{task.title}}` only in a park reason or a job's prompt input (never a
cwd, argv or env). The start snapshots those values into the run's input (`task.key`, ...), so editing the task later
changes nothing for the run, and refuses (DR101) a task with none or two links of a kind it reads, a link ref or task
key of an unsafe shape, or a title that is not one line of at most 1000 characters. A flow document with `requires_link: <kind>` refuses (DR322) a task without such a link before
any node runs. `flow run --finding <source key>` still works: when the source key is `<provider>:<ref>` of a hub
provider (e.g. `linear:FLOWS-123`) the finding links that issue, so `requires_link` holds for it too.

Triage (P5-T29) is where a work task waits before delivery. `task new|from-issue --item-kind <bug|idea|feature|chore|
question>` (or `devrounds triage kind <task> <kind>`) says what it is; `triage attach <task> <file>` stores a file on
it (at most 5 MiB, 20 per task; `triage attachment <task> <id> --out <path>` saves one). A triager agent writes the
task's plan with its open questions, `devrounds triage plan <task> --body-file <plan.md> --question <text>...`, each
call a new version; `triage show <task> [--all]` prints the task, its files and its plan versions with the answers.
A person answers the newest version once (`triage answer <task> --version <n> --answer <text>...`, human members
only; DR326 for an older, answered or question-free version), and the answer starts the project's `triage` flow on
the task again with the input of the turn before, so the next turn reads the answers (DR314 while a turn still runs).
`triage promote <task> [--link-kind <kind> --link-ref <ref>]` (human only) accepts the newest plan and starts
task-to-pr (`--flow` for another) in one write; a flow with `requires_link` refuses an unlinked task (DR322), and
`--link-*` link it first. The work board shows the kind and plan state on triage cards, and the plan, questions,
answers, files and promote in the card's modal. A generic triager job type and triage flow are in
`roadmap/fixtures/job-types/triager.yaml` and `roadmap/fixtures/flows/triage.yaml`. A plan that a person builds by
hand (a project with no task-to-pr, or work that is not a pull request) is promoted to the flow in
`roadmap/fixtures/flows/manual.yaml` (`devrounds flow set` it once, then `devrounds triage promote <task> --flow
manual`): its run parks until a person finishes the work and resumes it (`devrounds flow resume <run>`, human members
only), which finishes the run.

A flow document may also set `description`, `priority` (0 to 50: points its jobs get in the claim order, so they go
ahead of other flows' jobs in the same queue until those have waited that many minutes), `dedup` (a template over the
input; a start is refused with DR314 while a running run of the flow has the same rendered key) and `input` (a JSON
Schema subset; a start whose input does not match is DR101). Besides the job, branch, wait and park kinds, a node may
be an `approval` (waits for `devrounds flow approve|reject <run> [--reason]`, human members only, and leaves with done,
rejected, or timeout after `deadline_s`), a `map` (starts one run of `flow` per item, at most `concurrency` at once,
and leaves with done, red or timeout), an `action` (calls a hub tool that does not publish outside, as the member who
started the run) or an `enqueue` (queues a job and goes on without waiting for it). The Esteira deletes a flow
through a plan with no document: it is refused (DR343) while a trigger, schedule, patrol or another flow names it, and
the versions stay for the runs that used them.

The web view at http://127.0.0.1:4992/ signs in with that email and password (Better Auth, schema `auth`). A session
cookie writes only from the page itself: a write needs the `x-devrounds-action` header and, when the browser sends
them, the server's own `Origin` and `Sec-Fetch-Site: same-origin`; anything else is DR402. The CLI and agents use a
token and never meet that check. What a member arranges in the view (order, custom names, columns) is saved per
member and project at `GET /prefs`, `GET|PUT /prefs/<name>` (body `{ "value": <json> }`, at most 64 KiB), so it
follows the member to every device. `devrounds-admin login remove`
deletes a login and its sessions. Besides the roadmap, the view shows machines (free memory, the needs reserved by
offers and the reserve), queues, jobs, runs and one run with its log, at `#/machines`, `#/queues`, `#/jobs`, `#/runs`
and `#/runs/<id>`. The plan board at `#/board?phase=<key>` (`all`, `none` for unphased) has a column per task
state: dragging a card, the arrow keys on its grip or "Move to" in its menu call the same transition as `devrounds task
start|done|block`, so the same rules refuse a move and the card goes back. `#/board/<task>` opens the task beside it:
criteria checked with evidence, links, rename, and the task's runs (`GET /runs?task=<key>`) and events
(`GET /events?taskKey=<key>`). Logs go to `~/.devrounds/logs/`. `devrounds-admin service uninstall` stops and
removes the task.

The task runs `supervise.ts` under a hidden `conhost`, and `supervise` restarts `serve` when it exits. `supervise`
exits when the process that started it is gone, and `serve` stops with it, so stopping the task (`schtasks /End`,
Stop-ScheduledTask) stops both and the next run starts the code on disk. Started by hand from a shell
(`node control-plane/src/service/supervise.ts`), `supervise` exits when that shell closes. A `serve` that finds its port
taken exits with DR504, naming the process that holds the port.

## Executor

The executor is a Rust workspace under `executor/` (Windows 11, toolchain pinned in `executor/rust-toolchain.toml`;
rustup picks it up only when cargo runs inside `executor/`). Its crates are copied from devlanes;
`executor/NOTICE` lists the origin and every change.

```
cd executor && cargo build --release   # target/release/devrounds-executor.exe
pnpm test:executor                       # cargo test for the whole workspace; a stall leaves a capture in the log
pnpm lint:executor                       # rustfmt check + clippy with -D warnings
```

The `sh.exe` tests need Git for Windows on `PATH`.

Pair this machine and run the executor as a service (the control plane must be running):

```
devrounds machine pair-code --name <machine>                       # human token; prints the pair command
executor\target\release\devrounds-executor pair --url http://127.0.0.1:4992 --code <code>
executor\target\release\devrounds-executor service install          # scheduled task DevRoundsExecutor
```

`service install` needs a paired home (`~/.devrounds/executor`, or `DEVROUNDS_EXECUTOR_HOME` set as a user variable so
the task sees it). It copies the binary to `<home>\bin`, so later builds neither fail on a locked file nor change the
running service; run it again to install a new build. The task starts `supervise` under a hidden console at logon (and
every 5 minutes if it is gone), at normal priority like both scheduled tasks (a task defaults to below normal, and under
load the executor then saw a run exit minutes late); `supervise` keeps `run` going with the control plane's restart backoff (1 s doubling to
30 s, reset after 5 min up) and writes `<home>\logs\executor-YYYY-MM-DD.log` (UTC days, rolling to `.1`, `.2`, ...
past 10 MB, 14 days kept). One `supervise` runs per home; a second one exits at once. `run` exits when its supervisor
does; runs keep going and the next `run` reports them as orphans. `service uninstall` stops and removes the task and the
copy, and keeps the home; run it from the build, not from the installed copy, which cannot delete itself.

### Linux executor

The same binary builds on Linux (cgroup v2, systemd) with the same toolchain: `cd executor && cargo build --release`.
It pairs as above and installs as a systemd service, as root:

```
devrounds-executor service install [--user <account>] [--memory-max 4G] [--cpu-quota 200%]
devrounds-executor service uninstall
```

`service install` writes `devrounds.slice` (the limits for the executor and all its runs together: `MemoryHigh` 3G,
`MemoryMax` 4G, `MemorySwapMax` 512M, `CPUQuota` 200% by default, and `CPUWeight`/`IOWeight` 50 so the host's other
services win under contention) and `devrounds-executor.service` (`Slice=devrounds.slice`, `Delegate=yes`,
`KillMode=process`, `DEVROUNDS_EXECUTOR_HOME` from the paired home), then enables and starts it. The service is
delegated its cgroup: the executor moves into `<cgroup>/executor`, and every run gets its own cgroup under
`<cgroup>/runs`, so the slice limits bound the runs too. A run's process tree, peak memory (`memory.peak`), CPU time
and hard stop (`cgroup.kill`) all come from its cgroup, which a daemonized or reparented descendant cannot leave.

`KillMode=process` keeps runs alive across an executor restart or upgrade. There is no hand-over on Linux: the next
executor finds them through the store (pid, start time, boot id) and reports them as orphans, and the control plane's
orphan policy ends them. The Hello message leaves out the features this platform lacks (`adopt`, `agent-session`,
`memory-categories`, `pty`, `disk-scan`, `notify`, `machine-commands`, `reclaim`, `installed-binary`); `docker` stays.
Memory pressure comes from PSI and `MemAvailable`.

The cgroup tests (`cargo test -p devrounds-runner-linux --test cgroup`) need a delegated cgroup v2 with the memory, cpu
and pids controllers and the test process alone in it; without one they print why and pass. On a Windows host run the
suite in a privileged container (`--privileged --cgroupns=private`) on a Linux filesystem: the `devrounds-logs` tests
fail with `NotFound` on a Windows bind mount. Whether the limits hold on the services VPS is checked there.

`devrounds run start <jobType> --cwd <path>` queues a run (`--machine <name>` pins it, `--queue <key>` picks a queue);
it never fails because no executor is connected. The control plane's scheduler offers queued runs to connected machines
that sent a `MachineReport` in the last 30 s, the one with the most free memory first, as long as the run's learned
memory need fits in free memory minus the reserve (a tenth of the total, at most 2 GiB) minus the needs already
offered there and what its running runs may still claim (their needs minus the memory the machine used since
it last reported no run). It wakes on a Postgres NOTIFY (`devrounds_scheduler`) when a run is queued or ends, when an executor
connects or reports, and on a poll every `schedulerPollS` seconds (default 15, `DEVROUNDS_SCHEDULER_POLL_S`), which
keeps placing runs if its LISTEN connection is down. `offerTimeoutS` (default 120, at least 5,
`DEVROUNDS_OFFER_TIMEOUT_S`) is how long an executor has to answer an Offer. Both go in `server.json` or the
environment. An Offer with no answer in time (any event of the run, `Delayed` included, answers it) is withdrawn: the
run stops with class infra, a new run of the same job is queued (cause `requeue`, which never counts toward the job
type's `max_attempts`), and the executor's live session, if any, is closed with 4408. Stopping an offered run of a
machine that is not connected ends it at once the same way, withdrawn, with class cancelled. The next `HelloAck` lists
the runs withdrawn in the last 7 days, and the executor drops those it still holds before they start (one already
started is stopped). At start, `serve` gives every pending Offer a full timeout again before its first tick, so offers
made before a crash are not withdrawn while their executors reconnect. The control plane pings each executor session
every 15 s and ends it after two pings go unanswered; the executor drops a session that sent no frame for 45 s and
reconnects after 1 s, doubling to 30 s, each wait moved by up to ±20 %.

```
pnpm footprint    # after 60 s with no job running: private bytes of both services against their budgets
pnpm e2e          # the executor end to end through the scheduler (scenarios below), then the footprint
```

`pnpm footprint` finds what the `DevRounds` and `DevRoundsExecutor` tasks run: the control plane's `supervise.ts` and the
`main.ts serve` under it, and the executor copy's `supervise` and `run` (a lane's or the e2e's processes do not count,
and a missing one fails its side by name). It waits until `GET /api/machines` reports no running job for 60 s (`DEVROUNDS_URL`/`DEVROUNDS_TOKEN` or the
`devrounds login` config) and fails over 50 MB (executor) or 300 MB (control plane), 1 MB = 1 000 000 bytes.
`--control-plane-pids` and `--executor-pids` measure given processes instead; `--idle-ms` changes the window.

`pnpm e2e` installs nothing: it builds the release binaries, starts its own control plane on the test database at
port 4993 (offers expire after 5 s, the scheduler polls every 2 s) and its own executor under `supervise` with a home
and a `tree-fixture` copy in `.superpowers/tmp`, pairs it into a fresh tenant and runs the job types of
`roadmap/fixtures/job-types`, every run placed by the scheduler: synthetic, `pnpm lint`, a schedule every 60 s, the dag
batch red then green, a retry, an offer that expires on a suspended `run` and is requeued, an orphan, a gate (the lock
refusing a second one with DR308, a waiting one, a full cache hit, gate indicators), conventions and a re-pair. The
conventions case proposes and approves `roadmap/fixtures/conventions/e2e.yaml` in its own tenant, renders it into a
directory of its own and runs `roadmap/fixtures/gates/conventions-e2e.yaml` there with each diff fixture: `red.diff`
fails `check_red` with its recorded check, a hand edit of the block fails with `docs_drift`, `green.diff` passes and
then passes from the cache (a key holding the `documentSha`), and after version 2 is approved the green check runs
again. Its executor gets the e2e tenant's `DEVROUNDS_URL`, `DEVROUNDS_TOKEN` and `DEVROUNDS_PROJECT`, never the user's.
It then measures the footprint of its own processes (and `serve` alone against a 230 MB early warning) and stops
those, and only those, so an installed executor service is left alone. It needs Postgres (`pnpm db:up`) and takes
about 4 minutes, most of it the schedule's first fire and the 60 s idle window.

`pnpm devlanes-sync --fetch` fetches upstream devlanes into the gitignored `executor/.devlanes-cache`, stamps the fetch time
and fails (exit 1) listing every upstream commit that touches a mapped crate, partial copy or workspace file and is not
yet ported or recorded as `[[reviewed]]` in `executor/devlanes-sync.toml`. It also fails when a mapped path vanishes
upstream or `synced_commit` is missing from the cache. Without `--fetch` it only reads the cache. `pnpm test` runs the
same check against the cache as it is, so it only proves "nothing new since the last fetch" and fails when that fetch is
older than 7 days: run `pnpm devlanes-sync --fetch` first (CI must do the same).

`--open-tasks` opens one F- task per pending commit (key `devlanes:<sha>`, a commit touching two crates is one task)
through `task open-finding`, so a commit that already has an open task opens nothing. It exits 0 once every pending
commit has a task and otherwise with the first failing CLI exit code (4 and 5 stop at once). Closing the F- task
without advancing `synced_commit` or adding `[[reviewed]]` reopens it the next day. `roadmap/fixtures/job-types/devlanes-sync.yaml` runs
`pnpm devlanes-sync --fetch --open-tasks` daily on a machine whose user variables hold `DEVROUNDS_URL`,
`DEVROUNDS_TOKEN` and `DEVROUNDS_PROJECT`:

```
devrounds jobtype set roadmap/fixtures/job-types/devlanes-sync.yaml
devrounds schedule set devlanes-sync --job-type devlanes-sync --cwd <repo> --daily 06:30
```

## Queues, batches and schedules

Every run waits in a queue of its project. `default` is created the first time a run uses it, and `gates` (where a
gate's checks go) the first time a gate uses it; any other queue is created first:

```
devrounds queue set <key> [--priority <n>] [--concurrency <n>|none] [--machine-concurrency <n>|none]
                    [--job-types <a,b>|none]
devrounds queue list     # depth = runs queued, in flight = offered, admitted or running
devrounds queue pause|resume <key>
devrounds queue drain <key>
```

The scheduler takes the queue with the highest priority first and the oldest run in it first. `--concurrency` caps
the runs in flight in the queue and `--machine-concurrency` the ones on a single machine (both count offered, admitted
and running runs); `--job-types` lists the job types allowed in it (any other answers DR153).

A paused queue places none of its runs (batch runs included); queued runs wait and runs in flight finish.
`queue drain` stops every queued run of the queue (class `cancelled`, so their dependents are skipped) and leaves the
queue open: pause it first to stop new runs landing behind. `devrounds run prioritize <id>` moves a queued run to the
front of its own queue; the queue priority still decides between queues. Each of these is recorded in the project
history with who did it. Any member may pause, resume or prioritize; only a human member may drain (DR453).

A batch queues several jobs at once, all or nothing, with dependencies by `ref` inside the file (a cycle answers DR152).
Each job also takes `machine`, `queue` and `task`:

```yaml
jobs:
  - ref: build
    job_type: dag-build
    cwd: C:\src\app
  - ref: test
    job_type: dag-test
    cwd: C:\src\app
    depends_on: [build]
```

```
devrounds batch submit <file.yaml>   # each job with its run
devrounds batch show <id>            # failed and skipped jobs first
```

A job can also carry `args` (appended to the job type's `command.args`, at most 200 of up to 4096 characters) and
`env` (values by variable name, at most 50, names `[A-Za-z_][A-Za-z0-9_]*` up to 200 characters, values up to 4096),
in a batch file or with `devrounds run start ... [--arg <a>]... [--env NAME=value]...` (`--arg=--flag` for a value
that starts with a dash). The job type decides what a job may give: `args_from_job: true` takes job args, and
`job_env: [NAME, ...]` lists the names a job may set (anything else answers DR101 at the job's `args` or
`env/<NAME>`). `env_set: { NAME: value }` gives every run of the job type a value; a job's value for the same name
wins. Names compare ignoring case, as Windows does, and `DEVROUNDS_RUN_ID` is the executor's alone. These values are
stored on the job and the job type and sent to the machine, so they are names and flags (a database name, a shard
number), never secrets: a secret stays in the machine's environment and reaches the run through the job type's `env`
allowlist. The scheduler offers runs only to executors that speak the `job-env` protocol feature, since an older one
would drop these values; update the executor along with the control plane.

```yaml
key: test-shard
command: { program: node, args: [--test] }
args_from_job: true
job_env: [DB_NAME]
env_set: { LOG_LEVEL: warn }
```

A batch job can carry a `cache_key` (1 to 200 characters) that names its inputs, such as a tree hash. The caller
computes it; DevRounds never reads the repo. When a run of the same project, job type and `cache_key` finished within
the last 7 days, the new job ends `finished` at submit and its run points to that run (`cached from <id>` in
`devrounds run show`, `(cached)` in `devrounds batch show`); nothing runs, and the jobs that depend on it can start at
once. The newest such run is the source. A job behind a job that runs is never a hit: a job with `depends_on` is a
hit only when every job it depends on is a hit of the same submit, so the rules above for dependencies still hold. A failed run, a run that was itself a cache hit, an older one, or one of
another job type or project never answers, so the job runs. Cache hits are not counted in `devrounds indicators`.

A job type can state a starting need with `need_mb` (MiB, 1 to 1048576, like the 512 MiB default). It is the memory the
scheduler reserves for a run while the key (job type on a machine) has fewer than 3 samples; from the third on, the
median peak of its last 10 runs wins.

A job type can run inside the environment of its run's cwd with `environment: { provider: devlanes, mode: with }`.
Mode `with` starts `devlanes with -- <command> <args>` in the cwd, so the command runs in that worktree's lane (its
ports, URLs and env) and the lane units it started stop when it ends; mode `status` runs the command as is. In both
modes the executor first runs `devrounds environment probe` in the cwd with the run's environment (at most 15 s): it
prints `devlanes status --json` with each serving unit's port asked once over HTTP (`/-/health`, 2 s), a unit that
answers nothing or 5xx reading `unhealthy` with the answer as its `reason`, which Slots shows with Reiniciar. The
lane it names is stored on the run: `GET /api/projects/<p>/runs/<id>` has `environment` (provider, mode, `lane` with
its reference, branch, path, state and units with their URLs, pid, memory and CPU, or `error` saying why there is none), and `devrounds run show`
prints it as `environment: devlanes with · lane <ref> <state> · <unit> <url>`. The command and the probe see only the
job type's `env` allowlist, so it lists what devlanes needs (`roadmap/fixtures/job-types/lane.yaml`). DevRounds never
starts or stops a lane outside such a run; an executor older than the `environment` protocol feature still runs mode
`with`, with no lane on the run. Providers live in `control-plane/src/environments`; devlanes is the only one.

A job is offered only once every job it depends on finished. When one fails or is stopped, every open job waiting on
it, directly or through others, becomes `skipped` and is never offered. A job type's `retry` decides when a failed run
is tried again: `on` lists the failure classes (default `[infra]`), `max_attempts` counts the attempts (default 1, no
retry) and the next attempt is queued `backoff_s × 2^(attempt − 1)` seconds after the run ended (default 30, at most
1 h). A requeue after an expired offer is not an attempt. `roadmap/fixtures/job-types/flaky.yaml` and
`roadmap/fixtures/batches/dag.yaml` are the examples `pnpm e2e` runs.

A gate (`POST /api/projects/<key>/gates`) is a repo's checks for one worktree, submitted as one batch: every check is
pinned to the gate's machine (the one named, else the tenant's only live machine; with several, DR101 at `/machine`)
with the gate's cwd, in the `gates` queue unless the gate file names another. One gate runs per worktree (project,
machine and cwd with the drive letter lowercased, `/` as `\` and no trailing separator): another submit for it answers
DR308 naming the running one. The gate ends when no check is left open, in the same transaction: `failed` if a check
failed, else `cancelled` if one was stopped or skipped (a stop skips its dependents), else `passed`; a gate whose every check is a cache hit
passes at submit. A policy retry keeps it running; a person's retry after it ended leaves it as it is.

### Gates

```
devrounds gate run <file.yaml> --cwd <path> [--machine <name>] [--head-sha <sha>] [--dirty] [--wait] [--wait-lock <s>|--no-wait-lock] [--json]
devrounds gate show <id> [--wait] [--json]
```

The gate file is a batch file without `cwd`, `machine` and `queue` on the checks:

```yaml
key: pre-pr # names the gate
queue: gates # optional, default gates
checks:
  - ref: prepare
    job_type: install
    cache_key: tree-1 # optional, see the result cache above
  - ref: test
    job_type: test
    depends_on: [prepare]
```

`gate run` parses the file locally (a problem is DR101 with its line) and submits it. The worktree lock is one running
gate per project, machine and cwd. When it is held, `gate run` waits on the holder with `GET /gates/<holder>?wait=25`
and submits again with a new Idempotency-Key, for `--wait-lock <s>` seconds (default 900), then exits 1 with DR308.
`--no-wait-lock` (or `--wait-lock 0`) exits 1 with DR308 and the holder's id at once. `--wait` then polls the gate
until it ended. While a check stays queued with no live machine able to take it, `gate run|show --wait` and
`run show --wait` print one line to stderr naming why, at most every 30 s: `not placed: no machine connected`,
`not placed: check <ref>: machine <name> (pinned) is offline`, or `not placed: needs <n> MiB, above the <n> MiB free on
<machine>` (free after the reserve and the runs already offered or running there, as the scheduler counts it). The reason is
`unplaced` on each check of `GET /gates/<id>` and on `GET /runs/<id>`. The checks hit the result cache by their `cache_key`, so a gate whose every check is a hit passes at
submit.

The output lists failed, skipped and stopped checks first (`<ref> <runState> <class> <duration> <summary>`, the later summary lines under it indented 4 spaces, then
`log: devrounds run logs <runId>`), then the gate line and the other checks; the last line is the next command.
`--json` prints the gate view as the control plane answers it (`GET /gates/<id>`), and nothing else.
Each check carries `exitCode` there: the latest run's exit code, a cached check's source run's, null for a run that never exited (queued, skipped).

`devrounds run logs <id> --out <file>` fetches every page and writes the whole log to the file (created or replaced), then prints `wrote <bytes> bytes to <file>`. DR101 when the directory does not exist. Without `--out` it prints one page.

DevRounds's own checks are `roadmap/fixtures/gates/devrounds.yaml`, with job types `devrounds-*` in `roadmap/fixtures/job-types` (`jobtype set` each one first):

```
devrounds gate run roadmap/fixtures/gates/devrounds.yaml --cwd <repo> --wait
```

`devrounds-test` reads `DEVROUNDS_TEST_DATABASE_URL` and `DEVROUNDS_TEST_ADMIN_DATABASE_URL` from the machine env allowlist, so a private test database is set on the executor machine, never as a job value. Without them each checkout uses its own database, `devrounds_test_<directory>` (`devrounds_test` for a checkout in `devrounds`), created on first use, so a branch's migration never reaches another checkout's tests. A checkout's own test database that ran a migration the checkout no longer has at that place (a rebase renumbered it) is dropped and created again by the tests. The gate job types never run `pnpm install`: they test the worktree as it is installed.

A schedule queues a job of a job type on a clock:

```
devrounds schedule set <key> --job-type <jt> --cwd <path> (--every <seconds> | --daily HH:MM) [--queue <key>] [--machine <name>] [--disable]
devrounds schedule list
devrounds schedule fire <key>   # once, now, as you; the clock stays
```

`--every` is at least 60 s, counted from the last fire; `--daily` is the wall clock of the tenant time zone. A schedule
whose last job is still open lets that fire pass, and one missed while the control plane was down fires once when it
is back. `schedule set` replaces the whole definition; saving the same timing again keeps the clock. A flow schedule
(`--flow <flow> --task <key>`) fires only the flow version it was set with (`--flow-version`, the latest when
omitted), as the member who set it; after a `flow set` its fires are refused (DR330) until it is set again.

`schedule fire` makes what the schedule makes right away, as the member who fires it, also when the schedule is
paused; its next due fire does not move. It answers DR335 while the previous job is open or the flow run is running.
Patrol schedules are fired with `devrounds patrol run`.

`devrounds run list` and `devrounds indicators` (runs, queue wait, run time and failure classes per day or week) read
what happened; `devrounds indicators --gates` reads gates instead (pass rate, cache hit share and wall time p50/p90
per gate key, red checks per job type, by the day the gate ended); the web view shows the same at `#/queues`, `#/jobs` and `#/runs`.

`devrounds report improvement [--day <date>] [--open-tasks]` (`GET /reports/improvement?day=`) compares one local day
of the tenant (default yesterday) with the 7 days before it and prints each finding as a failure, then the 5 slowest
steps, the retries per job type and the unclassified share of the day. Runs count by the local day they finished;
cache hits and skipped runs are left out. A step is a `run_steps` entry; a job type that reports no steps is measured
on its run time as step `run`. The findings and their thresholds (constants in `control-plane/src/runs/improvement.ts`):

| Kind                 | Source key                            | When                                                                 |
| -------------------- | ------------------------------------- | -------------------------------------------------------------------- |
| `step_growth`        | `improvement:step:<jobType>:<step>`   | p50 grew > 20 % and > 10 s, with ≥ 3 samples on the day and before   |
| `class_doubled`      | `improvement:class:<jobType>:<class>` | failures of the class on the day ≥ 2 and ≥ 2 × the daily mean before |
| `retries_doubled`    | `improvement:retries:<jobType>`       | retries on the day ≥ 3 and ≥ 2 × the daily mean before               |
| `unclassified_share` | `improvement:unclassified`            | unclassified failed runs of the day > 5 % of its failed runs         |

`--open-tasks` opens each finding through `POST /findings` (title, the evidence as description, criterion `explained
or fixed, with evidence`), so a finding reported again while its F- task is open opens nothing. Class `unclassified`
is never a `class_doubled` finding (the share covers it), and a step key longer than 300 characters names the step as
`sha256-<16 hex>` (the title keeps the name). A finding the control plane refuses does not stop the others: each is
tried, refusals print first as `not opened <source key>: <error>`, and the command exits with the CLI code of the
first one. The job type
`roadmap/fixtures/job-types/improvement-report.yaml` runs it daily on a machine whose user variables hold
`DEVROUNDS_URL`, `DEVROUNDS_TOKEN` (an agent token) and `DEVROUNDS_PROJECT`:

```
devrounds jobtype set roadmap/fixtures/job-types/improvement-report.yaml
devrounds schedule set improvement-report --job-type improvement-report --cwd <repo> --daily 06:00
```

#### Correction loop

A finding is corrected by flow `correction` (`roadmap/fixtures/flows/correction.yaml`): an agent (`devrounds-fix`)
fixes it in a worktree and opens a pull request, which is linked to the F- task; a `measure` node rechecks every hour
until the pull request merged and the window after the merge is complete, then compares the indicator with the 7
days before the merge. The finding's source key is its indicator, so every key in the table above can be corrected
(registry and rules in `control-plane/src/runs/measure.ts`; all are lower-is-better). The window is complete after 3
local days or 20 samples; fewer than 3 samples on either side is `insufficient`. `improved` means at most 90 % of
before (node field `threshold_pct`, default 10): the finding's open criteria are checked with the numbers as `note:`
evidence and it is closed. `not_improved` leads to a `revert` node, which opens the revert task (F-, source key
`revert:<finding>:<repo>#<number>`), records it on the measurement and starts flow `revert` on it with the merge
commit the code host reported; an agent (`devrounds-revert`) reverts it and opens a pull request a person merges or
closes. Each verdict (`finding_measured`) and revert (`finding_revert`) is a plan event of the finding.
`devrounds report measurement <task>` (`GET /findings/:task/measurement`) prints each measured change, not improved
first.

```
devrounds jobtype set roadmap/fixtures/job-types/devrounds-fix.yaml
devrounds jobtype set roadmap/fixtures/job-types/devrounds-revert.yaml
devrounds flow set roadmap/fixtures/flows/revert.yaml
devrounds flow set roadmap/fixtures/flows/correction.yaml
devrounds flow run correction --task F-NNNN --input repo=<owner/name> --input repo_path=<main checkout>
```

#### Patrols

A patrol is a versioned document (`control-plane/src/patrols/document.ts`; examples in `roadmap/fixtures/patrols/`):
a source (`metrics`: yesterday's improvement report; `review_comments`: yesterday's pull request review comments of
some authors on a linked repository, stored from the GitHub webhook; `commits`: yesterday's pushed commits of a
repository the GitHub app is installed on that touch some paths, one finding each), a cadence (`daily_at` or `every_s`), a level
(`observe` reports, `propose` opens findings, `fix` also starts `act.flow` on each new finding, `fix-and-merge` lets
that flow merge a change no held class applies to), held classes (`migrations`, `authz` and `payments` always, mapped to paths by `holds`, unless
`lift`ed) and a budget (`max_findings` per sweep, `max_dispatches_per_day`). `patrol set` stores a version with the
request it came from (the `patrol-compiler` agent writes one from a sentence); only a person arms one, naming the
version, its sha and the versions of its sweep and act flows `patrol show` printed, and only while each is the
latest. Those flow versions are pinned: after a `flow set` of either, the schedule, `patrol run` and the dispatch
refuse to start the new version (DR330) until a person arms again. Arming puts the patrol's task (T-, source key
`patrol:<key>`) and a flow schedule `patrol:<key>` that starts flow `patrol` on it as the person who armed it;
`schedule set` refuses `patrol:` keys. A slot missed while the control plane was down fires once. Each sweep opens one finding per source key (an open one
answers again, so the improvement report and the patrol share findings) and dispatches only new ones.
Held classes fail closed: an item that names no paths (every metrics item), or a class `holds` does not map, is
held, and a held item's fix is dispatched with `merge=manual`. A finding whose paths a mapped glob of `holds` puts in a
class in force is not dispatched at all at any level (`withheld` in the sweep's data): it stays open for a person.
An item with no paths is dispatched, because what its fix touches is unknown rather than known to be held; its merge is
manual. The patrol decides the dispatch's `merge` and `holds`
from the paths of the finding; the changed files of the pull request the fix agent opens are not checked afterwards,
so the fix job type tells the agent the held paths and has it park (`needs_human`) instead of editing them.

Two more sources read outside the database. `sentry` (flow `sentry-patrol`) reads the monitor's unresolved errors of
the last 24 hours through the hub's `sentry` provider and opens one finding per error that is new (first seen since
yesterday began) or grew by `grow_by` events (default 10) since the last sweep that saw it; the next sweep rewrites the
evidence of its open finding instead of opening another. `code_sweep` (flow `code-sweep`, job type `code-sweep`) has a
read-only agent report findings for a `focus` within `paths`; only findings with a file reference inside those paths
reach a finding, up to `max_findings` a sweep. Error texts and the agent's report reach findings quoted under an
"UNTRUSTED DATA" line. The Clickmax patrols `livechat` and `whatsapp-email` (level `fix`, act flow `patrol-fix`, job
type `clickmax-finding-fix`, one pull request a person merges per finding) are stored in `roadmap/fixtures/patrols/`
and never armed by the repository; arming them is a person's act with the commands in each file's header.

```
devrounds flow set roadmap/fixtures/flows/patrol.yaml
devrounds patrol set roadmap/fixtures/patrols/metrics.yaml --request "<the sentence>"
devrounds patrol show metrics         # prints the version, its sha, its flow versions and every field that drives a run
devrounds patrol arm metrics --version <n> --sha <sha> --flow-version <n> --act-flow-version <n>   # a person; refused if anything is newer
devrounds patrol run metrics          # one sweep now
devrounds patrol list
devrounds patrol disarm metrics
```

## Integration hub

Agent runs call tracker, code host and error monitoring tools over MCP through one hub per machine
(`devrounds-hub`, `127.0.0.1:4993`). The hub holds no credential: it forwards each call to the control plane, which
checks the run, applies the job type's policy, calls the service with the vault value and records the call in
`hub_calls` (argument names with digests, never values). The contract and how to add a provider are in
`control-plane/src/engines/hub/contract.ts`.

A job type opts in with a `hub` block: the tool families its runs may call, the highest risk (`read` by default, or
`write-internal`) and, set by a human only, the `publish-external` tools it may use:

```yaml
hub: { families: [linear, github], max_risk: write-internal, allow_publish: [github_create_comment] }
```

Each run gets its own token in `DEVROUNDS_HUB_TOKEN`; it stops working when the run ends (DR454). The hub itself is a
run of `roadmap/fixtures/job-types/hub.yaml` (`hub: { serve: true }`) on each machine. Setup, as a human member:

```
devrounds secret set linear-api-key --from-stdin
devrounds secret grant linear-api-key --provider linear
devrounds provider set monitoring/sentry --config organization=<slug>
devrounds provider list
devrounds jobtype set roadmap/fixtures/job-types/hub.yaml
devrounds run start hub --cwd <dir> --machine <name>
devrounds hub calls --run <run>
```

The hub job type is a service (`service: { restart: always }`): `run start --machine` turns it on for that machine,
and the control plane keeps one live run of it there. When a run ends for any reason but a person's stop (a reboot or
an executor restart ends it as unsupervised, the week-long timeout fails it), the scheduler tick starts the next one on
the same machine at once; it waits in the queue while the machine is offline. A run that ends within 300 s of its
start makes the next start wait `backoff_s` (default 5) doubling up to 300 s, and past `max_restarts` (default 5) of
those in a row the service turns off and opens a finding (source key `service:<job type>:<machine>`). `devrounds run
stop` on a service run turns the service off until the next `run start`; a second `run start` while a run is live
answers DR356. `restart: on-failure` does not restart after a clean exit. A service kills its orphans (`orphan_policy:
let_finish` answers DR101), and only `run start` starts it: a batch, gate, flow or schedule refuses it. Each start,
restart, stop and turn-off is a plan event (`service_start`, `service_restart`, `service_stop`, `service_off`).

## Visual gate

`devrounds visual check <file>` captures the targets named in a repo file (a route under `base_url`, a Storybook story
under `storybook_url` or a static file of the repo, each with a viewport, a theme and an optional threshold in % of
pixels, default 0.1) with the pinned headless shell, and compares each picture with pixelmatch against its approved
baseline. A picture over its threshold, or a target with no approved baseline yet, exits 1 and stores the current
picture, the baseline and the diff as artifacts of the run. A baseline belongs to one browser revision, binary kind and
target spec: a browser bump proposes new baselines, it never reuses the old ones. Only a human member approves or
rejects a proposal (agents get DR453). A proposal's picture expires after 30 days unless approved; a target keeps
one open proposal and a project at most 100 (DR332). A context never holds a login, so pages behind sign-in are out of
scope, as are project E2E suites. A file target is served to the browser from the repo over loopback HTTP, and its page
can load nothing outside the repo.

The check runs inside a run with the `artifact` hub family (its `DEVROUNDS_HUB_TOKEN` ties the pictures to the run).
Setup, as a human member, with the browser installed (`devrounds-hub browser install`):

```
devrounds jobtype set roadmap/fixtures/job-types/visual-check.yaml
devrounds gate run roadmap/fixtures/gates/visual.yaml --cwd <repo> --wait
devrounds visual show
devrounds visual approve <baseline>
devrounds visual reject <baseline> --reason "<why>"
```

## Agent login per project

A `claude-code` run uses the machine's own login (`CLAUDE_CONFIG_DIR`, `~/.claude`) unless its project has its own,
which expires with no one watching. Two kinds of login are vault secrets granted to the provider: an Anthropic-compatible
gateway, `claude-gateway-url` (`ANTHROPIC_BASE_URL`) and `claude-gateway-token` (`ANTHROPIC_AUTH_TOKEN`, sent as a
Bearer), or `claude-oauth-token` (a personal account's token from `claude setup-token`, `CLAUDE_CODE_OAUTH_TOKEN`).
`anthropic-api-key` is not one of them: it belongs to the `anthropic-api` provider. The login is the project's when the
project holds any of the three, the tenant's otherwise, never a mix of the two. At one scope, two kinds or half a
gateway (only the url or only the token) refuse the run with class `environment`. A secret not granted to `claude-code`
is not its login. A gateway run also gets `API_TIMEOUT_MS=600000` and `CLAUDE_CODE_MAX_RETRIES=20`, so a 524 from the
gateway does not end the job. Configurações › Projeto shows which one applies ("Login do agente").

```
devrounds secret set claude-gateway-url --scope project --project <p> --from-stdin
devrounds secret set claude-gateway-token --scope project --project <p> --from-stdin
devrounds secret grant claude-gateway-url --provider claude-code --scope project --project <p>
devrounds secret grant claude-gateway-token --provider claude-code --scope project --project <p>
```

(`claude-oauth-token` alone for a personal account.) Values stay out of logs like any run secret.

## Terminal sessions

A job type with a `terminal` block runs its agent interactively in a hidden pseudo console (executor feature `pty`,
`devrounds-executor pty-host` leads the run) instead of headless. The agent reports `working`, `waiting_input` or
`question` through its hooks (`devrounds session hook`, with the run's `DEVROUNDS_HUB_TOKEN`). Nobody answers a
question the runtime asks before its hooks start, so its provider has it start unattended (`claude-code` marks the
run's directory trusted in Claude Code's `.claude.json` through the executor, feature `json-set`); a running session
with no hook `FIRST_HOOK_S` (120 s) after its run started shows `stalled`, and `devrounds session show` points to
`session attach`. Instructions queue
per session: one waiting for input gets it typed in at once, a working one gets it when its turn ends. A session
waiting longer than `terminal.park_after_s` (default 2 h) is parked: its run stops and the next instruction (or
`session resume`) continues the agent's session in a new run on the same machine.

Any member watches. Instructions, answers, typing into the terminal and closing need a human member's token, or the
parent session's run for a child session (DR456). Inside a session, `devrounds session open` opens a child within
`terminal.children`.

The same hooks read what the session list and modal show besides the state, on the session's machine: the
model of the agent's last reply, how full its context window is, its subagents (running, in the background, done)
and, at its start, the slash commands its checkout, its user and its enabled plugins add. They come from Claude
Code's transcript and command files (`control-plane/src/sessions/telemetry.ts`); only names, counts and short
descriptions leave the machine. A session switches model with `/model <id>` from the composer, and shows the new
one after its next reply.

The web view attaches from any browser: a live session run's detail (`#/runs/<run>`) has a Terminal button that opens
`#/terminal/<session>`, an xterm.js screen relayed by the control plane (`GET /sessions/:id/pty`, a WebSocket) from the
run's pty-host, redacted with the run's secrets. A human member types and resizes; any other member watches read-only;
Detach or leaving the panel closes the attach. A member of another tenant gets DR201.

```
devrounds jobtype set roadmap/fixtures/job-types/terminal.yaml
devrounds session open terminal --cwd <repo> --input prompt="<first prompt>" [--visible]
devrounds session send <id> --text "<instruction>" [--answer]
devrounds session attach <id> --tab      # on the run's machine: a Windows Terminal tab on its console
devrounds session list | show <id> | close <id> | resume <id>
```

The session composer has a mic. The browser records and converts the note to a 16 kHz mono WAV (at most 5 minutes).
The control plane then transcribes it (`POST /api/speech/transcribe`) and, when a polisher is ready, cleans it up
(`POST /api/speech/polish`). Both calls use vault values server-side. The text lands in the draft for review and is
never sent on its own. Only human members dictate. The providers are engine `speech`
(`control-plane/src/engines/speech/contract.ts`): `cloudflare-ai` transcribes with Workers AI Whisper, and
`anthropic-api` polishes with a small Claude model, reading the same `anthropic-api-key` as the runtime. Until
transcription is set up, the mic says so. `GET /api/speech` lists every transcriber with whether it is ready
and whether its audio stays local; the composer's pick goes as `POST /api/speech/transcribe?provider=<id>` and is kept
in the member's prefs (`voice.transcriber`). The cloud one (picker "Nuvem"):

```
devrounds secret set cloudflare-ai-token --from-stdin     # a Cloudflare API token with Workers AI access
devrounds secret grant cloudflare-ai-token --provider cloudflare-ai
devrounds provider set speech/cloudflare-ai --config account_id=<id> [--config prompt="worktree, PR, rebase"]
devrounds secret grant anthropic-api-key --provider anthropic-api   # polish; skipped while not granted
```

The local one (picker "Local") is `local-whisper`: faster-whisper with Whisper large-v3, the same model cx-env runs as
its local sidecar, served on 127.0.0.1:4988 by `scripts/whisper/whisper_server.py`. The audio stays on the machine,
there is no key and no paid service. Everything it needs lives under `~/.devrounds/whisper`: a Python venv and the
model folder (~3 GB). Install with [uv](https://docs.astral.sh/uv/); the `nvidia-*` wheels give CUDA, and without a
usable GPU the server falls back to CPU int8 (slower than real time on long notes):

```
uv venv --python 3.12 ~/.devrounds/whisper/venv
uv pip install --python ~/.devrounds/whisper/venv/Scripts/python.exe faster-whisper nvidia-cublas-cu12 nvidia-cudnn-cu12 "av<17" "huggingface-hub<1"
# the model: download once, or copy the snapshot cx-env already has in ~/.cache/huggingface/hub
~/.devrounds/whisper/venv/Scripts/huggingface-cli download Systran/faster-whisper-large-v3 --local-dir ~/.devrounds/whisper/models/faster-whisper-large-v3
devrounds jobtype set roadmap/fixtures/job-types/whisper.yaml
devrounds run start whisper --cwd <this checkout> --machine <name>   # a service: restarted whenever it ends
devrounds provider set speech/local-whisper --config url=http://127.0.0.1:4988 [--config prompt="worktree, PR, rebase"] [--config language=pt]
```

(`bin/python` instead of `Scripts/python.exe` off Windows.) The server loads the model on the first note (a few
seconds on a GPU) and unloads it after 180 s idle, so the run holds RAM/VRAM only while it is used. It never fetches
anything (`HF_HUB_OFFLINE`), refuses requests from a browser (any `Origin` header), and never writes the audio to
disk. Without a language it detects one, leaning to Portuguese as cx-env does. Server env vars, all optional:
`DEVROUNDS_WHISPER_PORT` (4988), `DEVROUNDS_WHISPER_MODEL` (the model folder), `DEVROUNDS_WHISPER_IDLE_SEC` (180),
`DEVROUNDS_WHISPER_DEVICE` (`cuda` or `cpu`), and `DEVROUNDS_WHISPER_PYTHON` for the launcher (`scripts/whisper/serve.ts`).
The provider has no default url, so it shows as not ready until `provider set` names the server.

The Messages screen (`#/messages`) is the team's chat workspace in the app: channels and direct messages, a
conversation, its threads, and the unread feed. Every member reads it. Only human members send, edit their own
messages, react, forward (a link to the message, with an optional comment) and mark a conversation read, and each of
those writes is recorded in the hub's call log. The provider is engine `messaging`
(`control-plane/src/engines/messaging/contract.ts`). `slack` uses one user token (`xoxp-`) shared by the tenant, so
every member reads and writes as that user. It needs the read scopes `channels:read groups:read im:read mpim:read
channels:history groups:history im:history mpim:history users:read search:read` and the write scopes `chat:write
reactions:write channels:write groups:write im:write mpim:write`. Messages are fetched on request and refreshed by
polling, never pushed. Until the token is granted, the screen says so:

```
devrounds secret set slack-token --from-stdin     # the Slack user token (xoxp-)
devrounds secret grant slack-token --provider slack
```

## Fluxo alerts and proposals

The push loop of `serve` also runs the alert rules every 30 s (`control-plane/src/alerts/rules.ts`): parked runs,
held or nearly spent agent budgets, stalled queues, machine health checks in red, agent writes to the plan and open
agent proposals. Fluxo → Alertas lists what they opened; `control-plane/src/alerts/service.ts` decides what reaches
a device (a project's first tick only records, 6 pushes an hour, a burst folds into one summary), and each device's
Preferências narrow it.

An agent proposes a note or a flow definition from its run; a human applies or dismisses it in Fluxo → Propostas,
next to the convention versions. Applying a definition stores it as the flow's next version in their name.

```
devrounds proposal record --title <text> (--note <text> | --flow <file.yaml>) [--run <id>]
```

## Conventions

A project's conventions are a versioned document of rules and facts (`control-plane/src/conventions/file.ts`). Any
member proposes a version; only a human member approves or rejects it. One version is active and one proposal is open
at a time.

```
devrounds conventions show [--version <n>] [--paths <a,b>] [--json]
devrounds conventions export [--version <n>]
devrounds conventions propose <file.yaml> --cwd <repo> --task <key> [--head-sha <sha>] [--replace]
devrounds conventions diff <version> [--against <n>]
devrounds conventions approve <version> [--reason <text>]
devrounds conventions reject <version> --reason <text>
```

`propose` checks the file locally (a problem is DR101 with its line) and sends it as the next version, based on the
active one, for the task that asked for it. The control plane checks it again and runs each pattern rule against its
examples in a worker under a 1 s budget for the whole document: a pattern still running then is DR101 at its
`check/forbid`. A second proposal while one is open is DR311; `--replace` withdraws the open one. `--cwd` is the
worktree the evidence comes from (see Evidence below).

`diff` lists what a version changes from the active one (or `--against <n>`), by key: removed and changed blocking
rules first, then the other removed and changed items with the fields that differ, then the added ones and the
targets, then `reordered rules|facts|targets` for each list whose shared entries moved (render follows document order,
so a reorder alone changes the blocks). Against no active version, everything is added.

Approve and reject need a human member token; an agent token exits 5 with DR453:

```
DEVROUNDS_TOKEN=<human token> devrounds conventions approve <n>
```

Approving makes the version active and the previous one superseded, in one transaction. A version proposed on top of
a version that is no longer active is DR310: export the active version, apply the change, and propose again.
Approving or rejecting a version that is not a proposal (or the loser of two approvals at once) is DR313.

`show` prints the active version (or `--version <n>`), one line per rule (`key severity kind title`) with `why` under
it: blocking rules first, then warn, then judgment. `--paths` keeps the rules that cover one of those repo paths (by
`paths` and `exclude`; a rule without `paths` covers every file). `--json` prints the version as the control plane
answers it (`GET /conventions/<n|active>`), with its `documentSha`. No active version is DR201 kind `conventions`.
`export` prints the document as YAML, ready to edit and propose.

The web view shows the same at `#/conventions`, read-only: the open proposal's diff against the active version
(removed and changed blocking rules first) with the approve command to run under a human token, then the active
version's rules and facts by section, with each rule's kind, severity and evidence paths.

### Generated blocks

```
devrounds conventions render --cwd <repo> [--check]
```

`render` writes the active version into each target file of its document, between the marker lines
`<!-- devrounds:conventions begin version=<n> sha256=<16 hex> -->` and `<!-- devrounds:conventions end -->`. Each
item goes to its `target` (default: the first target), grouped by `section` in first-seen order (`### <section>`), one
line per item: a rule as `- <title>. <why>`, followed by `(checked)` for pattern and path rules or
`(checked by <job type>)` for job type rules; a fact as `- <text>`. A file without a block gets one appended; a
missing file is created. Text outside the block is kept byte for byte, and the file keeps its line ending (and a
leading UTF-8 BOM). A target the active version dropped (one of the version it replaced) loses its block. `--cwd`
must be an absolute path to an existing directory. `render` refuses a target under `.git` and writing through a
symbolic link (or junction); it checks every file before writing any.

Never edit inside a block: change the rule, have a human approve the version, and render again. `render --check`
writes nothing and prints one `docs_drift <path> <reason>` line per target that differs from the render of the active
version (`missing_file`, `missing_block`, `malformed`, `different`), and per dropped target that still holds a block
(`stale_block`), then exits 1. A hand edit, a render of a version that is not the active one, and a target without its
block all drift; a CRLF checkout of an untouched render does not (compared after CRLF to LF). Only the previous
version's targets are looked at: a block left in a target dropped two versions ago with no render in between, or
pasted into a file that was never a target, is not detected. A marker counts only as a whole line, so quoting one
inside a sentence, as here, is safe; one at the start of a line, in a code block too, makes the file malformed.

### Evidence

Every rule and fact carries 1-20 evidence entries `{path, excerpt, line?, role: source | example}`: an excerpt of a
file in the repo (never private notes), up to 300 characters. `propose --cwd <repo>` reads each file once and
refuses the first excerpt that is not in its file (CRLF read as LF) with DR101 at its entry and line, before anything
is sent; a missing file is `no such file`. The excerpt is the anchor: a `line` that no longer holds it is not an
error. `--head-sha` records the commit the evidence was read at (`git rev-parse HEAD`); DevRounds never reads the
repo itself.

```
devrounds conventions verify --cwd <repo> [--open-tasks]
```

`verify` checks the active version against a worktree: failures first, one line per excerpt not found, missing file,
and `job_type` rule whose `enforced_by` job type does not exist in the project; then up to 20 excerpts that moved off
their `line`. Stale evidence exits 1, so it can stop a gate or a proposal. `--open-tasks` opens one F- task per stale
rule or fact instead (source key `conventions:evidence:<key>`, the problems as description, criterion `evidence
restored or rule changed, with evidence`), so a rule still stale the next day opens nothing new, and exits 0; a
refused finding does not stop the others, and the command exits with the code of the first refusal. Run it daily on the default branch with
`roadmap/fixtures/job-types/conventions-verify.yaml`, on a machine whose user variables hold `DEVROUNDS_URL`,
`DEVROUNDS_TOKEN` (an agent token) and `DEVROUNDS_PROJECT`:

```
devrounds jobtype set roadmap/fixtures/job-types/conventions-verify.yaml
devrounds schedule set conventions-verify --job-type conventions-verify --cwd <repo> --daily 06:30
```

### Extraction

A project's first version (and any later rewrite) is written by an agent following
[docs/conventions/extract.md](docs/conventions/extract.md): candidates, layout and sample code in, a conventions file
with evidence from the repo out, proposed with its task key. It starts from

```
devrounds conventions candidates --cwd <repo> [--glob <g>]...
```

which reads only the worktree and prints `path:line text` for each imperative line (`Never`, `Always`, `MUST`,
`NEVER`, `Do not`, and bullets under headings named like those) of the markdown files the globs match (default
`**/AGENTS.md`, `**/CLAUDE.md`, `README.md`; `--glob` replaces them), sorted by path and line. Fenced code is
skipped, and so are `node_modules`, `.git`, `dist`, `target` and `.superpowers`. The globs match like rule globs
(below), so `**` enters dot directories such as `.agents` and `.claude`.

### The check

```
devrounds conventions check --cwd <repo> --diff <-|path> [--uncommitted <path>]...
```

`check` reads a unified diff (`-` for stdin, or a file) and checks only what the change adds, so legacy code never
fails it. A `pattern` rule fires on each added line of a file its `paths` cover (and no `exclude`) that matches
`forbid` and not `unless`; deleted and binary files are skipped. A `path` rule fires on each new file (or a rename from
outside into it) that matches `forbid_new` and the rule's `paths`/`exclude`. `job_type` and `judgment` rules are not
run here. The target files under `--cwd` are compared with the active version's render, each drifted one a blocking
`docs_drift` violation (see Generated blocks). The targets are read from disk while the diff may come from commits, so
a caller checking commits names each path changed since them with `--uncommitted` (a directory ending in `/` covers
what is under it); a target among them is `docs_drift uncommitted` instead of being read, and `next:` says to render
and commit it. Without that, a block hand-edited in a commit and rendered on disk only would pass. Input with text but
no file header (an external diff driver's output, another format) is DR101 rather than an empty change that passes.

Globs in `paths`, `exclude` and `forbid_new` take `*` and `?` within a segment, `**` as a whole segment, `[...]`
(`[!...]` negated) and `{a,b}`; they match the same on every OS: case-sensitive, and `*`/`**` enter dot directories
(`**/*.ts` covers `.github/x.ts`; exclude `.github/**` to skip it). Braces expand first, so `{web/**,api/**}` reaches
`web/a/b.ts`. A glob takes at most 4 brace groups, 32 alternatives once expanded and 3 `*` per segment, and no
`{n..m}` ranges. Unlike node's matcher, `[^a]` is a literal `^` (negate with `[!a]`), a class can match `/`, and
`?` matches one UTF-16 unit, not one code point. A rename counts as a new path only when it comes from outside the
rule's glob. Git pairs a deleted and an added file as a rename from 50 % similarity, so a new file that replaces a
deleted refused one (a new test outside `test/` in place of a removed legacy one) can pass the rule.

Output: blocking violations first (`<path>:<line> <rule> <title>` with the trimmed line under it, up to 200
characters; `<path> <rule> <title>` for a new path; `<path> docs_drift <reason>`), then warnings, then
`checked <n> files against version <v>: <b> blocking, <w> warnings`, where `<n>` counts the diff's files that are not
deleted. It exits 1 when anything blocks; `warn` rules print and pass. No active version is DR201 (exit 3): add the
check to a gate only after version 1 is approved.

In a gate, `roadmap/fixtures/job-types/conventions-check.yaml` produces the diff of the committed changes since the
merge base with the check's one arg, the base branch, and pipes it in (uncommitted changes are not read; the gate's
`--dirty` says when there were some). It passes every path the worktree status lists as `--uncommitted`, and diffs
with `--text`, so a `-diff` attribute cannot turn a file into an unchecked binary. Without a base, or when the diff cannot be made, it exits 2 instead of passing on
an empty diff. Exit 1 is `check_red`, 2, 3 and 5 `environment`, 4 and 6 `infra`.

```yaml
- ref: conventions
  job_type: conventions-check
  args: [origin/main]
```

Give the check no `cache_key`, or one that names the change too: its head and base commits (or the tree) plus the
active `documentSha` (`devrounds conventions show --json`). The cache matches on project, job type and key only, so a
key without the change passes a later commit's blocking violation from an earlier green, and a key without the
`documentSha` passes a change that was never checked against a newly approved version.

Inside a run (the executor sets `DEVROUNDS_RUN_ID`), `check` records its result before printing: the version, the
files checked, the exact blocking and warning counts, the exact hits per rule and up to 500 violations, blocking first.
A run holds one result, and only while it is running (DR312 otherwise; an offered or admitted run counts as running, since
the check can reach the control plane before the executor reports the start; DR201 for a run of another project, or for a
version that is neither active nor superseded). Any member of the tenant may record the result of a running run of
the project: runs carry no member identity. A refused record prints `not recorded for run <id>: <error>` first and
exits 6, so the gate never reads it as a pass. A cached check posts nothing.

```
devrounds indicators --conventions [--period day|week] [--from <date>] [--to <date>]
```

reads the recorded checks by the tenant's local day (or week) they were posted: each rule that blocked first (hits,
checks it fired in, failed gates it blocked), then per period the checks, how many blocked and the files read, the
rules that only warned (`docs_drift` counts as kind `drift`), the active version's rules by kind with the mechanical
share (`pattern`, `path` and `job_type` over all rules), and the `pattern` and `path` rules that never fired in the
window (`silent`, the first 20 of them), candidates to drop or rewrite. Per-rule hits come from each check's exact
counts, so a rule whose violations were cut past the 500 kept still counts.
