//! What the control plane asks the executor to run.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// One job as dispatched: the program, its arguments and working directory,
/// the names of the environment variables the job type allows, and the
/// values the job type and job set. Machine values never travel in it; the
/// executor reads them from its own environment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JobSpec {
    pub job_type: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    /// Environment variable names, never values.
    pub env_allow: Vec<String>,
    pub timeout_s: u32,
    /// Feature `job-env`: values set on the job type and the job, stored by
    /// the control plane, so never secrets. Absent from older control planes.
    #[serde(default)]
    pub env_set: BTreeMap<String, String>,
    /// Feature `environment`: a command run in `cwd`, with the run's
    /// environment, just before the run starts; its stdout, read as JSON, goes
    /// back on `RunStarted`. The control plane takes it from the job type's
    /// environment provider, so the executor names no tool. Absent from older
    /// control planes and for job types without an environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_probe: Option<Probe>,
    /// Feature `stall`: seconds without output growth and without CPU after
    /// which the executor stops the run as stalled. Absent: never.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stall_s: Option<u32>,
    /// Feature `agent-session`: the run is an agent session the executor
    /// drives turn by turn (`devrounds-executor agent-session`) instead of
    /// `program`, which then only names the run. Absent: a plain command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_session: Option<AgentSession>,
    /// Feature `pty`: the run is a terminal session. `program` runs in a
    /// pseudo console that `devrounds-executor pty-host` holds as the run's
    /// leader, and a viewer attaches to it through the control plane. Absent:
    /// the run gets plain output files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pty: Option<PtySpec>,
    /// Feature `json-set`: values merged into JSON files of the machine just
    /// before the run starts, such as a runtime's record that the run's
    /// directory is trusted, which it would otherwise ask a person about in
    /// its terminal. The control plane takes them from the run's agent-runtime
    /// provider, so the executor names no tool. Absent: none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub json_set: Vec<JsonSet>,
    /// Feature `run-files`: files the executor writes under `in/` of the
    /// run's directory before the run starts (at most 1 MiB in all). The run
    /// finds the directory in `DEVROUNDS_RUN_DIR`. Absent: none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<RunFile>,
    /// Feature `run-result`: the run writes `out/result.json` in the run's
    /// directory and the executor returns it on `RunFinished` (at most 64
    /// KiB). A run that exits 0 without a valid file fails. Absent: the run
    /// has no result and `out/` is not looked at.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub expect_result: bool,
    /// Feature `capture`: commands run in `cwd` before and after the run, the
    /// last `after` one's stdout returning on `RunFinished` as the run's patch.
    /// The control plane takes them from the job type's data, so the executor
    /// names no tool. Absent: nothing is captured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture: Option<Capture>,
    /// Feature `isolation`: the run's processes run in a rootless container
    /// instead of on the machine. Sent only to a machine whose `Hello`
    /// capabilities list the mode. Absent: a native run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<IsolationSpec>,
    /// Feature `workspace`: the executor checks the job's repository out
    /// from its mirror before the run and runs it there in place of `cwd`.
    /// Absent: the run runs in `cwd`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceSpec>,
}

/// The commands of [`JobSpec::workspace`]. `{mirror}`, `{stage}`,
/// `{checkout}` and `{workspaces}` in an argument or an `env` value are the
/// mirror's directory (`mirror` under the executor's workspaces directory),
/// the run's private staging directory, the run's checkout and the
/// workspaces directory itself.
///
/// Order: `init` when the mirror does not exist; then `stage`, `fetch`,
/// `store` and `checkout`; `remove` after the run whatever happened. The
/// Offer's `secret_env` entries named in `secret_env` reach `fetch` only (the
/// other commands see those names empty), so the credential is only ever in a
/// command working in the staging directory the executor just made, never in
/// one reading the shared mirror. `env` reaches these commands, never the run.
///
/// The mirror is shared across runs and a native run can write into it, so
/// before every series of commands that uses it the executor deletes every
/// top-level entry not in `keep`, writes each `write` file afresh and
/// deletes each `scrub` path (`/`-separated plain segments). The control
/// plane takes the commands from the repository's provider, so the executor
/// names no tool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceSpec {
    pub mirror: String,
    #[serde(default)]
    pub init: Vec<Probe>,
    #[serde(default)]
    pub stage: Vec<Probe>,
    #[serde(default)]
    pub fetch: Vec<Probe>,
    #[serde(default)]
    pub store: Vec<Probe>,
    #[serde(default)]
    pub checkout: Vec<Probe>,
    #[serde(default)]
    pub remove: Vec<Probe>,
    #[serde(default)]
    pub keep: Vec<String>,
    #[serde(default)]
    pub write: BTreeMap<String, String>,
    #[serde(default)]
    pub scrub: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub secret_env: Vec<String>,
}

/// The container of [`JobSpec::isolation`]. `image` is pinned by digest; with
/// `from_devcontainer` the executor reads it from the checkout's
/// `.devcontainer/devcontainer.json` instead and refuses one without a digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IsolationSpec {
    /// Always `container`; `none` never travels.
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// `none` (default) or `egress`.
    pub network: String,
    /// The container's memory limit; absent: the run's learned need decides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u32>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub from_devcontainer: bool,
    /// The checkout is mounted read-only at `/workspace` (feature
    /// checkout-ro): a code node reads the project but never writes it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub checkout_read_only: bool,
}

/// The commands of [`JobSpec::capture`]. An `after` argument `{before.N}` is
/// the trimmed stdout of the N-th `before` command (from 0).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Capture {
    #[serde(default)]
    pub before: Vec<Probe>,
    #[serde(default)]
    pub after: Vec<Probe>,
}

/// One file of [`JobSpec::files`]: `path` is relative to `in/`, with `/`
/// separators and no `..`; the content travels as base64.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunFile {
    pub path: String,
    pub content_b64: String,
}

/// One value of [`JobSpec::json_set`]: `value` at `path` (object keys from
/// the root, created as objects where missing) in file `file` of the
/// directory named by the first of `dir_env` that the run's environment sets
/// to a non-blank value. Every other key of the file stays as it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsonSet {
    pub dir_env: Vec<String>,
    pub file: String,
    pub path: Vec<String>,
    pub value: serde_json::Value,
}

/// A terminal session's pseudo console size at start, in character cells.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtySpec {
    pub cols: u16,
    pub rows: u16,
}

/// An agent session as the control plane's agent-runtime engine dispatches
/// it: which model client to call, the prompt, and the tools the session may
/// use. Never a credential: `credential_env` only names the run variable the
/// model client reads it from (delivered like any secret of the run), so the
/// value is in the environment, not in this spec, the store or the run dir.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentSession {
    /// The model client the session calls: an agent-runtime provider id of
    /// the control plane.
    pub client: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_env: Option<String>,
    /// Reported back on the session's `result` event.
    pub session_id: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    /// The DevRounds tools the session may call (`shell`, `read_file`,
    /// `write_file`, `list_files`).
    pub tools: Vec<String>,
    /// Model turns after which the session ends with outcome `limit`.
    pub max_turns: u32,
    /// Seconds one tool call may take before it is stopped and fails.
    pub tool_timeout_s: u32,
    /// The run's per-run cap in USD: the session ends with outcome `limit`
    /// once the cost its model client reports reaches it. Absent: uncapped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_budget_usd: Option<f64>,
    /// The JSON schema of a `json` result, for a model client that can
    /// constrain the final answer to it. Absent: the answer is free text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_schema: Option<serde_json::Value>,
}

// JSON carries no NaN, so the budget is never one and equality is total.
impl Eq for AgentSession {}

/// A command run for its output; see [`JobSpec::environment_probe`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Probe {
    pub program: String,
    pub args: Vec<String>,
}
