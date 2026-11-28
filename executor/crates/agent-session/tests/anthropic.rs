//! The `anthropic-api` model client against a local fake of the Messages
//! API: the requests it sends, the streamed replies it folds, its retries
//! and its refusals, driven by the real session loop. Never the real API.

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use async_trait::async_trait;
use devrounds_agent_session::{
    ModelClient, ModelRequest, SessionEnd, ToolCall, ToolExecutor, ToolOutput,
    anthropic::MessagesClient, run_session, tool_defs,
};
use devrounds_core::AgentSession;
use serde_json::{Value, json};

const KEY: &str = "sk-ant-test-0123456789abcdef";

/// A request as the fake received it: lowercased headers and the JSON body.
#[derive(Debug, Clone)]
struct Seen {
    headers: Vec<(String, String)>,
    body: Value,
}

impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

/// Answers one request per scripted response, in order, then stops.
fn fake_api(responses: Vec<String>) -> (String, Arc<Mutex<Vec<Seen>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("addr"));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    std::thread::spawn(move || {
        for response in responses {
            let (stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream.try_clone().expect("clone"));
            let mut headers = Vec::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).expect("header");
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.trim_end().split_once(':') {
                    let (name, value) = (name.to_ascii_lowercase(), value.trim().to_owned());
                    if name == "content-length" {
                        length = value.parse().expect("length");
                    }
                    headers.push((name, value));
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).expect("body");
            let body = serde_json::from_slice(&body).expect("request json");
            log.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(Seen { headers, body });
            let mut stream = stream;
            stream.write_all(response.as_bytes()).expect("respond");
        }
    });
    (url, seen)
}

fn http(status: u16, headers: &str, content_type: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status} X\r\ncontent-type: {content_type}\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn stream(events: &[Value]) -> String {
    let body: String = events
        .iter()
        .map(|event| {
            format!(
                "event: {}\ndata: {event}\n\n",
                event["type"].as_str().unwrap_or("")
            )
        })
        .collect();
    http(200, "", "text/event-stream", &body)
}

fn start(id: &str, usage: Value) -> Value {
    json!({ "type": "message_start", "message": {
        "id": id, "type": "message", "role": "assistant", "content": [], "model": "claude-opus-5-5",
        "stop_reason": null, "stop_sequence": null, "usage": usage,
    } })
}

fn text_block(index: u32, text: &str) -> [Value; 3] {
    [
        json!({ "type": "content_block_start", "index": index, "content_block": { "type": "text", "text": "" } }),
        json!({ "type": "content_block_delta", "index": index, "delta": { "type": "text_delta", "text": text } }),
        json!({ "type": "content_block_stop", "index": index }),
    ]
}

fn end(stop: &str, usage: Value) -> [Value; 2] {
    [
        json!({ "type": "message_delta", "delta": { "stop_reason": stop, "stop_sequence": null }, "usage": usage }),
        json!({ "type": "message_stop" }),
    ]
}

fn spec(tools: &[&str], max_budget_usd: Option<f64>) -> AgentSession {
    AgentSession {
        client: "anthropic-api".to_owned(),
        model: None,
        credential_env: Some("ANTHROPIC_API_KEY".to_owned()),
        session_id: "s-1".to_owned(),
        prompt: "Triage the failure log.".to_owned(),
        system: Some("Answer as JSON.".to_owned()),
        tools: tools.iter().map(|tool| (*tool).to_owned()).collect(),
        max_turns: 5,
        tool_timeout_s: 30,
        max_budget_usd,
        result_schema: Some(json!({
            "type": "object",
            "properties": { "verdict": { "type": "string" } },
            "required": ["verdict"],
            "additionalProperties": false,
        })),
    }
}

struct Listing(Mutex<Vec<String>>);

#[async_trait]
impl ToolExecutor for Listing {
    async fn execute(&self, call: &ToolCall) -> ToolOutput {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(call.input.to_string());
        ToolOutput::ok("build.log\n")
    }
}

fn client(url: &str) -> MessagesClient {
    MessagesClient::new(url, Some(KEY.to_owned()))
        .expect("client")
        .with_first_retry_delay(Duration::ZERO)
}

fn results(output: &[u8]) -> Vec<Value> {
    String::from_utf8_lossy(output)
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).expect("event line")["agent_event"].clone())
        .collect()
}

#[tokio::test]
/// A tool turn then a JSON answer: the requests carry the key only as a
/// header, adaptive thinking, the tools, the result schema and fallback; the
/// second sends the reasoning block back unchanged with the tool result; the
/// session reports both turns' tokens and their cost at the model's prices.
async fn a_session_calls_a_tool_then_answers_with_schema_json() {
    let thinking = json!({ "type": "thinking", "thinking": "", "signature": "EqQBsig==" });
    let mut first = vec![
        start(
            "msg_1",
            json!({ "input_tokens": 1000, "cache_creation_input_tokens": 2000, "cache_read_input_tokens": 0, "output_tokens": 1 }),
        ),
        json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "thinking", "thinking": "", "signature": "" } }),
        json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "thinking_delta", "thinking": "" } }),
        json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "signature_delta", "signature": "EqQBsig==" } }),
        json!({ "type": "content_block_stop", "index": 0 }),
        json!({ "type": "ping" }),
    ];
    first.extend(text_block(1, "Listing the logs."));
    first.extend([
        json!({ "type": "content_block_start", "index": 2, "content_block": { "type": "tool_use", "id": "toolu_1", "name": "list_files", "input": {} } }),
        json!({ "type": "content_block_delta", "index": 2, "delta": { "type": "input_json_delta", "partial_json": "{\"path\":" } }),
        json!({ "type": "content_block_delta", "index": 2, "delta": { "type": "input_json_delta", "partial_json": " \"logs\"}" } }),
        json!({ "type": "content_block_stop", "index": 2 }),
    ]);
    first.extend(end("tool_use", json!({ "output_tokens": 50 })));
    let mut second = vec![start(
        "msg_2",
        json!({ "input_tokens": 100, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 3000, "output_tokens": 1 }),
    )];
    second.extend(text_block(0, "{\"verdict\":\"flaky\"}"));
    second.extend(end("end_turn", json!({ "output_tokens": 10 })));
    let (url, seen) = fake_api(vec![stream(&first), stream(&second)]);

    let spec = spec(&["list_files"], Some(1.0));
    let tools = Listing(Mutex::new(Vec::new()));
    let mut out = Vec::new();
    let mut model = client(&url);
    let defs = tool_defs(&spec.tools).expect("tools");
    let end = run_session(&spec, &mut model, &tools, &defs, &mut out)
        .await
        .expect("session");

    assert_eq!(end, SessionEnd::Success);
    assert_eq!(
        *tools.0.lock().unwrap_or_else(PoisonError::into_inner),
        [r#"{"path":"logs"}"#]
    );
    let seen = seen.lock().unwrap_or_else(PoisonError::into_inner).clone();
    assert_eq!(seen.len(), 2);
    let request = &seen[0];
    assert_eq!(request.header("x-api-key"), Some(KEY));
    assert_eq!(request.header("anthropic-version"), Some("2026-10-21"));
    assert_eq!(
        request.header("anthropic-beta"),
        Some("server-side-fallback-2026-07-01")
    );
    let body = &request.body;
    assert_eq!(body["model"], "claude-opus-5-5");
    assert_eq!(body["stream"], true);
    assert_eq!(body["thinking"], json!({ "type": "adaptive" }));
    assert_eq!(body["fallbacks"], "default");
    assert_eq!(body["system"], "Answer as JSON.");
    assert_eq!(body["output_config"]["format"]["type"], "json_schema");
    assert_eq!(
        body["output_config"]["format"]["schema"],
        spec.result_schema.clone().expect("schema")
    );
    assert_eq!(body["tools"][0]["name"], "list_files");
    assert_eq!(
        body["messages"],
        json!([{ "role": "user", "content": [{ "type": "text", "text": "Triage the failure log." }] }])
    );
    assert!(!body.to_string().contains("budget_tokens"));
    assert!(!body.to_string().contains(KEY));

    let messages = &seen[1].body["messages"];
    assert_eq!(
        messages[1],
        json!({ "role": "assistant", "content": [
            thinking,
            { "type": "text", "text": "Listing the logs." },
            { "type": "tool_use", "id": "toolu_1", "name": "list_files", "input": { "path": "logs" } },
        ] })
    );
    assert_eq!(
        messages[2],
        json!({ "role": "user", "content": [
            { "type": "tool_result", "tool_use_id": "toolu_1", "content": "build.log\n", "is_error": false },
        ] })
    );

    let events = results(&out);
    let result = events.last().expect("result");
    assert_eq!(result["kind"], "result");
    assert_eq!(result["outcome"], "success");
    assert_eq!(result["text"], "{\"verdict\":\"flaky\"}");
    assert_eq!(
        result["usage"],
        json!({ "tokensIn": 1100, "tokensOut": 60, "cacheRead": 3000, "cacheWrite": 2000 })
    );
    // Opus 5.5: 1100 in x 4 + 2000 writes x 5 + 3000 reads x 0.2 + 60 out x 20, per million.
    let cost = result["costUsd"].as_f64().expect("cost");
    assert!((cost - 0.0162).abs() < 1e-9, "{cost}");
    assert!(!String::from_utf8_lossy(&out).contains(KEY));
}

#[tokio::test]
/// An overload answered 529, then a stream that breaks with an overloaded
/// error, are both sent again; the third attempt's reply is the turn's.
async fn an_overload_and_a_broken_stream_are_retried() {
    let mut broken = vec![start(
        "msg_x",
        json!({ "input_tokens": 5, "output_tokens": 1 }),
    )];
    broken.extend(text_block(0, "half"));
    broken.push(json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } }));
    let mut good = vec![start(
        "msg_ok",
        json!({ "input_tokens": 5, "output_tokens": 1 }),
    )];
    good.extend(text_block(0, "done"));
    good.extend(end("end_turn", json!({ "output_tokens": 2 })));
    let overloaded =
        r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#;
    let (url, seen) = fake_api(vec![
        http(529, "retry-after: 0\r\n", "application/json", overloaded),
        stream(&broken),
        stream(&good),
    ]);

    let reply = client(&url)
        .complete(ModelRequest {
            model: Some("claude-sonnet-5-5"),
            system: None,
            messages: &[devrounds_agent_session::Message {
                speaker: devrounds_agent_session::Speaker::User,
                content: vec![devrounds_agent_session::Block::Text { text: "hi".into() }],
            }],
            tools: &[],
            result_schema: None,
        })
        .await
        .expect("reply");

    assert_eq!(reply.id.as_deref(), Some("msg_ok"));
    assert_eq!(
        reply.content,
        [devrounds_agent_session::Block::Text {
            text: "done".into()
        }]
    );
    assert_eq!(seen.lock().unwrap_or_else(PoisonError::into_inner).len(), 3);
}

#[tokio::test]
/// A request the API rejects is not retried and fails DR556 with the API's
/// words and no key; a declined turn ends the session with an error and
/// runs none of its tool uses, its tokens still counted.
async fn a_rejected_request_fails_once_and_a_refusal_runs_no_tool() {
    let rejected = r#"{"type":"error","error":{"type":"invalid_request_error","message":"tools.0: bad schema"}}"#;
    let (url, seen) = fake_api(vec![http(
        400,
        "request-id: req_9\r\n",
        "application/json",
        rejected,
    )]);
    let error = client(&url)
        .complete(ModelRequest {
            model: None,
            system: None,
            messages: &[],
            tools: &[],
            result_schema: None,
        })
        .await
        .expect_err("rejected");
    assert_eq!(error.code, "DR556");
    let shown = error.to_string();
    assert!(
        shown.contains("invalid_request_error: tools.0: bad schema") && shown.contains("req_9"),
        "{shown}"
    );
    assert!(!shown.contains(KEY));
    assert_eq!(seen.lock().unwrap_or_else(PoisonError::into_inner).len(), 1);

    let mut declined = vec![start(
        "msg_r",
        json!({ "input_tokens": 40, "output_tokens": 1 }),
    )];
    declined.extend([
        json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "tool_use", "id": "toolu_r", "name": "list_files", "input": {} } }),
        json!({ "type": "content_block_stop", "index": 0 }),
        json!({ "type": "message_delta", "delta": { "stop_reason": "refusal", "stop_details": { "type": "refusal", "category": "cyber", "explanation": "declined" } }, "usage": { "output_tokens": 3 } }),
        json!({ "type": "message_stop" }),
    ]);
    let (url, _) = fake_api(vec![stream(&declined)]);
    let spec = spec(&["list_files"], None);
    let tools = Listing(Mutex::new(Vec::new()));
    let mut out = Vec::new();
    let defs = tool_defs(&spec.tools).expect("tools");
    let end = run_session(&spec, &mut client(&url), &tools, &defs, &mut out)
        .await
        .expect("session");
    assert_eq!(end, SessionEnd::Error);
    assert!(
        tools
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_empty()
    );
    let events = results(&out);
    let result = events.last().expect("result");
    assert_eq!(result["outcome"], "error");
    assert_eq!(result["usage"]["tokensIn"], 40);
}

#[test]
fn a_client_without_its_key_does_not_start() {
    let error = MessagesClient::new("http://127.0.0.1:9", None)
        .err()
        .expect("no key");
    assert_eq!(error.code, "DR555");
}
