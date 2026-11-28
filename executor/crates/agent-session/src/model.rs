//! The model client seam: one call per turn, the whole transcript in, the
//! assistant's reply out. The session loop turns replies into `AgentEvent`s,
//! so every client reports the same events. A client is a provider of the
//! control plane's agent-runtime registry by id; this build registers none
//! (`client_for`), the first comes with the Messages-API provider (P4-T21).

use async_trait::async_trait;
use devrounds_core::{AgentSession, DrError};
use serde_json::Value;

use crate::{event::Tokens, tools::ToolDef};

#[derive(Debug, Clone, PartialEq)]
pub enum Block {
    Text {
        text: String,
    },
    /// The model asks for a tool; `id` pairs it with its result.
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        id: String,
        output: String,
        is_error: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Speaker {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub speaker: Speaker,
    pub content: Vec<Block>,
}

/// One turn's input. The transcript lives in the session process only: it
/// never reaches a tool executor, so never a container (P6 design §G 26).
pub struct ModelRequest<'a> {
    pub model: Option<&'a str>,
    pub system: Option<&'a str>,
    pub messages: &'a [Message],
    pub tools: &'a [ToolDef],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    /// The answer is complete; with tool uses, the model waits for them.
    EndTurn,
    /// The model stopped at its own limit (output tokens, budget).
    Limit,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    /// The provider's message id, which keys its usage once.
    pub id: Option<String>,
    pub content: Vec<Block>,
    pub stop: StopReason,
    pub usage: Option<Tokens>,
    /// What this call cost, when the client knows its price.
    pub cost_usd: Option<f64>,
}

#[async_trait]
pub trait ModelClient: Send {
    /// One model call. Retrying a rate limit or a dropped connection is the
    /// client's own business; an error ends the session with outcome error.
    async fn complete(&mut self, request: ModelRequest<'_>) -> Result<Reply, DrError>;
}

/// The model client `spec.client` names, built with the credential it read
/// from `credential` (the value of `spec.credential_env`, if set). DR555
/// when this build has no such client.
pub fn client_for(
    spec: &AgentSession,
    credential: Option<String>,
) -> Result<Box<dyn ModelClient>, DrError> {
    // Each client is matched here by id once it exists; none does yet.
    let _ = credential;
    Err(DrError::new(
        "DR555",
        serde_json::json!({ "reason": format!("this executor has no model client {}", spec.client) }),
    ))
}
