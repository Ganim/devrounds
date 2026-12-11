//! Session-mode agent runs (P4-T03): the executor drives the agent loop turn
//! by turn instead of handing the run to a vendor CLI that runs the loop and
//! its tools itself. The loop, the model calls, the transcript and the model
//! credential stay in the session process on the host; tool calls go through
//! a [`ToolExecutor`], which the isolation engine can route into a container
//! (P6 design §G 26).
//!
//! A run whose `JobSpec` has `agent_session` starts `devrounds-executor
//! agent-session <spec file>` ([`session_main`]) as its process, so the run
//! loop supervises it like any run.

pub mod anthropic;
#[cfg(target_os = "linux")]
mod container;
mod event;
#[cfg(windows)]
mod host;
mod model;
mod session;
mod tools;

#[cfg(target_os = "linux")]
pub use container::{CONTAINER_FILE, ContainerPlan, ContainerToolExecutor, ENV_FILE, WORKSPACE};
pub use event::{AgentEvent, Outcome, Role, Tokens, ToolStatus, write_event};
#[cfg(windows)]
pub use host::HostToolExecutor;
pub use model::{
    Block, Message, ModelClient, ModelRequest, Reply, Speaker, StopReason, client_for,
};
pub use session::{SessionEnd, run_session};
pub use tools::{Checkout, ToolCall, ToolDef, ToolExecutor, ToolOutput, catalog, tool_defs};

/// The argument that makes `devrounds-executor` run an agent session.
pub const SESSION_ARG: &str = "agent-session";

/// The spec file the run loop writes into the run directory.
pub const SPEC_FILE: &str = "agent-session.json";

/// `devrounds-executor agent-session <spec file>`: [`run_spec_file`] in the
/// current directory (the run's checkout) with this process's environment
/// (the run's), the model client this build has for the spec, and stdout.
#[cfg(any(windows, target_os = "linux"))]
pub async fn session_main(spec_file: &std::path::Path) -> u8 {
    let cwd = match std::env::current_dir() {
        Ok(cwd) => cwd,
        Err(error) => {
            eprintln!("agent session: the current directory: {error}");
            return 2;
        }
    };
    let env = std::env::vars().collect();
    let mut out = std::io::stdout().lock();
    run_spec_file(spec_file, &cwd, env, client_for, &mut out).await
}

/// What a session needs before its first turn.
#[cfg(any(windows, target_os = "linux"))]
struct Started {
    spec: devrounds_core::AgentSession,
    defs: Vec<ToolDef>,
    // Linux tools see the checkout only as the container's /workspace; the
    // check that it exists still runs there.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    root: Checkout,
    client: Box<dyn ModelClient>,
}

/// Reads the spec and makes the model client, taking the model credential
/// (`credential_env`) out of `env` so no tool ever gets it.
#[cfg(any(windows, target_os = "linux"))]
fn start(
    spec_file: &std::path::Path,
    checkout: &std::path::Path,
    env: &mut std::collections::BTreeMap<String, String>,
    make_client: impl FnOnce(
        &devrounds_core::AgentSession,
        Option<String>,
    ) -> Result<Box<dyn ModelClient>, devrounds_core::DrError>,
) -> Result<Started, devrounds_core::DrError> {
    use devrounds_core::{AgentSession, DrError};

    let failed = |reason: String| DrError::new("DR555", serde_json::json!({ "reason": reason }));
    let text = std::fs::read_to_string(spec_file)
        .map_err(|error| failed(format!("{}: {error}", spec_file.display())))?;
    let spec: AgentSession = serde_json::from_str(&text)
        .map_err(|error| failed(format!("{}: {error}", spec_file.display())))?;
    let defs = tool_defs(&spec.tools)?;
    let root = Checkout::new(checkout)
        .map_err(|error| failed(format!("{}: {error}", checkout.display())))?;
    let credential = spec.credential_env.as_ref().and_then(|name| {
        let key = env
            .keys()
            .find(|key| key.eq_ignore_ascii_case(name))
            .cloned();
        key.and_then(|key| env.remove(&key))
    });
    let client = make_client(&spec, credential)?;
    Ok(Started {
        spec,
        defs,
        root,
        client,
    })
}

/// The exit code of a session that ran.
#[cfg(any(windows, target_os = "linux"))]
fn exit_code(ended: std::io::Result<SessionEnd>) -> u8 {
    match ended {
        Ok(SessionEnd::Success) => 0,
        Ok(_) => 1,
        Err(error) => {
            eprintln!("agent session output failed: {error}");
            1
        }
    }
}

/// Runs the session `spec_file` holds with `checkout` as the tools' root and
/// `env` as the run's environment, writing its events to `out`. The model
/// credential (`credential_env`) is taken out of `env` for `make_client`, so
/// no tool process ever gets it. Returns the exit code: 0 when the session
/// ended with success, 1 when it ended otherwise, 2 when it could not start
/// (DR555 on stderr and no event, so the run ends no_outcome).
#[cfg(windows)]
pub async fn run_spec_file(
    spec_file: &std::path::Path,
    checkout: &std::path::Path,
    mut env: std::collections::BTreeMap<String, String>,
    make_client: impl FnOnce(
        &devrounds_core::AgentSession,
        Option<String>,
    ) -> Result<Box<dyn ModelClient>, devrounds_core::DrError>,
    out: &mut dyn std::io::Write,
) -> u8 {
    let Started {
        spec,
        defs,
        root,
        mut client,
    } = match start(spec_file, checkout, &mut env, make_client) {
        Ok(started) => started,
        Err(error) => {
            eprintln!("{error}\nsee docs/errors.md");
            return 2;
        }
    };
    let runner = devrounds_runner_windows::WindowsRunner::default()
        .with_shell(devrounds_shell_windows::windows_shell().await);
    let scratch = spec_file
        .parent()
        .map_or_else(|| root.root().to_path_buf(), std::path::Path::to_path_buf);
    let timeout = std::time::Duration::from_secs(spec.tool_timeout_s.into());
    let tools = HostToolExecutor::new(root, runner, env, scratch, timeout);
    exit_code(run_session(&spec, client.as_mut(), &tools, &defs, out).await)
}

/// On Linux a session runs only with feature `isolation`: its tools run in
/// the run's container, which [`CONTAINER_FILE`] next to `spec_file`
/// describes. The session's own environment (`env`) stays on the host; the
/// container got the run's environment, less the model credential and the
/// hub token, from the executor.
#[cfg(target_os = "linux")]
pub async fn run_spec_file(
    spec_file: &std::path::Path,
    checkout: &std::path::Path,
    mut env: std::collections::BTreeMap<String, String>,
    make_client: impl FnOnce(
        &devrounds_core::AgentSession,
        Option<String>,
    ) -> Result<Box<dyn ModelClient>, devrounds_core::DrError>,
    out: &mut dyn std::io::Write,
) -> u8 {
    let plan_file = spec_file.with_file_name(CONTAINER_FILE);
    let plan = std::fs::read_to_string(&plan_file)
        .map_err(|error| error.to_string())
        .and_then(|text| {
            serde_json::from_str::<ContainerPlan>(&text).map_err(|error| error.to_string())
        });
    let plan = match plan {
        Ok(plan) => plan,
        Err(error) => {
            let reason = format!(
                "{}: {error} (agent sessions on Linux run their tools in a container)",
                plan_file.display()
            );
            let error =
                devrounds_core::DrError::new("DR555", serde_json::json!({ "reason": reason }));
            eprintln!("{error}\nsee docs/errors.md");
            return 2;
        }
    };
    let Started {
        spec,
        defs,
        root: _,
        mut client,
    } = match start(spec_file, checkout, &mut env, make_client) {
        Ok(started) => started,
        Err(error) => {
            eprintln!("{error}\nsee docs/errors.md");
            return 2;
        }
    };
    drop(env);
    let timeout = std::time::Duration::from_secs(spec.tool_timeout_s.into());
    let tools = ContainerToolExecutor::new(plan, timeout);
    if let Err(reason) = tools.start().await {
        let error = devrounds_core::DrError::new("DR555", serde_json::json!({ "reason": reason }));
        eprintln!("{error}\nsee docs/errors.md");
        tools.remove().await;
        return 2;
    }
    let ended = run_session(&spec, client.as_mut(), &tools, &defs, out).await;
    tools.remove().await;
    exit_code(ended)
}
