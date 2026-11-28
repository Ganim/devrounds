//! The vendor-neutral `AgentEvent` of the control plane's agent-runtime engine
//! (`control-plane/src/engines/agent-runtime/contract.ts`), as a session
//! writes it to its stdout: one `{"agent_event": {...}}` object per line, the
//! fields spelled as the contract spells them. The engine reads these lines
//! itself (`parseSessionLine`), so a session-mode provider parses nothing.

use std::io::Write;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl Tokens {
    pub fn add(&mut self, other: &Tokens) {
        self.tokens_in += other.tokens_in;
        self.tokens_out += other.tokens_out;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Assistant,
    User,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Ok,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Success,
    Error,
    /// The session stopped at its turn limit, or the model at its own.
    Limit,
}

/// What happened, never what was said: no message text, no tool input or
/// output. Only `result` carries the final answer, which the engine keeps
/// for result kinds text and json.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AgentEvent {
    Message {
        role: Role,
        chars: u64,
    },
    ToolCall {
        call: String,
        name: String,
    },
    ToolResult {
        call: String,
        status: ToolStatus,
    },
    Usage {
        message: Option<String>,
        #[serde(flatten)]
        tokens: Tokens,
    },
    Result {
        outcome: Outcome,
        session_id: Option<String>,
        cost_usd: Option<f64>,
        usage: Option<Tokens>,
        text: Option<String>,
        structured: Option<serde_json::Value>,
    },
}

#[derive(Serialize)]
struct Line<'a> {
    agent_event: &'a AgentEvent,
}

/// Writes `event` as one line and flushes it, so the run's output file holds
/// every event as soon as it happened (the stall watch reads its growth).
pub fn write_event(out: &mut dyn Write, event: &AgentEvent) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(&Line { agent_event: event })?;
    line.push(b'\n');
    out.write_all(&line)?;
    out.flush()
}
