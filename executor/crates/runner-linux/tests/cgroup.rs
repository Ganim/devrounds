//! Cgroup supervision of runs on DevRounds' tree fixture: every descendant
//! is in the unit's cgroup, peak memory comes from the cgroup, stops are
//! graceful first and end the whole tree, members outliving the leader are
//! swept, and output lands in files the run owns.
//!
//! The tests need a delegated cgroup v2 with the memory, cpu and pids
//! controllers and this test process alone in it (a systemd service with
//! `Delegate=yes`, or a fresh cgroup in a privileged container); without
//! one they print why and pass, since a plain developer shell has none.
#![cfg(target_os = "linux")]

use std::{
    collections::BTreeMap,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use devrounds_core::{LaunchSpec, RunOutput, StopPolicy, StopSignal};
use devrounds_runner_linux::{LinuxRunner, LinuxUnit, stop_orphan};
use devrounds_sys_linux::proc;

const LIMIT: Duration = Duration::from_secs(60);

/// The runner, or `None` (with the reason on stderr) when this process is
/// not alone in a delegated cgroup.
fn runner() -> Option<LinuxRunner> {
    match LinuxRunner::new() {
        Ok(runner) => Some(runner),
        Err(error) => {
            eprintln!("skipped: no delegated cgroup v2 for this test process: {error}");
            None
        }
    }
}

fn run_dir() -> tempfile::TempDir {
    tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("tempdir")
}

fn launch(dir: &Path, program: &str, args: &[&str]) -> LaunchSpec {
    let env: BTreeMap<String, String> = ["PATH"]
        .iter()
        .filter_map(|name| Some(((*name).to_owned(), std::env::var(name).ok()?)))
        .collect();
    LaunchSpec {
        program: program.to_owned(),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        cwd: dir.to_path_buf(),
        env,
        output: RunOutput {
            stdout: dir.join("stdout.raw"),
            stderr: dir.join("stderr.raw"),
        },
    }
}

fn fixture(dir: &Path, args: &[&str]) -> LaunchSpec {
    let program = devrounds_test_fixtures::tree_fixture_path();
    launch(dir, &program.to_string_lossy(), args)
}

/// Kills the unit's cgroup when the test ends, passed or failed.
struct Cleanup(Arc<LinuxUnit>);

impl Drop for Cleanup {
    fn drop(&mut self) {
        self.0.terminate();
    }
}

async fn bounded(body: impl Future<Output = ()>) {
    // Resolved first so a cold build of the fixture is not charged to the limit.
    devrounds_test_fixtures::tree_fixture_path();
    tokio::time::timeout(LIMIT, body).await.expect("bounded");
}

async fn wait_for_lines(dir: &Path, line: &str, count: usize) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let out = std::fs::read_to_string(dir.join("stdout.raw")).unwrap_or_default();
        if out.lines().filter(|l| *l == line).count() >= count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{count} x {line:?} not seen within 10 s; stdout: {out:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A leader with two children of two children each: seven processes, all in
/// the cgroup, and the cgroup is the only place they are counted.
#[tokio::test]
async fn every_descendant_is_in_the_cgroup() {
    let Some(runner) = runner() else { return };
    bounded(async {
        let dir = run_dir();
        let spec = fixture(
            dir.path(),
            &[
                "--children",
                "2",
                "--depth",
                "2",
                "--ready",
                "--run-ms",
                "5000",
            ],
        );
        let unit = runner.spawn_unit(spec).await.expect("spawn");
        let _cleanup = Cleanup(unit.clone());
        wait_for_lines(dir.path(), "ready", 7).await;
        let members = unit.job_members().await.expect("members");
        assert_eq!(members.len(), 7, "{members:?}");
        assert!(members.contains(&unit.run_identity().leader));
    })
    .await;
}

/// The peak is read from the cgroup, so it covers every process of the tree
/// and stays after they exit.
#[tokio::test]
async fn peak_memory_covers_the_whole_tree() {
    let Some(runner) = runner() else { return };
    bounded(async {
        let dir = run_dir();
        let spec = fixture(
            dir.path(),
            &[
                "--children",
                "1",
                "--depth",
                "1",
                "--alloc-mb",
                "48",
                "--touch",
                "--ready",
                "--run-ms",
                "300",
            ],
        );
        let unit = runner.spawn_unit(spec).await.expect("spawn");
        let _cleanup = Cleanup(unit.clone());
        let report = unit.wait_report().await.expect("report");
        assert_eq!(report.outcome.code, Some(0), "{report:?}");
        let peak = unit.peak_memory().await.expect("peak");
        assert!(peak >= 90 << 20, "two processes of 48 MiB, peak {peak}");
        assert!(unit.cpu_time().await.is_ok());
    })
    .await;
}

/// A stop signals the whole tree and needs no kill when it complies.
#[tokio::test]
async fn graceful_stop_ends_the_tree_without_escalation() {
    let Some(runner) = runner() else { return };
    bounded(async {
        let dir = run_dir();
        let spec = fixture(
            dir.path(),
            &[
                "--children",
                "2",
                "--depth",
                "1",
                "--ctrl-c",
                "bye",
                "--ready",
            ],
        );
        let unit = runner.spawn_unit(spec).await.expect("spawn");
        let _cleanup = Cleanup(unit.clone());
        wait_for_lines(dir.path(), "ready", 3).await;
        let report = unit
            .stop_with_report(StopPolicy {
                signal: StopSignal::Terminate,
                timeout: Duration::from_secs(10),
            })
            .await
            .expect("stop");
        let stop = report.stop.expect("stop outcome");
        assert!(!stop.escalated, "{report:?}");
        assert!(unit.cgroup().procs().expect("procs").is_empty());
    })
    .await;
}

/// A tree that ignores the signal is killed at the timeout, all of it.
#[tokio::test]
async fn stubborn_tree_is_killed_at_the_timeout() {
    let Some(runner) = runner() else { return };
    bounded(async {
        let dir = run_dir();
        let spec = fixture(
            dir.path(),
            &[
                "--children",
                "2",
                "--depth",
                "1",
                "--ctrl-c",
                "ignore",
                "--ready",
            ],
        );
        let unit = runner.spawn_unit(spec).await.expect("spawn");
        let _cleanup = Cleanup(unit.clone());
        wait_for_lines(dir.path(), "ready", 3).await;
        let started = Instant::now();
        let report = unit
            .stop_with_report(StopPolicy {
                signal: StopSignal::Terminate,
                timeout: Duration::from_millis(500),
            })
            .await
            .expect("stop");
        assert!(report.stop.expect("stop outcome").escalated, "{report:?}");
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(unit.cgroup().procs().expect("procs").is_empty());
        assert!(report.escaped.is_empty(), "{report:?}");
    })
    .await;
}

/// Members still running after the leader exited are killed after the grace
/// and reported.
#[tokio::test]
async fn members_outliving_the_leader_are_swept() {
    let Some(runner) = runner() else { return };
    let runner = runner.with_exit_grace(Duration::from_millis(300));
    bounded(async {
        let dir = run_dir();
        let spec = fixture(
            dir.path(),
            &[
                "--children",
                "2",
                "--depth",
                "1",
                "--run-ms",
                "100",
                "--linger-ms",
                "30000",
            ],
        );
        let unit = runner.spawn_unit(spec).await.expect("spawn");
        let _cleanup = Cleanup(unit.clone());
        let report = unit.wait_report().await.expect("report");
        assert_eq!(report.swept.len(), 2, "{report:?}");
        assert!(unit.cgroup().procs().expect("procs").is_empty());
    })
    .await;
}

/// The program is looked up in the run's own `PATH`, and its output is
/// appended to the run's files.
#[tokio::test]
async fn program_is_resolved_in_the_run_environment() {
    let Some(runner) = runner() else { return };
    bounded(async {
        let dir = run_dir();
        let unit = runner
            .spawn_unit(launch(
                dir.path(),
                "sh",
                &["-c", "echo out; echo err >&2; exit 3"],
            ))
            .await
            .expect("spawn");
        let report = unit.wait_report().await.expect("report");
        assert_eq!(report.outcome.code, Some(3));
        let read = |name: &str| std::fs::read_to_string(dir.path().join(name)).expect(name);
        assert_eq!(read("stdout.raw"), "out\n");
        assert_eq!(read("stderr.raw"), "err\n");
    })
    .await;
}

/// A program that cannot start leaves no cgroup behind.
#[tokio::test]
async fn failed_spawn_leaves_no_cgroup() {
    let Some(runner) = runner() else { return };
    bounded(async {
        let before = runner.runs_cgroup().children().expect("children").len();
        let dir = run_dir();
        let error = runner
            .spawn_unit(launch(dir.path(), "/definitely/not/here", &[]))
            .await
            .expect_err("no such program");
        assert!(
            error.to_string().contains("/definitely/not/here"),
            "{error}"
        );
        assert_eq!(
            runner.runs_cgroup().children().expect("children").len(),
            before
        );
    })
    .await;
}

/// Empty cgroups of earlier executors are removed, this process's own stay.
#[tokio::test]
async fn sweep_removes_only_foreign_empty_units() {
    let Some(runner) = runner() else { return };
    let runs = runner.runs_cgroup();
    let foreign = runs.create_child("unit-999999-0").expect("foreign");
    let own = runs
        .create_child(&format!("unit-{}-999", std::process::id()))
        .expect("own");
    assert_eq!(runner.sweep_empty_units().expect("sweep"), 1);
    assert!(!foreign.exists());
    assert!(own.exists());
    own.remove().expect("cleanup");
}

/// A run another executor left behind is ended by policy: the leader and
/// every member of its cgroup.
#[tokio::test]
async fn orphan_stop_ends_the_unit() {
    let Some(runner) = runner() else { return };
    bounded(async {
        let dir = run_dir();
        let spec = fixture(
            dir.path(),
            &[
                "--children",
                "2",
                "--depth",
                "1",
                "--ctrl-c",
                "ignore",
                "--ready",
            ],
        );
        let unit = runner.spawn_unit(spec).await.expect("spawn");
        let _cleanup = Cleanup(unit.clone());
        wait_for_lines(dir.path(), "ready", 3).await;
        let leader = unit.identity();
        let members = unit.job_members().await.expect("members");
        let runs = runner.runs_cgroup().clone();
        let stop = tokio::task::spawn_blocking(move || {
            stop_orphan(&runs, leader, &members, Duration::from_millis(300))
        })
        .await
        .expect("join");
        assert_eq!(stop.running, 3);
        assert_eq!(stop.terminated, 3, "the fixture ignores SIGTERM");
        let deadline = Instant::now() + Duration::from_secs(5);
        while proc::matches(leader.pid, leader.start_time).unwrap_or(false)
            && Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(unit.cgroup().procs().expect("procs").is_empty());
    })
    .await;
}
