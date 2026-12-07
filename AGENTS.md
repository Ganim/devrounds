# AGENTS.md

Invariants derived from `MANIFESTO.md`. Change them only together with it, with Guilherme's approval.

## Every session

- Start with `devrounds plan show`.
- Record progress with `devrounds task start`, `devrounds task done`, `devrounds task block` and `devrounds criterion check`.
- The roadmap in DevRounds is the source of truth. Files under `roadmap/` are seeds or snapshots.

## Invariants

<!-- devrounds:conventions begin version=3 sha256=4b151a1a25d608f1 -->
### Never

- Never call synchronous child-process or `*Sync` fs functions in `control-plane/src` outside tests. One blocked call stalls every tenant sharing the event loop. `no-sync.test.ts` checks every file; this rule points at the added line. (checked)
- Never read or write tenant data outside `withTenant()`, except owner-side `devrounds-admin` commands, which read as the owner. RLS reads `app.tenant_id`, which only `withTenant()` sets, for one transaction; outside it a query has no tenant.
- Never connect the server as the owner role; it uses `devrounds_app` (NOSUPERUSER, NOBYPASSRLS). The owner bypasses RLS. Migrations and admin commands use the owner URL. (checked by devrounds-test)
- Never create a table without `tenant_id uuid not null` (`tenants` uses `id`), RLS enabled and forced, and the tenant policy. The policy `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid` in USING and WITH CHECK is what isolates tenants; `isolate()` writes it and the catalog guard fails a table without it. (checked by devrounds-test)
- Never reference another tenant table with a single-column FK. Use `(tenant_id, x_id) -> (tenant_id, id)` and `unique (tenant_id, id)` on the parent, so a row can only point at a row of its own tenant.
- Never answer a cross-tenant access with a permission error; answer DR201 (not found). A permission error tells the caller the row exists in another tenant; a cross-tenant lookup looks like a missing row.
- Never put error text, hint or HTTP status outside `errors/words.ts`. One words layer documents every code in `docs/errors.md`. `errors.test.ts` fails a code without words, but not text or a status written elsewhere, so a reviewer reads for it.
- Never renumber a code. Agents and scripts depend on codes; a new meaning gets a new code.
- Never put a vendor, customer or tool name in engine code. Providers are adapters; the moment the core names one, a second customer needs a fork. (checked)
- Never rerun a flaky test; fix it. A rerun hides a race or a leak that fails again later; open a finding for it.
- Never suppress a lint rule inline. A false positive is fixed in the code or the rule. `no-suppressions.test.ts` fails an inline biome suppression and `executor-guards.test.ts` a Rust allow outside the FFI modules. (checked by devrounds-test)
- Never start a process in the executor outside `devrounds_sys_windows::spawn`. It is the one place that starts processes, hidden and inside a job; `executor-guards.test.ts` fails any other. (checked by devrounds-test)
- Never add a `*.test.ts` file outside `control-plane/src`, `web/src` and `scripts`. `pnpm test` runs only the tests under those three directories, so a test elsewhere never runs. (checked)

### Always

- Throw `DevRoundsError{code, data}`. Codes are `DR` plus 3 digits: 1xx input, 2xx not found, 3xx state conflict, 4xx auth/permission, 5xx internal. A plain `Error` carries no code, so the caller gets an internal error with no hint; this rule points at the added `throw`. (checked)
- CLI exit codes: 0 ok, 1 state conflict, 2 input/usage, 3 not found, 4 control plane unreachable, 5 auth/permission, 6 internal. Scripts and job types classify by exit code; `errors.test.ts` checks the range table. (checked by devrounds-test)
- Agent output mode: failures first; body cut at 16384 bytes on a whole line, then `truncated; more: <exact command with --cursor N>`; last line `next: <command>`. An agent reads the first lines and runs the last, so what failed comes first and every cut output says how to go on.
- Keys: project `devrounds`; phases `P0`..`P7`; tasks `P<phase>-T<two digits>`, unique per project; finding tasks (unphased, `task open-finding`) `F-<4 digits>`. Agents, commits and evidence name tasks by key, so a key reads the same everywhere.
- Accept `Idempotency-Key` on mutating API routes. The same key and tenant within 24 h returns the stored response, so a retried request never applies twice.
- Pair an executor with `devrounds machine pair-code --name <machine>` (human members only), then run the printed `devrounds-executor pair` on that machine. Only a human admits a machine to the tenant. Machine tokens and pairing codes are stored only as SHA-256.
- Run the executor as the `DevRoundsExecutor` scheduled task (`devrounds-executor service install`, after pairing). It starts hidden at logon, so runs never depend on an open shell. Check the idle budgets with `pnpm footprint` and the executor end to end through the scheduler with `pnpm e2e`.
- Run a job with `devrounds run start <jobType> --cwd <path> [--machine <name>]`, then read its outcome with `devrounds run show <id> --wait`. The run is queued and the scheduler offers it to a machine with room (`--machine` pins it); `run show` prints failures first: state, class, summary. List runs newest first with `devrounds run list [--state <s>] [--job-type <k>]` (failed, stopped and orphaned first; a cut output prints the `--cursor` that continues it).
- Queue several dependent jobs with `devrounds batch submit <file.yaml>`, recurring ones with `devrounds schedule set <key> --job-type <jt> --cwd <path> --every <s>`. `depends_on` is by ref, and a failed or stopped job skips its dependents; `--daily HH:MM` instead of `--every`. Shape queues with `devrounds queue set <key>`. Automatic retries come from the job type's `retry` (`max_attempts`, `backoff_s`, `on`). Read trends with `devrounds indicators`.
- Run a repo gate (its checks for one worktree, from a YAML file) with `devrounds gate run <file> --cwd <path> --wait`. Failures come first, each with its `devrounds run logs` command. Read one later with `devrounds gate show <id>`.
- Record a finding with `devrounds task open-finding --source-key <key> --title <text>`. While a task of that key is open it answers that task instead of a new one, so a tool that finds the same thing twice opens one task.
- Balance uses the tenant `timezone` (default `America/Sao_Paulo`), weeks start Monday, calendar days. A day is the team's local day, not UTC, so the balance and the indicators match what people saw.
- Write identifiers, errors, docs and commit messages in English. One language for every reader, human or agent, and for searching the code.
- Control plane listens on `127.0.0.1:4992`; Postgres is `devrounds-postgres` on host port 15433. Fixed local ports, so the CLI, the executor and the tests find them without configuration.
- Use the `x5x` block of each range (DR15x, DR35x, DR45x, DR55x) for executor, protocol and run errors. The executor emits `DrError::new("DR###", data)` and prints `DR### <data json>` plus `see docs/errors.md`; text and hints stay in `errors/words.ts`.
<!-- devrounds:conventions end -->

## Accepted P0 exceptions

- Better Auth identity tables in schema `auth` (no `tenant_id`, no RLS); tenant data never goes there; the schema is
  created by `devrounds-admin migrate`, never by `serve`.
- `#[allow(unsafe_code)]` on the FFI modules of `executor/crates/sys-windows/src/lib.rs`, each unsafe block with a
  SAFETY comment.
- The directory names `.git`, `node_modules` and `.superpowers` in `conventions/candidates.ts` (`SKIPPED_DIRS`), and
  `.git` with its 8.3 name `git~N` in `conventions/file.ts` (`targetPathIssue`): data the engine skips or refuses, not
  an adapter naming a tool. Added in P3.

## Accepted P6 exceptions

- `#[allow(unsafe_code)]` on `executor/crates/sys-linux/src/lib.rs` for the one `pre_exec` block in `spawn.rs`: the
  child writes `0` to `cgroup.procs` and calls `setsid` before exec, so no descendant ever runs outside the run's
  cgroup. SAFETY comment on the block. `spawn.rs` is also the one `src/` file that may use `Command`.

## Accepted P4 exceptions

Credentials outside the vault (`devrounds secret list`) in P4. Moving them is P6 work (cloud machines get deploy
credentials from the vault).

- The executor's machine token file in its home: it authenticates the executor that the vault would be read through.
- The SSH authentication and commit-signing keys: git transport and signatures belong to the machine's user, and the
  repo requires signed commits.
- The machine's own agent login (`CLAUDE_CONFIG_DIR` OAuth) is only the fallback: a project's agent login is a vault
  secret kind granted to the `claude-code` provider: `claude-gateway-url` + `claude-gateway-token`, or
  `claude-oauth-token` (from `claude setup-token`). The project's login beats the tenant's whole; two kinds or half a
  gateway at one scope refuse the run.
- Guilherme's human token in `~/.devrounds/guilherme-human-token.txt`, readable by every process of his user, agents
  included. He delegated approvals (conventions versions, plans, secret grants, `provider set`, `jobtype set`) to the
  agent on 28/11 and 30/11/2026, so a human-only check (DR453) does not tell him from an agent on this machine. Every
  approval made with it says "approved by agent under Guilherme's standing authorization" in its `--reason`. Removed
  in P6, when the token leaves the machine.
