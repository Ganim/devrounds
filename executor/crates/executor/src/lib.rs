//! The DevRounds executor: pairing, the session with the control plane,
//! admission, isolation, sampling and the run loop.
//!
//! Windows and Linux run the same loop. What differs lives behind
//! [`platform`]; hand-over, the pseudo console, the scheduled task and the
//! restart supervisor exist on Windows only. A Linux executor is a systemd
//! service (`systemd`) whose restarts leave its runs to the next process
//! as orphans.

pub mod admission;
pub mod binary;
#[cfg(any(windows, target_os = "linux"))]
mod capture;
#[cfg(any(windows, target_os = "linux"))]
pub mod config;
#[cfg(any(windows, target_os = "linux"))]
pub mod connection;
pub mod container;
pub mod disk;
pub mod docker;
#[cfg(any(windows, target_os = "linux"))]
mod environment;
#[cfg(windows)]
pub mod handover;
pub mod isolation;
pub mod json_set;
pub mod log_watch;
pub mod memory;
#[cfg(any(windows, target_os = "linux"))]
pub mod orphans;
#[cfg(any(windows, target_os = "linux"))]
mod output;
#[cfg(any(windows, target_os = "linux"))]
pub mod pair;
#[cfg(any(windows, target_os = "linux"))]
pub mod platform;
pub mod pool_host;
#[cfg(windows)]
pub mod pty;
pub mod reclaim;
#[cfg(any(windows, target_os = "linux"))]
pub mod redact;
pub mod run_io;
#[cfg(any(windows, target_os = "linux"))]
pub mod runs;
#[cfg(any(windows, target_os = "linux"))]
mod sampler;
#[cfg(windows)]
pub mod service;
pub mod stall;
pub mod steps;
#[cfg(windows)]
pub mod supervise;
#[cfg(target_os = "linux")]
pub mod systemd;
pub mod telemetry;
pub mod toast;
#[cfg(any(windows, target_os = "linux"))]
mod workspace;

#[cfg(any(windows, target_os = "linux"))]
pub use sampler::{IDLE_INTERVAL, SLOT_INTERVAL, Sampler};
