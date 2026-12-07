//! Machine-wide readings from procfs: memory, CPU time and pressure stall
//! information.

use std::{fs, io};

/// `/proc/meminfo`, the figures the executor reports, in bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MemInfo {
    pub total: u64,
    /// What `MemAvailable` estimates new processes could get without swapping.
    pub available: u64,
    /// Committed address space (`Committed_AS`) and the overcommit limit
    /// (`CommitLimit`).
    pub committed: u64,
    pub commit_limit: u64,
}

/// Reads `/proc/meminfo`.
pub fn meminfo() -> io::Result<MemInfo> {
    Ok(parse_meminfo(&fs::read_to_string("/proc/meminfo")?))
}

/// Parses `/proc/meminfo`; a missing line reads as 0.
pub fn parse_meminfo(text: &str) -> MemInfo {
    let kib = |key: &str| {
        text.lines()
            .find_map(|line| {
                let rest = line.strip_prefix(key)?.strip_prefix(':')?;
                rest.split_whitespace().next()?.parse::<u64>().ok()
            })
            .unwrap_or(0)
            .saturating_mul(1024)
    };
    MemInfo {
        total: kib("MemTotal"),
        available: kib("MemAvailable"),
        committed: kib("Committed_AS"),
        commit_limit: kib("CommitLimit"),
    }
}

/// Cumulative CPU time of the whole machine, in clock ticks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CpuTimes {
    pub idle: u64,
    pub total: u64,
}

/// Reads the aggregate `cpu` line of `/proc/stat`; idle includes iowait.
pub fn cpu_times() -> io::Result<CpuTimes> {
    parse_cpu_times(&fs::read_to_string("/proc/stat")?)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "/proc/stat has no cpu line"))
}

/// Parses the first line of `/proc/stat`.
pub fn parse_cpu_times(text: &str) -> Option<CpuTimes> {
    let line = text.lines().next()?.strip_prefix("cpu ")?;
    let ticks: Vec<u64> = line
        .split_whitespace()
        .filter_map(|part| part.parse().ok())
        .collect();
    // user nice system idle iowait irq softirq steal; guest time is already in user.
    let counted = ticks.get(..8.min(ticks.len()))?;
    let idle = counted
        .get(3)?
        .saturating_add(counted.get(4).copied().unwrap_or(0));
    Some(CpuTimes {
        idle,
        total: counted.iter().sum(),
    })
}

/// One `some` or `full` line of a pressure file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Stall {
    /// Share of the last 10 seconds that tasks were stalled, 0-100.
    pub avg10: f64,
}

/// A pressure file (`/proc/pressure/cpu`, `/proc/pressure/memory`).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Pressure {
    pub some: Option<Stall>,
    pub full: Option<Stall>,
}

/// Reads `/proc/pressure/<resource>`; `None` when the kernel has no PSI.
pub fn pressure(resource: &str) -> io::Result<Option<Pressure>> {
    match fs::read_to_string(format!("/proc/pressure/{resource}")) {
        Ok(text) => Ok(Some(parse_pressure(&text))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Parses `some avg10=0.36 avg60=0.23 avg300=0.05 total=1050` lines.
pub fn parse_pressure(text: &str) -> Pressure {
    let line = |kind: &str| {
        text.lines().find_map(|line| {
            let rest = line.strip_prefix(kind)?.trim_start();
            let avg10 = rest
                .split_whitespace()
                .find_map(|part| part.strip_prefix("avg10="))?
                .parse()
                .ok()?;
            Some(Stall { avg10 })
        })
    };
    Pressure {
        some: line("some"),
        full: line("full"),
    }
}

/// The CPUs the executor may use.
pub fn cpu_count() -> Option<u32> {
    std::thread::available_parallelism()
        .ok()
        .and_then(|n| u32::try_from(n.get()).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn meminfo_is_read_in_bytes() {
        let info = parse_meminfo(
            "MemTotal:       16384 kB\nMemAvailable:    8192 kB\nCommitLimit: 100 kB\nCommitted_AS: 50 kB\n",
        );
        assert_eq!(
            info,
            MemInfo {
                total: 16384 * 1024,
                available: 8192 * 1024,
                committed: 50 * 1024,
                commit_limit: 100 * 1024
            }
        );
    }

    #[test]
    fn cpu_times_count_iowait_as_idle() {
        let times = parse_cpu_times("cpu  10 0 10 70 10 0 0 0 0 0\ncpu0 1 1 1 1 1 1 1 1 0 0\n")
            .expect("parses");
        assert_eq!(
            times,
            CpuTimes {
                idle: 80,
                total: 100
            }
        );
    }

    #[test]
    fn pressure_lines_are_read_and_a_cpu_file_has_no_full() {
        let memory = parse_pressure(
            "some avg10=1.50 avg60=0.23 avg300=0.05 total=10\nfull avg10=0.25 avg60=0.00 avg300=0.00 total=0\n",
        );
        assert_eq!(memory.some, Some(Stall { avg10: 1.5 }));
        assert_eq!(memory.full, Some(Stall { avg10: 0.25 }));
        assert_eq!(
            parse_pressure("some avg10=0.00 avg60=0 avg300=0 total=0\n").full,
            None
        );
    }
}
