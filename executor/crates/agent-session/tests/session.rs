//! A session end to end through `run_spec_file`, with a scripted model and
//! the real host tool executor: the shell runs through the Windows runner,
//! files are read from a temporary checkout. Its event lines must equal
//! `fixtures/session.jsonl`, which the control plane's agent-session test
//! ingests as the run's log, so both sides read the same contract.
#![cfg(windows)]

use std::{
    collections::{BTreeMap, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex, PoisonError},
};

use async_trait::async_trait;
use devrounds_agent_session::{
    Block, Message, ModelClient, ModelRequest, Reply, SessionEnd, StopReason, Tokens, ToolCall,
    ToolExecutor, ToolOutput, run_session, run_spec_file, tool_defs,
};
use devrounds_core::{AgentSession, DrError};
use serde_json::json;

const CREDENTIAL: &str = "sk-test-credential-0123456789";
const OUTSIDE: &str = "outside the checkout, never read";

/// Replies in order, and every request's transcript, for the test to read.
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

fn usage(tokens_in: u64, tokens_out: u64) -> Option<Tokens> {
    Some(Tokens {
        tokens_in,
        tokens_out,
        cache_read: 0,
        cache_write: 0,
    })
}

fn fixture() -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/session.jsonl");
    std::fs::read_to_string(path).expect("fixture")
}

#[tokio::test]
/// The model asks for a shell command, a file read and a read outside the
/// checkout; the first two run in the checkout, the third is refused with
/// DR155, and the session ends with the model's answer, its usage and cost.
/// The credential reaches the model client and no tool.
async fn a_session_runs_shell_and_file_tools_in_the_checkout_and_refuses_a_path_outside() {
    let dir = tempfile::tempdir().expect("tempdir");
    let checkout = dir.path().join("checkout");
    std::fs::create_dir(&checkout).expect("checkout");
    std::fs::write(checkout.join("notes.txt"), "the notes").expect("notes");
    std::fs::write(dir.path().join("outside.txt"), OUTSIDE).expect("outside");
    let spec = AgentSession {
        client: "scripted".to_owned(),
        model: None,
        credential_env: Some("EXAMPLE_API_KEY".to_owned()),
        session_id: "6a1f3c2e-0d4b-4f8a-9e7c-5b2d1a0f9e8d".to_owned(),
        prompt: "Build it and read the notes.".to_owned(),
        system: None,
        tools: vec!["shell".to_owned(), "read_file".to_owned()],
        max_turns: 5,
        tool_timeout_s: 60,
        max_budget_usd: None,
        result_schema: None,
    };
    let spec_file = dir.path().join("agent-session.json");
    std::fs::write(&spec_file, serde_json::to_vec(&spec).expect("spec")).expect("spec file");
    let mut env: BTreeMap<String, String> = std::env::vars()
        .filter(|(name, _)| {
            ["SystemRoot", "windir", "TEMP", "TMP", "PATH"]
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(name))
        })
        .collect();
    // Spelled differently from the spec, as Windows would not care.
    env.insert("Example_Api_Key".to_owned(), CREDENTIAL.to_owned());

    let replies = VecDeque::from([
        Reply {
            id: Some("msg_1".to_owned()),
            content: vec![
                Block::Text {
                    text: "Building first.".to_owned(),
                },
                tool(
                    "call_1",
                    "shell",
                    json!({ "command": "echo built > out.txt && printf 'key=[%s]' \"$EXAMPLE_API_KEY$Example_Api_Key\"" }),
                ),
                tool("call_2", "read_file", json!({ "path": "notes.txt" })),
                tool("call_3", "read_file", json!({ "path": "../outside.txt" })),
            ],
            stop: StopReason::EndTurn,
            usage: usage(100, 20),
            cost_usd: Some(0.25),
        },
        Reply {
            id: Some("msg_2".to_owned()),
            content: vec![Block::Text {
                text: "Built; the notes say hello.".to_owned(),
            }],
            stop: StopReason::EndTurn,
            usage: usage(150, 10),
            cost_usd: Some(0.5),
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
        &checkout,
        env,
        move |_, value| {
            *got.lock().unwrap_or_else(PoisonError::into_inner) = value;
            Ok(Box::new(script))
        },
        &mut out,
    )
    .await;

    assert_eq!(code, 0);
    assert_eq!(
        credential
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_deref(),
        Some(CREDENTIAL)
    );
    assert_eq!(
        std::fs::read_to_string(checkout.join("out.txt"))
            .expect("the shell wrote in the checkout")
            .trim(),
        "built"
    );

    let seen = seen.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(Message { content, .. }) = seen.get(1).and_then(|turn| turn.last()) else {
        panic!("the second turn has no tool results: {seen:?}");
    };
    let results: Vec<(&str, &str, bool)> = content
        .iter()
        .filter_map(|block| match block {
            Block::ToolResult {
                id,
                output,
                is_error,
            } => Some((id.as_str(), output.as_str(), *is_error)),
            _ => None,
        })
        .collect();
    assert_eq!(results.len(), 3, "{results:?}");
    assert_eq!(results[0].0, "call_1");
    assert!(
        results[0].1.starts_with("exit code 0") && results[0].1.contains("key=[]"),
        "the shell ran and saw no credential: {:?}",
        results[0].1
    );
    assert_eq!(results[1], ("call_2", "the notes", false), "{results:?}");
    assert!(
        results[2].2 && results[2].1.starts_with("DR155 "),
        "{:?}",
        results[2]
    );
    let transcript = format!("{seen:?}");
    assert!(!transcript.contains(OUTSIDE), "the outside file was read");
    assert!(
        !transcript.contains(CREDENTIAL),
        "a tool saw the credential"
    );

    let lines = String::from_utf8(out).expect("utf-8");
    assert_eq!(
        lines.lines().collect::<Vec<_>>(),
        fixture().lines().map(str::trim_end).collect::<Vec<_>>()
    );
}

/// Counts the calls it gets; no tool really runs.
struct Counting(Mutex<usize>);

#[async_trait]
impl ToolExecutor for Counting {
    async fn execute(&self, _call: &ToolCall) -> ToolOutput {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) += 1;
        ToolOutput::ok("done")
    }
}

#[tokio::test]
/// A capped session (the run's usd_per_run) ends with outcome `limit` once
/// the reported cost reaches the cap, before it runs the tool the reply asks
/// for; a client that prices nothing cannot run capped at all.
async fn a_capped_session_stops_at_its_budget() {
    let spec = AgentSession {
        client: "scripted".to_owned(),
        model: None,
        credential_env: None,
        session_id: "s-budget".to_owned(),
        prompt: "Spend.".to_owned(),
        system: None,
        tools: vec!["shell".to_owned()],
        max_turns: 5,
        tool_timeout_s: 60,
        max_budget_usd: Some(0.5),
        result_schema: None,
    };
    let defs = tool_defs(&spec.tools).expect("defs");
    let reply = |cost_usd| Reply {
        id: None,
        content: vec![tool("call_1", "shell", json!({ "command": "echo more" }))],
        stop: StopReason::EndTurn,
        usage: usage(10, 10),
        cost_usd,
    };

    for (cost, end, outcome) in [
        (Some(0.6), SessionEnd::Limit, "limit"),
        (None, SessionEnd::Error, "error"),
    ] {
        let mut script = Scripted {
            replies: VecDeque::from([reply(cost), reply(Some(0.1))]),
            seen: Arc::new(Mutex::new(Vec::new())),
        };
        let tools = Counting(Mutex::new(0));
        let mut out = Vec::new();
        let ended = run_session(&spec, &mut script, &tools, &defs, &mut out)
            .await
            .expect("session");
        assert_eq!(ended, end);
        assert_eq!(*tools.0.lock().unwrap_or_else(PoisonError::into_inner), 0);
        assert_eq!(script.replies.len(), 1, "a second turn was asked");
        let last = String::from_utf8(out).expect("utf-8");
        let last = last.lines().last().expect("a result line");
        assert!(
            last.contains(&format!("\"outcome\":\"{outcome}\"")),
            "{last}"
        );
    }
}

#[test]
/// A junction inside the checkout that leads out of it is refused like `..`:
/// the path is checked where it really points.
fn a_junction_out_of_the_checkout_is_refused() {
    let dir = tempfile::tempdir().expect("tempdir");
    let checkout = dir.path().join("checkout");
    let outside = dir.path().join("outside");
    std::fs::create_dir(&checkout).expect("checkout");
    std::fs::create_dir(&outside).expect("outside");
    std::fs::write(outside.join("secret.txt"), OUTSIDE).expect("secret");
    let made = std::process::Command::new("cmd")
        .arg("/c")
        .arg("mklink")
        .arg("/J")
        .arg(checkout.join("link"))
        .arg(&outside)
        .output()
        .expect("mklink");
    assert!(made.status.success(), "{made:?}");

    let root = devrounds_agent_session::Checkout::new(&checkout).expect("root");
    let refused = root
        .resolve("read_file", "link/secret.txt")
        .expect_err("through the junction");
    assert_eq!(refused.code, "DR155");
    let new_file = root
        .resolve("write_file", "link/new/file.txt")
        .expect_err("a new file behind the junction");
    assert_eq!(new_file.code, "DR155");
    assert!(root.resolve("write_file", "src/new.txt").is_ok());
}
