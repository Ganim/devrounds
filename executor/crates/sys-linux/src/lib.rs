//! Safe wrappers over what the DevRounds executor needs on Linux: cgroup v2
//! (a run's process tree, its peak memory, CPU time and stop), procfs (process
//! identity, boot id), signals to verified processes, private files, and the
//! one place that starts processes.
//!
//! The wrappers hold no policy and produce no user-facing text; the crates that
//! call them decide what a result means. Every call blocks, so async callers use
//! `spawn_blocking`. On other platforms the crate is empty.

#![cfg(target_os = "linux")]
// The one unsafe block is `Command::pre_exec` in `spawn`, documented there.
#![deny(unsafe_code)]
#![warn(clippy::undocumented_unsafe_blocks)]

pub mod cgroup;
pub mod proc;
pub mod security;
#[allow(unsafe_code)]
pub mod spawn;
pub mod system;
