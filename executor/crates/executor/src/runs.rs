//! The run loop: turns `Offer` and `Stop` from the control plane into runs.
//! Each offered run is one task: store it, prepare it, wait for admission,
//! spawn it, follow it until it exits, times out or is stopped, and report
//! every step as an event through the store outbox.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU32, Ordering},
    },
    time::{Duration, SystemTime},
};

use devrounds_core::{
    DrError, JobSpec, LaunchSpec, StopPolicy,
    gate::{Release, StartSlot},
};
use devrounds_logs::LogOptions;
use devrounds_protocol::{
    EnvironmentReading, FinishReason, Offer, Orphan, RunEvent, RunJob, SecretEnv, ServerMessage,
};
use devrounds_store::{HandedRun, RunIdentity, Store, StoredRun};
use tokio::sync::{mpsc, watch};

use crate::{
    Sampler,
    admission::{Admission, AdmissionStep, DelayReason},
    capture,
    connection::MAX_MESSAGE,
    environment,
    isolation::{Isolation, NoneIsolation, PrepareError},
    log_watch::LiveLog,
    orphans::{OrphanDeps, follow_orphan},
    output::{LineSinks, LogCursor, OutputTail},
    platform::{ExitReport, Runner, Unit, UnitHandles},
    redact::Redactor,
    stall::{STALL_EVERY, StallWatch},
    telemetry::{RunTimes, RunTrace, Telemetry},
    workspace,
};

pub use crate::output::SegmentOptions;

/// How often a running run's visible windows are counted.
const WINDOWS_EVERY: Duration = Duration::from_secs(1);

/// What the run loop needs. `machine_env` is the executor's environment, of
/// which a run gets only its job's allowlist; it is never logged.
pub struct RunLoopDeps {
    pub store: Store,
    pub admission: Arc<Admission>,
    pub runner: Runner,
    /// The connection's `connected` flag.
    pub connected: watch::Receiver<bool>,
    /// Each run writes into `<runs_dir>/<run id>`.
    pub runs_dir: PathBuf,
    pub machine_env: BTreeMap<String, String>,
    /// How each run's output is cut into segments and shipped;
    /// [`run_log_options`] in production.
    pub log_options: SegmentOptions,
    /// Exports each run's spans; `None` (off) unless `otlp_endpoint` is set.
    pub telemetry: Option<Telemetry>,
    /// The connection's live queue ([`crate::connection::Connection::live`])
    /// and the runs its session wants: each watched run's new lines go there
    /// as `LogChunk`s for the web's log tail. `None` sends none.
    pub live: Option<LiveLog>,
}

/// Segments of at most 1 MiB or 30 s, compressed: a closed segment ships as
/// one `LogSegment` event, well under the 4 MiB frame limit as base64.
pub fn run_log_options() -> SegmentOptions {
    SegmentOptions {
        log: LogOptions {
            segment_bytes: 1 << 20,
            segment_age_ms: 30_000,
            compress: true,
            ..LogOptions::default()
        },
        max_event_bytes: MAX_MESSAGE,
    }
}

/// Runs offered to this machine. Clones share the runs.
#[derive(Clone)]
pub struct RunLoop {
    shared: Arc<Shared>,
}

struct Shared {
    store: Store,
    admission: Arc<Admission>,
    runner: Runner,
    connected: watch::Receiver<bool>,
    runs_dir: PathBuf,
    machine_env: Arc<BTreeMap<String, String>>,
    log_options: SegmentOptions,
    telemetry: Option<Telemetry>,
    live: Option<LiveLog>,
    /// Runs offered and not finished yet, each with its stop flag.
    active: Mutex<HashMap<String, watch::Sender<bool>>>,
    /// Active runs a `HelloAck` listed as withdrawn; their stop flag is set too.
    withdrawn: Mutex<HashSet<String>>,
    /// Runs with a live process.
    running: AtomicU32,
    /// The highest seq an `Ack` frame of this process acked. Unlike the
    /// store's ack, it never moves through `HelloAck.last_seq`, which also
    /// covers an event whose answer went out on a session that dropped.
    live_ack: watch::Sender<u64>,
    /// The pid of the successor executor once a hand-over to it was asked
    /// ([`RunLoop::hand_over`]): no Offer is taken any more, a run that has
    /// not spawned is dropped as if withdrawn and a running one is handed.
    handover: watch::Sender<Option<u32>>,
    /// Run tasks (offered or adopted, not orphans) not ended yet.
    tasks: watch::Sender<u32>,
    /// What each handed run left for the successor.
    handed: Mutex<Vec<Handed>>,
    /// The redactor of each run with a live process, for its terminal relay.
    redactors: Mutex<HashMap<String, Arc<Redactor>>>,
    /// The latest job reading of each run being sampled, for
    /// `MachineReport.jobs`.
    jobs: Mutex<HashMap<String, watch::Receiver<Option<RunJob>>>>,
}

/// One run handed to the successor executor: its store record, the job and
/// leader handles duplicated into the successor process, and its redactor,
/// which goes to the successor with the handles and never into the record.
#[derive(Debug, Clone)]
pub struct Handed {
    pub run: HandedRun,
    pub handles: UnitHandles,
    pub redactor: Arc<Redactor>,
}

/// How a run task's run went.
enum Outcome {
    Ended(Ending),
    /// Withdrawn, or dropped for a hand-over, before it spawned: no event.
    Dropped,
    /// Handed to the successor executor, which reports its ending.
    HandedOver,
}

/// How [`follow`] took the unit: spawned here with its start slot, or
/// adopted from a predecessor executor, which already reported `RunStarted`.
enum Start {
    Spawned(StartSlot),
    Adopted {
        cursor: Option<LogCursor>,
        started: SystemTime,
    },
}

/// Counts a run task while it lives.
struct TaskGuard<'a>(&'a watch::Sender<u32>);

impl<'a> TaskGuard<'a> {
    fn new(tasks: &'a watch::Sender<u32>) -> Self {
        tasks.send_modify(|count| *count += 1);
        Self(tasks)
    }
}

impl Drop for TaskGuard<'_> {
    fn drop(&mut self) {
        self.0.send_modify(|count| *count = count.saturating_sub(1));
    }
}

/// How a run ended, before it becomes `RunFinished`.
struct Ending {
    reason: FinishReason,
    exit_code: Option<i64>,
    peak: u64,
    p95: u64,
    p50: u64,
    cpu_seconds: f64,
    swept: u32,
    visible_windows: u32,
    tail: Vec<String>,
    summary: Option<String>,
    // Boxed: an Ending is the Err of the run steps, and clippy caps its size.
    returned: Box<Returned>,
}

/// What a run hands back besides how it ended.
#[derive(Default)]
struct Returned {
    /// Feature `run-result`.
    result: Option<serde_json::Value>,
    /// Feature `capture`.
    capture: Option<String>,
}

impl Ending {
    /// The ending with every injected value redacted from what it reports.
    fn redacted(mut self, redactor: &Redactor) -> Self {
        if !redactor.is_empty() {
            for line in &mut self.tail {
                *line = redactor.redact(line);
            }
            self.summary = self.summary.map(|summary| redactor.redact(&summary));
            let returned = &mut self.returned;
            returned.capture = returned.capture.take().map(|patch| redactor.redact(&patch));
            // Redacted as text: a value cut across a JSON escape is not
            // found, so the result is only as safe as the program's own
            // care; the marker stays valid JSON in any string.
            returned.result = returned.result.take().map(|result| {
                let text = result.to_string();
                let redacted = redactor.redact(&text);
                if redacted == text {
                    result
                } else {
                    serde_json::from_str(&redacted)
                        .unwrap_or_else(|_| serde_json::Value::String(redacted))
                }
            });
        }
        self
    }

    /// A run that never got a process.
    fn before_start(reason: FinishReason, summary: Option<String>) -> Self {
        Self {
            reason,
            exit_code: None,
            peak: 0,
            p95: 0,
            p50: 0,
            cpu_seconds: 0.0,
            swept: 0,
            visible_windows: 0,
            tail: Vec::new(),
            summary,
            returned: Box::default(),
        }
    }
}

impl RunLoop {
    pub fn new(deps: RunLoopDeps) -> Self {
        Self {
            shared: Arc::new(Shared {
                store: deps.store,
                admission: deps.admission,
                runner: deps.runner,
                connected: deps.connected,
                runs_dir: deps.runs_dir,
                machine_env: Arc::new(deps.machine_env),
                log_options: deps.log_options,
                telemetry: deps.telemetry,
                live: deps.live,
                active: Mutex::new(HashMap::new()),
                withdrawn: Mutex::new(HashSet::new()),
                running: AtomicU32::new(0),
                live_ack: watch::channel(0).0,
                handover: watch::channel(None).0,
                tasks: watch::channel(0).0,
                handed: Mutex::new(Vec::new()),
                redactors: Mutex::new(HashMap::new()),
                jobs: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// Hands every run to the executor process `successor`: takes no more
    /// Offers, drops the runs that have not spawned (the control plane offers
    /// them again to the successor's session), and for each running run
    /// reads its output so far, duplicates its job and leader handles into
    /// `successor` and writes its hand-over record, all in one store
    /// transaction. Waits at most `wait` for the run tasks; one still busy
    /// then is not handed and the successor finds it as an orphan. Orphans
    /// this process follows are not handed either: they stay in the store.
    /// Nothing here can be undone: once called, this process only exits.
    pub async fn hand_over(&self, successor: u32, wait: Duration) -> Result<Vec<Handed>, DrError> {
        self.shared.handover.send_replace(Some(successor));
        let mut tasks = self.shared.tasks.subscribe();
        if tokio::time::timeout(wait, tasks.wait_for(|count| *count == 0))
            .await
            .is_err()
        {
            tracing::warn!(
                left = *tasks.borrow(),
                "run tasks still busy at the hand-over; they stay for the successor as orphans"
            );
        }
        let handed = std::mem::take(
            &mut *self
                .shared
                .handed
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        );
        self.shared
            .store
            .write_handover(handed.iter().map(|handed| handed.run.clone()).collect())
            .await?;
        Ok(handed)
    }

    /// Follows run `stored`, which a predecessor executor handed over with
    /// `handed` and the handles it duplicated into this process, until it
    /// ends, then reports it as a run spawned here would be. Its timeout
    /// counts from the leader's start; its output is read on from the
    /// hand-over cursor, and `redactor` (the predecessor's, see
    /// [`Handed::redactor`]) redacts it and its ending as before. Refused (the
    /// run stays for the orphan pass) when the handles are not that run's job
    /// and leader. Call before the session exists, like
    /// [`RunLoop::report_orphans`].
    pub fn adopt(
        &self,
        stored: StoredRun,
        handed: &HandedRun,
        handles: UnitHandles,
        redactor: Redactor,
    ) -> Result<(), devrounds_core::Error> {
        let redactor = Arc::new(redactor);
        let identity = devrounds_core::RunIdentity {
            leader: devrounds_core::ProcessIdentity {
                pid: handed.identity.pid,
                sid: 0,
                start_time: handed.identity.start_time,
            },
            boot_id: handed.identity.boot_id.clone(),
        };
        let unit = self.shared.runner.adopt_unit(handles, &identity)?;
        let cursor = serde_json::from_str::<LogCursor>(&handed.log_cursor)
            .inspect_err(|error| {
                tracing::warn!(run = %stored.run_id, %error, "hand-over cursor unreadable; the run's output does not ship");
            })
            .ok();
        let started = filetime_to_system(handed.identity.start_time);
        let (stop, stopped) = watch::channel(false);
        self.active().insert(stored.run_id.clone(), stop);
        let shared = Arc::clone(&self.shared);
        tokio::spawn(async move {
            let _task = TaskGuard::new(&shared.tasks);
            let run = stored.run_id.clone();
            tracing::info!(%run, "run adopted from the previous executor process");
            let output = devrounds_core::RunOutput {
                stdout: stored.run_dir.join("stdout.raw"),
                stderr: stored.run_dir.join("stderr.raw"),
            };
            shared.running.fetch_add(1, Ordering::SeqCst);
            let followed = follow(
                &shared,
                &run,
                &stored.job,
                unit,
                Start::Adopted { cursor, started },
                Launch {
                    output,
                    environment: None,
                    redactor: Arc::clone(&redactor),
                },
                stopped,
            )
            .await;
            shared.running.fetch_sub(1, Ordering::SeqCst);
            match followed {
                Outcome::Ended(ending) => {
                    report_finished(&shared, &run, ending.redacted(&redactor)).await;
                }
                _ => finish_task(&shared, &run),
            }
        });
        Ok(())
    }

    /// The redactor of run `run` while its process lives: what its terminal
    /// relay redacts. `None` for a run with no live process here.
    pub fn redactor(&self, run: &str) -> Option<Arc<Redactor>> {
        self.shared
            .redactors
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(run)
            .cloned()
    }

    /// Runs with a live process, for `MachineReport.running`.
    pub fn running(&self) -> u32 {
        self.shared.running.load(Ordering::SeqCst)
    }

    /// Each sampled run's job at its latest sample, for `MachineReport.jobs`
    /// (feature `run-jobs`), ordered by run; a run not sampled yet is left out.
    pub fn jobs(&self) -> Vec<RunJob> {
        let mut jobs: Vec<RunJob> = self
            .shared
            .jobs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .filter_map(|job| job.borrow().clone())
            .collect();
        jobs.sort_by(|a, b| a.run.cmp(&b.run));
        jobs
    }

    /// Acts on one control plane message; returns at once. `Offer` starts a
    /// run task (a repeated offer of a run still active or known to the
    /// store is ignored), `Stop` asks an active run or orphan to stop (an
    /// unknown run is ignored). `HelloAck.withdrawn` stops each active run it
    /// names: one that has not spawned is dropped without an event (the
    /// control plane already ended it and requeued its job, so an answer
    /// would only be refused), one that has is stopped as for a Stop cancel;
    /// an unknown run is ignored. The connection hands `HelloAck` over before
    /// it reports connected, so no withdrawn run spawns on that session. Must
    /// be called inside a tokio runtime.
    pub fn handle(&self, message: ServerMessage) {
        match message {
            ServerMessage::HelloAck(ack) => {
                let active = self.active();
                for run in ack.withdrawn {
                    let Some(flag) = active.get(&run) else {
                        tracing::debug!(%run, "withdrawn run not active ignored");
                        continue;
                    };
                    tracing::warn!(%run, "the control plane withdrew this run; stopping it");
                    self.shared
                        .withdrawn
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .insert(run);
                    flag.send_replace(true);
                }
            }
            ServerMessage::Offer(offer) => {
                if self.shared.handover.borrow().is_some() {
                    tracing::info!(run = %offer.run, "offer during a hand-over ignored; the successor gets it again");
                    return;
                }
                let mut active = self.active();
                if active.contains_key(&offer.run) {
                    tracing::warn!(run = %offer.run, "offer of a run already active ignored");
                    return;
                }
                let (stop, stopped) = watch::channel(false);
                active.insert(offer.run.clone(), stop);
                drop(active);
                tokio::spawn(run_task(Arc::clone(&self.shared), *offer, stopped));
            }
            ServerMessage::Stop(stop) => match self.active().get(&stop.run) {
                Some(flag) => {
                    flag.send_replace(true);
                }
                None => tracing::debug!(run = %stop.run, "stop of a run not active ignored"),
            },
            ServerMessage::Ack(ack) => {
                self.shared.live_ack.send_if_modified(|seq| {
                    let moved = ack.seq > *seq;
                    *seq = (*seq).max(ack.seq);
                    moved
                });
            }
            _ => {}
        }
    }

    /// Reports what [`crate::orphans::scan_orphans`] found as one `Orphans`
    /// event and follows each orphan
    /// ([`crate::orphans::follow_orphan`]); nothing when there are none. Call
    /// it once at start, before the session can offer anything. An orphan
    /// counts as active, so an Offer of it is ignored and a Stop of it applies
    /// its job type's kill policy.
    pub async fn report_orphans(&self, orphans: Vec<(StoredRun, bool)>) -> Result<(), DrError> {
        if orphans.is_empty() {
            return Ok(());
        }
        let runs = orphans
            .iter()
            .map(|(stored, alive)| Orphan {
                run: stored.run_id.clone(),
                alive: *alive,
            })
            .collect();
        let reported = self
            .shared
            .store
            .append_event(RunEvent::Orphans { runs })
            .await?;
        for (stored, alive) in orphans {
            tracing::warn!(run = %stored.run_id, alive, "run of a previous executor process reported as an orphan");
            let (stop, stopped) = watch::channel(false);
            self.active().insert(stored.run_id.clone(), stop);
            let shared = Arc::clone(&self.shared);
            tokio::spawn(async move {
                let run = stored.run_id.clone();
                let deps = OrphanDeps {
                    store: &shared.store,
                    runner: &shared.runner,
                    log_options: &shared.log_options,
                    live_ack: shared.live_ack.subscribe(),
                };
                follow_orphan(deps, stored, alive, reported, stopped).await;
                shared
                    .active
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .remove(&run);
            });
        }
        Ok(())
    }

    fn active(&self) -> std::sync::MutexGuard<'_, HashMap<String, watch::Sender<bool>>> {
        self.shared
            .active
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

async fn run_task(shared: Arc<Shared>, offer: Offer, stopped: watch::Receiver<bool>) {
    let _task = TaskGuard::new(&shared.tasks);
    let run = offer.run.clone();
    // The control plane re-sends the Offer of every run it still sees
    // offered after each Hello, so the Offer of a run this store knows (in
    // flight, or ended with events not applied yet) is a repeat.
    match shared.store.knows_run(&run).await {
        Ok(false) => {}
        known => {
            if let Err(error) = known {
                tracing::error!(%run, %error, "offer not checked against the store; ignored");
            } else {
                tracing::info!(%run, "offer of a run already known ignored");
            }
            shared
                .active
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .remove(&run);
            return;
        }
    }
    // Only what the spans need, and only when they are exported.
    let traced = shared
        .telemetry
        .as_ref()
        .map(|_| (offer.trace_parent.clone(), offer.job.job_type.clone()));
    let mut times = RunTimes {
        offered: SystemTime::now(),
        admitted: None,
        started: None,
    };
    let ending = match run_once(&shared, offer, stopped, &mut times).await {
        Outcome::Ended(ending) => ending,
        Outcome::Dropped => {
            drop_withdrawn(&shared, &run).await;
            return;
        }
        // Its store row stays: the successor adopts the run from it.
        Outcome::HandedOver => {
            finish_task(&shared, &run);
            return;
        }
    };
    if let (Some(telemetry), Some((trace_parent, job_type))) = (&shared.telemetry, &traced) {
        telemetry.export_run(&RunTrace {
            run: &run,
            job_type,
            trace_parent: trace_parent.as_deref(),
            times,
            finished: SystemTime::now(),
            reason: ending.reason,
            exit_code: ending.exit_code,
        });
    }
    report_finished(&shared, &run, ending).await;
}

/// Appends `RunFinished`, then forgets the run and ends its task.
async fn report_finished(shared: &Shared, run: &str, ending: Ending) {
    let stored = emit(
        &shared.store,
        RunEvent::RunFinished {
            run: run.to_owned(),
            reason: ending.reason,
            exit_code: ending.exit_code,
            peak: ending.peak,
            p95: ending.p95,
            p50: ending.p50,
            cpu_seconds: ending.cpu_seconds,
            swept: ending.swept,
            visible_windows: ending.visible_windows,
            tail: ending.tail,
            summary: ending.summary,
            result: ending.returned.result,
            capture: ending.returned.capture,
        },
    )
    .await;
    // After RunFinished is in the outbox: a crash in between leaves the run in
    // flight for the next start to look at, never a run nobody reports. For
    // the same reason a RunFinished that was not stored keeps the run.
    if !stored {
        tracing::error!(%run, "RunFinished not stored; the run stays in the store");
    } else if let Err(error) = shared.store.forget_run(run).await {
        tracing::warn!(%run, %error, "finished run not removed from the store");
    }
    finish_task(shared, run);
}

/// Takes a run that ended off the active and withdrawn sets.
fn finish_task(shared: &Shared, run: &str) {
    shared
        .withdrawn
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .remove(run);
    shared
        .active
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .remove(run);
}

/// Forgets a withdrawn run that never spawned: no event, no run directory,
/// no store row, as if it had never been offered here.
async fn drop_withdrawn(shared: &Shared, run: &str) {
    tracing::info!(%run, "withdrawn run dropped before it spawned");
    let run_dir = shared.runs_dir.join(run);
    let removed = tokio::task::spawn_blocking(move || match std::fs::remove_dir_all(&run_dir) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    })
    .await;
    if let Ok(Err(error)) = removed {
        tracing::warn!(%run, %error, "run directory of a withdrawn run not removed");
    }
    if let Err(error) = shared.store.forget_run(run).await {
        tracing::warn!(%run, %error, "withdrawn run not removed from the store");
    }
    finish_task(shared, run);
}

/// The ending of a run stopped before it spawned; `None` when it was
/// withdrawn, which ends it without a `RunFinished`.
fn stopped_before_spawn(shared: &Shared, run: &str) -> Outcome {
    let withdrawn = shared
        .withdrawn
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .contains(run);
    if withdrawn {
        Outcome::Dropped
    } else {
        Outcome::Ended(Ending::before_start(FinishReason::Stopped, None))
    }
}

/// Resolves with the successor's pid once a hand-over was asked for.
async fn handover_asked(handover: &mut watch::Receiver<Option<u32>>) -> u32 {
    let asked = handover
        .wait_for(Option::is_some)
        .await
        .map(|pid| pid.unwrap_or_default());
    match asked {
        Ok(pid) => pid,
        Err(_) => std::future::pending().await,
    }
}

/// Resolves once a stop was asked for; never if the flag's sender is gone.
async fn stop_asked(stopped: &mut watch::Receiver<bool>) {
    if stopped.wait_for(|stop| *stop).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// Appends `event`; false (logged) when the store refused it.
async fn emit(store: &Store, event: RunEvent) -> bool {
    match store.append_event(event).await {
        Ok(_) => true,
        Err(error) => {
            tracing::error!(%error, "run event not stored");
            false
        }
    }
}

/// Run ids name directories, so only letters, digits, `-` and `_`.
fn usable_run_id(run: &str) -> bool {
    !run.is_empty()
        && run.len() <= 100
        && run
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Fills `times` as the run reaches admission and its spawn. `Dropped` for a
/// withdrawn run stopped before it spawned (see [`RunLoop::handle`]) and for
/// one a hand-over caught before it spawned. The Offer's secrets go into the
/// launch spec and are dropped (zeroed) once it is built; what they leave is
/// the redactor, applied to the run's output as it ships and to its ending.
async fn run_once(
    shared: &Shared,
    offer: Offer,
    stopped: watch::Receiver<bool>,
    times: &mut RunTimes,
) -> Outcome {
    let redactor = Arc::new(Redactor::new(&offer.secret_env));
    let (offer, made) = match reserve_workspace(shared, offer).await {
        Ok(reserved) => reserved,
        Err(ending) => return Outcome::Ended(ending.redacted(&redactor)),
    };
    let run = offer.run.clone();
    let outcome = run_offer(
        shared,
        offer,
        stopped,
        times,
        Arc::clone(&redactor),
        made.as_ref(),
    )
    .await;
    // A handed-over run goes on in the successor, in this checkout.
    if let (Some(made), false) = (&made, matches!(outcome, Outcome::HandedOver)) {
        let run_dir = shared.runs_dir.join(&run);
        workspace::remove(
            &shared.runner,
            &made.spec,
            &made.paths,
            &shared.machine_env,
            &run_dir,
        )
        .await;
    }
    match outcome {
        Outcome::Ended(ending) => Outcome::Ended(ending.redacted(&redactor)),
        other => other,
    }
}

/// A run's workspace (feature `workspace`): its spec, directories and the
/// secrets only its commands get.
struct MadeWorkspace {
    spec: devrounds_core::WorkspaceSpec,
    paths: workspace::Paths,
    secrets: Vec<SecretEnv>,
}

/// For a job by repository: makes the run's empty checkout directory, points
/// the job's cwd at it (the run is prepared there before the checkout fills
/// it, after admission) and takes the workspace's secrets out of the Offer.
async fn reserve_workspace(
    shared: &Shared,
    mut offer: Offer,
) -> Result<(Offer, Option<MadeWorkspace>), Ending> {
    let Some(spec) = offer.job.workspace.clone() else {
        return Ok((offer, None));
    };
    let refused = |summary: String| Ending::before_start(FinishReason::SpawnFailed, Some(summary));
    if !usable_run_id(&offer.run) {
        return Err(refused(format!(
            "run id {:?} is not a usable directory name",
            offer.run
        )));
    }
    let paths = workspace::paths(&shared.runs_dir, &offer.run, &spec).map_err(refused)?;
    let reserving = paths.clone();
    tokio::task::spawn_blocking(move || workspace::reserve(&reserving))
        .await
        .map_err(|error| error.to_string())
        .and_then(|reserved| reserved)
        .map_err(|summary| Ending::before_start(FinishReason::Infra, Some(summary)))?;
    offer.job.cwd = paths.checkout.to_string_lossy().into_owned();
    let (run_secrets, secrets) =
        workspace::split_secrets(std::mem::take(&mut offer.secret_env), Some(&spec));
    offer.secret_env = run_secrets;
    Ok((
        offer,
        Some(MadeWorkspace {
            spec,
            paths,
            secrets,
        }),
    ))
}

async fn run_offer(
    shared: &Shared,
    offer: Offer,
    mut stopped: watch::Receiver<bool>,
    times: &mut RunTimes,
    redactor: Arc<Redactor>,
    made: Option<&MadeWorkspace>,
) -> Outcome {
    let Offer {
        run,
        job,
        memory_need,
        secret_env,
        ..
    } = offer;
    if !usable_run_id(&run) {
        let summary = format!("run id {run:?} is not a usable directory name");
        return Outcome::Ended(Ending::before_start(
            FinishReason::SpawnFailed,
            Some(summary),
        ));
    }
    let run_dir = shared.runs_dir.join(&run);
    let stored = StoredRun {
        run_id: run.clone(),
        job: job.clone(),
        state: "offered".to_owned(),
        identity: None,
        run_dir: run_dir.clone(),
        members: Vec::new(),
    };
    if let Err(error) = shared.store.put_run(stored).await {
        return Outcome::Ended(Ending::before_start(
            FinishReason::Infra,
            Some(error.to_string()),
        ));
    }
    let spec = match prepare(shared, &run, &job, secret_env, run_dir).await {
        Ok(spec) => spec,
        Err(ending) => return Outcome::Ended(ending),
    };

    let mut handover = shared.handover.subscribe();
    let admitted = tokio::select! {
        biased;
        _ = handover_asked(&mut handover) => return Outcome::Dropped,
        slot = admit(shared, &run, &job, memory_need, &mut stopped) => slot,
    };
    let Some(slot) = admitted else {
        return stopped_before_spawn(shared, &run);
    };

    // Spawn only on a live session. Store::raise_floor (Task 12) detects a
    // control plane that lost its events from HelloAck.last_seq, so the
    // events of a run must not run ahead of the first HelloAck.
    let mut connected = shared.connected.clone();
    tokio::select! {
        biased;
        () = stop_asked(&mut stopped) => {
            slot.release(Release::Failed);
            return stopped_before_spawn(shared, &run);
        }
        _ = handover_asked(&mut handover) => {
            slot.release(Release::Failed);
            return Outcome::Dropped;
        }
        ready = connected.wait_for(|connected| *connected) => {
            if ready.is_err() {
                slot.release(Release::Failed);
                return Outcome::Ended(Ending::before_start(FinishReason::Infra, Some("the connection ended".to_owned())));
            }
        }
    }
    emit(&shared.store, RunEvent::Admitted { run: run.clone() }).await;
    times.admitted = Some(SystemTime::now());

    // Inside the run's slot, so admission counts the fetch as part of the run.
    if let Some(made) = made {
        let run_dir = shared.runs_dir.join(&run);
        let checkout = workspace::make(
            &shared.runner,
            &made.spec,
            &made.paths,
            &shared.machine_env,
            &made.secrets,
            &run_dir,
        )
        .await;
        if let Err(summary) = checkout {
            slot.release(Release::Failed);
            return Outcome::Ended(Ending::before_start(
                FinishReason::SpawnFailed,
                Some(summary),
            ));
        }
    }

    // Inside the run's slot, so admission counts the probe as part of the run.
    let environment = match &job.environment_probe {
        Some(probe) => {
            let run_dir = shared.runs_dir.join(&run);
            Some(environment::read(&shared.runner, probe, &spec.cwd, &spec.env, &run_dir).await)
        }
        None => None,
    };
    // What the job's capture reads its patch with, taken before the spec goes
    // to the runner. `None` for the outputs when a before command failed.
    let capture = match &job.capture {
        Some(capture) => {
            let run_dir = shared.runs_dir.join(&run);
            let before =
                capture::run_before(&shared.runner, capture, &spec.cwd, &spec.env, &run_dir).await;
            before.map(|before| (capture, before, spec.cwd.clone(), spec.env.clone()))
        }
        None => None,
    };
    let launch = Launch {
        output: spec.output.clone(),
        environment,
        redactor,
    };
    // Not cancellation safe, so never raced against a stop: a stop asked
    // meanwhile is seen once the unit exists.
    let unit = match shared.runner.spawn_unit(spec).await {
        Ok(unit) => unit,
        Err(error) => {
            slot.release(Release::Failed);
            let summary = format!("{} could not start: {error}", job.program);
            return Outcome::Ended(Ending::before_start(
                FinishReason::SpawnFailed,
                Some(summary),
            ));
        }
    };
    #[cfg(target_os = "linux")]
    if let Some(isolation) = &job.isolation
        && let Err(error) = crate::container::limit(unit.cgroup().path(), isolation)
    {
        tracing::warn!(run = %run, %error, "container limits not set");
    }
    times.started = Some(SystemTime::now());
    shared.running.fetch_add(1, Ordering::SeqCst);
    let mut outcome = follow(
        shared,
        &run,
        &job,
        unit,
        Start::Spawned(slot),
        launch,
        stopped,
    )
    .await;
    shared.running.fetch_sub(1, Ordering::SeqCst);
    if job.isolation.is_some() {
        let (run, env) = (run.clone(), Arc::clone(&shared.machine_env));
        let _ = tokio::task::spawn_blocking(move || crate::container::cleanup(&run, &env)).await;
    }
    if let (Outcome::Ended(ending), Some((capture, before, cwd, env))) = (&mut outcome, capture) {
        let run_dir = shared.runs_dir.join(&run);
        ending.returned.capture =
            capture::run_after(&shared.runner, capture, &before, &cwd, &env, &run_dir).await;
    }
    outcome
}

/// The run directory and the launch spec, off the async threads.
async fn prepare(
    shared: &Shared,
    run: &str,
    job: &JobSpec,
    secrets: Vec<SecretEnv>,
    run_dir: PathBuf,
) -> Result<LaunchSpec, Ending> {
    let env = Arc::clone(&shared.machine_env);
    let (run, job) = (run.to_owned(), job.clone());
    // Moved in, so the values drop (and are zeroed) on the blocking thread
    // once the launch spec holds them.
    let prepared = tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&run_dir).map_err(|error| {
            let summary = format!("run directory {} not created: {error}", run_dir.display());
            Ending::before_start(FinishReason::Infra, Some(summary))
        })?;
        let mut spec = NoneIsolation
            .prepare(&run, &job, &secrets, &run_dir, &env)
            .map_err(|PrepareError::Environment { summary }| {
                Ending::before_start(FinishReason::SpawnFailed, Some(summary))
            })?;
        // With the run's own environment, which names the files' directories.
        crate::json_set::apply(&job.json_set, &spec.env).map_err(|reason| {
            Ending::before_start(
                FinishReason::SpawnFailed,
                Some(format!("json_set {reason}")),
            )
        })?;
        crate::run_io::write_files(&run_dir, &job.files).map_err(|reason| {
            Ending::before_start(
                FinishReason::SpawnFailed,
                Some(format!("run files refused: {reason}")),
            )
        })?;
        if job.expect_result {
            crate::run_io::prepare_out(&run_dir)
                .map_err(|reason| Ending::before_start(FinishReason::Infra, Some(reason)))?;
        }
        if let Some(isolation) = &job.isolation {
            container_launch(&mut spec, &run, &job, isolation, &secrets, &run_dir, &env)?;
            return Ok(spec);
        }
        if let Some(session) = &job.agent_session {
            session_launch(&mut spec, session, &secrets, &run_dir)?;
        }
        if let Some(pty) = job.pty {
            pty_launch(&mut spec, pty, &run_dir)?;
        }
        Ok(spec)
    })
    .await;
    prepared.unwrap_or_else(|error| {
        Err(Ending::before_start(
            FinishReason::Infra,
            Some(format!("prepare failed: {error}")),
        ))
    })
}

/// The variable holding a run's hub token, which never enters a container.
const HUB_TOKEN_VAR: &str = "DEVROUNDS_HUB_TOKEN";

/// Feature `isolation`: a command runs as `podman run` of itself; an agent
/// session runs on the host and puts its tools in a container it starts from
/// the plan written next to its spec ([`crate::container`]). The control plane
/// refuses a terminal in a container, so `pty` never meets it.
fn container_launch(
    spec: &mut LaunchSpec,
    run: &str,
    job: &JobSpec,
    isolation: &devrounds_core::IsolationSpec,
    secrets: &[SecretEnv],
    run_dir: &std::path::Path,
    machine_env: &BTreeMap<String, String>,
) -> Result<(), Ending> {
    let refused = |summary: String| Ending::before_start(FinishReason::SpawnFailed, Some(summary));
    if !crate::container::can_contain() {
        return Err(refused("this machine cannot run containers".to_owned()));
    }
    let Some(session) = &job.agent_session else {
        return crate::container::command_launch(spec, run, isolation, run_dir, machine_env)
            .map_err(refused);
    };
    #[cfg(target_os = "linux")]
    {
        let mut hidden = vec![HUB_TOKEN_VAR];
        hidden.extend(session.credential_env.as_deref());
        let plan = crate::container::session_plan(spec, run, isolation, &hidden, machine_env)
            .map_err(refused)?;
        session_launch(spec, session, secrets, run_dir)?;
        let file = run_dir.join(devrounds_agent_session::CONTAINER_FILE);
        let text = serde_json::to_vec(&plan).map_err(|error| refused(error.to_string()))?;
        std::fs::write(&file, text)
            .map_err(|error| refused(format!("{} not written: {error}", file.display())))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (session, secrets, HUB_TOKEN_VAR);
        Err(refused(
            "an agent session runs in a container only on Linux".to_owned(),
        ))
    }
}

/// Feature `agent-session`: the run's process is this executable driving the
/// session (`devrounds_agent_session::session_main`), in the job's directory
/// with the run's environment, so timeout, stop, stall and orphan handling
/// are a plain run's. The spec goes in a file of the run directory: a prompt
/// may not fit the command line, and it holds no secret. The model credential
/// is only ever one of the Offer's `secret_env` variables (P4-T01), which the
/// redactor already covers in what the session prints; any other variable
/// would be a credential the run's redaction does not know, so it is refused.
fn session_launch(
    spec: &mut LaunchSpec,
    session: &devrounds_core::AgentSession,
    secrets: &[SecretEnv],
    run_dir: &std::path::Path,
) -> Result<(), Ending> {
    let infra = |summary: String| Ending::before_start(FinishReason::Infra, Some(summary));
    if let Some(name) = &session.credential_env
        && !secrets
            .iter()
            .any(|secret| secret.name.eq_ignore_ascii_case(name))
    {
        let summary = format!("the model credential {name} is not one of the run's secrets");
        return Err(Ending::before_start(
            FinishReason::SpawnFailed,
            Some(summary),
        ));
    }
    let file = run_dir.join(devrounds_agent_session::SPEC_FILE);
    let text = serde_json::to_vec(session).map_err(|error| infra(error.to_string()))?;
    std::fs::write(&file, text)
        .map_err(|error| infra(format!("{} not written: {error}", file.display())))?;
    let exe = std::env::current_exe()
        .map_err(|error| infra(format!("this executable's path: {error}")))?;
    spec.program = exe.display().to_string();
    spec.args = vec![
        devrounds_agent_session::SESSION_ARG.to_owned(),
        file.display().to_string(),
    ];
    Ok(())
}

/// Feature `pty`: the run's leader is this executable hosting a pseudo
/// console (`devrounds_pty::host_main`) that starts the job's program in it.
/// The host is the run as far as timeout, stop, stall, orphans and the
/// hand-over go; the program is in the run's job like any child. The spec
/// file holds the program, its arguments and the host's pipe, no secret.
fn pty_launch(
    spec: &mut LaunchSpec,
    pty: devrounds_core::PtySpec,
    run_dir: &std::path::Path,
) -> Result<(), Ending> {
    let infra = |summary: String| Ending::before_start(FinishReason::Infra, Some(summary));
    let host = devrounds_pty::HostSpec {
        program: std::mem::take(&mut spec.program),
        args: std::mem::take(&mut spec.args),
        cols: pty.cols,
        rows: pty.rows,
        pipe: devrounds_pty::pipe_name(run_dir),
    };
    let file = run_dir.join(devrounds_pty::SPEC_FILE);
    let text = serde_json::to_vec(&host).map_err(|error| infra(error.to_string()))?;
    std::fs::write(&file, text)
        .map_err(|error| infra(format!("{} not written: {error}", file.display())))?;
    let exe = std::env::current_exe()
        .map_err(|error| infra(format!("this executable's path: {error}")))?;
    spec.program = exe.display().to_string();
    spec.args = vec![
        devrounds_pty::HOST_ARG.to_owned(),
        file.display().to_string(),
    ];
    Ok(())
}

/// Waits for a start slot, reporting each `Delayed`. `None` when a stop came
/// first; the run then left the queue.
async fn admit(
    shared: &Shared,
    run: &str,
    job: &JobSpec,
    need: u64,
    stopped: &mut watch::Receiver<bool>,
) -> Option<StartSlot> {
    let mut admitting = shared.admission.admit(run, &job.job_type, need);
    loop {
        let step = tokio::select! {
            biased;
            () = stop_asked(stopped) => return None,
            step = admitting.next() => step,
        };
        match step {
            AdmissionStep::Admitted(slot) => return Some(slot),
            AdmissionStep::Delayed {
                reason,
                position,
                need,
                available,
            } => {
                let event = RunEvent::Delayed {
                    run: run.to_owned(),
                    reason: match reason {
                        DelayReason::Memory => devrounds_protocol::DelayReason::Memory,
                        DelayReason::Concurrency => devrounds_protocol::DelayReason::Concurrency,
                        DelayReason::MemoryCritical => {
                            devrounds_protocol::DelayReason::MemoryCritical
                        }
                    },
                    position: u32::try_from(position).unwrap_or(u32::MAX),
                    need,
                    available,
                };
                emit(&shared.store, event).await;
            }
        }
    }
}

/// The probe ran with the run's environment, secrets included, so its reading
/// is redacted as the run's output is. An output that is no longer JSON once
/// redacted is dropped.
fn redacted_reading(mut reading: EnvironmentReading, redactor: &Redactor) -> EnvironmentReading {
    if redactor.is_empty() {
        return reading;
    }
    reading.error = reading.error.map(|error| redactor.redact(&error));
    reading.output = reading
        .output
        .and_then(|output| serde_json::from_str(&redactor.redact(&output.to_string())).ok());
    reading
}

/// What a run carries into [`follow`] from before its spawn.
struct Launch {
    output: devrounds_core::RunOutput,
    /// The job's environment probe reading, for `RunStarted`; `None` for an
    /// adopted run, whose `RunStarted` the previous process sent.
    environment: Option<EnvironmentReading>,
    /// What is redacted from everything the run reports.
    redactor: Arc<Redactor>,
}

/// From the unit to its ending: identity, sampling and output, then its
/// exit, its timeout, a stop, a stall or a hand-over to a successor executor.
async fn follow(
    shared: &Shared,
    run: &str,
    job: &JobSpec,
    unit: Arc<Unit>,
    start: Start,
    Launch {
        output,
        environment,
        redactor,
    }: Launch,
    mut stopped: watch::Receiver<bool>,
) -> Outcome {
    let _redactor = RedactorEntry::new(shared, run, &redactor);
    let timeout_s = Duration::from_secs(job.timeout_s.into());
    let (slot, resume, timeout) = match start {
        Start::Spawned(slot) => {
            let identity = unit.run_identity();
            let stored = RunIdentity {
                pid: identity.leader.pid,
                start_time: identity.leader.start_time,
                boot_id: identity.boot_id.clone(),
            };
            if let Err(error) = shared.store.set_identity(run, stored).await {
                tracing::warn!(%run, %error, "run identity not stored");
            }
            emit(
                &shared.store,
                RunEvent::RunStarted {
                    run: run.to_owned(),
                    pid: identity.leader.pid,
                    start_time: identity.leader.start_time,
                    boot_id: identity.boot_id,
                    environment: environment.map(|reading| redacted_reading(reading, &redactor)),
                },
            )
            .await;
            (Some(slot), None, timeout_s)
        }
        // The timeout counts from the leader's start, not from the adoption.
        Start::Adopted { cursor, started } => {
            let elapsed = SystemTime::now()
                .duration_since(started)
                .unwrap_or_default();
            (None, cursor, timeout_s.saturating_sub(elapsed))
        }
    };
    // Nothing reads the samples yet; the sampler ignores a closed channel.
    let (samples, _) = mpsc::unbounded_channel();
    let sampler =
        Sampler::spawn_recording(run, Arc::clone(&unit), slot, samples, shared.store.clone());
    let _job = JobEntry::new(shared, run, sampler.job());
    let output_files = [output.stdout.clone(), output.stderr.clone()];
    let tail = OutputTail::spawn(
        run.to_owned(),
        output,
        shared.store.clone(),
        shared.runs_dir.join(run).join("segments"),
        shared.log_options.clone(),
        LineSinks {
            redactor: Arc::clone(&redactor),
            live: shared.live.clone(),
        },
        resume,
    );

    let timeout = tokio::time::sleep(timeout);
    tokio::pin!(timeout);
    let mut windows = tokio::time::interval(WINDOWS_EVERY);
    let mut visible_windows = 0;
    let stall_limit = job
        .stall_s
        .filter(|seconds| *seconds > 0)
        .map(|seconds| Duration::from_secs(seconds.into()));
    let mut stall =
        stall_limit.map(|limit| StallWatch::new(limit, tokio::time::Instant::now().into_std()));
    let mut stall_looks = tokio::time::interval(STALL_EVERY);
    let mut stall_summary = None;
    let mut handover = shared.handover.subscribe();
    let (reason, report) = loop {
        tokio::select! {
            biased;
            report = unit.wait_report() => break (FinishReason::Exited, report),
            () = &mut timeout => {
                // A leader that exited before the timer, its report still
                // waiting for members outliving it (up to the exit grace) or
                // for a supervisor starved by load, ended in time: its exit
                // is the outcome, not a timeout with exit code 0 (P4-T26).
                if unit.leader_exited() {
                    break (FinishReason::Exited, unit.wait_report().await);
                }
                break (FinishReason::Timeout, unit.stop_with_report(StopPolicy::default()).await);
            }
            () = stop_asked(&mut stopped) => {
                break (FinishReason::Stopped, unit.stop_with_report(StopPolicy::default()).await);
            }
            _ = stall_looks.tick(), if stall.is_some() => {
                let bytes = output_bytes(&output_files).await;
                // A CPU reading that fails counts as no CPU; the output still counts.
                let cpu = unit.cpu_time().await.unwrap_or_default();
                let now = tokio::time::Instant::now().into_std();
                if stall.as_mut().is_some_and(|watch| watch.observe(bytes, cpu, now)) {
                    let error = DrError::new("DR154", serde_json::json!({ "stall_s": job.stall_s }));
                    tracing::info!(%run, %error, "run stalled; stopping it");
                    let report = unit.stop_with_report(StopPolicy::default()).await;
                    stall_summary = Some(error.to_string());
                    break (FinishReason::Stalled, report);
                }
            }
            successor = handover_asked(&mut handover) => {
                hand(shared, run, &unit, sampler, tail, Arc::clone(&redactor), successor).await;
                return Outcome::HandedOver;
            }
            _ = windows.tick() => {
                if let Ok(count) = unit.visible_windows().await {
                    visible_windows = visible_windows.max(count);
                }
            }
        }
    };
    let summary = sampler.finish().await;
    let tail = tail.finish().await;
    let mut ending = Ending {
        reason,
        exit_code: None,
        peak: summary.footprint.peak,
        p95: summary.footprint.p95,
        p50: summary.footprint.p50,
        cpu_seconds: summary.cpu_seconds,
        swept: 0,
        visible_windows,
        tail,
        summary: stall_summary,
        returned: Box::default(),
    };
    match report {
        Ok(ExitReport { outcome, swept, .. }) => {
            ending.exit_code = outcome.code.map(i64::from);
            ending.swept = u32::try_from(swept.len()).unwrap_or(u32::MAX);
        }
        Err(error) => {
            ending.reason = FinishReason::Infra;
            ending.summary = Some(format!("the run's exit could not be read: {error}"));
        }
    }
    // Only a run that succeeded owes a result; a failed one keeps the failure
    // the job type's rules classify, not a missing file.
    if job.expect_result && ending.reason == FinishReason::Exited && ending.exit_code == Some(0) {
        let run_dir = shared.runs_dir.join(run);
        let id = run.to_owned();
        let read = tokio::task::spawn_blocking(move || crate::run_io::read_result(&id, &run_dir))
            .await
            .unwrap_or_else(|error| {
                Err(DrError::new(
                    "DR562",
                    serde_json::json!({ "run": run, "reason": format!("read failed: {error}") }),
                ))
            });
        match read {
            Ok(result) => ending.returned.result = Some(result),
            Err(error) => {
                ending.reason = FinishReason::Infra;
                ending.summary = Some(error.to_string());
            }
        }
    }
    Outcome::Ended(ending)
}

/// Lists a run's redactor in [`Shared::redactors`] while [`follow`] runs.
struct RedactorEntry<'a> {
    shared: &'a Shared,
    run: &'a str,
}

impl<'a> RedactorEntry<'a> {
    fn new(shared: &'a Shared, run: &'a str, redactor: &Arc<Redactor>) -> Self {
        shared
            .redactors
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(run.to_owned(), Arc::clone(redactor));
        Self { shared, run }
    }
}

impl Drop for RedactorEntry<'_> {
    fn drop(&mut self) {
        self.shared
            .redactors
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(self.run);
    }
}

/// Lists a run's latest job reading in [`Shared::jobs`] while [`follow`]
/// samples it.
struct JobEntry<'a> {
    shared: &'a Shared,
    run: &'a str,
}

impl<'a> JobEntry<'a> {
    fn new(shared: &'a Shared, run: &'a str, job: watch::Receiver<Option<RunJob>>) -> Self {
        shared
            .jobs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(run.to_owned(), job);
        Self { shared, run }
    }
}

impl Drop for JobEntry<'_> {
    fn drop(&mut self) {
        self.shared
            .jobs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(self.run);
    }
}

/// Hands running `run` to `successor`: stops sampling (the successor's
/// footprint figures start over), reads the output so far and duplicates
/// the unit's handles. A run whose handles cannot be duplicated gets no
/// hand-over record, so the successor finds it as an orphan.
async fn hand(
    shared: &Shared,
    run: &str,
    unit: &Unit,
    sampler: Sampler,
    tail: OutputTail,
    redactor: Arc<Redactor>,
    successor: u32,
) {
    let _ = sampler.finish().await;
    let cursor = tail.hand_over().await.unwrap_or_else(LogCursor::off);
    let handles = match unit.hand_to(successor) {
        Ok(handles) => handles,
        Err(error) => {
            tracing::error!(%run, %error, "run handles not duplicated; the successor finds it as an orphan");
            return;
        }
    };
    let log_cursor = match serde_json::to_string(&cursor) {
        Ok(json) => json,
        Err(error) => {
            tracing::error!(%run, %error, "hand-over cursor not serialized; the successor finds the run as an orphan");
            return;
        }
    };
    let identity = unit.run_identity();
    shared
        .handed
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .push(Handed {
            run: HandedRun {
                run_id: run.to_owned(),
                identity: RunIdentity {
                    pid: identity.leader.pid,
                    start_time: identity.leader.start_time,
                    boot_id: identity.boot_id,
                },
                run_dir: shared.runs_dir.join(run),
                log_cursor,
            },
            handles,
            redactor,
        });
    tracing::info!(%run, successor, "run handed to the successor executor");
}

/// A process creation `FILETIME` (100 ns ticks since 1601 UTC) as a time.
fn filetime_to_system(filetime: u64) -> SystemTime {
    const UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;
    let since_unix = filetime.saturating_sub(UNIX_EPOCH_TICKS);
    SystemTime::UNIX_EPOCH + Duration::from_nanos(since_unix.saturating_mul(100))
}

/// The bytes written so far to the run's output files (one file when stdout
/// and stderr share it). A file not readable counts as empty.
async fn output_bytes(files: &[PathBuf; 2]) -> u64 {
    let mut total = 0;
    for (index, file) in files.iter().enumerate() {
        if index == 1 && files[1] == files[0] {
            break;
        }
        total += tokio::fs::metadata(file).await.map_or(0, |meta| meta.len());
    }
    total
}
