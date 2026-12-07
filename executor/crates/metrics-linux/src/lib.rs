//! Linux readings for `devrounds-metrics` and the start gate.
//!
//! [`LinuxSource`] reads a run from its cgroup instead of walking its
//! processes: the footprint is anonymous plus shared memory
//! (`memory.stat`), the resident figure adds mapped file pages, and CPU is
//! the change in `cpu.stat` `usage_usec`. Processes that exited or
//! reparented still count while they are in the cgroup, and nothing is
//! missed between two samples.
//!
//! [`LinuxPressure`] is the gate's `PressureSource`: CPU from `/proc/stat`
//! deltas, memory pressure from PSI (`/proc/pressure/memory`) and
//! `MemAvailable`. On other platforms this crate is empty.

#![forbid(unsafe_code)]
#![cfg(target_os = "linux")]

use std::{
    io,
    sync::{Arc, Mutex, PoisonError},
    time::Instant,
};

use async_trait::async_trait;
use devrounds_core::{
    ProcessIdentity,
    gate::{MemoryPressure, PressureSample, PressureSource},
};
use devrounds_metrics::RunSample;
use devrounds_sys_linux::{
    cgroup::Cgroup,
    system::{self, CpuTimes},
};

/// Samples one run from its cgroup. Give each run a source of its own: the
/// CPU reading is against this source's previous call.
#[derive(Debug, Clone)]
pub struct LinuxSource {
    cgroup: Cgroup,
    previous: Arc<Mutex<Option<(std::time::Duration, Instant)>>>,
}

impl LinuxSource {
    pub fn new(cgroup: Cgroup) -> Self {
        Self {
            cgroup,
            previous: Arc::default(),
        }
    }

    /// The footprint, resident size and CPU share (of one core, so a run on
    /// two cores reads 200) of the cgroup since the previous call; the first
    /// call reads 0 CPU, as on Windows. `members` is what the unit listed and
    /// is not read: the cgroup is the source of truth. `None` when the
    /// cgroup holds no process or cannot be read. Blocks.
    pub fn sample_run(&self, _members: &[ProcessIdentity]) -> Option<RunSample> {
        if !self.cgroup.populated().ok()? {
            return None;
        }
        let anon = self.cgroup.memory_stat("anon").ok()??;
        let shmem = self.cgroup.memory_stat("shmem").ok()?.unwrap_or(0);
        let mapped = self.cgroup.memory_stat("file_mapped").ok()?.unwrap_or(0);
        let usage = self.cgroup.cpu_usage().ok()?;
        let now = Instant::now();
        let mut previous = self.previous.lock().unwrap_or_else(PoisonError::into_inner);
        let cpu_percent = match (usage, *previous) {
            (Some(usage), Some((before, at))) => percent(
                usage.saturating_sub(before).as_nanos(),
                now.duration_since(at).as_nanos(),
            ),
            _ => 0.0,
        };
        *previous = usage.map(|usage| (usage, now));
        Some(RunSample {
            footprint_bytes: anon + shmem,
            rss_bytes: anon + mapped,
            cpu_percent,
        })
    }
}

/// CPU time over wall time, both in ns, as a percentage of one core; 0 when
/// no time elapsed.
fn percent(cpu_ns: u128, wall_ns: u128) -> f64 {
    if wall_ns == 0 {
        return 0.0;
    }
    cpu_ns as f64 / wall_ns as f64 * 100.0
}

/// Memory pressure from PSI (`some avg10` over [`WARN_STALL`], `full avg10`
/// over [`CRITICAL_STALL`]) and, when the kernel has none, from how little
/// `MemAvailable` is left.
const WARN_STALL: f64 = 10.0;
const CRITICAL_STALL: f64 = 5.0;
const WARN_AVAILABLE_PERCENT: u64 = 10;
const WARN_AVAILABLE_BYTES: u64 = 2 << 30;
const CRITICAL_AVAILABLE_PERCENT: u64 = 3;
const CRITICAL_AVAILABLE_BYTES: u64 = 512 << 20;

fn memory_level(stall: Option<system::Pressure>, available: u64, total: u64) -> MemoryPressure {
    let low = |percent: u64, bytes: u64| {
        u128::from(available) < u128::from(total) * u128::from(percent) / 100 && available < bytes
    };
    if low(CRITICAL_AVAILABLE_PERCENT, CRITICAL_AVAILABLE_BYTES) {
        return MemoryPressure::Critical;
    }
    let some = stall.and_then(|p| p.some).map_or(0.0, |s| s.avg10);
    let full = stall.and_then(|p| p.full).map_or(0.0, |s| s.avg10);
    if full >= CRITICAL_STALL {
        MemoryPressure::Critical
    } else if some >= WARN_STALL || low(WARN_AVAILABLE_PERCENT, WARN_AVAILABLE_BYTES) {
        MemoryPressure::Warn
    } else {
        MemoryPressure::Normal
    }
}

/// Busy share of all CPUs between two `/proc/stat` readings, 0-100; `None`
/// when no time passed or a counter went backwards.
fn busy_percent(earlier: &CpuTimes, later: &CpuTimes) -> Option<f64> {
    let total = later.total.checked_sub(earlier.total)?;
    let idle = later.idle.checked_sub(earlier.idle)?;
    if total == 0 || idle > total {
        return None;
    }
    Some((total - idle) as f64 / total as f64 * 100.0)
}

/// Reads system CPU load and memory pressure. Each call's CPU covers the time
/// since the previous call; the first call has none.
#[derive(Debug, Clone, Default)]
pub struct LinuxPressure {
    previous: Arc<Mutex<Option<CpuTimes>>>,
}

impl LinuxPressure {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reads synchronously: `/proc/stat`, `/proc/meminfo` and the PSI files.
    pub fn sample_blocking(&self) -> io::Result<PressureSample> {
        let times = system::cpu_times()?;
        let cpu_percent = {
            let mut previous = self.previous.lock().unwrap_or_else(PoisonError::into_inner);
            let percent = previous
                .as_ref()
                .and_then(|earlier| busy_percent(earlier, &times));
            *previous = Some(times);
            percent
        };
        let memory = system::meminfo()?;
        let stall = system::pressure("memory")?;
        Ok(PressureSample {
            cpu_percent,
            memory: Some(memory_level(stall, memory.available, memory.total)),
            cpu_stall_percent: system::pressure("cpu")?
                .and_then(|p| p.some)
                .map(|s| s.avg10),
        })
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, devrounds_core::Error> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| devrounds_core::Error::Integration(error.to_string()))?
        .map_err(devrounds_core::Error::Io)
}

#[async_trait]
impl PressureSource for LinuxPressure {
    /// Returns `linux`.
    fn name(&self) -> &'static str {
        "linux"
    }

    async fn sample(&self) -> Result<PressureSample, devrounds_core::Error> {
        let source = self.clone();
        blocking(move || source.sample_blocking()).await
    }

    /// `MemAvailable`.
    async fn available_memory(&self) -> Result<Option<u64>, devrounds_core::Error> {
        blocking(|| Ok(Some(system::meminfo()?.available))).await
    }

    /// `MemTotal`.
    async fn total_memory(&self) -> Result<Option<u64>, devrounds_core::Error> {
        blocking(|| Ok(Some(system::meminfo()?.total))).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use system::{Pressure, Stall};

    fn stall(some: f64, full: f64) -> Option<Pressure> {
        Some(Pressure {
            some: Some(Stall { avg10: some }),
            full: Some(Stall { avg10: full }),
        })
    }

    const GIB: u64 = 1 << 30;

    #[test]
    fn plenty_of_memory_and_no_stall_is_normal() {
        assert_eq!(
            memory_level(stall(0.0, 0.0), 8 * GIB, 16 * GIB),
            MemoryPressure::Normal
        );
    }

    #[test]
    fn stalls_grade_the_level() {
        assert_eq!(
            memory_level(stall(12.0, 0.0), 8 * GIB, 16 * GIB),
            MemoryPressure::Warn
        );
        assert_eq!(
            memory_level(stall(12.0, 6.0), 8 * GIB, 16 * GIB),
            MemoryPressure::Critical
        );
    }

    #[test]
    fn little_available_memory_counts_without_psi() {
        assert_eq!(memory_level(None, GIB, 16 * GIB), MemoryPressure::Warn);
        assert_eq!(
            memory_level(None, 256 << 20, 16 * GIB),
            MemoryPressure::Critical
        );
        // A small machine with a healthy share free is not under pressure.
        assert_eq!(memory_level(None, GIB, 4 * GIB), MemoryPressure::Normal);
    }

    #[test]
    fn busy_percent_ignores_idle_time() {
        let earlier = CpuTimes {
            idle: 100,
            total: 200,
        };
        let later = CpuTimes {
            idle: 150,
            total: 300,
        };
        assert_eq!(busy_percent(&earlier, &later), Some(50.0));
        assert_eq!(busy_percent(&later, &earlier), None);
        assert_eq!(busy_percent(&earlier, &earlier), None);
    }

    #[test]
    fn cpu_share_is_of_one_core() {
        assert_eq!(percent(2_000_000_000, 1_000_000_000), 200.0);
        assert_eq!(percent(1, 0), 0.0);
    }
}
