# P4-T01 report: secrets vault

Branch `lane-p4-t01` (from main efc601f), worktree `C:/Users/Guilherme/Code/devrounds-lanes/p4-t01`.

## Commits

- 706c519 Secrets, grants and uses tables with their error codes (P4-T01)
- 4207e61 Secrets vault: envelope encryption under a KEK outside Postgres, human-only set and grant (P4-T01)
- f5c56be KEK file in the config, kek init/export/import and the secret CLI commands (P4-T01)
- a44a871 Resolve granted secrets before the Offer and redact what the run reports on ingest (P4-T01)
- 01dda96 Executor injects Offer.secret_env and redacts its values from segments, steps, tail and summary (P4-T01)
- e9e83f0 secret_env carries the vault name, so the executor's marker matches the control plane's (P4-T01)
- 5f10b89 E2E: a vault canary run, refused DR403 before spawn, then granted and absent from everything it reports (P4-T01)
- 077a511 AGENTS.md: the credentials P4 accepts outside the vault (P4-T01)

## Design as built

Migration 0034_secrets adds `kek_data_keys`, `secrets`, `secret_grants` and `secret_uses`, all under RLS. The design numbered it 0029; main took 0029-0031 and P4-T03 takes 0032-0033, so it is 0034. New codes: DR105 (bad secret value), DR403 (not granted), DR505 (KEK missing or another). A value is AES-256-GCM under a per-tenant data key; the data key is wrapped by the KEK, and the AAD binds tenant, secret and version. The KEK lives in a DPAPI file (`DEVROUNDS_KEK_FILE`, default `~/.devrounds/kek.dpapi`), never in Postgres; `kek_ref` is an HMAC fingerprint of it. `devrounds-admin kek init|export --to|import --from` handles it. The export is scrypt (N=2^17) plus AES-GCM under a passphrase read from stdin. No passphrase was created or stored.

The job type field `secrets: [{name, as, environment?}]` is resolved at dispatch, in the claim transaction. That transaction checks the grant (job_type subject), decrypts, writes `secret_uses`, and puts `secret_env [{name, secret, value}]` on the Offer, never on JobSpec. A run is offered secrets only on a session that negotiated the `secret-env` feature. The executor sets the variables after `env_set` and before `DEVROUNDS_RUN_ID`, and never stores them in SQLite. It redacts segment lines (dropping `styled` on a changed line), step names, tail and summary. The control plane applies the same redaction on ingest as a second fence. The forms are raw, percent, JSON-escaped, hex lower and upper, and base64 std/url at shifts 0-2; the TS and Rust copies are pinned by `executor/crates/executor/fixtures/redaction-forms.json`.

## Evidence per criterion

1. **Canary redaction.** `pnpm e2e` (private DB, port 4995) PASS in 246 s. Stage `secret`: "DR403 before spawn; 6 forms of the canary absent from every output". It scans run logs, run show, the run and logs APIs, `/secrets`, `secret list`, `secret uses`, the control plane's .zst segment files, and the executor's `executor.db*` and `logs/*`. The dispatch test checks the same with a fake executor that prints the value: LogSegment lines including styled, StepStarted name, tail, summary, and the stored file. The Rust test `an_injected_secret_is_redacted_from_everything_the_run_reports` covers the executor alone. hub_calls does not exist yet (see leftovers).
2. **Write-only values, human-only set and grant, DR403 before spawn.** No route or CLI returns a value; values come only from `--from-stdin` or `--from-file`. `secrets.test.ts` checks DR453 for an agent on set and grant, and a listing without values. The dispatch test and the e2e check that an ungranted run fails `DR403 Secret ... is not granted to job type ...` with no Offer and `startedAt` null.
3. **Encryption and the KEK.** `secrets.test.ts`: a dump read with another KEK, or with none, gives DR505; a ciphertext moved to another row fails its AAD (DR501).

## Validation

- `pnpm typecheck`: ok.
- `pnpm lint` (biome): no issues.
- `pnpm test` on `devrounds_test_p4_t01`: 612/612 pass (after the rebase onto main with P4-T03).
- `cargo build --release --workspace`: ok. `cargo test --workspace`: 277 passed, 0 failed. `cargo clippy --workspace --all-targets -- -D warnings` and `cargo fmt --check`: clean.
- `pnpm e2e` (`node scripts/e2e/executor.e2e.ts`, `DEVROUNDS_E2E_PORT=4995`, private DB): PASS after each rebase, last on main with P4-T03 (230 s; secret and lane stages green).
- Not run, per the brief: `devrounds gate run`.

## Decisions

- `secret_env` entries carry `secret` (the vault name) next to `name` (the variable). Without it, the executor's marker showed the env var name while the control plane's showed the secret name. The first e2e run caught this.
- An extra positional on a `secret` CLI command is refused without echoing it, so a value typed on the command line is never printed back.
- Base64 matches only the alignment-independent core, so one or two padding characters can stay beside the marker (`[secret:x]Q=`). They reveal at most a few bits.
- The P4-T12 environment probe runs with the run's environment, secrets included, so the executor redacts its reading (output and error) before RunStarted. An output that stops being JSON once redacted is dropped. The control plane keeps only the reduced lane and does not redact it a second time.
- Agent runs (P4-T03): the runtime's manifest `secrets` are asked for after the job type's, each as `{name, as ?? NAME_IN_CAPS, environment default, provider}`, and need a grant to the provider (DR403 `provider <id>` otherwise); the use row names the provider. Precedence rule (`runSecretWants`, runs/dispatch.ts): the executor sets secret variables last, over the machine allowlist only (design §2.A 6); a secret never replaces a variable the Offer sets (job type env_set, job env, the runtime's env such as DEVROUNDS_PROJECT, DEVROUNDS_RUN_ID) and two secrets never share one. Either is a refusal before any value is decrypted (failed, class environment), not a silent override. Agent events read from a segment go through the same control-plane redactor as the stored segment.
- `orphan_segment_event` (output recovered after an executor restart) has no secrets in memory, so only the control-plane fence redacts it.

## Leftovers and risks

- hub_calls arrives with P4-T02. T02 must redact there and add it to the e2e scan list (the comment in the e2e marks the spot).
- A value split across lines, or printed in an encoding not listed, is not caught.
- Node cannot lock or reliably zero the KEK and the values in memory. On the Rust side, `SecretValue` zeroizes on drop, but the `LaunchSpec` env copy and the OS environment block are not zeroed.
- After a control-plane restart, `runRedactor` rebuilds from `secret_uses` with the current version only. Output from a run that used a since-rotated or removed secret is not redacted by the control-plane fence; the executor fence already ran.
- The run's raw output files and the executor's local segments hold unredacted output on the executor's disk until they are acked and reaped. Redaction happens when lines are read for steps and the tail, and at shipment. The e2e found no canary in `executor.db*` or `logs/*` after the run, but the window exists while the run is live.
- `secret-env` rides the executor WebSocket. P6 needs TLS before any non-local executor negotiates it.
- Rebased onto main after P4-T03 (agent runtime, 0032/0033, `stall`). Protocol features now end `environment, stall, secret-env`.
- `run_results` (what an agent reports with `devrounds run result`) arrive through the API, not the log path, and are not redacted. An agent that holds an env-injected value could report it there; P4-T02 or a follow-up should pass reported data through the run's redactor.
- The private test DB holds stale machines and runs from earlier unit tests. The e2e logs many "offer expired" warnings from them, which crowd the "last 100 warnings" dump on failure. This is cosmetic.
