//! `devrounds-executor run` on Linux: config, home lock, store, orphans,
//! connection, admission and the run loop of one executor process.
//!
//! Leaner than the Windows `serve`: no hand-over (a restarted executor finds
//! the runs it left as orphans, which the control plane's policy ends or lets
//! finish), no pseudo console, toast, reclaim, disk scan or memory
//! categories. The features that need them are not offered in `Hello`
//! (`devrounds_executor::connection`), so the control plane never sends their
//! frames.

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use devrounds_core::{
    DrError,
    clock::{Clock, TokioClock},
    gate::MemoryPressure,
};
use devrounds_executor::{
    admission::Admission,
    config::{self, HomeLock, STORE_FILE},
    connection::{self, Connection, Handler},
    container, docker,
    log_watch::LiveLog,
    orphans, pool_host,
    runs::{RunLoop, RunLoopDeps, run_log_options},
    telemetry::Telemetry,
};
use devrounds_metrics_linux::LinuxPressure;
use devrounds_protocol::{
    ClientMessage, CommandDone, DockerReading, MachineReport, PoolInstance, ServerMessage,
};
use devrounds_runner_linux::LinuxRunner;
use devrounds_store::Store;
use devrounds_sys_linux::{proc, system};
use serde_json::json;
use tokio::sync::{mpsc, watch};

/// How often the machine figures of `MachineReport` are read.
const FIGURES_EVERY: Duration = Duration::from_secs(5);
/// How often the container engine is read.
const DOCKER_EVERY: Duration = Duration::from_secs(30);

pub async fn serve() -> Result<(), DrError> {
    let home = config::executor_home()?;
    config::prepare_home(&home).await?;
    let _lock = HomeLock::acquire(&home).await?;
    let (config, token) = config::load_pairing(&home).await?;
    let store = Store::open(&home.join(STORE_FILE)).await?;
    let connection = Connection::new(store.clone());
    let clock: Arc<dyn Clock> = Arc::new(TokioClock::new());
    let admission = Admission::new(config.admission, Arc::new(LinuxPressure::new()), clock);
    // Names and values that are not Unicode cannot be allowlisted by name, so
    // no run could receive them anyway.
    // A pool machine's pairing values stay out of it: no run sees them.
    let machine_env: BTreeMap<String, String> = std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .filter(|(name, _)| !pool_host::POOL_BOOT_ENV.contains(&name.as_str()))
        .collect();
    // Fails unless this process is alone in a cgroup delegated to it: the
    // service unit sets `Delegate=yes`, so a run started by hand says so.
    let runner = LinuxRunner::new().map_err(|error| internal(&error))?;
    let leftovers = runner.clone();
    tokio::task::spawn_blocking(move || leftovers.sweep_empty_units())
        .await
        .map_err(|error| internal(&error))?
        .map(|removed| {
            if removed > 0 {
                eprintln!(
                    "devrounds-executor: {removed} empty run cgroups of earlier executors removed"
                );
            }
        })
        .unwrap_or_else(|error| eprintln!("devrounds-executor: run cgroups not swept: {error}"));
    // Feature isolation: before the first Hello, which carries the result.
    let found = {
        let env = machine_env.clone();
        tokio::task::spawn_blocking(move || {
            let capabilities = container::detect(&env).clone();
            let swept = if container::can_contain() {
                container::sweep(&env)
            } else {
                Vec::new()
            };
            (capabilities, swept)
        })
        .await
        .map_err(|error| internal(&error))?
    };
    eprintln!(
        "devrounds-executor: isolation {:?} ({})",
        found.0.isolation,
        found
            .0
            .container_runtime
            .as_deref()
            .unwrap_or("no container runtime")
    );
    for line in found.1 {
        eprintln!("devrounds-executor: {line}");
    }
    // Feature pool-host: the pool containers' cgroup beside `runs`, so they
    // stay inside this unit's limits. Without it the feature is not offered.
    // After detection: pool_host_enabled reads the capabilities, and reading
    // them first would fix them at "no container runtime".
    let pools = if connection::pool_host_enabled() {
        Some(
            pool_host::PoolHost::prepare(runner.runs_cgroup(), &machine_env)
                .map_err(|error| internal(&error))?,
        )
    } else {
        None
    };
    if let Some(pools) = &pools {
        eprintln!(
            "devrounds-executor: pool host; pool machines go under {}",
            pools.parent()
        );
    }
    let runs = RunLoop::new(RunLoopDeps {
        store: store.clone(),
        admission: Arc::new(admission),
        runner,
        connected: connection.connected(),
        runs_dir: home.join("runs"),
        machine_env,
        log_options: run_log_options(),
        telemetry: Telemetry::from_config(config.otlp_endpoint.as_deref()),
        live: Some(LiveLog {
            queue: connection.live(),
            watched: connection.watched_logs(),
        }),
    });
    // Before the session exists, so nothing is offered or admitted ahead of
    // the report. Every run of an earlier process is an orphan here.
    let orphans = orphans::scan_orphans(&store).await?;
    runs.report_orphans(orphans).await?;
    tokio::spawn(orphans::sweep_forever(store.clone(), home.join("runs")));
    let boot_id = tokio::task::spawn_blocking(proc::boot_id)
        .await
        .map_err(|error| internal(&error))?
        .map_err(|error| internal(&error))?;
    let docker_config = {
        let home = home.clone();
        tokio::task::spawn_blocking(move || docker::Config::load(&home))
            .await
            .map_err(|error| internal(&error))?
    };
    let mut machine = Machine {
        boot_id,
        runs,
        figures: figures(),
        docker: docker_readings(docker_config),
        cpu_count: std::thread::available_parallelism()
            .ok()
            .and_then(|count| u32::try_from(count.get()).ok()),
        pools: pools.map(Arc::new),
        live: connection.live(),
    };
    connection.run(&config, &token, &mut machine).await
}

fn internal(error: &dyn std::fmt::Display) -> DrError {
    DrError::new("DR501", json!({ "reason": error.to_string() }))
}

struct Machine {
    boot_id: String,
    runs: RunLoop,
    figures: watch::Receiver<Figures>,
    /// The latest engine reading (feature `docker`).
    docker: watch::Receiver<Option<DockerReading>>,
    cpu_count: Option<u32>,
    /// Feature pool-host, when the operator enabled it.
    pools: Option<Arc<pool_host::PoolHost>>,
    /// Where `CommandDone` goes.
    live: mpsc::Sender<ClientMessage>,
}

impl Machine {
    /// Runs a pool command off the session's task (podman blocks) and answers
    /// it with `CommandDone`: the error says why it was refused.
    fn answer_pool(
        &self,
        id: String,
        work: impl FnOnce(&pool_host::PoolHost) -> Result<Option<Vec<PoolInstance>>, String>
        + Send
        + 'static,
    ) {
        let live = self.live.clone();
        let pools = self.pools.clone();
        tokio::spawn(async move {
            let outcome = match pools {
                Some(pools) => tokio::task::spawn_blocking(move || work(&pools))
                    .await
                    .unwrap_or_else(|error| Err(format!("pool command panicked: {error}"))),
                None => Err("this executor is not a pool host".to_owned()),
            };
            let (error, pool) = match outcome {
                Ok(pool) => (None, pool),
                Err(error) => {
                    eprintln!("devrounds-executor: pool command {id} refused: {error}");
                    (Some(error), None)
                }
            };
            let done = CommandDone {
                id,
                error,
                reclaim: None,
                pool,
            };
            let _ = live.send(ClientMessage::CommandDone(done)).await;
        });
    }
}

impl Handler for Machine {
    fn boot_id(&self) -> String {
        self.boot_id.clone()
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
            memory: None,
            jobs: Some(self.runs.jobs()),
            disk: None,
            cpu_count: self.cpu_count,
            docker: self.docker.borrow().clone().map(Box::new),
            binary: None,
        }
    }

    fn on_message(&mut self, message: ServerMessage) {
        match message {
            ServerMessage::PoolProvision(provision) => {
                let id = provision.id.clone();
                self.answer_pool(id, move |pools| {
                    pools
                        .provision(&provision)
                        .map(|instance| Some(vec![instance]))
                });
            }
            ServerMessage::PoolList(list) => {
                self.answer_pool(list.id, |pools| pools.list().map(Some))
            }
            ServerMessage::PoolRelease(release) => {
                self.answer_pool(release.id, move |pools| {
                    pools.release(&release.name).map(|()| None)
                });
            }
            other => self.runs.handle(other),
        }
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
};

/// Reads the figures every [`FIGURES_EVERY`] off the async threads. Its own
/// pressure source: CPU is the busy share since the source's previous read,
/// so sharing admission's would shorten both intervals.
fn figures() -> watch::Receiver<Figures> {
    let (tx, rx) = watch::channel(NO_FIGURES);
    let pressure = Arc::new(LinuxPressure::new());
    tokio::spawn(async move {
        let mut every = tokio::time::interval(FIGURES_EVERY);
        loop {
            every.tick().await;
            let pressure = Arc::clone(&pressure);
            let read = tokio::task::spawn_blocking(move || {
                let mut figures = NO_FIGURES;
                if let Ok(sample) = pressure.sample_blocking() {
                    figures.cpu_percent = sample.cpu_percent.unwrap_or(0.0);
                    figures.memory_pressure = sample.memory.unwrap_or(MemoryPressure::Normal);
                }
                if let Ok(memory) = system::meminfo() {
                    figures.total_memory = memory.total;
                    figures.available_memory = memory.available;
                    figures.commit_total = memory.committed;
                    figures.commit_limit = memory.commit_limit;
                }
                figures.executor_private_bytes = proc::read_stat(std::process::id())
                    .ok()
                    .flatten()
                    .map_or(0, |stat| stat.rss_pages * proc::page_size());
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

/// Reads the container engine every [`DOCKER_EVERY`] off the async threads;
/// the receiver holds the latest reading.
fn docker_readings(config: docker::Config) -> watch::Receiver<Option<DockerReading>> {
    let (tx, rx) = watch::channel(None);
    let config = Arc::new(config);
    tokio::spawn(async move {
        let mut every = tokio::time::interval(DOCKER_EVERY);
        loop {
            every.tick().await;
            let config = Arc::clone(&config);
            match tokio::task::spawn_blocking(move || docker::read(&config)).await {
                Ok(reading) => {
                    if tx.send(Some(reading)).is_err() {
                        return;
                    }
                }
                Err(error) => eprintln!("devrounds-executor: docker not read: {error}"),
            }
        }
    });
    rx
}
