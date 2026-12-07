//! What differs per OS under the run loop: the runner and its unit, the
//! per-run metrics source, how an orphan is ended and how a process is
//! recognized. Everything else in the crate is shared.

use std::time::Duration;

use devrounds_core::ProcessIdentity;

#[cfg(windows)]
mod imp {
    use super::*;
    pub use devrounds_metrics_windows::WindowsSource as RunSource;
    pub use devrounds_runner_windows::{
        ExitReport, UnitHandles, WindowsRunner as Runner, WindowsUnit as Unit,
    };
    pub use devrounds_sys_windows::proc;

    /// The source of one run's readings; the job's members are what it reads.
    pub fn run_source(_unit: &Unit) -> RunSource {
        RunSource::new()
    }

    /// Ends an orphaned run's recorded tree; returns how many processes ran
    /// and how many the grace period did not spare. Blocks.
    pub fn stop_orphan(
        runner: Runner,
        leader: ProcessIdentity,
        members: &[ProcessIdentity],
        grace: Duration,
    ) -> (usize, usize) {
        let stop = devrounds_runner_windows::stop_orphan(
            runner.console_helper(),
            runner.runtimes(),
            leader,
            members,
            grace,
        );
        (stop.running, stop.terminated)
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::*;
    pub use devrounds_metrics_linux::LinuxSource as RunSource;
    pub use devrounds_runner_linux::{
        ExitReport, LinuxRunner as Runner, LinuxUnit as Unit, UnitHandles,
    };
    pub use devrounds_sys_linux::proc;

    /// The source of one run's readings; the unit's cgroup is what it reads.
    pub fn run_source(unit: &Unit) -> RunSource {
        RunSource::new(unit.cgroup().clone())
    }

    pub fn stop_orphan(
        runner: Runner,
        leader: ProcessIdentity,
        members: &[ProcessIdentity],
        grace: Duration,
    ) -> (usize, usize) {
        let stop =
            devrounds_runner_linux::stop_orphan(runner.runs_cgroup(), leader, members, grace);
        (stop.running, stop.terminated)
    }
}

pub use imp::*;
