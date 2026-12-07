//! Runner for executor-owned units on Linux.
//!
//! Every unit starts inside a cgroup of its own, below the cgroup the
//! executor was delegated (`<executor cgroup>/runs/<unit>`), so the
//! cgroup's process list is the unit's process tree and its limits include
//! whatever limits sit above the executor. The leader runs in a session of
//! its own with `/dev/null` as stdin and the run's own output files
//! ([`devrounds_core::RunOutput`]) as stdout and stderr. The run ends when
//! its leader exits; members still running then get
//! [`LinuxRunner::exit_grace`] before the cgroup is killed.
//!
//! The peak memory, the CPU time, the members and the final kill all come
//! from the cgroup (`memory.peak`, `cpu.stat`, `cgroup.procs`, `cgroup.kill`),
//! so a descendant that daemonizes or reparents is still counted and still
//! stopped. Processes are started through `devrounds-sys-linux` only.
//!
//! A stop sends the configured signal to every process of the cgroup, as
//! systemd's `KillMode=control-group` does, and kills what remains at the
//! timeout. A unit is never handed to a successor executor: it keeps running
//! in its cgroup across an executor restart and the successor reports it as
//! an orphan ([`stop_orphan`] ends one by policy).
//!
//! Requires a tokio runtime with IO and time drivers enabled.

// cgroups are Linux.
#![cfg(target_os = "linux")]
#![deny(unsafe_code)]

use std::{
    fs::{File, OpenOptions},
    io,
    path::Path,
    process::Child,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use devrounds_core::{Error, LaunchSpec, ProcessIdentity, RunOutput, Runner, Unit};
use devrounds_sys_linux::{
    cgroup::{self, Cgroup},
    proc,
    spawn::{self, Spawn},
};

mod orphan;
mod unit;

pub use devrounds_core::{ProcessInfo, RunIdentity};
pub use orphan::{OrphanStop, stop_orphan};
pub use unit::{ExitReport, LinuxUnit, StopOutcome, UnitHandles};

/// The cgroup that holds every run of this process, prepared once.
static RUNS: OnceLock<Result<Cgroup, String>> = OnceLock::new();

/// Spawns units in cgroups that write to run-owned files. Cheap to clone.
#[derive(Debug, Clone)]
pub struct LinuxRunner {
    runs: Cgroup,
    sequence: Arc<AtomicU64>,
    pub(crate) poll: Duration,
    pub(crate) exit_grace: Duration,
    pub(crate) sweep_timeout: Duration,
}

impl LinuxRunner {
    /// A runner whose units live under the cgroup this process was
    /// delegated: moves the executor into a leaf of its own and enables the
    /// controllers (see [`cgroup::prepare_runs`]), once per process. Fails
    /// when the process is not alone in a delegated cgroup.
    pub fn new() -> Result<Self, Error> {
        let runs = RUNS
            .get_or_init(|| {
                cgroup::prepare_runs(Path::new(cgroup::MOUNT)).map_err(|error| error.to_string())
            })
            .clone()
            .map_err(Error::Integration)?;
        Ok(Self::with_runs_cgroup(runs))
    }

    /// A runner whose units are created under `runs`, a cgroup that has the
    /// controllers enabled for its children and holds no process itself.
    pub fn with_runs_cgroup(runs: Cgroup) -> Self {
        Self {
            runs,
            sequence: Arc::new(AtomicU64::new(0)),
            poll: Duration::from_millis(50),
            exit_grace: Duration::from_secs(10),
            sweep_timeout: Duration::from_secs(1),
        }
    }

    /// The cgroup every unit is created under.
    pub fn runs_cgroup(&self) -> &Cgroup {
        &self.runs
    }

    /// How long members still running when the leader exits may keep
    /// running before the cgroup is killed and they are reported as swept;
    /// 10 s by default, the same grace a stop gets.
    pub fn exit_grace(&self) -> Duration {
        self.exit_grace
    }

    /// Sets [`LinuxRunner::exit_grace`]. For tests that would otherwise wait
    /// out the 10 s default; runs keep the default.
    pub fn with_exit_grace(mut self, grace: Duration) -> Self {
        self.exit_grace = grace;
        self
    }

    /// Sets how often the supervisor looks at the cgroup.
    pub fn with_poll_interval(mut self, interval: Duration) -> Self {
        self.poll = interval.max(Duration::from_millis(10));
        self
    }

    /// Spawns a unit and returns the concrete handle with identity and report
    /// methods.
    ///
    /// Returns once the leader runs in its cgroup. The environment is exactly
    /// `spec.env`; nothing is inherited from the executor. `program` is
    /// resolved against the `PATH` in `spec.env`. Failures before the leader
    /// started leave nothing behind.
    ///
    /// Not cancellation safe: process creation runs on the blocking pool and
    /// finishes even if this future is dropped, leaving an unsupervised unit.
    pub async fn spawn_unit(&self, spec: LaunchSpec) -> Result<Arc<LinuxUnit>, Error> {
        let runner = self.clone();
        let started = tokio::task::spawn_blocking(move || runner.start(&spec))
            .await
            .map_err(|error| Error::Integration(error.to_string()))??;
        Ok(unit::supervise(
            self,
            started.child,
            started.cgroup,
            started.identity,
            started.boot_id,
        ))
    }

    /// Removes the empty unit cgroups earlier executor processes left (a unit
    /// outlives its executor, and nothing removes its cgroup once its last
    /// process has gone). Never touches this process's own units, which may
    /// be empty for the instant before their leader joins. Returns how many
    /// were removed. Blocks.
    pub fn sweep_empty_units(&self) -> io::Result<usize> {
        let own = format!("unit-{}-", std::process::id());
        let mut removed = 0;
        for unit in self.runs.children()? {
            let ours = unit
                .path()
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(&own));
            if ours || unit.populated().unwrap_or(true) {
                continue;
            }
            // A unit with sub-cgroups, or one that filled since the check,
            // is refused by the kernel and stays.
            if unit.remove().is_ok() {
                removed += 1;
            }
        }
        Ok(removed)
    }

    /// Supervises a unit another executor process spawned: never on Linux.
    pub fn adopt_unit(
        &self,
        _handles: UnitHandles,
        _identity: &RunIdentity,
    ) -> Result<Arc<LinuxUnit>, Error> {
        Err(Error::Unsupported(
            "adopting a unit is not supported on Linux; a restarted executor finds it as an orphan"
                .into(),
        ))
    }

    fn start(&self, spec: &LaunchSpec) -> Result<Started, Error> {
        let cgroup = self.create_cgroup()?;
        let started = (|| {
            let (stdout, stderr) = open_output(&spec.output)?;
            let child = spawn::spawn(Spawn {
                program: &spec.program,
                args: &spec.args,
                cwd: &spec.cwd,
                env: &spec.env,
                stdout,
                stderr,
                cgroup: Some(&cgroup),
            })
            .map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!(
                        "cannot execute {} in {}: {error}",
                        spec.program,
                        spec.cwd.display()
                    ),
                )
            })?;
            Ok::<_, io::Error>(child)
        })();
        let child = match started {
            Ok(child) => child,
            Err(error) => {
                let _ = cgroup.remove();
                return Err(Error::Io(error));
            }
        };
        let identity = leader_identity(&child, &cgroup)?;
        Ok(Started {
            child,
            cgroup,
            identity,
            boot_id: proc::boot_id()?,
        })
    }

    /// A new, unused cgroup under the runs cgroup. The name carries this
    /// process's pid, so a unit a previous executor left never collides.
    fn create_cgroup(&self) -> Result<Cgroup, Error> {
        loop {
            let number = self.sequence.fetch_add(1, Ordering::Relaxed);
            let name = format!("unit-{}-{number}", std::process::id());
            match self.runs.create_child(&name) {
                Ok(cgroup) => return Ok(cgroup),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(Error::Io(error)),
            }
        }
    }
}

struct Started {
    child: Child,
    cgroup: Cgroup,
    identity: ProcessIdentity,
    boot_id: String,
}

/// The leader's identity, read before anything can reap it.
fn leader_identity(child: &Child, cgroup: &Cgroup) -> Result<ProcessIdentity, Error> {
    let stat = proc::read_stat(child.id())?.ok_or_else(|| {
        Error::Integration(format!(
            "leader {} vanished before its identity was read (cgroup {})",
            child.id(),
            cgroup.path().display()
        ))
    })?;
    Ok(stat.info().identity())
}

/// Opens the run's output files for appending; one path twice gives one
/// shared file.
fn open_output(output: &RunOutput) -> io::Result<(File, File)> {
    let open = |path: &Path| OpenOptions::new().create(true).append(true).open(path);
    let stdout = open(&output.stdout)?;
    let stderr = if output.stderr == output.stdout {
        stdout.try_clone()?
    } else {
        open(&output.stderr)?
    };
    Ok((stdout, stderr))
}

#[async_trait]
impl Runner for LinuxRunner {
    /// Spawns through [`LinuxRunner::spawn_unit`], with the same caveat.
    async fn spawn(&self, spec: LaunchSpec) -> Result<Arc<dyn Unit>, Error> {
        Ok(self.spawn_unit(spec).await?)
    }
}
