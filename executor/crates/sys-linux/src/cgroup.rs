//! cgroup v2: one directory per run holds the run's whole process tree, so
//! membership, peak memory, CPU time and the final kill come from the kernel
//! and no process walk is needed. A process cannot leave a cgroup it has no
//! write access to, which is what a run's descendants have.
//!
//! The executor runs inside a cgroup its service manager delegated to it
//! (`Delegate=yes`); [`prepare_runs`] makes that cgroup the parent of every
//! run's cgroup, so whatever limit sits above the executor (the
//! `devrounds.slice` of the services VPS) bounds its runs too.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};

/// Where cgroup v2 is mounted.
pub const MOUNT: &str = "/sys/fs/cgroup";

/// The controllers a run needs: memory for the peak, cpu for the accounting
/// and pids so a fork bomb stays inside the run.
const CONTROLLERS: [&str; 3] = ["memory", "cpu", "pids"];

/// A cgroup v2 directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cgroup {
    dir: PathBuf,
}

impl Cgroup {
    /// The cgroup at `dir`, which need not exist yet.
    pub fn at(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    /// The cgroup this process runs in, under `mount`.
    pub fn current(mount: &Path) -> io::Result<Self> {
        Self::of_process(mount, "self")?.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "this process has no cgroup v2 entry",
            )
        })
    }

    /// The cgroup of process `pid` (`self` for this one); `None` when the
    /// process is gone or the host has no cgroup v2 entry for it.
    pub fn of_process(mount: &Path, pid: impl std::fmt::Display) -> io::Result<Option<Self>> {
        let text = match fs::read_to_string(format!("/proc/{pid}/cgroup")) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            // A process that exits mid-read answers ESRCH.
            Err(error) if error.raw_os_error() == Some(3) => return Ok(None),
            Err(error) => return Err(error),
        };
        Ok(parse_cgroup_path(&text).map(|path| Self::at(mount.join(path.trim_start_matches('/')))))
    }

    /// The directory.
    pub fn path(&self) -> &Path {
        &self.dir
    }

    /// Whether the directory exists.
    pub fn exists(&self) -> bool {
        self.dir.is_dir()
    }

    /// Creates the child cgroup `name` (and returns it); an existing one is an error.
    pub fn create_child(&self, name: &str) -> io::Result<Self> {
        let child = Self::at(self.dir.join(name));
        fs::create_dir(&child.dir)?;
        Ok(child)
    }

    /// Hands `controllers` (those the cgroup has) down to its children.
    pub fn enable_controllers(&self, controllers: &[&str]) -> io::Result<()> {
        let available = fs::read_to_string(self.dir.join("cgroup.controllers"))?;
        let available: Vec<&str> = available.split_whitespace().collect();
        let wanted: Vec<String> = controllers
            .iter()
            .filter(|name| available.contains(name))
            .map(|name| format!("+{name}"))
            .collect();
        if wanted.is_empty() {
            return Ok(());
        }
        fs::write(self.dir.join("cgroup.subtree_control"), wanted.join(" "))
    }

    /// Moves process `pid` (all its threads) into this cgroup.
    pub fn add_process(&self, pid: u32) -> io::Result<()> {
        fs::write(self.dir.join("cgroup.procs"), pid.to_string())
    }

    /// Opens `cgroup.procs` for writing, so a child can move itself in before
    /// it executes anything (see `spawn`).
    pub fn open_procs(&self) -> io::Result<File> {
        OpenOptions::new()
            .write(true)
            .open(self.dir.join("cgroup.procs"))
    }

    /// The processes of this cgroup, not of its children.
    pub fn procs(&self) -> io::Result<Vec<u32>> {
        match fs::read_to_string(self.dir.join("cgroup.procs")) {
            Ok(text) => Ok(text
                .lines()
                .filter_map(|line| line.trim().parse().ok())
                .collect()),
            // The cgroup was removed after its last process left.
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    /// Whether any process is in this cgroup or its descendants (`cgroup.events`).
    pub fn populated(&self) -> io::Result<bool> {
        match fs::read_to_string(self.dir.join("cgroup.events")) {
            Ok(text) => Ok(flat_value(&text, "populated") == Some(1)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// Kills every process of the cgroup and its descendants at once
    /// (`cgroup.kill`, Linux 5.14); older kernels get SIGKILL per process.
    pub fn kill(&self) -> io::Result<()> {
        match fs::write(self.dir.join("cgroup.kill"), "1") {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound && !self.exists() => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => self.kill_each(),
            Err(error) => Err(error),
        }
    }

    fn kill_each(&self) -> io::Result<()> {
        for pid in self.procs()? {
            let _ = crate::proc::signal(pid, rustix::process::Signal::KILL);
        }
        Ok(())
    }

    /// The most memory the cgroup ever held, in bytes (`memory.peak`, Linux
    /// 5.19); `None` when the kernel or the delegated controllers lack it.
    pub fn memory_peak(&self) -> io::Result<Option<u64>> {
        self.read_u64("memory.peak")
    }

    /// Memory held now, page cache included.
    pub fn memory_current(&self) -> io::Result<Option<u64>> {
        self.read_u64("memory.current")
    }

    /// One counter of `memory.stat`, such as `anon`.
    pub fn memory_stat(&self, key: &str) -> io::Result<Option<u64>> {
        match fs::read_to_string(self.dir.join("memory.stat")) {
            Ok(text) => Ok(flat_value(&text, key)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// CPU time of every process the cgroup ever held, exited ones included
    /// (`cpu.stat` `usage_usec`); `None` without the cpu controller.
    pub fn cpu_usage(&self) -> io::Result<Option<Duration>> {
        match fs::read_to_string(self.dir.join("cpu.stat")) {
            Ok(text) => Ok(flat_value(&text, "usage_usec").map(Duration::from_micros)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Removes the directory; the kernel refuses (`EBUSY`) while a process is
    /// in it, which callers treat as "not yet".
    pub fn remove(&self) -> io::Result<()> {
        match fs::remove_dir(&self.dir) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }

    /// The child cgroups, by directory.
    pub fn children(&self) -> io::Result<Vec<Self>> {
        let mut found = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                found.push(Self::at(entry.path()));
            }
        }
        Ok(found)
    }

    fn read_u64(&self, file: &str) -> io::Result<Option<u64>> {
        match fs::read_to_string(self.dir.join(file)) {
            Ok(text) => Ok(text.trim().parse().ok()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }
}

/// Prepares the cgroup this process was delegated to hold runs and returns
/// the cgroup that is their parent: moves the process into a leaf of its own
/// (`<base>/executor`), because a cgroup with controllers enabled for its
/// children may hold no processes of its own, enables [`CONTROLLERS`] on the
/// base and on `<base>/runs`, which it creates. Call it once per process, before the
/// first run.
///
/// Fails when the base holds a process besides this one, which means the
/// executor was not started as a delegated service (`Delegate=yes`).
pub fn prepare_runs(mount: &Path) -> io::Result<Cgroup> {
    let base = Cgroup::current(mount)?;
    let leaf = base.create_child_if_missing("executor")?;
    leaf.add_process(std::process::id())?;
    base.enable_controllers(&CONTROLLERS).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!(
                "controllers not enabled in {}: {error}; the executor must run in a cgroup delegated to it (systemd Delegate=yes) with no other process",
                base.path().display()
            ),
        )
    })?;
    // Each run is a child of `runs`, so the controllers must be passed down
    // one more level for the run's cgroup to expose memory.peak and cpu.stat.
    let runs = base.create_child_if_missing("runs")?;
    runs.enable_controllers(&CONTROLLERS)?;
    Ok(runs)
}

impl Cgroup {
    fn create_child_if_missing(&self, name: &str) -> io::Result<Self> {
        match self.create_child(name) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                Ok(Self::at(self.dir.join(name)))
            }
            other => other,
        }
    }
}

/// The path of the unified hierarchy (`0::/path`) in `/proc/<pid>/cgroup`.
pub fn parse_cgroup_path(text: &str) -> Option<String> {
    text.lines()
        .find_map(|line| line.strip_prefix("0::"))
        .map(str::to_owned)
}

/// The value of `key` in a flat-keyed file (`key value` per line), as
/// `cgroup.events`, `cpu.stat` and `memory.stat` are.
pub fn flat_value(text: &str, key: &str) -> Option<u64> {
    text.lines().find_map(|line| {
        let (name, value) = line.split_once(' ')?;
        (name == key).then(|| value.trim().parse().ok()).flatten()
    })
}

/// Writes `value` to a control file such as `memory.max` or `cpu.max`.
pub fn write_control(dir: &Path, file: &str, value: &str) -> io::Result<()> {
    let mut file = OpenOptions::new().write(true).open(dir.join(file))?;
    file.write_all(value.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unified_path_is_read_from_the_zero_hierarchy() {
        assert_eq!(
            parse_cgroup_path("0::/system.slice/x.service\n").as_deref(),
            Some("/system.slice/x.service")
        );
        assert_eq!(parse_cgroup_path("12:cpu:/a\n0::/\n").as_deref(), Some("/"));
        assert_eq!(parse_cgroup_path("12:cpu:/a\n"), None);
    }

    #[test]
    fn flat_values_are_read_by_key() {
        let stat = "usage_usec 1500\nuser_usec 1000\nsystem_usec 500\n";
        assert_eq!(flat_value(stat, "usage_usec"), Some(1500));
        assert_eq!(flat_value(stat, "user"), None);
        assert_eq!(flat_value("populated 1\nfrozen 0\n", "populated"), Some(1));
    }
}
