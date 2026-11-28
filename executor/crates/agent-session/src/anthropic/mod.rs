//! The `anthropic-api` model client: one streamed call to the Anthropic
//! Messages API per turn, over HTTPS from the session process. The API key
//! is the run's model credential (a vault secret delivered through
//! `secret_env`, read and removed from the env before any tool runs), sent
//! only as the `x-api-key` header and never written anywhere.
//!
//! Retries: a rate limit, an overload, a server error or a dropped stream is
//! sent again, up to [`ATTEMPTS`] times, after the server's `retry-after` or
//! a doubling delay. Every other error ends the session (DR556).

mod price;
mod wire;

use std::{io::BufReader, time::Duration};

use async_trait::async_trait;
use devrounds_core::DrError;
use serde_json::{Value, json};
use ureq::tls::{RootCerts, TlsConfig};
use zeroize::Zeroizing;

use crate::model::{ModelClient, ModelRequest, Reply};

/// The agent-runtime provider id this client answers to.
pub const CLIENT_ID: &str = "anthropic-api";
pub const API_URL: &str = "https://api.anthropic.com";
const API_VERSION: &str = "2026-10-21";

const ATTEMPTS: u32 = 4;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);
// A healthy stream sends pings between events; this long without a byte
// means the connection is gone. The headers wait longer: with fallback,
// they follow a declined attempt.
const READ_IDLE: Duration = Duration::from_secs(300);
const HEADERS_WAIT: Duration = Duration::from_secs(600);
const CONNECT: Duration = Duration::from_secs(30);

pub struct MessagesClient {
    agent: ureq::Agent,
    url: String,
    key: Zeroizing<String>,
    first_delay: Duration,
}

impl MessagesClient {
    /// A client of the Messages API at `base_url`, authenticated with `key`;
    /// DR555 without a key, since the call would only fail at the first turn.
    pub fn new(base_url: &str, key: Option<String>) -> Result<Self, DrError> {
        let Some(key) = key.filter(|key| !key.trim().is_empty()) else {
            return Err(DrError::new(
                "DR555",
                json!({ "reason": format!(
                    "model client {CLIENT_ID} needs its API key in the run's credential variable, and the run has none (grant the provider's vault secret)"
                ) }),
            ));
        };
        let agent = ureq::Agent::config_builder()
            .tls_config(
                TlsConfig::builder()
                    .root_certs(RootCerts::PlatformVerifier)
                    .build(),
            )
            .http_status_as_error(false)
            .timeout_connect(Some(CONNECT))
            .timeout_recv_response(Some(HEADERS_WAIT))
            .timeout_per_read(Some(READ_IDLE))
            .build()
            .into();
        Ok(Self {
            agent,
            url: format!("{}/v1/messages", base_url.trim_end_matches('/')),
            key: Zeroizing::new(key),
            first_delay: Duration::from_secs(1),
        })
    }

    /// The delay before the first retry, doubling after each; tests set it
    /// to zero.
    pub fn with_first_retry_delay(mut self, delay: Duration) -> Self {
        self.first_delay = delay;
        self
    }
}

#[async_trait]
impl ModelClient for MessagesClient {
    async fn complete(&mut self, request: ModelRequest<'_>) -> Result<Reply, DrError> {
        let model = wire::model_of(&request).to_owned();
        let body = wire::request_body(&request).to_string();
        let call = Call {
            agent: self.agent.clone(),
            url: self.url.clone(),
            key: self.key.clone(),
            fallback: wire::takes_fallback(&model),
            first_delay: self.first_delay,
            model,
            body,
        };
        tokio::task::spawn_blocking(move || call.run())
            .await
            .map_err(|error| failed(None, format!("the model call task failed: {error}")))?
    }
}

/// One turn's call, owned so it runs on a blocking thread: ureq is
/// synchronous, and a stream can last minutes.
struct Call {
    agent: ureq::Agent,
    url: String,
    key: Zeroizing<String>,
    fallback: bool,
    first_delay: Duration,
    model: String,
    body: String,
}

/// One attempt's end: a reply, or why not and whether to try again (after
/// the server's delay, when it named one).
enum Attempt {
    Done(Reply),
    Retry {
        reason: String,
        after: Option<Duration>,
    },
    Failed(DrError),
}

impl Call {
    fn run(&self) -> Result<Reply, DrError> {
        let mut delay = self.first_delay;
        let mut last = String::new();
        for attempt in 1..=ATTEMPTS {
            match self.attempt() {
                Attempt::Done(reply) => return Ok(reply),
                Attempt::Failed(error) => return Err(error),
                Attempt::Retry { reason, after } => {
                    last = reason;
                    if attempt < ATTEMPTS {
                        std::thread::sleep(after.unwrap_or(delay).min(MAX_RETRY_AFTER));
                        delay *= 2;
                    }
                }
            }
        }
        Err(failed(None, format!("{last} (after {ATTEMPTS} attempts)")))
    }

    fn attempt(&self) -> Attempt {
        let mut post = self
            .agent
            .post(&self.url)
            .header("x-api-key", self.key.as_str())
            .header("anthropic-version", API_VERSION)
            .header("content-type", "application/json")
            .header("accept", "text/event-stream");
        if self.fallback {
            post = post.header("anthropic-beta", wire::FALLBACK_BETA);
        }
        let response = match post.send(self.body.as_str()) {
            Ok(response) => response,
            // ureq's error names the URL and the cause, never a header.
            Err(error) => {
                return Attempt::Retry {
                    reason: format!("{} did not answer: {error}", self.url),
                    after: None,
                };
            }
        };
        let status = response.status().as_u16();
        let header = |name: &str| {
            response
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
        };
        let request_id = header("request-id");
        if !(200..300).contains(&status) {
            let should_retry = header("x-should-retry");
            let after = header("retry-after")
                .and_then(|value| value.trim().parse::<u64>().ok())
                .map(Duration::from_secs);
            let mut body = response.into_body();
            let text = body.read_to_string().unwrap_or_default();
            let reason = format!("HTTP {status}: {}", api_error(&text));
            let retryable = match should_retry.as_deref() {
                Some("true") => true,
                Some("false") => false,
                _ => matches!(status, 408 | 409 | 429 | 500..=599),
            };
            return if retryable {
                Attempt::Retry { reason, after }
            } else {
                Attempt::Failed(failed(request_id, reason))
            };
        }
        let mut accumulator = wire::Accumulator::default();
        let reader = BufReader::new(response.into_body().into_reader());
        let read = wire::read_events(reader, &mut accumulator)
            .and_then(|()| accumulator.finish(&self.model));
        match read {
            Ok(reply) => Attempt::Done(reply),
            Err(error) if error.retryable => Attempt::Retry {
                reason: error.reason,
                after: None,
            },
            Err(error) => Attempt::Failed(failed(request_id, error.reason)),
        }
    }
}

/// The API's own `error.type: error.message`, or the body's start when it
/// is not the API's error shape.
fn api_error(text: &str) -> String {
    let error = serde_json::from_str::<Value>(text).ok();
    let error = error.as_ref().and_then(|value| value.get("error"));
    match error {
        Some(error) => format!(
            "{}: {}",
            error.get("type").and_then(Value::as_str).unwrap_or("error"),
            error.get("message").and_then(Value::as_str).unwrap_or("")
        ),
        None => text.chars().take(300).collect(),
    }
}

fn failed(request_id: Option<String>, reason: String) -> DrError {
    DrError::new(
        "DR556",
        json!({ "client": CLIENT_ID, "reason": reason, "request_id": request_id }),
    )
}
