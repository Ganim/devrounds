//! Executor hand-over on an upgrade: the running `run` hands its running
//! runs to a successor `run` of a new binary without stopping them.
//!
//! Each `run` serves a private named pipe for its home ([`pipe_name`]); one
//! JSON line per request and reply. The flow:
//!
//! 1. `devrounds-executor upgrade <binary>` copies the binary into `<home>/bin`
//!    under a new name (the running image is never overwritten) and sends
//!    [`Request::Upgrade`].
//! 2. The old `run` starts `<new exe> supervise --take-over`, which starts
//!    `run --supervised --take-over` and takes `supervise.lock` once the old
//!    supervisor lets it go.
//! 3. The new `run` sends [`Request::TakeOver`]. The old one stops taking
//!    Offers, drops the runs that have not spawned, hands each running run
//!    ([`RunLoop::hand_over`]: output read so far, handles duplicated into
//!    the new process, a hand-over record in the store), replies with the
//!    handles and each run's redaction forms (never written to the store)
//!    and, once the new `run` confirms it read them, exits with
//!    [`HANDOVER_EXIT`]; its supervisor exits on that code.
//! 4. The new `run` takes the home lock, adopts each run whose record and
//!    handles both arrived, finds the rest as orphans, and connects with
//!    `Hello.adopted`. Events the old process left in the outbox go out on
//!    the new session, so the control plane sees one session switch.
//!
//! The pipe's access list grants only the current user, and a take-over is
//! taken only from a process the old `run` started the supervisor of: the
//! client must be a child of that supervisor.

use std::{
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

use devrounds_core::DrError;
use devrounds_runner_windows::UnitHandles;
use devrounds_sys_windows::{
    handoff::{self, PipeListener, PipeStream},
    proc,
    spawn::{self, CreationFlags, Spawn, Stdio, Stream},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::{runtime::Handle, sync::watch};

use crate::{redact::Redactor, runs::RunLoop};

/// The exit code of a `run` that handed its runs over; its supervisor exits
/// on it instead of restarting `run`. Not one of the CLI's error codes.
pub const HANDOVER_EXIT: u32 = 4;
/// The argument of `supervise` and `run` that makes them the successor.
pub const TAKE_OVER_ARG: &str = "--take-over";
/// How long the old `run` waits for its run tasks to reach a point where they
/// can be handed.
const TASKS_WAIT: Duration = Duration::from_secs(60);
/// How long a client waits for a busy pipe.
const CONNECT_WAIT: Duration = Duration::from_secs(5);

/// One request on the pipe.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Status,
    /// From `upgrade`: start the successor from `exe`.
    Upgrade {
        exe: PathBuf,
    },
    /// From the successor `run`: hand every run to the sender.
    TakeOver,
}

/// One reply on the pipe.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "reply", rename_all = "snake_case")]
pub enum Reply {
    Status {
        pid: u32,
        version: String,
        connected: bool,
    },
    /// The successor supervisor runs as `pid`.
    Upgrading {
        pid: u32,
    },
    Handed {
        runs: Vec<HandedHandles>,
    },
    Refused {
        reason: String,
    },
}

/// The handles of one handed run, as values in the successor process, and
/// what its output is redacted with.
#[derive(Clone, Serialize, Deserialize)]
pub struct HandedHandles {
    pub run: String,
    pub job: u64,
    pub leader: u64,
    pub msys: bool,
    /// The run's redaction forms ([`Redactor::to_handover`]). The values of
    /// `Offer.secret_env` are gone once the run spawned, and a successor that
    /// lacked them would ship the secrets the run prints, so they cross here:
    /// in memory over the current-user pipe, to the verified successor only.
    /// The store's hand-over record never holds them.
    #[serde(default)]
    pub redaction: Vec<(String, String)>,
}

// The forms are as sensitive as the values: never printed.
impl std::fmt::Debug for HandedHandles {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HandedHandles")
            .field("run", &self.run)
            .field("job", &self.job)
            .field("leader", &self.leader)
            .field("msys", &self.msys)
            .field("redaction", &format_args!("{} forms", self.redaction.len()))
            .finish()
    }
}

impl HandedHandles {
    pub fn handles(&self) -> UnitHandles {
        UnitHandles {
            job: self.job,
            leader: self.leader,
            msys: self.msys,
        }
    }

    pub fn redactor(&self) -> Redactor {
        Redactor::from_handover(self.redaction.clone())
    }
}

/// The pipe of the `run` of `home`: one per home, so executors of other
/// homes on the machine (tests, a second pairing) never meet.
pub fn pipe_name(home: &Path) -> String {
    // FNV-1a over the lowercased path: Windows paths are case-insensitive.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in home.to_string_lossy().to_lowercase().bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!(r"\\.\pipe\devrounds-executor-{hash:016x}")
}

/// Sends `request` to the `run` of `home` and reads its reply. `NotFound`
/// when no `run` serves the pipe: none runs, or it predates hand-over.
pub fn request(home: &Path, request: &Request) -> std::io::Result<(Reply, PipeStream)> {
    let mut stream = handoff::connect(&pipe_name(home), CONNECT_WAIT)?;
    write_line(&mut stream, request)?;
    let reply = read_line(&mut stream)?;
    Ok((reply, stream))
}

fn write_line(stream: &mut PipeStream, value: &impl Serialize) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(value).map_err(std::io::Error::other)?;
    line.push(b'\n');
    stream.write_all(&line)?;
    stream.flush()
}

fn read_line<T: for<'de> Deserialize<'de>>(stream: &mut PipeStream) -> std::io::Result<T> {
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line)?;
    if line.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "the pipe closed without a reply",
        ));
    }
    serde_json::from_str(&line).map_err(std::io::Error::other)
}

/// The successor side of step 3: takes the runs of the `run` of `home` and
/// confirms, which lets that process exit. Blocking.
pub fn take_over(home: &Path) -> Result<Vec<HandedHandles>, DrError> {
    let refused = |reason: String| DrError::new("DR554", json!({ "reason": reason }));
    let (reply, mut stream) = request(home, &Request::TakeOver)
        .map_err(|error| refused(format!("the running executor did not answer: {error}")))?;
    match reply {
        Reply::Handed { runs } => {
            // The confirmation; the old process exits once it reads it or the pipe closes.
            let _ = stream.write_all(b"{}\n");
            Ok(runs)
        }
        Reply::Refused { reason } => Err(refused(reason)),
        other => Err(refused(format!("unexpected reply {other:?}"))),
    }
}

/// What the pipe server of a `run` answers from.
pub struct PipeServer {
    pub runs: RunLoop,
    pub connected: watch::Receiver<bool>,
    pub runtime: Handle,
    /// Set once an upgrade started: the pid of the successor supervisor.
    successor: Mutex<Option<u32>>,
    handing: AtomicBool,
}

impl PipeServer {
    pub fn new(runs: RunLoop, connected: watch::Receiver<bool>, runtime: Handle) -> Self {
        Self {
            runs,
            connected,
            runtime,
            successor: Mutex::new(None),
            handing: AtomicBool::new(false),
        }
    }

    /// Binds the pipe of `home` and answers on a thread of its own, one
    /// thread per client. Fails when another process serves it.
    pub fn serve(self: Arc<Self>, home: &Path) -> std::io::Result<()> {
        let mut listener = PipeListener::bind(&pipe_name(home))?;
        thread::Builder::new()
            .name("handover-pipe".to_owned())
            .spawn(move || {
                loop {
                    match listener.accept() {
                        Ok(stream) => {
                            let server = Arc::clone(&self);
                            let _ = thread::Builder::new()
                                .name("handover-client".to_owned())
                                .spawn(move || server.answer(stream));
                        }
                        Err(error) => {
                            tracing::warn!(%error, "hand-over pipe failed; upgrades are refused until restart");
                            return;
                        }
                    }
                }
            })?;
        Ok(())
    }

    fn answer(&self, mut stream: PipeStream) {
        let request = match read_line::<Request>(&mut stream) {
            Ok(request) => request,
            Err(error) => {
                tracing::debug!(%error, "hand-over pipe request unreadable");
                return;
            }
        };
        let reply = match request {
            Request::Status => Reply::Status {
                pid: std::process::id(),
                version: env!("CARGO_PKG_VERSION").to_owned(),
                connected: *self.connected.borrow(),
            },
            Request::Upgrade { exe } => self.upgrade(&exe),
            Request::TakeOver => {
                let peer = stream.peer_pid();
                match self.take_over(peer) {
                    Ok(reply) => {
                        let _ = write_line(&mut stream, &reply);
                        // Until the successor read the reply: exiting first could drop it.
                        let mut confirmation = String::new();
                        let _ = BufReader::new(&mut stream).read_line(&mut confirmation);
                        tracing::info!(successor = peer, "runs handed over; exiting");
                        std::process::exit(HANDOVER_EXIT as i32);
                    }
                    Err(reason) => Reply::Refused { reason },
                }
            }
        };
        let _ = write_line(&mut stream, &reply);
    }

    /// A restart asked by the control plane (`ServerMessage::Restart`): an
    /// upgrade to the image this process runs, so the running runs carry on
    /// in the successor instead of ending with this process. Blocking.
    pub fn restart(&self) -> Reply {
        match std::env::current_exe() {
            Ok(exe) => self.upgrade(&exe),
            Err(error) => Reply::Refused {
                reason: format!("the running image is unknown: {error}"),
            },
        }
    }

    /// Step 2: starts the successor supervisor from `exe`.
    fn upgrade(&self, exe: &Path) -> Reply {
        let mut successor = self
            .successor
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(pid) = *successor {
            return Reply::Refused {
                reason: format!("an upgrade is already under way (successor pid {pid})"),
            };
        }
        if !*self.connected.borrow() {
            return Reply::Refused {
                reason: "the running executor is not connected to the control plane".to_owned(),
            };
        }
        match start_successor(exe) {
            Ok(pid) => {
                tracing::info!(pid, exe = %exe.display(), "successor supervisor started");
                *successor = Some(pid);
                Reply::Upgrading { pid }
            }
            Err(error) => Reply::Refused {
                reason: format!("{} did not start: {error}", exe.display()),
            },
        }
    }

    /// Step 3, old side: only a child of the successor supervisor this
    /// process started may take the runs, and only once.
    fn take_over(&self, peer: u32) -> Result<Reply, String> {
        let Some(successor) = *self
            .successor
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
        else {
            return Err("no upgrade was asked of this executor".to_owned());
        };
        let parent = proc::parent_pid(peer)
            .map_err(|error| format!("process {peer} not checked: {error}"))?;
        if parent != Some(successor) {
            return Err(format!(
                "process {peer} is not the run of the successor supervisor {successor}"
            ));
        }
        if self.handing.swap(true, Ordering::SeqCst) {
            return Err("the runs were handed over already".to_owned());
        }
        let handed = self
            .runtime
            .block_on(self.runs.hand_over(peer, TASKS_WAIT))
            .map_err(|error| error.to_string())?;
        Ok(Reply::Handed {
            runs: handed
                .into_iter()
                .map(|handed| HandedHandles {
                    run: handed.run.run_id,
                    job: handed.handles.job,
                    leader: handed.handles.leader,
                    msys: handed.handles.msys,
                    redaction: handed.redactor.to_handover(),
                })
                .collect(),
        })
    }
}

/// Starts `<exe> supervise --take-over` hidden, as `supervise` starts `run`,
/// out of this process's job where that job allows it.
fn start_successor(exe: &Path) -> std::io::Result<u32> {
    let program = exe.to_str().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "the executor path is not Unicode",
        )
    })?;
    let line = format!("{} supervise {TAKE_OVER_ARG}", spawn::quote_arg(program));
    let start = |breakaway_from_job: bool| {
        spawn::spawn(&Spawn {
            program: exe,
            command_line: std::ffi::OsStr::new(&line),
            environment: None,
            cwd: None,
            stdio: Stdio::Handles {
                stdin: Stream::Null,
                stdout: Stream::Null,
                stderr: Stream::Null,
            },
            inherit: &[],
            job: None,
            flags: CreationFlags {
                no_window: true,
                breakaway_from_job,
                ..CreationFlags::default()
            },
        })
    };
    // The task's job would end the successor with the old supervisor.
    let child = start(true).or_else(|_| start(false))?;
    Ok(child.pid())
}
