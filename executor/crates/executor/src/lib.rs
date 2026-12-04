//! The DevRounds executor: pairing, the session with the control plane,
//! admission, isolation, sampling and the run loop.

pub mod admission;
pub mod binary;
#[cfg(windows)]
pub mod config;
#[cfg(windows)]
pub mod connection;
pub mod disk;
pub mod docker;
#[cfg(windows)]
mod environment;
#[cfg(windows)]
pub mod handover;
pub mod isolation;
pub mod json_set;
pub mod log_watch;
pub mod memory;
#[cfg(windows)]
pub mod orphans;
#[cfg(windows)]
mod output;
#[cfg(windows)]
pub mod pair;
#[cfg(windows)]
pub mod pty;
pub mod reclaim;
#[cfg(windows)]
pub mod redact;
#[cfg(windows)]
pub mod runs;
#[cfg(windows)]
mod sampler;
#[cfg(windows)]
pub mod service;
pub mod stall;
pub mod steps;
#[cfg(windows)]
pub mod supervise;
pub mod telemetry;
pub mod toast;

#[cfg(windows)]
pub use sampler::{IDLE_INTERVAL, SLOT_INTERVAL, Sampler};
