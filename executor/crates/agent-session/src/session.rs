//! The session loop: model turn, tool calls, model turn, until the model
//! answers without a tool call or the turn limit. Every step is an
//! `AgentEvent` line on `out`, which is the run's stdout, so the run's log
//! segments carry them to the control plane like any output. The executor's
//! run loop supervises the session process as it does any run: timeout, stop
//! and stall end it from outside, with every tool process in its job.

use std::io::Write;

use devrounds_core::{AgentSession, DrError};

use crate::{
    event::{AgentEvent, Outcome, Role, Tokens, ToolStatus, write_event},
    model::{Block, Message, ModelClient, ModelRequest, Reply, Speaker, StopReason},
    tools::{ToolCall, ToolDef, ToolExecutor, ToolOutput},
};

/// How the session ended, for its exit code: 0 for success, 1 otherwise.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionEnd {
    Success,
    Error,
    Limit,
}

/// Runs `spec` to its end with `client` and `tools`, the tools the spec
/// names. An output that cannot be written ends it as an error: an event lost
/// would misreport the run.
pub async fn run_session(
    spec: &AgentSession,
    client: &mut dyn ModelClient,
    tools: &dyn ToolExecutor,
    defs: &[ToolDef],
    out: &mut dyn Write,
) -> std::io::Result<SessionEnd> {
    let mut transcript = vec![Message {
        speaker: Speaker::User,
        content: vec![Block::Text {
            text: spec.prompt.clone(),
        }],
    }];
    write_event(
        out,
        &AgentEvent::Message {
            role: Role::User,
            chars: chars(&spec.prompt),
        },
    )?;
    let mut usage: Option<Tokens> = None;
    let mut cost: Option<f64> = None;
    let mut last_text = None;
    for turn in 1..=spec.max_turns {
        let request = ModelRequest {
            model: spec.model.as_deref(),
            system: spec.system.as_deref(),
            messages: &transcript,
            tools: defs,
            result_schema: spec.result_schema.as_ref(),
        };
        let reply = match client.complete(request).await {
            Ok(reply) => reply,
            Err(error) => {
                eprintln!("{error}\nsee docs/errors.md");
                let end = finish(spec, out, Outcome::Error, usage, cost, None)?;
                return Ok(end);
            }
        };
        let Reply {
            id,
            content,
            stop,
            usage: turn_usage,
            cost_usd,
        } = reply;
        let text = texts(&content);
        if let Some(text) = &text {
            write_event(
                out,
                &AgentEvent::Message {
                    role: Role::Assistant,
                    chars: chars(text),
                },
            )?;
            last_text = Some(text.clone());
        }
        if let Some(tokens) = turn_usage {
            write_event(
                out,
                &AgentEvent::Usage {
                    message: Some(id.unwrap_or_else(|| format!("turn-{turn}"))),
                    tokens,
                },
            )?;
            usage.get_or_insert_with(Tokens::default).add(&tokens);
        }
        if let Some(usd) = cost_usd {
            *cost.get_or_insert(0.0) += usd;
        }
        // The run's usd_per_run cap (agent max_budget_usd and budgets, the
        // lowest): spent once the cost so far reaches it, whatever the reply
        // asks next. A client that does not price its replies would run
        // uncapped, so a capped session refuses it.
        if let Some(max) = spec.max_budget_usd {
            let Some(spent) = cost.filter(|_| cost_usd.is_some()) else {
                let reason = format!(
                    "model client {} reports no cost, so the run's budget of {max} USD cannot be enforced",
                    spec.client
                );
                eprintln!(
                    "{}\nsee docs/errors.md",
                    DrError::new("DR555", serde_json::json!({ "reason": reason }))
                );
                return finish(spec, out, Outcome::Error, usage, cost, last_text);
            };
            if spent >= max {
                return finish(spec, out, Outcome::Limit, usage, cost, last_text);
            }
        }
        let calls: Vec<ToolCall> = content
            .iter()
            .filter_map(|block| match block {
                Block::ToolUse { id, name, input } => Some(ToolCall {
                    id: id.clone(),
                    name: name.clone(),
                    input: input.clone(),
                }),
                _ => None,
            })
            .collect();
        transcript.push(Message {
            speaker: Speaker::Assistant,
            content,
        });
        match stop {
            StopReason::EndTurn => {}
            StopReason::Limit => return finish(spec, out, Outcome::Limit, usage, cost, last_text),
            // A declined turn may stop inside a tool use, so nothing it asks
            // for runs, and its text is not an answer.
            StopReason::Refused { category } => {
                let declined = DrError::new(
                    "DR557",
                    serde_json::json!({ "client": spec.client, "category": category }),
                );
                eprintln!("{declined}\nsee docs/errors.md");
                return finish(spec, out, Outcome::Error, usage, cost, None);
            }
        }
        if calls.is_empty() {
            return finish(spec, out, Outcome::Success, usage, cost, last_text);
        }
        let mut results = Vec::with_capacity(calls.len());
        for call in &calls {
            write_event(
                out,
                &AgentEvent::ToolCall {
                    call: call.id.clone(),
                    name: call.name.clone(),
                },
            )?;
            let output = if defs.iter().any(|tool| tool.name == call.name) {
                tools.execute(call).await
            } else {
                ToolOutput::error(format!("{} is not a tool of this session", call.name))
            };
            write_event(
                out,
                &AgentEvent::ToolResult {
                    call: call.id.clone(),
                    status: if output.is_error {
                        ToolStatus::Error
                    } else {
                        ToolStatus::Ok
                    },
                },
            )?;
            results.push(Block::ToolResult {
                id: call.id.clone(),
                output: output.output,
                is_error: output.is_error,
            });
        }
        transcript.push(Message {
            speaker: Speaker::User,
            content: results,
        });
    }
    finish(spec, out, Outcome::Limit, usage, cost, last_text)
}

fn finish(
    spec: &AgentSession,
    out: &mut dyn Write,
    outcome: Outcome,
    usage: Option<Tokens>,
    cost_usd: Option<f64>,
    text: Option<String>,
) -> std::io::Result<SessionEnd> {
    write_event(
        out,
        &AgentEvent::Result {
            outcome,
            session_id: Some(spec.session_id.clone()),
            cost_usd,
            usage,
            text,
            structured: None,
        },
    )?;
    Ok(match outcome {
        Outcome::Success => SessionEnd::Success,
        Outcome::Error => SessionEnd::Error,
        Outcome::Limit => SessionEnd::Limit,
    })
}

/// The reply's text blocks joined, or `None` without any.
fn texts(content: &[Block]) -> Option<String> {
    let parts: Vec<&str> = content
        .iter()
        .filter_map(|block| match block {
            Block::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

/// Characters as JavaScript counts them (UTF-16 units), so `chars` reads the
/// same as the CLI provider's `text.length`.
fn chars(text: &str) -> u64 {
    text.encode_utf16().count() as u64
}
