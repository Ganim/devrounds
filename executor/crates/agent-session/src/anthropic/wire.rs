//! The Messages API wire format: the request body of one turn, and the
//! server-sent events of its streamed reply folded into a [`Reply`]. Shapes
//! from https://platform.claude.com/docs/en/build-with-claude/streaming,
//! .../refusals-and-fallback and .../structured-outputs (read 2026-11-28).

use serde_json::{Map, Value, json};

use super::price;
use crate::model::{Block, Message, ModelRequest, Reply, Speaker, StopReason};

pub(crate) const DEFAULT_MODEL: &str = "claude-opus-5-5";
// Streaming has no request timeout to stay under, so the model gets room;
// the session's max_turns and budget bound the run, not this.
const MAX_TOKENS: u32 = 64_000;

/// Models that take server-side fallback (`fallbacks: "default"`): on a
/// declined request the API reruns it on the model it recommends for the
/// refusal's category, inside the same call. Another model would 400 on the
/// field.
const FALLBACK_MODELS: &[&str] = &[
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-fable-5",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5-5",
];
pub(crate) const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";

pub(crate) fn model_of<'a>(request: &ModelRequest<'a>) -> &'a str {
    request.model.unwrap_or(DEFAULT_MODEL)
}

pub(crate) fn takes_fallback(model: &str) -> bool {
    FALLBACK_MODELS.contains(&model)
}

/// One turn's body. Thinking is adaptive (the model decides how much; a
/// fixed budget is refused by current models). The top-level cache_control
/// caches the transcript up to its last block, so each turn of a tool loop
/// rereads the earlier ones at the cache price.
pub(crate) fn request_body(request: &ModelRequest<'_>) -> Value {
    let model = model_of(request);
    let mut body = Map::new();
    body.insert("model".into(), json!(model));
    body.insert("max_tokens".into(), json!(MAX_TOKENS));
    body.insert("stream".into(), json!(true));
    body.insert("thinking".into(), json!({ "type": "adaptive" }));
    body.insert("cache_control".into(), json!({ "type": "ephemeral" }));
    if let Some(system) = request.system {
        body.insert("system".into(), json!(system));
    }
    let messages = request.messages.iter().map(message).collect();
    body.insert("messages".into(), Value::Array(messages));
    // Tool inputs stay buffered (no eager_input_streaming): the API then
    // checks each one is complete JSON before it streams it, and nobody
    // watches a session's tokens arrive.
    if !request.tools.is_empty() {
        let tools = request.tools.iter().map(|tool| {
            json!({ "name": tool.name, "description": tool.description, "input_schema": tool.input_schema })
        });
        body.insert("tools".into(), Value::Array(tools.collect()));
    }
    if let Some(schema) = request.result_schema {
        body.insert(
            "output_config".into(),
            json!({ "format": { "type": "json_schema", "schema": schema } }),
        );
    }
    if takes_fallback(model) {
        body.insert("fallbacks".into(), json!("default"));
    }
    Value::Object(body)
}

fn message(message: &Message) -> Value {
    let role = match message.speaker {
        Speaker::User => "user",
        Speaker::Assistant => "assistant",
    };
    let content: Vec<Value> = message
        .content
        .iter()
        .map(|block| match block {
            Block::Text { text } => json!({ "type": "text", "text": text }),
            Block::ToolUse { id, name, input } => {
                json!({ "type": "tool_use", "id": id, "name": name, "input": input })
            }
            Block::ToolResult {
                id,
                output,
                is_error,
            } => json!({
                "type": "tool_result", "tool_use_id": id, "content": output, "is_error": is_error,
            }),
            Block::Opaque { value } => value.clone(),
        })
        .collect();
    json!({ "role": role, "content": content })
}

/// Why a streamed reply could not be read, and whether sending the same
/// request again may succeed.
#[derive(Debug)]
pub(crate) struct StreamError {
    pub(crate) reason: String,
    pub(crate) retryable: bool,
}

impl StreamError {
    fn fatal(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
            retryable: false,
        }
    }
}

/// Folds the events of one streamed reply, in order, into the message they
/// describe. Unknown event and delta types are skipped, as the API may add
/// them.
#[derive(Default)]
pub(crate) struct Accumulator {
    message: Option<Map<String, Value>>,
    usage: Map<String, Value>,
    blocks: Vec<Value>,
    // Partial JSON of the tool_use input at each open block index.
    inputs: Vec<Option<String>>,
    stop_reason: Option<String>,
    stop_details: Option<Value>,
    done: bool,
}

impl Accumulator {
    /// One event's JSON (`data:` of an SSE event).
    pub(crate) fn event(&mut self, data: &Value) -> Result<(), StreamError> {
        match data.get("type").and_then(Value::as_str) {
            Some("message_start") => {
                let message = data.get("message").and_then(Value::as_object);
                let mut message = message.cloned().unwrap_or_default();
                if let Some(Value::Object(usage)) = message.remove("usage") {
                    self.usage = usage;
                }
                self.message = Some(message);
            }
            Some("content_block_start") => {
                let index = index(data)?;
                let block = data.get("content_block").cloned().unwrap_or(Value::Null);
                if self.blocks.len() <= index {
                    self.blocks.resize(index + 1, Value::Null);
                    self.inputs.resize(index + 1, None);
                }
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    self.inputs[index] = Some(String::new());
                }
                self.blocks[index] = block;
            }
            Some("content_block_delta") => {
                let index = index(data)?;
                let Some(block) = self.blocks.get_mut(index).and_then(Value::as_object_mut) else {
                    return Err(StreamError::fatal(format!(
                        "a delta for block {index}, which never started"
                    )));
                };
                let delta = data.get("delta").unwrap_or(&Value::Null);
                let (field, text) = match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => ("text", delta.get("text")),
                    Some("thinking_delta") => ("thinking", delta.get("thinking")),
                    Some("signature_delta") => ("signature", delta.get("signature")),
                    Some("input_json_delta") => {
                        let part = delta
                            .get("partial_json")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if let Some(input) = self.inputs.get_mut(index).and_then(Option::as_mut) {
                            input.push_str(part);
                        }
                        return Ok(());
                    }
                    _ => return Ok(()),
                };
                let text = text.and_then(Value::as_str).unwrap_or("");
                let slot = block.entry(field).or_insert_with(|| json!(""));
                let joined = format!("{}{text}", slot.as_str().unwrap_or(""));
                *slot = Value::String(joined);
            }
            Some("content_block_stop") => {
                let index = index(data)?;
                if let Some(partial) = self.inputs.get_mut(index).and_then(Option::take) {
                    // A buffered tool input is valid JSON once complete; a
                    // cut one (max_tokens) stays unparsed, and the session
                    // ends at the limit before any tool runs.
                    let input = if partial.is_empty() {
                        json!({})
                    } else {
                        serde_json::from_str(&partial).unwrap_or(Value::Null)
                    };
                    if let Some(block) = self.blocks.get_mut(index).and_then(Value::as_object_mut) {
                        block.insert("input".into(), input);
                    }
                }
            }
            Some("message_delta") => {
                let delta = data.get("delta").unwrap_or(&Value::Null);
                if let Some(reason) = delta.get("stop_reason").and_then(Value::as_str) {
                    self.stop_reason = Some(reason.to_owned());
                }
                let details = delta
                    .get("stop_details")
                    .or_else(|| data.get("stop_details"));
                if let Some(details) = details.filter(|d| !d.is_null()) {
                    self.stop_details = Some(details.clone());
                }
                // message_delta counts are cumulative: each replaces the last.
                if let Some(Value::Object(usage)) = data.get("usage") {
                    for (key, value) in usage {
                        self.usage.insert(key.clone(), value.clone());
                    }
                }
            }
            Some("message_stop") => self.done = true,
            Some("error") => {
                let error = data.get("error").unwrap_or(&Value::Null);
                let kind = error
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let text = error.get("message").and_then(Value::as_str).unwrap_or("");
                return Err(StreamError {
                    reason: format!("the stream ended with {kind}: {text}"),
                    retryable: matches!(
                        kind,
                        "overloaded_error" | "api_error" | "rate_limit_error"
                    ),
                });
            }
            _ => {}
        }
        Ok(())
    }

    /// The reply, once `message_stop` came.
    pub(crate) fn finish(self, requested: &str) -> Result<Reply, StreamError> {
        if !self.done {
            return Err(StreamError {
                reason: "the stream ended before message_stop".into(),
                retryable: true,
            });
        }
        let message = self.message.unwrap_or_default();
        let model = message
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or(requested);
        let stop = match self.stop_reason.as_deref() {
            Some("end_turn" | "tool_use" | "stop_sequence") => StopReason::EndTurn,
            Some("max_tokens" | "model_context_window_exceeded") => StopReason::Limit,
            Some("refusal") => StopReason::Refused {
                category: self
                    .stop_details
                    .as_ref()
                    .and_then(|details| details.get("category"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            },
            // pause_turn comes only with server tools, which a session never
            // declares; anything else is a reply this client cannot continue.
            other => {
                return Err(StreamError::fatal(format!(
                    "stop reason {} is not one a session handles",
                    other.unwrap_or("none")
                )));
            }
        };
        let usage = Value::Object(self.usage);
        let (tokens, cost) = price::reply_usage(model, &usage);
        Ok(Reply {
            id: message.get("id").and_then(Value::as_str).map(str::to_owned),
            content: blocks(self.blocks)?,
            stop,
            usage: Some(tokens),
            cost_usd: cost,
        })
    }
}

fn index(data: &Value) -> Result<usize, StreamError> {
    data.get("index")
        .and_then(Value::as_u64)
        .and_then(|index| usize::try_from(index).ok())
        .ok_or_else(|| StreamError::fatal("a content block event without an index"))
}

/// The reply's blocks as the transcript keeps them. After a mid-output
/// fallback, the declined model's reasoning and tool uses before the last
/// `fallback` block are dropped, as the API asks when the turn is sent back;
/// its text stays.
fn blocks(raw: Vec<Value>) -> Result<Vec<Block>, StreamError> {
    let kind = |block: &Value| block.get("type").and_then(Value::as_str).map(str::to_owned);
    let last_fallback = raw
        .iter()
        .rposition(|block| kind(block).as_deref() == Some("fallback"));
    let mut content = Vec::with_capacity(raw.len());
    for (position, block) in raw.into_iter().enumerate() {
        let before_fallback = last_fallback.is_some_and(|last| position < last);
        match kind(&block).as_deref() {
            Some("thinking" | "redacted_thinking" | "connector_text" | "tool_use")
                if before_fallback => {}
            // An empty text block is refused when sent back.
            Some("text") => match block.get("text").and_then(Value::as_str) {
                Some("") | None => {}
                Some(text) => content.push(Block::Text {
                    text: text.to_owned(),
                }),
            },
            Some("tool_use") => {
                let field = |name: &str| block.get(name).and_then(Value::as_str).map(str::to_owned);
                let (Some(id), Some(name)) = (field("id"), field("name")) else {
                    return Err(StreamError::fatal("a tool_use block without id or name"));
                };
                let input = block.get("input").cloned().unwrap_or(Value::Null);
                content.push(Block::ToolUse { id, name, input });
            }
            None => {}
            Some(_) => content.push(Block::Opaque { value: block }),
        }
    }
    Ok(content)
}

/// Feeds the server-sent events `body` holds to `accumulator`, one `data:`
/// payload per event. Stops at `message_stop`.
pub(crate) fn read_events(
    body: impl std::io::BufRead,
    accumulator: &mut Accumulator,
) -> Result<(), StreamError> {
    let mut data = String::new();
    for line in body.lines() {
        let line = line.map_err(|error| StreamError {
            reason: format!("the stream broke: {error}"),
            retryable: true,
        })?;
        if let Some(part) = line.strip_prefix("data:") {
            data.push_str(part.strip_prefix(' ').unwrap_or(part));
            continue;
        }
        if !line.is_empty() || data.is_empty() {
            continue;
        }
        let event: Value = serde_json::from_str(&data)
            .map_err(|error| StreamError::fatal(format!("an event is not JSON: {error}")))?;
        data.clear();
        accumulator.event(&event)?;
        if accumulator.done {
            return Ok(());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fold(events: &[Value]) -> Reply {
        let mut accumulator = Accumulator::default();
        for event in events {
            accumulator.event(event).expect("event");
        }
        accumulator.finish(DEFAULT_MODEL).expect("reply")
    }

    #[test]
    fn a_fallback_after_partial_output_drops_the_declined_reasoning_and_tool_use() {
        let reply = fold(&[
            json!({ "type": "message_start", "message": { "id": "msg_1", "model": "claude-opus-5-5" } }),
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "thinking", "thinking": "", "signature": "" } }),
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "signature_delta", "signature": "sig-a" } }),
            json!({ "type": "content_block_stop", "index": 0 }),
            json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "text", "text": "" } }),
            json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "text_delta", "text": "partial" } }),
            json!({ "type": "content_block_stop", "index": 1 }),
            json!({ "type": "content_block_start", "index": 2, "content_block": { "type": "tool_use", "id": "toolu_a", "name": "shell", "input": {} } }),
            json!({ "type": "content_block_stop", "index": 2 }),
            json!({ "type": "content_block_start", "index": 3, "content_block": { "type": "fallback", "from": { "model": "claude-opus-5-5" }, "to": { "model": "claude-opus-5" }, "trigger": { "type": "refusal", "category": "cyber" } } }),
            json!({ "type": "content_block_stop", "index": 3 }),
            json!({ "type": "content_block_start", "index": 4, "content_block": { "type": "thinking", "thinking": "", "signature": "" } }),
            json!({ "type": "content_block_delta", "index": 4, "delta": { "type": "signature_delta", "signature": "sig-b" } }),
            json!({ "type": "content_block_stop", "index": 4 }),
            json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 9 } }),
            json!({ "type": "message_stop" }),
        ]);
        let kinds: Vec<String> = reply
            .content
            .iter()
            .map(|block| match block {
                Block::Text { text } => format!("text {text}"),
                Block::Opaque { value } => format!("{} {}", value["type"], value["signature"]),
                other => format!("{other:?}"),
            })
            .collect();
        assert_eq!(
            kinds,
            [
                "text partial",
                "\"fallback\" null",
                "\"thinking\" \"sig-b\""
            ]
        );
        assert_eq!(reply.stop, StopReason::EndTurn);
    }
}
