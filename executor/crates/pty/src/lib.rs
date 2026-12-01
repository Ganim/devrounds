//! Terminal sessions (P4-T08): a run whose `JobSpec` has `pty` starts
//! `devrounds-executor pty-host <spec file>` ([`host_main`]) as its leader.
//! The host owns the run's pseudo console and starts the real program in it,
//! inside the run's job. It writes what the console prints to its stdout (the
//! run's output file, so the run's log keeps the session), keeps the last
//! [`RING_BYTES`] in memory, and serves them on a private pipe
//! ([`pipe_name`]) to any number of clients: the executor's relay to the
//! control plane and `devrounds-executor attach`.
//! A client sends its size first and gets the buffer after it: a new size
//! empties the buffer, as the console repaints itself at that size and what
//! came before would wrap (F-0027).
//!
//! The terminal lives in the host, not in the executor, so it survives an
//! executor upgrade (T13 hand-over) and a lost control plane session: the run
//! keeps going and a client that connects again gets the buffered output
//! first, each chunk with its offset in everything the terminal printed, so
//! it drops what it already has.
//!
//! On the pipe every frame is `[kind u8][len u32 LE][payload]` ([`wire`]).

mod ring;
mod toggles;
pub mod wire;

#[cfg(windows)]
mod attach;
#[cfg(windows)]
mod client;
#[cfg(windows)]
mod host;

use std::path::Path;

use serde::{Deserialize, Serialize};

#[cfg(windows)]
pub use attach::attach_main;
#[cfg(windows)]
pub use client::connect;
#[cfg(windows)]
pub use host::host_main;
pub use ring::Ring;
pub use toggles::Toggles;

/// The argument that makes `devrounds-executor` host a terminal session.
pub const HOST_ARG: &str = "pty-host";

/// The spec file the run loop writes into the run directory.
pub const SPEC_FILE: &str = "pty-host.json";

/// Terminal output the host keeps for clients that connect later: enough for
/// a full-screen TUI to have repainted at least once.
pub const RING_BYTES: usize = 256 * 1024;

/// What `pty-host` starts: the job's program and arguments, resolved on the
/// run's `PATH` in the run's directory, in a console of `cols` x `rows`,
/// served on pipe `pipe`. No secret: the program gets them from the host's
/// environment, which is the run's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostSpec {
    pub program: String,
    pub args: Vec<String>,
    pub cols: u16,
    pub rows: u16,
    pub pipe: String,
}

/// The pipe of the terminal of the run in `run_dir`: the run directory sits
/// under the executor's home, so executors of other homes (tests, a second
/// pairing) never meet.
pub fn pipe_name(run_dir: &Path) -> String {
    // FNV-1a over the lowercased path: Windows paths are case-insensitive.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in run_dir.to_string_lossy().to_lowercase().bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("devrounds-pty-{hash:016x}")
}
