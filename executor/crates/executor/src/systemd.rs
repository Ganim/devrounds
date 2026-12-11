//! `service install` on Linux: a systemd service for the executor inside a
//! slice that holds it and every run to the machine's budget for DevRounds.
//!
//! The executor is delegated its cgroup (`Delegate=yes`) and starts each run
//! in a cgroup of its own below it (`devrounds_runner_linux`), so the slice's
//! `MemoryMax` and `CPUQuota` bound the executor and all its runs together.
//! `KillMode=process` makes a restart or stop of the service end only the
//! executor: the runs keep going in their cgroups and the next executor
//! reports them as orphans, which is how a Linux executor survives an
//! upgrade (there is no hand-over). A run outlives `systemctl stop` the same
//! way until the control plane's orphan policy ends it.

use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

use devrounds_core::DrError;
use devrounds_sys_linux::spawn::capture;
use serde_json::json;

pub const SERVICE: &str = "devrounds-executor.service";
pub const SLICE: &str = "devrounds.slice";
/// Where system units live; `service install` needs write access to it.
pub const UNIT_DIR: &str = "/etc/systemd/system";
/// The machine budget for the slice when no flag says otherwise: what the
/// services VPS leaves for DevRounds next to the services it hosts.
pub const DEFAULT_MEMORY_MAX: &str = "4G";
pub const DEFAULT_CPU_QUOTA: &str = "200%";
/// Throttle point below `MemoryMax`: reclaim starts here, so the slice slows
/// down before the hard limit instead of pressing the host's other services.
pub const DEFAULT_MEMORY_HIGH: &str = "3G";
/// Swap the slice may use. Unbounded, a run pushed 2 GiB into the host's
/// shared swap (P6-T12, 11/12/2026); Guilherme chose the safest fence for the
/// services VPS.
pub const DEFAULT_MEMORY_SWAP_MAX: &str = "512M";
/// Half the default weight (100) for CPU and IO: under contention the host's
/// production services win; on an idle host the slice still gets its quota.
const CPU_WEIGHT: u32 = 50;
const IO_WEIGHT: u32 = 50;

const SYSTEMCTL_TIMEOUT: Duration = Duration::from_secs(60);

/// What `service install` renders.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Install {
    /// The binary `ExecStart` runs.
    pub exe: PathBuf,
    /// The paired executor home, passed as `DEVROUNDS_EXECUTOR_HOME`.
    pub home: PathBuf,
    /// The account the service runs as; root when `None`.
    pub user: Option<String>,
    /// `MemoryMax` of the slice: bytes with an optional K, M, G or T suffix,
    /// or `infinity`.
    pub memory_max: String,
    /// `CPUQuota` of the slice: a percentage of one CPU, such as `200%`.
    pub cpu_quota: String,
    /// `MemoryHigh` of the slice, same format as `memory_max`.
    pub memory_high: String,
    /// `MemorySwapMax` of the slice, same format as `memory_max`.
    pub memory_swap_max: String,
}

impl Install {
    /// DR551 when a value would not survive in a unit file: it is written
    /// into one, so a stray newline or specifier would change its meaning.
    pub fn validate(&self) -> Result<(), DrError> {
        let invalid = |reason: String| DrError::new("DR551", json!({ "reason": reason }));
        if !valid_memory(&self.memory_max) {
            return Err(invalid(format!(
                "memory limit {:?} must be bytes with an optional K, M, G or T suffix, or infinity",
                self.memory_max
            )));
        }
        for (name, value) in [
            ("memory high", &self.memory_high),
            ("swap limit", &self.memory_swap_max),
        ] {
            if !valid_memory(value) {
                return Err(invalid(format!(
                    "{name} {value:?} must be bytes with an optional K, M, G or T suffix, or infinity"
                )));
            }
        }
        if !valid_quota(&self.cpu_quota) {
            return Err(invalid(format!(
                "cpu quota {:?} must be a whole percentage such as 200%",
                self.cpu_quota
            )));
        }
        if let Some(user) = &self.user
            && !valid_user(user)
        {
            return Err(invalid(format!(
                "user {user:?} is not a valid account name"
            )));
        }
        for path in [&self.exe, &self.home] {
            let text = path.to_string_lossy();
            if !path.is_absolute() || text.chars().any(char::is_control) {
                return Err(invalid(format!(
                    "{} must be an absolute path without control characters",
                    path.display()
                )));
            }
        }
        Ok(())
    }
}

fn valid_memory(value: &str) -> bool {
    if value == "infinity" {
        return true;
    }
    let digits = value.trim_end_matches(['K', 'M', 'G', 'T']);
    !digits.is_empty()
        && value.len() - digits.len() <= 1
        && digits.bytes().all(|byte| byte.is_ascii_digit())
}

fn valid_quota(value: &str) -> bool {
    value.strip_suffix('%').is_some_and(|digits| {
        !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
    })
}

fn valid_user(user: &str) -> bool {
    !user.is_empty()
        && user.len() <= 32
        && !user.starts_with('-')
        && user
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

/// A path or value as one unit-file word: quoted when it holds a space, with
/// `%` doubled because systemd reads `%x` as a specifier.
fn word(text: &str) -> String {
    let text = text
        .replace('%', "%%")
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    if text.contains(char::is_whitespace) {
        format!("\"{text}\"")
    } else {
        text
    }
}

/// `devrounds.slice`.
pub fn render_slice(install: &Install) -> String {
    format!(
        "[Unit]\n\
         Description=DevRounds executor and its runs\n\
         \n\
         [Slice]\n\
         MemoryHigh={}\n\
         MemoryMax={}\n\
         MemorySwapMax={}\n\
         CPUQuota={}\n\
         CPUWeight={CPU_WEIGHT}\n\
         IOWeight={IO_WEIGHT}\n",
        install.memory_high, install.memory_max, install.memory_swap_max, install.cpu_quota
    )
}

/// The `ExecStopPost` command: ends whatever is left in the executor's leaf
/// once the executor is gone. Rootless podman starts its pause process (the
/// holder of the user namespace) as a child of the executor, so it lands in
/// that leaf and `KillMode=process` leaves it running; the next start then
/// fails EBUSY, because systemd cannot put the new executor into a cgroup
/// that has controllers enabled for children while a child holds a process
/// (F-0122). Runs are in `runs/`, never in the leaf, so they keep going. The
/// leading `-` keeps a missing leaf (no run ever started) from failing the stop.
fn stop_post() -> String {
    format!(
        "-/bin/sh -c \"xargs -r kill < /sys/fs/cgroup/{SLICE}/{SERVICE}/executor/cgroup.procs\""
    )
}

/// `devrounds-executor.service`. Podman's runtime directory is the service's
/// own (`/run/devrounds-executor`, kept across restarts so a container a run
/// left going stays reachable): a system account has no `/run/user/<uid>`.
pub fn render_service(install: &Install) -> String {
    let user = install
        .user
        .as_ref()
        .map_or_else(String::new, |user| format!("User={user}\n"));
    format!(
        "[Unit]\n\
         Description=DevRounds executor\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         {user}\
         Slice={SLICE}\n\
         Delegate=yes\n\
         KillMode=process\n\
         Environment={home}\n\
         Environment=XDG_RUNTIME_DIR=/run/devrounds-executor\n\
         RuntimeDirectory=devrounds-executor\n\
         RuntimeDirectoryMode=0700\n\
         RuntimeDirectoryPreserve=yes\n\
         ExecStopPost={stop_post}\n\
         ExecStart={exe} run\n\
         Restart=always\n\
         RestartSec=5\n\
         \n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        home = word(&format!(
            "DEVROUNDS_EXECUTOR_HOME={}",
            install.home.display()
        )),
        exe = word(&install.exe.to_string_lossy()),
        stop_post = stop_post(),
    )
}

/// Writes both units to `dir`. With `activate`, then reloads systemd and
/// enables and starts the service; without it only the files are written (the
/// tests and a dry install).
pub fn install(dir: &Path, install: &Install, activate: bool) -> Result<(), DrError> {
    install.validate()?;
    write_unit(dir, SLICE, &render_slice(install))?;
    write_unit(dir, SERVICE, &render_service(install))?;
    if activate {
        systemctl(&["daemon-reload"])?;
        systemctl(&["enable", "--now", SERVICE])?;
    }
    Ok(())
}

/// Stops and disables the service and removes both units; units already gone
/// are fine.
pub fn uninstall(dir: &Path, activate: bool) -> Result<(), DrError> {
    if activate {
        // Not loaded is the normal answer for a service that was never installed.
        let _ = systemctl(&["disable", "--now", SERVICE]);
    }
    for name in [SERVICE, SLICE] {
        match fs::remove_file(dir.join(name)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(unwritable(&dir.join(name), &error)),
        }
    }
    if activate {
        systemctl(&["daemon-reload"])?;
    }
    Ok(())
}

fn write_unit(dir: &Path, name: &str, text: &str) -> Result<(), DrError> {
    let path = dir.join(name);
    fs::write(&path, text).map_err(|error| unwritable(&path, &error))
}

fn unwritable(path: &Path, error: &io::Error) -> DrError {
    DrError::new(
        "DR550",
        json!({ "path": path.display().to_string(), "reason": error.to_string() }),
    )
}

fn systemctl(args: &[&str]) -> Result<(), DrError> {
    let failed = |reason: String| {
        DrError::new(
            "DR501",
            json!({ "reason": format!("systemctl {}: {reason}", args.join(" ")) }),
        )
    };
    let done = capture("systemctl", args, SYSTEMCTL_TIMEOUT)
        .map_err(|error| failed(error.to_string()))?
        .ok_or_else(|| failed("did not answer in time".to_owned()))?;
    if done.code == Some(0) {
        return Ok(());
    }
    let line = done
        .stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("exited with an error");
    Err(failed(line.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Install {
        Install {
            exe: "/opt/devrounds/devrounds-executor".into(),
            home: "/srv/devrounds/home".into(),
            user: Some("devrounds".to_owned()),
            memory_max: DEFAULT_MEMORY_MAX.to_owned(),
            cpu_quota: DEFAULT_CPU_QUOTA.to_owned(),
            memory_high: DEFAULT_MEMORY_HIGH.to_owned(),
            memory_swap_max: DEFAULT_MEMORY_SWAP_MAX.to_owned(),
        }
    }

    #[test]
    fn the_slice_carries_the_limits() {
        let slice = render_slice(&sample());
        assert!(slice.contains("MemoryMax=4G\n"), "{slice}");
        assert!(slice.contains("CPUQuota=200%\n"), "{slice}");
        for line in [
            "MemoryHigh=3G",
            "MemorySwapMax=512M",
            "CPUWeight=50",
            "IOWeight=50",
        ] {
            assert!(
                slice.lines().any(|l| l == line),
                "{line} missing in {slice}"
            );
        }
    }

    #[test]
    fn the_service_runs_in_the_slice_with_its_own_cgroup_and_leaves_runs_alone() {
        let service = render_service(&sample());
        for line in [
            "Slice=devrounds.slice",
            "Delegate=yes",
            "KillMode=process",
            "User=devrounds",
            "Environment=DEVROUNDS_EXECUTOR_HOME=/srv/devrounds/home",
            "ExecStart=/opt/devrounds/devrounds-executor run",
            "Environment=XDG_RUNTIME_DIR=/run/devrounds-executor",
            "RuntimeDirectory=devrounds-executor",
            "RuntimeDirectoryPreserve=yes",
            "ExecStopPost=-/bin/sh -c \"xargs -r kill < /sys/fs/cgroup/devrounds.slice/devrounds-executor.service/executor/cgroup.procs\"",
        ] {
            assert!(
                service.lines().any(|l| l == line),
                "{line} missing in {service}"
            );
        }
    }

    #[test]
    fn paths_with_spaces_and_specifiers_stay_one_word() {
        let install = Install {
            exe: "/opt/dev rounds/100%/devrounds-executor".into(),
            ..sample()
        };
        let service = render_service(&install);
        assert!(
            service.contains("ExecStart=\"/opt/dev rounds/100%%/devrounds-executor\" run"),
            "{service}"
        );
    }

    #[test]
    fn values_that_would_change_the_unit_are_refused() {
        for bad in [
            Install {
                memory_max: "4G\nExecStart=/bin/sh".into(),
                ..sample()
            },
            Install {
                memory_max: "G".into(),
                ..sample()
            },
            Install {
                cpu_quota: "200".into(),
                ..sample()
            },
            Install {
                memory_swap_max: "512M\nCPUQuota=".into(),
                ..sample()
            },
            Install {
                user: Some("root\nUser=x".into()),
                ..sample()
            },
            Install {
                home: "relative/home".into(),
                ..sample()
            },
        ] {
            assert_eq!(
                bad.validate().expect_err("refused").code,
                "DR551",
                "{bad:?}"
            );
        }
        assert!(sample().validate().is_ok());
        assert!(
            Install {
                memory_max: "infinity".into(),
                ..sample()
            }
            .validate()
            .is_ok()
        );
    }

    #[test]
    fn install_and_uninstall_write_and_remove_both_units() {
        let dir = tempfile::tempdir().expect("tempdir");
        install(dir.path(), &sample(), false).expect("install");
        assert!(dir.path().join(SERVICE).is_file());
        assert!(dir.path().join(SLICE).is_file());
        uninstall(dir.path(), false).expect("uninstall");
        assert!(!dir.path().join(SERVICE).exists());
        assert!(!dir.path().join(SLICE).exists());
        uninstall(dir.path(), false).expect("already gone is fine");
    }
}
