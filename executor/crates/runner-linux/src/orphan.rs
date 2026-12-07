//! Ending a unit a previous executor left running, from what the store
//! recorded: the leader and the members, each with its start time.

use std::{
    thread,
    time::{Duration, Instant},
};

use devrounds_core::ProcessIdentity;
use devrounds_sys_linux::{
    cgroup::{self, Cgroup},
    proc::{self, Sent},
};
use rustix::process::Signal;
use std::path::Path;

/// How often the recorded processes are looked at while waiting.
const POLL: Duration = Duration::from_millis(50);

/// What [`stop_orphan`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OrphanStop {
    /// How many processes of the unit ran when the stop began.
    pub running: usize,
    /// How many were still running after the grace period and were killed.
    pub terminated: usize,
}

/// Stops an orphaned unit: SIGTERM to the recorded `leader` and `members`
/// that still verify (same pid and start time), and to every process of the
/// leader's cgroup when the leader verifies and that cgroup is one of the
/// executor's `runs` cgroups. After `grace`, or once every one has exited,
/// whatever still runs is killed, the cgroup with `cgroup.kill`, each other
/// process after its start time is checked again. Blocking.
pub fn stop_orphan(
    runs: &Cgroup,
    leader: ProcessIdentity,
    members: &[ProcessIdentity],
    grace: Duration,
) -> OrphanStop {
    let deadline = Instant::now() + grace;
    let mut recorded: Vec<(u32, u64)> = Vec::with_capacity(members.len() + 1);
    for identity in std::iter::once(&leader).chain(members) {
        let key = (identity.pid, identity.start_time);
        if !recorded.contains(&key) {
            recorded.push(key);
        }
    }
    let unit = unit_cgroup(runs, &leader);
    let running = |recorded: &[(u32, u64)]| -> usize {
        let mut pids: Vec<u32> = recorded
            .iter()
            .filter(|(pid, start)| proc::matches(*pid, *start).unwrap_or(false))
            .map(|(pid, _)| *pid)
            .collect();
        if let Some(unit) = &unit {
            for pid in unit.procs().unwrap_or_default() {
                if !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
        pids.len()
    };
    let mut stop = OrphanStop {
        running: running(&recorded),
        ..OrphanStop::default()
    };
    if stop.running == 0 {
        return stop;
    }
    send(unit.as_ref(), &recorded, Signal::TERM);
    while Instant::now() < deadline && running(&recorded) > 0 {
        thread::sleep(POLL);
    }
    let left = running(&recorded);
    if left > 0 {
        stop.terminated = left;
        if let Some(unit) = &unit {
            let _ = unit.kill();
        }
        send(None, &recorded, Signal::KILL);
    }
    stop
}

/// The cgroup of a verified leader, only when it is a unit of `runs`.
fn unit_cgroup(runs: &Cgroup, leader: &ProcessIdentity) -> Option<Cgroup> {
    if !proc::matches(leader.pid, leader.start_time).ok()? {
        return None;
    }
    let found = Cgroup::of_process(Path::new(cgroup::MOUNT), leader.pid).ok()??;
    (found.path().parent() == Some(runs.path())).then_some(found)
}

fn send(unit: Option<&Cgroup>, recorded: &[(u32, u64)], signal: Signal) {
    if let Some(unit) = unit {
        for pid in unit.procs().unwrap_or_default() {
            let _ = proc::signal(pid, signal);
        }
    }
    for (pid, start) in recorded {
        match proc::signal_verified(*pid, *start, signal) {
            Ok(Sent::Delivered | Sent::Gone | Sent::Mismatch) => {}
            Err(error) => tracing::warn!(pid, %error, "orphan process not signalled"),
        }
    }
}
