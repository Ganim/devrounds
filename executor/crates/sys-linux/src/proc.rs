//! procfs: process identity, the boot id and signals to verified processes.
//!
//! A process's start time is the `starttime` of `/proc/<pid>/stat` (clock
//! ticks since boot), fixed at creation, so a recycled PID never has the
//! start time of the process that held it before. Every signal to a recorded
//! process opens a pidfd first and compares the start time after it: the
//! pidfd keeps naming that process even if the PID is recycled meanwhile.

use std::{fs, io};

use devrounds_core::{ProcessInfo, StopSignal};
use rustix::process::{self, Pid, PidfdFlags, Signal};

/// This boot's id, which tells runs recorded before a reboot from live ones.
pub fn boot_id() -> io::Result<String> {
    Ok(fs::read_to_string("/proc/sys/kernel/random/boot_id")?
        .trim()
        .to_owned())
}

/// What `/proc/<pid>/stat` says about one process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stat {
    pub pid: u32,
    pub ppid: u32,
    /// The Unix session id.
    pub sid: u32,
    /// Clock ticks since boot at the process's creation.
    pub start_time: u64,
    /// Exited, not yet reaped by its parent.
    pub zombie: bool,
    pub name: String,
    /// User plus system CPU time of the process alone, in clock ticks.
    pub cpu_ticks: u64,
    /// Resident pages.
    pub rss_pages: u64,
}

impl Stat {
    /// The process-table entry the runner contracts use.
    pub fn info(&self) -> ProcessInfo {
        ProcessInfo {
            pid: self.pid,
            ppid: self.ppid,
            sid: Some(self.sid),
            start_time: self.start_time,
            zombie: self.zombie,
            name: self.name.clone(),
        }
    }
}

/// Reads `/proc/<pid>/stat`; `None` when the process is gone.
pub fn read_stat(pid: u32) -> io::Result<Option<Stat>> {
    match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(text) => Ok(parse_stat(pid, &text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        // The process exited while procfs was being read.
        Err(error) if error.raw_os_error() == Some(3) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Parses one `stat` line. The name sits between the first `(` and the last
/// `)` and may hold spaces and parentheses, so the fields are counted from
/// the last `)`.
pub fn parse_stat(pid: u32, text: &str) -> Option<Stat> {
    let open = text.find('(')?;
    let close = text.rfind(')')?;
    let name = text.get(open + 1..close)?.to_owned();
    let fields: Vec<&str> = text.get(close + 1..)?.split_whitespace().collect();
    // Field n of proc(5) is fields[n - 3] here: state is field 3.
    let field = |number: usize| fields.get(number - 3).copied();
    Some(Stat {
        pid,
        ppid: field(4)?.parse().ok()?,
        sid: field(6)?.parse().ok()?,
        start_time: field(22)?.parse().ok()?,
        zombie: matches!(field(3)?, "Z" | "X"),
        name,
        cpu_ticks: field(14)?.parse::<u64>().ok()? + field(15)?.parse::<u64>().ok()?,
        rss_pages: field(24)?.parse::<i64>().ok()?.max(0).unsigned_abs(),
    })
}

/// Whether `pid` is still the process that started at `start_time`.
pub fn matches(pid: u32, start_time: u64) -> io::Result<bool> {
    Ok(read_stat(pid)?.is_some_and(|stat| stat.start_time == start_time && !stat.zombie))
}

/// Clock ticks per second (`USER_HZ`), which `stat` times are in.
pub fn ticks_per_second() -> u64 {
    // USER_HZ is 100 on every Linux architecture the executor supports.
    100
}

/// The page size in bytes.
pub fn page_size() -> u64 {
    u64::try_from(rustix::param::page_size()).unwrap_or(4096)
}

/// What a signal to a recorded process found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sent {
    /// The signal was delivered to the recorded process.
    Delivered,
    /// The process was already gone.
    Gone,
    /// The PID now names another process; nothing was sent.
    Mismatch,
}

/// Sends `signal` to `pid` only if it started at `start_time`.
pub fn signal_verified(pid: u32, start_time: u64, signal: Signal) -> io::Result<Sent> {
    let Some(target) = Pid::from_raw(i32::try_from(pid).map_err(io::Error::other)?) else {
        return Ok(Sent::Gone);
    };
    let fd = match process::pidfd_open(target, PidfdFlags::empty()) {
        Ok(fd) => fd,
        Err(rustix::io::Errno::SRCH) => return Ok(Sent::Gone),
        Err(error) => return Err(error.into()),
    };
    match read_stat(pid)? {
        None => return Ok(Sent::Gone),
        Some(stat) if stat.start_time != start_time => return Ok(Sent::Mismatch),
        Some(stat) if stat.zombie => return Ok(Sent::Gone),
        Some(_) => {}
    }
    match process::pidfd_send_signal(&fd, signal) {
        Ok(()) => Ok(Sent::Delivered),
        Err(rustix::io::Errno::SRCH) => Ok(Sent::Gone),
        Err(error) => Err(error.into()),
    }
}

/// Sends `signal` to `pid` without checking who it is, for processes a
/// cgroup lists right now (the cgroup is the proof of membership).
pub fn signal(pid: u32, signal: Signal) -> io::Result<Sent> {
    let Some(target) = Pid::from_raw(i32::try_from(pid).map_err(io::Error::other)?) else {
        return Ok(Sent::Gone);
    };
    match process::kill_process(target, signal) {
        Ok(()) => Ok(Sent::Delivered),
        Err(rustix::io::Errno::SRCH) => Ok(Sent::Gone),
        Err(error) => Err(error.into()),
    }
}

/// The POSIX signal a configured stop signal names.
pub fn posix_signal(signal: StopSignal) -> Signal {
    match signal {
        StopSignal::Hangup => Signal::HUP,
        StopSignal::Interrupt => Signal::INT,
        StopSignal::Quit => Signal::QUIT,
        StopSignal::Kill => Signal::KILL,
        StopSignal::Terminate => Signal::TERM,
        StopSignal::User1 => Signal::USR1,
        StopSignal::User2 => Signal::USR2,
    }
}

/// The command line of `pid` when it started at `start_time`, arguments
/// joined by spaces.
pub fn command_line(pid: u32, start_time: u64) -> io::Result<Option<String>> {
    if !matches(pid, start_time)? {
        return Ok(None);
    }
    match fs::read(format!("/proc/{pid}/cmdline")) {
        Ok(bytes) => {
            let parts: Vec<String> = bytes
                .split(|byte| *byte == 0)
                .filter(|part| !part.is_empty())
                .map(|part| String::from_utf8_lossy(part).into_owned())
                .collect();
            Ok(Some(parts.join(" ")))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stat_names_with_spaces_and_parentheses_are_read() {
        let line = "42 (we ird) name) S 7 42 9 0 -1 4194560 100 0 0 0 30 12 0 0 20 0 1 0 5555 1000 77 18446744073709551615";
        let stat = parse_stat(42, line).expect("parses");
        assert_eq!(stat.name, "we ird) name");
        assert_eq!((stat.ppid, stat.sid, stat.start_time), (7, 9, 5555));
        assert_eq!(
            (stat.cpu_ticks, stat.rss_pages, stat.zombie),
            (42, 77, false)
        );
        assert!(
            parse_stat(1, "1 (z) Z 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0 0")
                .is_some_and(|s| s.zombie)
        );
    }

    #[test]
    fn this_process_matches_only_its_own_start_time() {
        let me = read_stat(std::process::id())
            .expect("readable")
            .expect("alive");
        assert!(matches(me.pid, me.start_time).expect("readable"));
        assert!(!matches(me.pid, me.start_time + 1).expect("readable"));
        assert_eq!(
            signal_verified(me.pid, me.start_time + 1, Signal::TERM).expect("opened"),
            Sent::Mismatch
        );
    }
}
