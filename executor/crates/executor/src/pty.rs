//! Feature `pty`: relays the terminals of this machine's runs to the control
//! plane. A `PtyOpen` connects to the run's terminal host
//! (`devrounds_pty::host_main`) on its private pipe and sends what it prints
//! as `PtyOutput`, redacted with the run's redactor; `PtyInput` and
//! `PtyResize` go back to the host. A relay is only a pipe client: the
//! terminal lives in the host, so dropping relays (at every `HelloAck`, as the
//! control plane opens again the terminals it still shows) loses nothing.
//!
//! Redaction works on a stream: output is held back by one byte less than the
//! longest secret form, so no form is cut between two chunks, and what is held
//! goes out after [`IDLE_FLUSH`] without more output, so a prompt shows. A
//! secret printed in two writes further apart than that is not caught.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use devrounds_protocol::{ClientMessage, PtyClosed, PtyOutput, ServerMessage};
use devrounds_pty::wire::{Frame, read_frame, write_frame};
use tokio::{sync::mpsc, task::JoinHandle};

use crate::{redact::Redactor, runs::RunLoop};

/// How long held-back output waits for more before it goes out.
pub const IDLE_FLUSH: Duration = Duration::from_millis(30);
/// Input and resizes queued for one host.
const INPUT_QUEUE: usize = 64;

/// The relays of this executor. Clones share them.
#[derive(Clone)]
pub struct PtyRelay {
    inner: Arc<Inner>,
}

struct Inner {
    runs: RunLoop,
    runs_dir: PathBuf,
    live: mpsc::Sender<ClientMessage>,
    relays: Mutex<HashMap<String, Relay>>,
    generation: AtomicU64,
}

struct Relay {
    generation: u64,
    input: mpsc::Sender<Frame>,
    task: JoinHandle<()>,
}

impl PtyRelay {
    /// Relays the terminals of `runs`, whose run directories are in
    /// `runs_dir`, to the session's live frames.
    pub fn new(runs: RunLoop, runs_dir: PathBuf, live: mpsc::Sender<ClientMessage>) -> Self {
        Self {
            inner: Arc::new(Inner {
                runs,
                runs_dir,
                live,
                relays: Mutex::new(HashMap::new()),
                generation: AtomicU64::new(0),
            }),
        }
    }

    /// Acts on one control plane message; returns at once. Must be called
    /// inside a tokio runtime.
    pub fn handle(&self, message: &ServerMessage) {
        match message {
            ServerMessage::HelloAck(_) => {
                for (_, relay) in self.relays().drain() {
                    relay.task.abort();
                }
            }
            ServerMessage::PtyOpen(open) => self.open(&open.run, open.cols, open.rows),
            ServerMessage::PtyInput(input) => match STANDARD.decode(&input.data) {
                Ok(bytes) => self.send(&input.run, Frame::Input(bytes)),
                Err(error) => {
                    tracing::warn!(run = %input.run, %error, "terminal input not base64; dropped")
                }
            },
            ServerMessage::PtyResize(resize) => self.send(
                &resize.run,
                Frame::Resize {
                    cols: resize.cols,
                    rows: resize.rows,
                },
            ),
            ServerMessage::PtyClose(close) => {
                if let Some(relay) = self.relays().remove(&close.run) {
                    relay.task.abort();
                }
            }
            _ => {}
        }
    }

    fn open(&self, run: &str, cols: u16, rows: u16) {
        if let Some(relay) = self.relays().remove(run) {
            relay.task.abort();
        }
        let Some(redactor) = self.inner.runs.redactor(run) else {
            closed(&self.inner.live, run, Some("DR355"));
            return;
        };
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst);
        let (input, queue) = mpsc::channel(INPUT_QUEUE);
        // The first frame the host gets sizes its console for this viewer.
        let _ = input.try_send(Frame::Resize { cols, rows });
        let pipe = devrounds_pty::pipe_name(&self.inner.runs_dir.join(run));
        let inner = Arc::clone(&self.inner);
        let owned = run.to_owned();
        let task = tokio::spawn(async move {
            let error = relay(&inner.live, &owned, &pipe, &redactor, queue).await;
            let mut relays = inner.relays.lock().unwrap_or_else(PoisonError::into_inner);
            if relays
                .get(&owned)
                .is_some_and(|relay| relay.generation == generation)
            {
                relays.remove(&owned);
            }
            drop(relays);
            closed(&inner.live, &owned, error);
        });
        self.relays().insert(
            run.to_owned(),
            Relay {
                generation,
                input,
                task,
            },
        );
    }

    fn send(&self, run: &str, frame: Frame) {
        let relays = self.relays();
        match relays.get(run) {
            Some(relay) => {
                if relay.input.try_send(frame).is_err() {
                    tracing::warn!(%run, "terminal input queue full; input dropped");
                }
            }
            None => {
                drop(relays);
                closed(&self.inner.live, run, Some("DR355"));
            }
        }
    }

    fn relays(&self) -> std::sync::MutexGuard<'_, HashMap<String, Relay>> {
        self.inner
            .relays
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

fn closed(live: &mpsc::Sender<ClientMessage>, run: &str, error: Option<&str>) {
    let _ = live.try_send(ClientMessage::PtyClosed(PtyClosed {
        run: run.to_owned(),
        error: error.map(str::to_owned),
    }));
}

/// One relay, until the host's pipe ends or the session drops it; the error
/// code it ends with, if any.
async fn relay(
    live: &mpsc::Sender<ClientMessage>,
    run: &str,
    pipe: &str,
    redactor: &Arc<Redactor>,
    mut input: mpsc::Receiver<Frame>,
) -> Option<&'static str> {
    let Ok(client) = devrounds_pty::connect(pipe).await else {
        return Some("DR355");
    };
    let (mut read, mut write) = tokio::io::split(client);
    let mut stream = StreamRedactor::new(Arc::clone(redactor));
    let mut offset = 0_u64;
    let mut snapshot = true;
    let flush = tokio::time::sleep(IDLE_FLUSH);
    tokio::pin!(flush);
    loop {
        tokio::select! {
            frame = read_frame(&mut read) => {
                let bytes = match frame {
                    Ok(Some(Frame::Output { offset: start, bytes })) => {
                        if snapshot {
                            offset = start;
                        }
                        stream.push(&bytes)
                    }
                    Ok(Some(_)) => continue,
                    Ok(None) | Err(_) => {
                        let rest = stream.flush();
                        send(live, run, &mut offset, &mut snapshot, rest).await;
                        return None;
                    }
                };
                // The snapshot goes out even when empty, so a viewer resets.
                if !bytes.is_empty() || snapshot {
                    send(live, run, &mut offset, &mut snapshot, bytes).await;
                }
                flush.as_mut().reset(tokio::time::Instant::now() + IDLE_FLUSH);
            }
            () = &mut flush, if stream.holds() => {
                let rest = stream.flush();
                send(live, run, &mut offset, &mut snapshot, rest).await;
            }
            frame = input.recv() => match frame {
                Some(frame) => {
                    if write_frame(&mut write, &frame).await.is_err() {
                        return Some("DR559");
                    }
                }
                None => return None,
            },
        }
    }
}

async fn send(
    live: &mpsc::Sender<ClientMessage>,
    run: &str,
    offset: &mut u64,
    snapshot: &mut bool,
    bytes: Vec<u8>,
) {
    let len = bytes.len() as u64;
    let message = ClientMessage::PtyOutput(PtyOutput {
        run: run.to_owned(),
        offset: *offset,
        data: STANDARD.encode(bytes),
        snapshot: std::mem::take(snapshot),
    });
    *offset += len;
    let _ = live.send(message).await;
}

/// Redacts terminal output as a stream (see the module docs).
struct StreamRedactor {
    redactor: Arc<Redactor>,
    held: Vec<u8>,
}

impl StreamRedactor {
    fn new(redactor: Arc<Redactor>) -> Self {
        Self {
            redactor,
            held: Vec::new(),
        }
    }

    fn holds(&self) -> bool {
        !self.held.is_empty()
    }

    /// What can go out after `bytes`: everything but the held-back end.
    fn push(&mut self, bytes: &[u8]) -> Vec<u8> {
        if self.redactor.is_empty() {
            return bytes.to_vec();
        }
        self.held.extend_from_slice(bytes);
        // A character split across reads waits whole for the next one: decoded
        // now, its first bytes would come out as U+FFFD.
        let tail = self.held.split_off(incomplete_tail(&self.held));
        let mut redacted = self
            .redactor
            .redact(&String::from_utf8_lossy(&self.held))
            .into_bytes();
        let complete = redacted.len();
        // A form not complete yet is shorter than the longest one, so it lies
        // within the last `longest - 1` bytes; cut on a character boundary.
        let mut cut = complete.saturating_sub(self.redactor.longest().saturating_sub(1));
        while cut > 0 && redacted.get(cut).is_some_and(|byte| byte & 0xc0 == 0x80) {
            cut -= 1;
        }
        self.held = redacted.split_off(cut);
        self.held.extend_from_slice(&tail);
        redacted
    }

    /// Everything held, redacted.
    fn flush(&mut self) -> Vec<u8> {
        let held = std::mem::take(&mut self.held);
        if held.is_empty() {
            return held;
        }
        self.redactor
            .redact(&String::from_utf8_lossy(&held))
            .into_bytes()
    }
}

/// Where the UTF-8 character `bytes` ends in the middle of starts, or
/// `bytes.len()` when it ends on a boundary.
fn incomplete_tail(bytes: &[u8]) -> usize {
    for back in 1..=bytes.len().min(3) {
        let start = bytes.len() - back;
        let byte = bytes[start];
        if byte & 0xc0 == 0x80 {
            continue;
        }
        let needs = match byte {
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => 1,
        };
        return if needs > back { start } else { bytes.len() };
    }
    bytes.len()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use devrounds_protocol::{SecretEnv, SecretValue};

    use super::StreamRedactor;
    use crate::redact::Redactor;

    /// A secret split across any two chunks is still replaced.
    #[test]
    fn a_secret_split_across_chunks_is_redacted() {
        let redactor = Arc::new(Redactor::new(&[SecretEnv {
            name: "GH_TOKEN".to_owned(),
            secret: "gh-token".to_owned(),
            value: SecretValue::new("ghp_AbCdEf0123456789".to_owned()),
        }]));
        let text = "token=ghp_AbCdEf0123456789 é done\r\n";
        for split in 0..=text.len() {
            let mut stream = StreamRedactor::new(Arc::clone(&redactor));
            let mut out = stream.push(&text.as_bytes()[..split]);
            out.extend(stream.push(&text.as_bytes()[split..]));
            out.extend(stream.flush());
            assert_eq!(
                String::from_utf8(out).expect("utf-8"),
                "token=[secret:gh-token] é done\r\n",
                "split at {split}"
            );
        }
    }
}
