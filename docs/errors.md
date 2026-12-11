# Error codes

Generated from control-plane/src/errors/words.ts by `pnpm gen:errors`. Do not edit.

## DR101

Invalid input at {path}: {reason}.

### Fix

Fix the value at {path} and send the request again.

## DR103

Making {key} blocked by {blockedBy} would create a dependency cycle.

### Fix

Remove one of the existing dependencies between {key} and {blockedBy}, or drop this one.

## DR104

A reason is required for this change.

### Fix

Send a non-empty reason with the request (the CLI takes --reason <text>) and try again.

## DR105

A secret value must be at least 12 characters; this one has {length}.

### Fix

Store the whole credential: shorter values are refused, as redacting short strings from run logs would mangle them.

## DR106

A {kind} artifact cannot be {visibility}: {reason}.

### Fix

Upload it as private (the default): members of the tenant see it in the gallery. Only PNG, JPEG, WebP or GIF screenshots and diffs may be unlisted, for a pull request body.

## DR107

Image {image} at {path} is not pinned by digest.

### Fix

Name the image as name@sha256:<digest> so every run gets the same bytes; `podman image inspect --format "{{.Digest}}" <image>` prints the digest of one pulled by tag.

## DR108

Code node {node} imports {module}; only node: builtins are allowed.

### Fix

A code node is one module with no packages: use the node: builtins (node:crypto, node:fs/promises, global fetch), or put the code in a project repository and run it with a job node.

## DR150

Protocol message {type} is invalid at {path}: {reason}.

### Fix

The executor and the control plane disagree on the message shape: update the older side so both run the same release.

## DR151

Executor protocol {got} is not supported; this control plane speaks {supported}.

### Fix

Update the older of the executor and the control plane so both speak protocol {supported}.

## DR152

Jobs of batch {batch} depend on each other in a cycle: {cycle}.

### Fix

Remove one depends_on entry of the jobs in {cycle} so every job can start after the ones it waits for, then submit the batch again.

## DR153

Job type {jobType} is not allowed on queue {queue}.

### Fix

Pick a queue that lists {jobType} (see `devrounds queue list`), or list it with the job types the queue already allows: `devrounds queue set {queue} --job-types <a,b>` (the list replaces the old one).

## DR154

Run stopped: no output and no CPU for {stall_s} s.

### Fix

The agent or command waited on something that never came (a prompt, a lock, a hung tool). Read the end of its log with `devrounds run logs <run>`; raise stall_s in the job type if it legitimately works that long in silence.

## DR155

Tool call {tool} refused: {path} is outside the run checkout {checkout}.

### Fix

An agent session's file tools reach only the run's checkout, also through a junction or symlink. Use a path relative to the checkout root; a file the agent needs from elsewhere belongs in the checkout or in the job's input.

## DR201

No {kind} {key} found.

### Fix

Check the {kind} key with the `devrounds` command that lists it (`plan show` for tasks); keys are case-sensitive.

## DR202

The control plane has no route {route}.

### Fix

Check the URL; if the CLI sent it, compare its version with `GET /api/health` and update the older one.

## DR203

Flow run {run} ({state}) has no park node to resume at.

### Fix

Only a run parked by a park node with a `resumed` or `default` edge resumes; read it with `devrounds flow show {run}`, and start a new run if it ended another way.

## DR301

A task cannot move from {from} to {to}.

### Fix

Check the allowed moves for the current state, then pick another target state.

## DR302

The task is blocked by open tasks: {blockers}.

### Fix

Finish or cancel {blockers}, or remove the blocker links, then start the task again.

## DR303

The task has {count} open acceptance criteria.

### Fix

Check off the {count} open criteria before marking the task done.

## DR304

Phases that must be delivered first are still open: {phases}.

### Fix

Deliver {phases} before starting tasks in this phase.

## DR305

The phase cannot close: {openTasks} open tasks, {openCriteria} open criteria, no done task: {noDoneTask}.

### Fix

Finish or cancel the open tasks, check off the criteria, and make sure at least one task is done.

## DR306

Phase {phase} is {state}, which does not allow this change.

### Fix

A delivered phase accepts no open work: reopen {phase} first with a reason. An open phase cannot be reopened, and a delivered one cannot be closed again.

## DR307

Task {task} is {state}, which does not allow this change.

### Fix

A done or cancelled task accepts no new open criteria: reopen {task} first with `devrounds task reopen {task} --reason <text>`.

## DR308

Worktree {cwd} on machine {machine} is held by gate {gate}.

### Fix

One gate runs per worktree: wait for it with `devrounds gate show {gate} --wait`, or let `devrounds gate run --wait-lock <s>` wait for it and submit again.

## DR309

Task {task} already tracks finding {sourceKey}.

### Fix

A finding has one open task: work on {task} (`devrounds task start {task}`), or finish or cancel it before reopening another task of {sourceKey}.

## DR310

Proposal {version} is based on version {basedOn}, but version {active} is active.

### Fix

Export the active version (`devrounds conventions export`), apply the change to it, and propose again.

## DR311

Proposal {version} is open for project {project}.

### Fix

One proposal is open at a time: approve or reject {version} (`devrounds conventions diff {version}` shows it), or propose with `--replace` to withdraw it.

## DR312

Run {run} is {state}; a check result needs a running run.

### Fix

A run holds one result, posted by `devrounds conventions check` while the run is running (its DEVROUNDS_RUN_ID); a finished run takes none. Check {run} with `devrounds run show {run}` and run the check again in a new run.

## DR313

Conventions version {version} is {state}; only a proposed version can be approved or rejected.

### Fix

Read it with `devrounds conventions show --version {version}`: a decided or withdrawn version stays as it is; propose a new version to change the conventions.

## DR314

Flow {flow} is already running for {source}.

### Fix

One run of a flow is live per source key: follow it with `devrounds flow show {run}`, or cancel it with `devrounds flow cancel {run}` before starting another.

## DR315

Provider {provider} is not ready: {reason}.

### Fix

A human member fixes it with `devrounds provider set {provider}`; `devrounds provider list` shows each provider with its settings and missing secrets.

## DR316

Session {session} is {state}, which does not allow this change.

### Fix

Read the session again with `devrounds session show {session}`: an ended session takes nothing, and a parked one takes an instruction (which resumes it) or a resume.

## DR317

Session {session} cannot open another child session: {reason}.

### Fix

The parent's job type limits its children (`terminal.children`). Close a child with `devrounds session close <id>`, or ask a human member to change the job type.

## DR318

Flow run {run} cannot rerun from {node}: {reason}.

### Fix

A rerun goes on from a node a parked or cancelled run already reached (or its start), on the version it started on. Read the run with `devrounds flow show {run}`; cancel a running run with `devrounds flow cancel {run}` first.

## DR319

Flow run {run} is not waiting for an approval: {reason}.

### Fix

An approval takes one answer while its node waits, before its deadline. Read the run with `devrounds flow show {run}`: past the deadline the node already left with timeout.

## DR320

Secret {name} expired at {at}.

### Fix

A provider keeps {name} fresh from a human login that has lapsed or was revoked: a human member logs in again (`devrounds vcs login` for a code host token), then retries the run.

## DR321

Login {login} ended without a token: {reason}.

### Fix

Start a new login with `devrounds vcs login` and approve it in the browser before the code expires.

## DR322

Flow {flow} requires a {kind} link and task {task} has none.

### Fix

Run the flow on the task of the issue (`devrounds task from-issue --kind {kind} --ref <ref> --title <text>` opens or names it), or link this one with `devrounds link add {task} --kind {kind} --ref <ref>`, then start the flow again.

## DR323

Provider {provider} is rate limited; it asks to wait {seconds} s.

### Fix

Send the request again after {seconds} s. The web view slows its polling down by itself.

## DR324

Pull request {pullRequest} cannot ask for review now: {reason}.

### Fix

Only an open pull request with a known head asks for review. One click posts once per head; the PRs composer posts again where it already did only with again (publicar de novo). Otherwise wait for the request in flight to finish.

## DR325

Flow {flow} is at version {latest}, not {base}, the version this change was planned on.

### Fix

Someone saved the flow since: reload it (`devrounds flow list` shows the latest version), look at what changed, then plan and apply again.

## DR326

Plan version {version} of {task} takes no answers: {reason}.

### Fix

Answer the newest version, once, and only while it has questions: `devrounds triage show {task}` prints it. The triager reads the answers in its next turn and writes a new version.

## DR327

Secret {name} already exists.

### Fix

A run never writes over a secret a human set. Save under another name, or ask a human member to rotate {name} with `devrounds secret set {name}`.

## DR328

Patrol {patrol} is not armed.

### Fix

Read what its latest version says with `devrounds patrol show {patrol}`, then a person arms the version and sha it prints with `devrounds patrol arm {patrol} --version <n> --sha <sha>`; only an armed patrol runs.

## DR329

Patrol {patrol} version {version} is not what would be armed: the latest is version {latest}, or the sha differs.

### Fix

A version was stored after you read it, or the sha is not the one shown. Read it again with `devrounds patrol show {patrol}` and arm the version and sha it prints.

## DR330

Flow {flow} changed since it was confirmed: version {latest} is not the confirmed version {pinned}.

### Fix

A schedule or an armed patrol runs only the flow version a person confirmed. Read the new version with `devrounds flow show {flow}`, then put the schedule again (`devrounds schedule set`) or arm the patrol again with the versions `devrounds patrol show` prints.

## DR331

Visual baseline {id} is {state}; only a proposed baseline can be approved or rejected.

### Fix

Read the open proposals with `devrounds visual show`: a newer check of the same target withdraws an older proposal, and a decided baseline stays as it is. Approve the proposal it lists, or run the check again for a new one.

## DR332

Project {project} already has {count} open visual baseline proposals, the most it keeps.

### Fix

Each target keeps one open proposal, and a project at most {count}. A human member approves or rejects them with `devrounds visual approve <baseline>` or `devrounds visual reject <baseline> --reason <text>` (`devrounds visual show` lists them); then run the check again.

## DR333

Instruction {instruction} cannot change: {reason}.

### Fix

Only an instruction the agent has not got yet can be cancelled, merged or sent now. Read the session again with `devrounds session show <id>`; send a new instruction instead.

## DR334

Pull request {pullRequest} cannot be merged from here: {reason}.

### Fix

The merge box merges an open, non-draft pull request without a base conflict, at the head you saw. Reload it to see the new head, or resolve the conflict on the branch and push.

## DR335

Schedule {schedule} cannot fire now: {reason}.

### Fix

A fire now makes what a due fire would, and waits for what a due fire waits for: let the previous job or flow run end (`devrounds schedule list` shows it), or pin the schedule to another machine with `devrounds schedule set`.

## DR336

Project {project} has nothing to launch a terminal session with.

### Fix

Set what "Novo terminal" opens with `devrounds session defaults --job-type <key> --cwd <path>` (or the advanced settings of the project in the web view), or open one session with `devrounds session open <jobType> --cwd <path>`: launches repeat the newest one.

## DR337

{what} already has an open terminal session: {session}.

### Fix

One terminal per Linear card or project: open session {session} (`devrounds session show {session}`) instead, or close it with `devrounds session close {session}` and press ▶ again.

## DR338

Trigger {trigger} is paused.

### Fix

Resume trigger {trigger} first with Retomar on its screen in the web view, then fire it again.

## DR339

Trigger {trigger} never matched an event, so there is nothing to fire again.

### Fix

A trigger fires for code host events: wait for the first event it matches (see its screen), then fire it again.

## DR340

Slot {slot} is busy: {verb} is still running.

### Fix

Wait until the slot card shows the outcome of {verb}, then try again.

## DR341

Project {project} has no folder for work slots on a machine.

### Fix

Set the folder and machine of Novo terminal in Configurações › Projeto (the checkout the slots are added from), then create the slot again.

## DR342

Slot {slot} has {changes} uncommitted change(s).

### Fix

Hand the changes off to a task first, or delete with force to lose them.

## DR343

Flow {flow} is still used by {by}.

### Fix

A flow is deleted only when nothing starts it: remove {by} first (or point it at another flow), then delete {flow} again.

## DR344

Machine {machine} of pool {pool} still has {count} run(s) in flight.

### Fix

Release it with --drain: it takes no new run and is released once they end. Or stop the runs first.

## DR350

Machine {machine} is not connected.

### Fix

Start the executor on {machine} with `devrounds-executor run`, then check `devrounds machine list` shows it connected.

## DR351

Run {run} is {state}, which does not allow this change.

### Fix

Read the state of run {run} again with `devrounds run show {run}`: a finished, failed, stopped or orphaned run takes no more events and is the only kind that can be retried.

## DR352

Another executor is running for {home} (pid {pid}).

### Fix

Stop the executor with pid {pid}, or give this one another home with DEVROUNDS_EXECUTOR_HOME.

## DR353

Run {run} already reported a result.

### Fix

A run reports one result; read it with `devrounds run show {run}`. Retry the run to report another.

## DR354

Machine {machine} has no running hub, which job type {jobType} calls.

### Fix

Start the hub on {machine} with `devrounds run start hub --cwd <dir> --machine {machine}` and check it stays running with `devrounds run show <id>`; if it fails to spawn, the `devrounds-hub` bin is missing there (`npm link` in control-plane links every bin). Then start this job again.

## DR355

Run {run} has no live terminal.

### Fix

Only a running run of a job type with a `terminal` block has one. Read the run with `devrounds run show {run}`; a parked session comes back with `devrounds session resume <id>`.

## DR356

Service {jobType} already has a live run on {machine}: run {run}.

### Fix

The control plane keeps one run of a service job type per machine and starts the next one by itself. Read it with `devrounds run show {run}`. To restart it by hand, stop it with `devrounds run stop {run}`, which turns the service off, then start it again with `devrounds run start {jobType} --cwd <dir> --machine {machine}`.

## DR357

The machine's browser pool has no room for run {run}: {reason}.

### Fix

The pool keeps the hub within its budget (the need its run was admitted with, or the hub job type's need_mb if larger), and serves at most 4 runs at once. Retry once another run that uses the browser ends; read the pool with `devrounds machine browser <machine>`. If the budget is too low for the runs it should serve, raise `need_mb` in the hub job type (`devrounds jobtype set`); the next report uses it.

## DR358

Machine {machine} has no hub serving the browser drawer.

### Fix

The drawer reaches a machine's browser through its hub run (a job type with `hub: {serve: true}`), which connects back to the control plane when it starts. Start the hub there with `devrounds run start hub --cwd <dir> --machine {machine}`; read its pool with `devrounds machine browser {machine}`.

## DR359

The browser drawer on machine {machine} cannot open: {reason}.

### Fix

A hub runs a few drawer browsers at once, one per person and apart from the agents' pool. Close the drawer in another tab or wait for an idle one to close (10 minutes after its last viewer left), then open it again.

## DR360

Machine {machine} cannot take the command {command}: {reason}.

### Fix

Wait for the machine to show as connected (its executor runs as a scheduled task, `devrounds-executor service install`); an executor too old for the command needs `devrounds-executor upgrade <binary>` first.

## DR361

The executor on machine {machine} did not carry out {command}: {reason}.

### Fix

The reason comes from the executor. Try again once it is idle; if it keeps refusing, read the executor's log in <executor home>/logs on that machine.

## DR362

Plan {plan} of flow {flow} can no longer be applied: {why}.

### Fix

A plan is applied once, within 30 minutes of being made. Validate the change again in the Esteira and apply the new plan.

## DR363

Plan {plan} of flow {flow} has risks: {risks}.

### Fix

Read the risks in the plan; to store it anyway, apply it again with force ("Aplicar mesmo assim" in the Esteira).

## DR364

The question of session {session} cannot take this answer: {reason}.

### Fix

Read the session again with `devrounds session show {session}`: the agent may have moved on, or someone answered first.

## DR365

Proposal {proposal} is {state}; only an open proposal can be applied or dismissed.

### Fix

Read it again in Fluxo → Propostas: a decided proposal stays as it is; the agent can propose again.

## DR366

DevTools cannot run code in this drawer browser: {reason}.

### Fix

The console, the network and the elements still show. To run code in a page, close the drawer browser (it closes 10 minutes after its last viewer left, or when its hub restarts) and open the page again without applying a login.

## DR367

Tenant limit {limit} reached: {used} of {max}.

### Fix

Only the operator raises it: `devrounds-admin tenant limit set --tenant <name> --key {limit} --max <n>`. `devrounds usage` shows what the tenant used today and each limit; a limit on requests per minute or on queued jobs clears by itself as the load drops.

## DR368

Repository {repo} cannot start a project: {reason}.

### Fix

A project starts from a blueprint in an empty repository that has the DevRounds GitHub App installed. Create an empty repository (no README, no license), install the App on it, and run `devrounds project new` again.

## DR369

Module {module} would overwrite {path}.

### Fix

A module only adds files. Move or rename the existing file, or render the module with `--dry-run --out <dir>` and copy the files you want by hand.

## DR370

Code node {node} returned output that does not match its schema: {reason}.

### Fix

Return a value that matches the node's output_schema, or change the schema in the flow. The value the run returned is its result (`devrounds run result <run>`).

## DR371

Job type {type} changes its model or prompt without a passed experiment: {reason}.

### Fix

Run the new agent block as an experiment's candidate (`devrounds experiment run --job-type {type} --candidate <file>`) and set the job type with `--experiment <id>` once its verdict is passed; a human member may ship it with `--no-experiment --reason <text>` instead.

## DR372

Experiment {experiment} is {state}: {reason}.

### Fix

Read it with `devrounds experiment show {experiment}`: a finished or cancelled experiment takes no change; start a new one with `devrounds experiment run`.

## DR373

Run {run} carries secrets and machine {machine} is not connected over TLS.

### Fix

Point the machine's executor at the control plane's https:// URL (or a loopback or SSH tunnel to it) and restart it; then start the job again.

## DR401

Missing or invalid API token.

### Fix

Send `Authorization: Bearer <token>` with a token from `devrounds-admin token create`; a revoked token no longer works.

## DR402

A session cookie writes only from the DevRounds web view; {method} {route} {reason}.

### Fix

Write from the DevRounds page itself (it sends `x-devrounds-action` from its own origin), or send {method} {route} with `Authorization: Bearer <token>` (a token from `devrounds-admin token create`).

## DR403

Secret {name} is not granted to {subject}.

### Fix

Ask a human member to grant it (`devrounds secret grant {name} --job-type <key>`), or remove the secret from what {subject} declares.

## DR404

Tool {tool} has risk {risk}; a member reads providers from the web with read tools only.

### Fix

Writes to a provider go through a run whose job type `hub` block allows them; start one with `devrounds run start <jobType>`.

## DR405

A request on a public host needs a valid Cloudflare Access identity.

### Fix

Open DevRounds through its Cloudflare Access URL and sign in with an allowed e-mail; on the machine itself use http://127.0.0.1 or the local https host, which need no Access token.

## DR450

Pairing code is invalid, expired or already used.

### Fix

Ask a human member for a new code (`devrounds machine pair-code --name <machine>`) and pair within 10 minutes.

## DR451

Pairing is locked for {minutes} minutes after repeated failures.

### Fix

Wait {minutes} minutes, then pair with a fresh code; check that the code is typed exactly as printed.

## DR452

Machine token is missing, invalid or revoked.

### Fix

Stop the executor service first (`devrounds-executor service uninstall`, run from the build), then pair again with `devrounds-executor pair --url <url> --code <code>` and a new code from `devrounds machine pair-code`.

## DR453

Only a human member can {action}.

### Fix

Ask a human member to {action}, or run the command with a human member token.

## DR454

Hub token is not valid for a running run.

### Fix

A hub token works only while its run is admitted or running on the machine it was offered to, and dies with the run. Start a run of a job type with a `hub` block and call the hub from inside it; a token copied out of a run is never good elsewhere.

## DR455

Tool {tool} is not allowed for this run: {reason}.

### Fix

The job type's `hub` block names the tool families and the highest risk its runs may use, and a publish-external tool only when a human lists it in `hub.allow_publish`. Use a tool the run lists (MCP tools/list), or ask a human member to change the job type.

## DR456

Only a human member or the parent run can {action} this session.

### Fix

Send it with a human member token, or from the session's parent run (its DEVROUNDS_HUB_TOKEN). Any member may watch the session.

## DR457

Message {message} in {conversation} was not written by the account the messaging credential belongs to.

### Fix

Only your own messages can be edited or deleted; reply or react to this one instead.

## DR458

Browser login {name} cannot be used here: {reason}.

### Fix

A browser login is a vault secret of kind browser_login for one site origin. Open a page on that origin, or ask a human member to set (`devrounds secret set <name> --kind browser_login`) and grant the right one.

## DR459

The {provider} merge token DevRounds holds is missing or belongs to another member; merging would not act as you.

### Fix

A web merge goes out with a person's own token, so the host applies the same rules as their click there, and only that member merges from the web; the project's own token comes before the tenant-wide one. Store and grant yours: `devrounds secret set github-merge-token --from-stdin` (a PAT or `gh auth token`), then `devrounds secret grant github-merge-token --provider github`.

## DR460

Tool {tool} cannot be called from the web: {reason}.

### Fix

From the web a member reads any provider and writes only to an issue tracker, with its write-internal tools. Any other write goes through a run whose job type `hub` block allows it; start one with `devrounds run start <jobType>`.

## DR501

Internal error.

### Fix

Retry once; if it keeps failing, check the control plane log for the cause.

## DR502

Control plane configuration is invalid: {reason}.

### Fix

Fix the file named in the message (~/.devrounds/server.json for the server, ~/.devrounds/config.json for the CLI) or the DEVROUNDS_* environment variables, then run it again.

## DR503

Log segment {firstSeq}-{lastSeq} of run {run} cannot be read: {reason}.

### Fix

Read on past it with `devrounds run logs {run} --cursor {next}`; the lines in that segment are not readable.

## DR504

Port {port} on 127.0.0.1 is already in use by {holder}.

### Fix

If {holder} is an older control plane (a supervisor can outlive its scheduled task), stop it; otherwise set another port in ~/.devrounds/server.json or DEVROUNDS_PORT. Then start again.

## DR505

Key encryption key unavailable.

### Fix

On the control plane machine, as the account that runs it: `devrounds-admin kek init` creates the key of a new vault; after a lost Windows profile `devrounds-admin kek import --from <file>` restores it from its recovery export. Then restart the control plane.

## DR506

Provider {provider} failed on {tool}: {reason}.

### Fix

The service behind {provider} answered an error or did not answer. Read the call with `devrounds hub calls --tool {tool}`; retry once the service answers. HTTP 401 or 403 means its vault secret is wrong or lacks a permission: a human member rotates it with `devrounds secret rotate`.

## DR507

Remote access is switched off.

### Fix

On the control plane machine, `devrounds-admin remote on` (or delete ~/.devrounds/remote-off) lets public-host requests through again; local requests are never affected.

## DR508

The database is behind this code: {count} migration(s) not applied, first {first}.

### Fix

Run `devrounds-admin migrate` with the owner URL, then start the control plane again. A server that ran without them answered every request that touches the new columns with DR501.

## DR509

Compute provider {provider} failed to {action}: {reason}

### Fix

Check `devrounds pool show <pool>` for the event and the host executor of the pool; the engine tries again on its next pass.

## DR550

Executor state at {path} is unusable: {reason}.

### Fix

Make {path} usable only by the account running the executor (or move it away to start fresh), then try again.

## DR551

Executor configuration is invalid: {reason}.

### Fix

Fix the URL passed to `devrounds-executor pair` or config.json in the executor home, then start again.

## DR552

The installed executor copy {path} is still there after `service uninstall`.

### Fix

A process still holds {path}: the installed executor itself when `service uninstall` ran from it, or another program such as an antivirus scan. Run `service uninstall` again from another copy (executor\target\release\devrounds-executor.exe), or once that process is done.

## DR553

`service install` refused {path}: {status}.

### Fix

Sign {path} with the code-signing certificate this machine trusts (Set-AuthenticodeSignature), then install again. An antivirus may delete an unsigned executor once it is installed, leaving the service with nothing to run; pass --unsigned only where none does.

## DR554

Hand-over refused: {reason}.

### Fix

Fix what {reason} names and run `devrounds-executor upgrade` again; until its runs are handed, the running executor keeps them. An executor older than hand-over cannot hand its runs over: replace it once with `service install` while no run is running.

## DR555

The agent session could not run: {reason}.

### Fix

Read the run's stderr with `devrounds run logs <run>`. A missing model client or tool means the executor is older than the control plane's agent runtime: update the executor on that machine.

## DR556

The model call of {client} failed: {reason} (request {request_id}).

### Fix

A rate limit, an overload or a server error was already retried; run the job again later. An HTTP 401 or 403 means the vault secret granted to the provider is not a valid key: replace it with `devrounds secret set`. An HTTP 400 names what the API refused, often the job type's model or its result schema. Quote the request id to the model provider's support.

## DR557

The model of {client} declined the request ({category}).

### Fix

The provider's safety classifier stopped the turn, so the session ended without running its tools. Reword the job type's prompt or system prompt (asking the model to write out its reasoning is a common cause), or pick another model for the job type.

## DR558

The hub cannot reach the control plane at {url}: {reason}.

### Fix

Check that the control plane is running and that DEVROUNDS_URL in the hub's job type points at it. A tool call that timed out may have run: read `devrounds hub calls --run <run>` before calling it again.

## DR559

The terminal host failed: {reason}.

### Fix

The run's terminal host (`devrounds-executor pty-host`) could not start or serve the session's console. Read the run's log with `devrounds run logs <run>`, then retry the run.

## DR560

Browser {binary} at {path} failed its check: {reason}.

### Fix

On that machine, run `devrounds-hub browser install`: it downloads the pinned build again and checks it. A binary that changed after install is refused until then.

## DR561

The worktree sweep could not read {what}: {reason}.

### Fix

Nothing was removed in this pass. Check that git, devlanes and Docker answer on that machine from the repository of the job (`git worktree list`, `devlanes lane ls`, `docker ps`); the next scheduled pass runs again.

## DR562

Run {run} wrote an invalid result file: {reason}.

### Fix

The job type expects out/result.json under $DEVROUNDS_RUN_DIR to hold one JSON value of at most 64 KiB. Make the command write it before it exits 0.

## DR563

Blueprint file {file} cannot be rendered: {reason}.

### Fix

This is a defect of the blueprint, not of the request. Report it; blueprints/blueprints.test.ts renders every blueprint and should have caught it.
