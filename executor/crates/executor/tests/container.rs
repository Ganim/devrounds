//! Feature `isolation` on rootless Podman: a container run's processes are in
//! the run's unit cgroup (its peak counts them, a stop ends them), no
//! environment value is on podman's argv or in its stored config, and an agent
//! session's tools run in the container, which never gets the model
//! credential, the hub token or the run directory.
//!
//! Needs podman and the image [`IMAGE`] pulled for this user; the cgroup tests
//! also need a delegated cgroup v2 with this process alone in it (as in
//! runner-linux's tests). Without them each test prints why and passes, since
//! a plain developer shell has neither.
#![cfg(target_os = "linux")]

use std::{
    collections::{BTreeMap, VecDeque},
    path::Path,
    process::Command,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

use async_trait::async_trait;
use devrounds_agent_session::{
    Block, CONTAINER_FILE, Message, ModelClient, ModelRequest, Reply, StopReason, run_spec_file,
};
use devrounds_core::{AgentSession, DrError, IsolationSpec, LaunchSpec, RunOutput, StopPolicy};
use devrounds_executor::container;
use devrounds_runner_linux::LinuxRunner;
use serde_json::json;

/// Alpine 3.22, pinned; `podman pull` it once on a machine that runs these tests.
const IMAGE: &str = "docker.io/library/alpine@sha256:9db2934886712d877c932e07249c75a59e6ca27adfbccc05261987a17bef2d63";
const CREDENTIAL: &str = "sk-test-credential-0123456789";
const HUB_TOKEN: &str = "hub-test-token-9876543210";
const SECRET: &str = "secret-value-never-on-disk-42";

fn machine_env() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

/// Whether podman runs here with the test image; prints why not.
fn podman_ready(env: &BTreeMap<String, String>) -> bool {
    if !container::detect(env)
        .isolation
        .iter()
        .any(|mode| mode == "container")
    {
        eprintln!("skipped: no rootless podman for this user");
        return false;
    }
    let present = Command::new("podman")
        .args(["image", "exists", IMAGE])
        .status()
        .is_ok_and(|status| status.success());
    if !present {
        eprintln!("skipped: podman pull {IMAGE} first");
    }
    present
}

fn isolation() -> IsolationSpec {
    IsolationSpec {
        mode: "container".to_owned(),
        image: Some(IMAGE.to_owned()),
        network: "none".to_owned(),
        memory_mb: Some(512),
        read_only: false,
        from_devcontainer: false,
        checkout_read_only: false,
    }
}

fn launch(checkout: &Path, run_dir: &Path, program: &str, args: &[&str]) -> LaunchSpec {
    let mut env: BTreeMap<String, String> = machine_env()
        .into_iter()
        .filter(|(name, _)| name == "PATH" || name == "HOME")
        .collect();
    env.insert("JOB_SECRET".to_owned(), SECRET.to_owned());
    LaunchSpec {
        program: program.to_owned(),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        cwd: checkout.to_path_buf(),
        env,
        output: RunOutput {
            stdout: run_dir.join("stdout.raw"),
            stderr: run_dir.join("stderr.raw"),
        },
    }
}

fn podman_lines(args: &[&str]) -> String {
    let output = Command::new("podman").args(args).output().expect("podman");
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[tokio::test]
/// The container's processes are the unit's: a 200 MiB buffer shows in the
/// unit's peak, the memory limit is in the unit, a stop ends a sleeping
/// container within the grace period and nothing of it is left. The secret
/// reaches the program, but neither podman's argv nor its stored config.
async fn a_container_run_lives_in_the_runs_cgroup_and_keeps_values_off_argv() {
    let env = machine_env();
    if !podman_ready(&env) {
        return;
    }
    let runner = match LinuxRunner::new() {
        Ok(runner) => runner,
        Err(error) => {
            eprintln!("skipped: no delegated cgroup v2 for this test process: {error}");
            return;
        }
    };
    let checkout = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("checkout");
    let run_dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("run dir");
    let run = format!("test-peak-{}", std::process::id());

    let mut spec = launch(
        checkout.path(),
        run_dir.path(),
        "/bin/sh",
        &[
            "-c",
            "dd if=/dev/zero of=/dev/null bs=200M count=1 2>/dev/null; printf 'secret=[%s]' \"$JOB_SECRET\"",
        ],
    );
    container::command_launch(&mut spec, &run, &isolation(), run_dir.path(), &env).expect("launch");
    assert!(
        spec.args.iter().all(|arg| !arg.contains(SECRET)),
        "{:?}",
        spec.args
    );
    assert!(spec.env.values().all(|value| !value.contains(SECRET)));
    let unit = runner.spawn_unit(spec).await.expect("spawn");
    container::limit(unit.cgroup().path(), &isolation()).expect("limits");
    let max = std::fs::read_to_string(unit.cgroup().path().join("memory.max")).expect("memory.max");
    assert_eq!(max.trim(), (512u64 * 1024 * 1024).to_string());
    let report = tokio::time::timeout(Duration::from_secs(120), unit.wait_report())
        .await
        .expect("bounded")
        .expect("report");
    let stdout = std::fs::read_to_string(run_dir.path().join("stdout.raw")).expect("stdout");
    let stderr = std::fs::read_to_string(run_dir.path().join("stderr.raw")).unwrap_or_default();
    assert_eq!(report.outcome.code, Some(0), "{stdout}{stderr}");
    assert_eq!(stdout, format!("secret=[{SECRET}]"));
    let peak = unit.peak_memory().await.expect("peak");
    assert!(peak >= 200 * 1024 * 1024, "peak {peak}");
    container::cleanup(&run, &env);

    let stopped = format!("test-stop-{}", std::process::id());
    let mut spec = launch(checkout.path(), run_dir.path(), "sleep", &["300"]);
    container::command_launch(&mut spec, &stopped, &isolation(), run_dir.path(), &env)
        .expect("launch");
    let unit = runner.spawn_unit(spec).await.expect("spawn");
    let deadline = Instant::now() + Duration::from_secs(60);
    while !podman_lines(&[
        "ps",
        "--filter",
        &format!("label=devrounds.run={stopped}"),
        "--format",
        "{{.Names}}",
    ])
    .contains(&container::name(&stopped))
    {
        assert!(Instant::now() < deadline, "the container never ran");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let inspected = podman_lines(&["inspect", &container::name(&stopped)]);
    assert!(
        !inspected.contains(SECRET),
        "the stored config holds the secret"
    );
    let started = Instant::now();
    unit.stop_with_report(StopPolicy::default())
        .await
        .expect("stopped");
    assert!(started.elapsed() < Duration::from_secs(30));
    assert!(!unit.cgroup().populated().unwrap_or(false));
    container::cleanup(&stopped, &env);
    let left = podman_lines(&[
        "ps",
        "--all",
        "--filter",
        &format!("label=devrounds.run={stopped}"),
        "--format",
        "{{.Names}}",
    ]);
    assert_eq!(left.trim(), "");
}

/// Replies in order, and every request's transcript.
struct Scripted {
    replies: VecDeque<Reply>,
    seen: Arc<Mutex<Vec<Vec<Message>>>>,
}

#[async_trait]
impl ModelClient for Scripted {
    async fn complete(&mut self, request: ModelRequest<'_>) -> Result<Reply, DrError> {
        self.seen
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(request.messages.to_vec());
        self.replies
            .pop_front()
            .ok_or_else(|| DrError::new("DR555", json!({ "reason": "script ran out" })))
    }
}

fn tool(id: &str, name: &str, input: serde_json::Value) -> Block {
    Block::ToolUse {
        id: id.to_owned(),
        name: name.to_owned(),
        input,
    }
}

#[tokio::test]
/// The model's shell and file tools run in an Alpine container on this
/// (other) Linux: they see the checkout at /workspace and the job's values,
/// write back into the checkout, and see neither the model credential, the
/// hub token nor the run directory, where the transcript is. The container is
/// gone when the session ends.
async fn an_agent_sessions_tools_run_in_the_container_without_the_credential() {
    let env = machine_env();
    if !podman_ready(&env) {
        return;
    }
    let checkout = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("checkout");
    std::fs::write(checkout.path().join("notes.txt"), "the notes").expect("notes");
    let run_dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("run dir");
    let run = format!("test-agent-{}", std::process::id());
    let spec = AgentSession {
        client: "scripted".to_owned(),
        model: None,
        credential_env: Some("EXAMPLE_API_KEY".to_owned()),
        session_id: "6a1f3c2e-0d4b-4f8a-9e7c-5b2d1a0f9e8d".to_owned(),
        prompt: "Look around.".to_owned(),
        system: None,
        tools: vec![
            "shell".to_owned(),
            "read_file".to_owned(),
            "write_file".to_owned(),
        ],
        max_turns: 5,
        tool_timeout_s: 60,
        max_budget_usd: None,
        result_schema: None,
    };
    let spec_file = run_dir.path().join("agent-session.json");
    std::fs::write(&spec_file, serde_json::to_vec(&spec).expect("spec")).expect("spec file");

    let mut launch = launch(checkout.path(), run_dir.path(), "devrounds-executor", &[]);
    launch
        .env
        .insert("EXAMPLE_API_KEY".to_owned(), CREDENTIAL.to_owned());
    launch
        .env
        .insert("DEVROUNDS_HUB_TOKEN".to_owned(), HUB_TOKEN.to_owned());
    let plan = container::session_plan(
        &launch,
        &run,
        &isolation(),
        &["EXAMPLE_API_KEY", "DEVROUNDS_HUB_TOKEN"],
        &env,
    )
    .expect("plan");
    std::fs::write(
        run_dir.path().join(CONTAINER_FILE),
        serde_json::to_vec(&plan).expect("plan"),
    )
    .expect("plan file");

    let shell = format!(
        "grep ^ID= /etc/os-release; printf 'key=[%s] hub=[%s] job=[%s]\\n' \"$EXAMPLE_API_KEY\" \"$DEVROUNDS_HUB_TOKEN\" \"$JOB_SECRET\"; ls {} 2>&1 || true; pwd",
        run_dir.path().display()
    );
    let replies = VecDeque::from([
        Reply {
            id: Some("msg_1".to_owned()),
            content: vec![
                tool("call_1", "shell", json!({ "command": shell })),
                tool("call_2", "read_file", json!({ "path": "notes.txt" })),
                tool(
                    "call_3",
                    "write_file",
                    json!({ "path": "made/here.txt", "content": "from the container" }),
                ),
            ],
            stop: StopReason::EndTurn,
            usage: None,
            cost_usd: None,
        },
        Reply {
            id: Some("msg_2".to_owned()),
            content: vec![Block::Text {
                text: "Done.".to_owned(),
            }],
            stop: StopReason::EndTurn,
            usage: None,
            cost_usd: None,
        },
    ]);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let script = Scripted {
        replies,
        seen: Arc::clone(&seen),
    };
    let credential = Arc::new(Mutex::new(None));
    let got = Arc::clone(&credential);
    let mut out = Vec::new();
    let code = run_spec_file(
        &spec_file,
        checkout.path(),
        launch.env.clone(),
        move |_, value| {
            *got.lock().unwrap_or_else(PoisonError::into_inner) = value;
            Ok(Box::new(script))
        },
        &mut out,
    )
    .await;
    container::cleanup(&run, &env);

    assert_eq!(code, 0, "{}", String::from_utf8_lossy(&out));
    assert_eq!(
        credential
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_deref(),
        Some(CREDENTIAL)
    );
    let transcripts = seen.lock().unwrap_or_else(PoisonError::into_inner);
    let results: Vec<String> = transcripts[1]
        .iter()
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            Block::ToolResult { output, .. } => Some(output.clone()),
            _ => None,
        })
        .collect();
    assert!(results[0].contains("ID=alpine"), "{}", results[0]);
    assert!(
        results[0].contains(&format!("key=[] hub=[] job=[{SECRET}]")),
        "{}",
        results[0]
    );
    assert!(
        results[0].contains("No such file"),
        "the run directory is visible: {}",
        results[0]
    );
    assert!(results[0].contains("/workspace"), "{}", results[0]);
    assert_eq!(results[1], "the notes");
    assert_eq!(
        std::fs::read_to_string(checkout.path().join("made/here.txt"))
            .expect("written in the checkout"),
        "from the container"
    );
    let left = podman_lines(&[
        "ps",
        "--all",
        "--filter",
        &format!("label=devrounds.run={run}"),
        "--format",
        "{{.Names}}",
    ]);
    assert_eq!(left.trim(), "");
}
