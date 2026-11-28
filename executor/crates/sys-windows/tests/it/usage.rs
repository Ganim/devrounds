use std::io;

use devrounds_sys_windows::usage::{
    low_memory, memory_status, process_memory, process_usage, system_times,
};

use crate::{PATIENCE, eventually, spawn_cmd, test_job};

/// A spinning child accumulates CPU time and has resident private memory; a
/// stale start time and an exited child read as `None`.
#[test]
fn busy_child_uses_cpu_and_memory() -> io::Result<()> {
    let job = test_job()?;
    let child = spawn_cmd("for /l %i in (0,0,1) do @rem", &job)?;
    let (pid, start_time) = (child.pid(), child.start_time());
    let first = process_usage(pid, start_time)?.ok_or_else(|| io::Error::other("unread"))?;
    assert!(first.working_set > 0, "{first:?}");
    assert!(
        first.private_working_set > 0 && first.private_working_set <= first.working_set,
        "{first:?}"
    );
    // Half a second of CPU, which a spinning loop reaches.
    let ran = eventually(|| {
        let later = process_usage(pid, start_time)?.ok_or_else(|| io::Error::other("unread"))?;
        Ok(later.cpu_time >= first.cpu_time + 5_000_000)
    })?;
    assert!(ran, "the child used no CPU time");
    assert_eq!(process_usage(pid, start_time + 1)?, None);
    child.terminate(1)?;
    assert_eq!(child.wait_timeout(PATIENCE)?, Some(1));
    assert_eq!(process_usage(pid, start_time)?, None);
    Ok(())
}

/// System counters move forward, kernel time includes idle time, available
/// memory fits in the total, and the low-memory query answers repeatedly.
#[test]
fn system_readings_are_consistent() -> io::Result<()> {
    let first = system_times()?;
    assert!(first.kernel >= first.idle, "{first:?}");
    let later = system_times()?;
    assert!(
        later.idle >= first.idle && later.kernel >= first.kernel && later.user >= first.user,
        "{first:?} {later:?}"
    );
    let memory = memory_status()?;
    assert!(memory.total_physical > 0, "{memory:?}");
    assert!(
        memory.available_physical <= memory.total_physical,
        "{memory:?}"
    );
    low_memory()?;
    low_memory()?;
    Ok(())
}

/// The table holds this process under its own PID, start time and name, with
/// the private working set the per-process read gives, and the System
/// process in session 0.
#[test]
fn process_table_reads_every_process() -> io::Result<()> {
    let table = process_memory()?;
    let pid = std::process::id();
    let me = table
        .iter()
        .find(|entry| entry.pid == pid)
        .ok_or_else(|| io::Error::other("this process is missing"))?;
    let start_time = devrounds_sys_windows::proc::start_time(pid)?
        .ok_or_else(|| io::Error::other("no start time"))?;
    assert_eq!(me.start_time, start_time, "{me:?}");
    assert!(me.name.to_lowercase().ends_with(".exe"), "{me:?}");
    let usage = process_usage(pid, start_time)?.ok_or_else(|| io::Error::other("unread"))?;
    // Both read the same counter a moment apart; the test's threads move it a little.
    let (a, b) = (me.private_working_set, usage.private_working_set);
    assert!(
        a > 0 && a.abs_diff(b) < b / 2 + 4 * 1024 * 1024,
        "{me:?} {usage:?}"
    );
    let system = table
        .iter()
        .find(|entry| entry.pid == 4)
        .ok_or_else(|| io::Error::other("no System process"))?;
    assert_eq!(system.session_id, 0, "{system:?}");
    Ok(())
}
