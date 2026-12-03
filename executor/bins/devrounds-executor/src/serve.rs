//! `devrounds-executor run`: config, home lock, store, orphans, connection,
//! admission and the run loop of one executor process, and the hand-over
//! pipe an upgrade goes through (`devrounds_executor::handover`).

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use devrounds_core::{
    DrError,
    clock::{Clock, TokioClock},
    gate::MemoryPressure,
};
use devrounds_executor::{
    admission::Admission,
    config::{self, HomeLock, STORE_FILE},
    connection::{Connection, Handler},
    disk::{self, Budget, Watch},
    handover::{self, HandedHandles, PipeServer},
    memory::{self, Classifier, ProcessReading},
    orphans,
    pty::PtyRelay,
    runs::{RunLoop, RunLoopDeps, run_log_options},
    telemetry::Telemetry,
    toast,
};
use devrounds_metrics_windows::WindowsPressure;
use devrounds_protocol::{DiskReading, MachineReport, MemoryReading, ServerMessage};
use devrounds_runner_windows::WindowsRunner;
use devrounds_store::Store;
use devrounds_sys_windows::{file, proc, usage};
use serde_json::json;
use tokio::sync::watch;

/// How often the machine figures of `MachineReport` are read.
const FIGURES_EVERY: Duration = Duration::from_secs(5);
/// How long a successor waits for the old `run` to exit and free the home.
const HOME_WAIT: Duration = Duration::from_secs(30);
/// Memory by category is read every this many figure readings: every 10 s,
/// the report interval, so each report carries a reading of its own.
const MEMORY_EVERY: u32 = 2;
/// The first disk scan waits for the start's own work; then one scan every
/// [`DISK_EVERY`]. Each report carries the latest finished scan.
const DISK_FIRST: Duration = Duration::from_secs(60);
const DISK_EVERY: Duration = Duration::from_secs(30 * 60);
/// One scan's budget: a minute, a million entries in all, 250 000 under one
/// worktree (a dependency tree is the bulk of it), 100 worktrees.
const DISK_TIME: Duration = Duration::from_secs(60);
const DISK_ENTRIES: u64 = 1_000_000;
const DISK_PER_TREE: u64 = 250_000;
const DISK_WORKTREES: usize = 100;
/// Working directories of offered runs kept for the scan; the oldest goes.
const MAX_CWDS: usize = 200;

/// `take_over`: this process is the successor of an upgrade and takes the
/// runs of the `run` holding the home first.
pub async fn serve(take_over: bool) -> Result<(), DrError> {
    let home = config::executor_home()?;
    config::prepare_home(&home).await?;
    let handed = if take_over {
        let home = home.clone();
        tokio::task::spawn_blocking(move || handover::take_over(&home))
            .await
            .map_err(|error| internal(&error))??
    } else {
        Vec::new()
    };
    let _lock = if take_over {
        HomeLock::acquire_waiting(&home, HOME_WAIT).await?
    } else {
        HomeLock::acquire(&home).await?
    };
    let (config, token) = config::load_pairing(&home).await?;
    let store = Store::open(&home.join(STORE_FILE)).await?;
    let connection = Connection::new(store.clone());
    let clock: Arc<dyn Clock> = Arc::new(TokioClock::new());
    let admission = Admission::new(config.admission, Arc::new(WindowsPressure::new()), clock);
    // Names and values that are not Unicode cannot be allowlisted by name, so
    // no run could receive them anyway.
    let machine_env: BTreeMap<String, String> = std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect();
    let runs = RunLoop::new(RunLoopDeps {
        store: store.clone(),
        admission: Arc::new(admission),
        runner: WindowsRunner::default(),
        connected: connection.connected(),
        runs_dir: home.join("runs"),
        machine_env,
        log_options: run_log_options(),
        telemetry: Telemetry::from_config(config.otlp_endpoint.as_deref()),
        live: Some(connection.live()),
    });
    // Before the session exists, so nothing is offered or admitted ahead of
    // the report; the sweep then skips every orphan, which is still stored.
    let adopted = adopt(&store, &runs, handed).await?;
    let orphans = orphans::scan_orphans(&store)
        .await?
        .into_iter()
        .filter(|(stored, _)| !adopted.contains(&stored.run_id))
        .collect();
    runs.report_orphans(orphans).await?;
    // After the lock: the old process held the pipe until it exited.
    let pipe = PipeServer::new(
        runs.clone(),
        connection.connected(),
        tokio::runtime::Handle::current(),
    );
    if let Err(error) = Arc::new(pipe).serve(&home) {
        eprintln!(
            "devrounds-executor: hand-over pipe not served ({error}); this executor cannot be upgraded in place"
        );
    }
    tokio::spawn(orphans::sweep_forever(store, home.join("runs")));
    let boot_id = tokio::task::spawn_blocking(proc::boot_id)
        .await
        .map_err(|error| internal(&error))?
        .map_err(|error| internal(&error))?;
    let classifier = memory_classifier(&home).await;
    let pty = PtyRelay::new(runs.clone(), home.join("runs"), connection.live());
    let cwds = Arc::new(Mutex::new(Vec::new()));
    let mut machine = Machine {
        boot_id,
        adopted,
        runs,
        pty,
        figures: figures(classifier),
        disk: disk_scans(disk_watch(&home).await, Arc::clone(&cwds)),
        disk_sent: None,
        cwds,
        toast_dir: home.join("toast"),
    };
    connection.run(&config, &token, &mut machine).await
}

/// Takes the store's hand-over records (always, so a stale one never
/// outlives this start) and adopts each run that has both a record and the
/// handles `handed` brought; every other run stays for the orphan pass.
/// The run ids adopted.
async fn adopt(
    store: &Store,
    runs: &RunLoop,
    handed: Vec<HandedHandles>,
) -> Result<Vec<String>, DrError> {
    let records = store.take_handover().await?;
    let mut in_flight = store.runs_in_flight().await?;
    let mut adopted = Vec::new();
    for record in records {
        let Some(handles) = handed.iter().find(|handles| handles.run == record.run_id) else {
            eprintln!(
                "devrounds-executor: run {}: hand-over record without handles; it is an orphan",
                record.run_id
            );
            continue;
        };
        let Some(at) = in_flight
            .iter()
            .position(|stored| stored.run_id == record.run_id)
        else {
            eprintln!(
                "devrounds-executor: run {}: handed but not in the store; ignored",
                record.run_id
            );
            continue;
        };
        let stored = in_flight.swap_remove(at);
        match runs.adopt(stored, &record, handles.handles(), handles.redactor()) {
            Ok(()) => adopted.push(record.run_id),
            Err(error) => {
                eprintln!(
                    "devrounds-executor: run {}: not adopted ({error}); it is an orphan",
                    record.run_id
                );
            }
        }
    }
    Ok(adopted)
}

fn internal(error: &dyn std::fmt::Display) -> DrError {
    DrError::new("DR501", json!({ "reason": error.to_string() }))
}

struct Machine {
    boot_id: String,
    adopted: Vec<String>,
    runs: RunLoop,
    pty: PtyRelay,
    figures: watch::Receiver<Figures>,
    disk: watch::Receiver<Option<DiskReading>>,
    /// The `scanned_at` of the reading this session already sent: a reading
    /// rides on one report only, and the control plane keeps it until the
    /// next. A new session (`HelloAck`) sends it again.
    disk_sent: Option<String>,
    /// The working directories of the runs offered so far, newest last.
    cwds: Arc<Mutex<Vec<PathBuf>>>,
    /// Where the toast badge is drawn (feature `notify`).
    toast_dir: PathBuf,
}

impl Machine {
    /// The latest disk reading when this session has not sent it yet.
    fn unsent_disk(&mut self) -> Option<DiskReading> {
        let reading = self.disk.borrow().clone()?;
        if self.disk_sent.as_deref() == Some(reading.scanned_at.as_str()) {
            return None;
        }
        self.disk_sent = Some(reading.scanned_at.clone());
        Some(reading)
    }
}

impl Handler for Machine {
    fn boot_id(&self) -> String {
        self.boot_id.clone()
    }

    fn adopted(&self) -> Vec<String> {
        self.adopted.clone()
    }

    fn report(&mut self) -> MachineReport {
        let figures = self.figures.borrow().clone();
        MachineReport {
            total_memory: figures.total_memory,
            available_memory: figures.available_memory,
            commit_total: figures.commit_total,
            commit_limit: figures.commit_limit,
            cpu_percent: figures.cpu_percent,
            memory_pressure: figures.memory_pressure,
            running: self.runs.running(),
            executor_private_bytes: figures.executor_private_bytes,
            memory: figures.memory,
            jobs: Some(self.runs.jobs()),
            disk: self.unsent_disk(),
        }
    }

    fn on_message(&mut self, message: ServerMessage) {
        if let ServerMessage::HelloAck(_) = &message {
            self.disk_sent = None;
        }
        // Off the session's task: PowerShell takes about a second, and a toast
        // that fails is only logged (best effort, toast.rs).
        if let ServerMessage::Notify(notify) = message {
            let dir = self.toast_dir.clone();
            tokio::task::spawn_blocking(move || {
                if let Err(error) = toast::show(&notify, &dir) {
                    eprintln!("devrounds-executor: toast {} not shown: {error}", notify.id);
                }
            });
            return;
        }
        if let ServerMessage::Offer(offer) = &message
            && let Ok(mut cwds) = self.cwds.lock()
        {
            let cwd = PathBuf::from(&offer.job.cwd);
            cwds.retain(|seen| seen != &cwd);
            cwds.push(cwd);
            if cwds.len() > MAX_CWDS {
                cwds.remove(0);
            }
        }
        self.pty.handle(&message);
        self.runs.handle(message);
    }
}

/// The latest machine readings; zeros until the first one.
#[derive(Debug, Clone)]
struct Figures {
    total_memory: u64,
    available_memory: u64,
    commit_total: u64,
    commit_limit: u64,
    cpu_percent: f64,
    memory_pressure: MemoryPressure,
    executor_private_bytes: u64,
    memory: Option<MemoryReading>,
}

/// What a reading that failed reports.
const NO_FIGURES: Figures = Figures {
    total_memory: 0,
    available_memory: 0,
    commit_total: 0,
    commit_limit: 0,
    cpu_percent: 0.0,
    memory_pressure: MemoryPressure::Normal,
    executor_private_bytes: 0,
    memory: None,
};

/// `<home>/memory-categories.json` when it exists, else the embedded rules;
/// a file that does not parse is logged and the embedded rules stand.
async fn memory_classifier(home: &Path) -> Classifier {
    let path = home.join(memory::RULES_FILE);
    let Ok(text) = tokio::fs::read_to_string(&path).await else {
        return Classifier::embedded();
    };
    Classifier::from_json(&text).unwrap_or_else(|reason| {
        eprintln!(
            "devrounds-executor: {}: {reason}; the embedded memory categories stand",
            path.display()
        );
        Classifier::embedded()
    })
}

/// Every process's private working set by category; `None` when the
/// process table cannot be read.
fn read_memory(classifier: &Classifier) -> Option<MemoryReading> {
    let processes: Vec<ProcessReading> = usage::process_memory()
        .ok()?
        .into_iter()
        .map(|entry| ProcessReading {
            pid: entry.pid,
            ppid: entry.ppid,
            start_time: entry.start_time,
            session_id: entry.session_id,
            name: entry.name,
            private_working_set: entry.private_working_set,
        })
        .collect();
    Some(classifier.classify(&processes, std::process::id()))
}

/// Reads the figures every [`FIGURES_EVERY`] off the async threads, and the
/// memory by category every [`MEMORY_EVERY`] readings. Its own pressure
/// source: CPU is the busy share since the source's previous read, so
/// sharing admission's would shorten both intervals.
fn figures(classifier: Classifier) -> watch::Receiver<Figures> {
    let (tx, rx) = watch::channel(NO_FIGURES);
    let pressure = Arc::new(WindowsPressure::new());
    let classifier = Arc::new(classifier);
    tokio::spawn(async move {
        let mut every = tokio::time::interval(FIGURES_EVERY);
        let mut readings = 0_u32;
        loop {
            every.tick().await;
            let pressure = Arc::clone(&pressure);
            // Between two memory readings the figures keep the last one.
            let last_memory = tx.borrow().memory.clone();
            let classifier = readings
                .is_multiple_of(MEMORY_EVERY)
                .then(|| Arc::clone(&classifier));
            readings = readings.wrapping_add(1);
            let read = tokio::task::spawn_blocking(move || {
                let mut figures = NO_FIGURES;
                if let Ok(sample) = pressure.sample_blocking() {
                    figures.cpu_percent = sample.cpu_percent.unwrap_or(0.0);
                    figures.memory_pressure = sample.memory.unwrap_or(MemoryPressure::Normal);
                }
                if let Ok(memory) = usage::memory_status() {
                    figures.total_memory = memory.total_physical;
                    figures.available_memory = memory.available_physical;
                    figures.commit_total = memory.commit_total;
                    figures.commit_limit = memory.commit_limit;
                }
                figures.executor_private_bytes = usage::self_private_bytes().unwrap_or(0);
                figures.memory = match classifier {
                    Some(classifier) => read_memory(&classifier),
                    None => last_memory,
                };
                figures
            })
            .await;
            match read {
                Ok(figures) => {
                    if tx.send(figures).is_err() {
                        return;
                    }
                }
                Err(error) => eprintln!("devrounds-executor: machine figures not read: {error}"),
            }
        }
    });
    rx
}

/// `<home>/disk-watch.json` when it exists, else the embedded watch file; a
/// file that does not parse is logged and the embedded one stands.
async fn disk_watch(home: &Path) -> Watch {
    let path = home.join(disk::WATCH_FILE);
    let Ok(text) = tokio::fs::read_to_string(&path).await else {
        return Watch::embedded();
    };
    Watch::from_json(&text).unwrap_or_else(|reason| {
        eprintln!(
            "devrounds-executor: {}: {reason}; the embedded disk watch stands",
            path.display()
        );
        Watch::embedded()
    })
}

/// Scans the disk after [`DISK_FIRST`], then every [`DISK_EVERY`], off the
/// async threads; the receiver holds the latest finished scan.
fn disk_scans(
    watch: Watch,
    cwds: Arc<Mutex<Vec<PathBuf>>>,
) -> watch::Receiver<Option<DiskReading>> {
    let (tx, rx) = watch::channel(None);
    let watch = Arc::new(watch);
    tokio::spawn(async move {
        tokio::time::sleep(DISK_FIRST).await;
        let mut every = tokio::time::interval(DISK_EVERY);
        loop {
            every.tick().await;
            let watch = Arc::clone(&watch);
            let cwds = cwds.lock().map(|cwds| cwds.clone()).unwrap_or_default();
            let read = tokio::task::spawn_blocking(move || {
                let env = |name: &str| std::env::var(name).ok();
                let volume = |root: &Path| {
                    file::volume_space(root)
                        .ok()
                        .map(|space| (space.total_bytes, space.free_bytes))
                };
                let machine = disk::Machine {
                    env: &env,
                    volume: &volume,
                };
                let budget = Budget {
                    entries: DISK_ENTRIES,
                    per_tree: DISK_PER_TREE,
                    worktrees: DISK_WORKTREES,
                    deadline: Instant::now() + DISK_TIME,
                };
                disk::scan(&watch, &cwds, &machine, budget)
            })
            .await;
            match read {
                Ok(reading) => {
                    if tx.send(Some(reading)).is_err() {
                        return;
                    }
                }
                Err(error) => eprintln!("devrounds-executor: disk not scanned: {error}"),
            }
        }
    });
    rx
}
