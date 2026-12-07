//! A running unit: its cgroup, the supervisor task that follows the leader
//! and the members after it, and the stop and report API the run loop uses.

use std::{
    fmt, io,
    os::unix::process::ExitStatusExt,
    process::{Child, ExitStatus},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use async_trait::async_trait;
use devrounds_core::{
    Error, ExitOutcome, ProcessIdentity, ProcessInfo, RunIdentity, StopPolicy, StopSignal, Unit,
};
use devrounds_sys_linux::{cgroup::Cgroup, proc};
use tokio::{
    sync::{mpsc, watch},
    time,
};

use crate::LinuxRunner;

/// Everything known about a finished unit. Shared by all waiters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExitReport {
    /// The leader's exit: its code, or the signal that ended it. Both `None`
    /// when the wait on the leader failed.
    pub outcome: ExitOutcome,
    /// Present when an explicit stop ended the unit.
    pub stop: Option<StopOutcome>,
    /// Members still running after the leader's exit and its grace (the
    /// stop's, or [`LinuxRunner::exit_grace`]) that the final kill ended.
    pub swept: Vec<ProcessInfo>,
    /// Processes still in the cgroup after the sweep's timeout (a process
    /// stuck in uninterruptible sleep).
    pub escaped: Vec<ProcessInfo>,
}

/// How an explicit stop ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StopOutcome {
    /// The first requested stop signal.
    pub signal: StopSignal,
    /// The cgroup was killed because the timeout elapsed first.
    pub escalated: bool,
}

/// What a hand-over to a successor executor would carry. Linux never hands a
/// unit over: it keeps running in its cgroup when the executor restarts, and
/// the successor finds it as an orphan.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitHandles;

#[derive(Debug, Clone, Copy)]
struct StopRequest {
    signal: StopSignal,
    timeout: Duration,
}

#[derive(Debug, Clone, Copy)]
struct Timing {
    poll: Duration,
    exit_grace: Duration,
    sweep_timeout: Duration,
}

struct Inner {
    identity: ProcessIdentity,
    boot_id: String,
    cgroup: Cgroup,
    /// The runner killed the cgroup while the leader still ran.
    terminated: AtomicBool,
    leader_exited: AtomicBool,
    /// The supervisor task ended without publishing a report.
    crashed: AtomicBool,
    stops: mpsc::UnboundedSender<StopRequest>,
    exit: watch::Sender<Option<ExitReport>>,
    timing: Timing,
}

impl Drop for Inner {
    /// An empty cgroup is removed with the last handle; one that still holds
    /// processes stays for the executor's startup sweep.
    fn drop(&mut self) {
        let _ = self.cgroup.remove();
    }
}

/// Concrete unit handle. Clones of the `Arc` share one supervisor; dropping
/// every handle leaves the processes running until they exit on their own.
pub struct LinuxUnit {
    inner: Arc<Inner>,
}

pub(crate) fn supervise(
    runner: &LinuxRunner,
    child: Child,
    cgroup: Cgroup,
    identity: ProcessIdentity,
    boot_id: String,
) -> Arc<LinuxUnit> {
    let (stops, requests) = mpsc::unbounded_channel();
    let (exit, _) = watch::channel(None);
    let inner = Arc::new(Inner {
        identity,
        boot_id,
        cgroup,
        terminated: AtomicBool::new(false),
        leader_exited: AtomicBool::new(false),
        crashed: AtomicBool::new(false),
        stops,
        exit,
        timing: Timing {
            poll: runner.poll,
            exit_grace: runner.exit_grace,
            sweep_timeout: runner.sweep_timeout,
        },
    });
    let task = tokio::spawn(follow(Arc::clone(&inner), child, requests));
    let watcher = Arc::clone(&inner);
    tokio::spawn(async move {
        if task.await.is_err() {
            // The supervisor panicked: end the unit and report what is known.
            watcher.crashed.store(true, Ordering::SeqCst);
            watcher.terminate();
            watcher.exit.send_if_modified(|exit| {
                exit.is_none() && {
                    *exit = Some(ExitReport {
                        outcome: ExitOutcome {
                            code: None,
                            signal: None,
                        },
                        stop: None,
                        swept: Vec::new(),
                        escaped: Vec::new(),
                    });
                    true
                }
            });
        }
    });
    Arc::new(LinuxUnit { inner })
}

/// Follows the leader, then whatever outlives it, to the end of the cgroup.
async fn follow(
    inner: Arc<Inner>,
    child: Child,
    mut requests: mpsc::UnboundedReceiver<StopRequest>,
) {
    let mut leader = tokio::task::spawn_blocking(move || {
        let mut child = child;
        child.wait()
    });
    let timing = inner.timing;
    let mut outcome: Option<ExitOutcome> = None;
    let mut stop: Option<(StopSignal, Instant, bool)> = None;
    let mut grace_ends: Option<Instant> = None;
    let mut swept = Vec::new();
    let mut killed_at: Option<Instant> = None;
    let mut ticker = time::interval(timing.poll);
    ticker.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    let escaped = loop {
        tokio::select! {
            status = &mut leader, if outcome.is_none() => {
                let decoded = decode(status.unwrap_or_else(|error| Err(io::Error::other(error))));
                outcome = Some(decoded);
                inner.leader_exited.store(true, Ordering::Release);
                grace_ends = Some(Instant::now() + timing.exit_grace);
            }
            Some(request) = requests.recv() => {
                let deadline = Instant::now() + request.timeout;
                match &mut stop {
                    Some((_, ends, _)) => *ends = (*ends).min(deadline),
                    None => {
                        inner.signal_members(request.signal);
                        stop = Some((request.signal, deadline, false));
                    }
                }
                if request.signal == StopSignal::Kill {
                    killed_at.get_or_insert_with(Instant::now);
                    inner.terminate();
                }
            }
            _ = ticker.tick() => {}
        }
        let alive = inner.cgroup.populated().unwrap_or(true);
        if outcome.is_some() && !alive {
            break Vec::new();
        }
        let now = Instant::now();
        if let Some((_, ends, escalated)) = &mut stop
            && now >= *ends
            && !*escalated
            && alive
        {
            *escalated = true;
            killed_at.get_or_insert(now);
            inner.terminate();
        }
        if let Some(ends) = grace_ends
            && now >= ends
            && alive
            && killed_at.is_none()
        {
            // Members that outlived the leader and its grace.
            swept = inner.infos();
            killed_at = Some(now);
            inner.terminate();
        }
        if let Some(at) = killed_at
            && now.duration_since(at) >= timing.sweep_timeout
            && alive
        {
            break inner.infos();
        }
    };
    let outcome = outcome.unwrap_or(ExitOutcome {
        code: None,
        signal: Some(9),
    });
    let report = ExitReport {
        outcome,
        stop: stop.map(|(signal, _, escalated)| StopOutcome { signal, escalated }),
        swept,
        escaped,
    };
    inner.exit.send_replace(Some(report));
}

fn decode(status: io::Result<ExitStatus>) -> ExitOutcome {
    match status {
        Ok(status) => ExitOutcome {
            code: status.code(),
            signal: status.signal(),
        },
        Err(_) => ExitOutcome {
            code: None,
            signal: None,
        },
    }
}

impl Inner {
    /// Sends `signal` to every process the cgroup holds now; a SIGKILL ends
    /// the cgroup at once instead.
    fn signal_members(&self, signal: StopSignal) {
        if signal == StopSignal::Kill {
            self.terminate();
            return;
        }
        let posix = proc::posix_signal(signal);
        for pid in self.cgroup.procs().unwrap_or_default() {
            let _ = proc::signal(pid, posix);
        }
    }

    /// Kills every process of the cgroup at once.
    fn terminate(&self) {
        if !self.leader_exited.load(Ordering::Acquire) {
            self.terminated.store(true, Ordering::Release);
        }
        if let Err(error) = self.cgroup.kill() {
            tracing::warn!(%error, cgroup = %self.cgroup.path().display(), "cgroup kill failed");
        }
    }

    fn infos(&self) -> Vec<ProcessInfo> {
        self.cgroup
            .procs()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|pid| proc::read_stat(pid).ok().flatten())
            .map(|stat| stat.info())
            .collect()
    }
}

impl LinuxUnit {
    /// Leader identity recorded at spawn; persist it for reconciliation.
    pub fn identity(&self) -> ProcessIdentity {
        self.inner.identity
    }

    /// The leader's identity and the boot it started in; persist it to find
    /// the run again after an executor restart.
    pub fn run_identity(&self) -> RunIdentity {
        RunIdentity {
            leader: self.inner.identity,
            boot_id: self.inner.boot_id.clone(),
        }
    }

    /// The unit's cgroup, which the metrics source reads.
    pub fn cgroup(&self) -> &Cgroup {
        &self.inner.cgroup
    }

    /// A run is not handed to another executor process on Linux: it keeps
    /// running in its cgroup and the successor finds it as an orphan.
    pub fn hand_to(&self, _pid: u32) -> io::Result<UnitHandles> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "hand-over is not supported on Linux; a restarted executor finds the run as an orphan",
        ))
    }

    /// The live processes of the cgroup, the leader included while it runs.
    pub async fn processes(&self) -> Result<Vec<ProcessInfo>, Error> {
        let inner = Arc::clone(&self.inner);
        tokio::task::spawn_blocking(move || inner.infos())
            .await
            .map_err(|error| Error::Integration(error.to_string()))
    }

    /// [`LinuxUnit::processes`] as identities.
    pub async fn job_members(&self) -> Result<Vec<ProcessIdentity>, Error> {
        Ok(self
            .processes()
            .await?
            .iter()
            .map(ProcessInfo::identity)
            .collect())
    }

    /// Linux runs have no windows.
    pub async fn visible_windows(&self) -> Result<u32, Error> {
        Ok(0)
    }

    /// The most memory the run held at once (`memory.peak` of its cgroup),
    /// exact even for a spike between samples and readable after the run
    /// exited, until the last handle drops.
    pub async fn peak_memory(&self) -> Result<u64, Error> {
        let inner = Arc::clone(&self.inner);
        tokio::task::spawn_blocking(move || inner.cgroup.memory_peak())
            .await
            .map_err(|error| Error::Integration(error.to_string()))??
            .ok_or_else(|| {
                Error::Unsupported("memory.peak needs Linux 5.19 and the memory controller".into())
            })
    }

    /// CPU time every process of the run used so far, exited ones included.
    pub async fn cpu_time(&self) -> Result<Duration, Error> {
        let inner = Arc::clone(&self.inner);
        tokio::task::spawn_blocking(move || inner.cgroup.cpu_usage())
            .await
            .map_err(|error| Error::Integration(error.to_string()))??
            .ok_or_else(|| Error::Unsupported("cpu.stat needs the cpu controller".into()))
    }

    /// Kills every process of the unit at once, without waiting; the
    /// supervisor then reports the exit as usual.
    pub fn terminate(&self) {
        self.inner.terminate();
    }

    /// Returns the report once the unit has fully finished, without waiting.
    pub fn exit_report(&self) -> Option<ExitReport> {
        self.inner.exit.borrow().clone()
    }

    /// Whether the leader has exited on its own, true before
    /// [`LinuxUnit::wait_report`] resolves (the report waits for the members
    /// outliving the leader).
    pub fn leader_exited(&self) -> bool {
        !self.inner.terminated.load(Ordering::Acquire)
            && self.inner.leader_exited.load(Ordering::Acquire)
    }

    /// Waits for the leader's exit, the grace for members outliving it and
    /// the final kill.
    pub async fn wait_report(&self) -> Result<ExitReport, Error> {
        let mut exit = self.inner.exit.subscribe();
        let report = exit
            .wait_for(Option::is_some)
            .await
            .map_err(|_| Error::Integration("unit supervisor vanished".into()))?;
        report
            .clone()
            .ok_or_else(|| Error::Integration("unit report missing".into()))
    }

    /// Stops the unit and returns its report, including escalation: the
    /// signal goes to every process of the cgroup, and what still runs at
    /// `policy.timeout` is killed with the cgroup. A repeated stop only
    /// shortens the timeout. Cancelling this future does not cancel the stop.
    pub async fn stop_with_report(&self, policy: StopPolicy) -> Result<ExitReport, Error> {
        let request = StopRequest {
            signal: policy.signal,
            timeout: policy.timeout,
        };
        // A closed channel means the supervisor ended; its report stands.
        let _ = self.inner.stops.send(request);
        let bound = policy
            .timeout
            .saturating_add(self.inner.timing.sweep_timeout * 2);
        match time::timeout(bound, self.wait_report()).await {
            Ok(report) => report,
            Err(_) => {
                tracing::warn!(
                    pid = self.inner.identity.pid,
                    "unit supervisor did not finish the stop; killing its cgroup"
                );
                self.inner.terminate();
                time::timeout(self.inner.timing.sweep_timeout * 2, self.wait_report())
                    .await
                    .map_err(|_| {
                        Error::Integration(format!(
                            "unit {} still running after stop",
                            self.inner.identity.pid
                        ))
                    })?
            }
        }
    }
}

impl fmt::Debug for LinuxUnit {
    /// Shows identity and state only; the spec and environment are never retained.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinuxUnit")
            .field("identity", &self.inner.identity)
            .field("exited", &self.inner.exit.borrow().is_some())
            .finish()
    }
}

#[async_trait]
impl Unit for LinuxUnit {
    /// See [`LinuxUnit::stop_with_report`].
    async fn stop(&self, policy: StopPolicy) -> Result<(), Error> {
        self.stop_with_report(policy).await.map(|_| ())
    }

    /// See [`LinuxUnit::wait_report`].
    async fn wait(&self) -> Result<ExitOutcome, Error> {
        Ok(self.wait_report().await?.outcome)
    }

    /// The cgroup's live processes now.
    async fn subjects(&self) -> Result<Vec<ProcessIdentity>, Error> {
        self.job_members().await
    }
}
