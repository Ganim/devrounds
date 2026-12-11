//! Feature `isolation`, mode `container` (P6-T03, design §2E): a run's
//! processes run in a rootless Podman container started as the run's own
//! process, never by a daemon.
//!
//! - `--cgroups=disabled` keeps podman, conmon and the container's processes
//!   in the run's unit cgroup, so peak memory, the learned need, stall and stop
//!   read and act on them exactly as on a native run. Podman cannot set limits
//!   then, so [`limit`] writes `memory.max` and `pids.max` into the unit.
//! - No value travels on podman's argv or into its stored container config
//!   (which `podman inspect` shows and which sits on disk): the run's
//!   environment goes into a file on tmpfs (`/dev/shm`), mounted read-only and
//!   sourced by `/bin/sh` before the job's program. An image without
//!   `/bin/sh` cannot run here.
//! - Containers carry the label `devrounds.run=<run>`; [`sweep`] reports the
//!   ones an earlier executor left and removes those no longer running. A
//!   container is never adopted.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use devrounds_core::{IsolationSpec, LaunchSpec};
use devrounds_protocol::MachineCapabilities;

/// The label every DevRounds container carries.
pub const LABEL: &str = "devrounds.run";

/// What podman itself needs from the executor's environment; no run value.
const PODMAN_ENV: [&str; 6] = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
];

/// Variables the container keeps from its image rather than the host's.
const IMAGE_OWNED: [&str; 3] = ["PATH", "HOME", "HOSTNAME"];

/// The processes a container run may start at most.
#[cfg(target_os = "linux")]
const PIDS_MAX: u32 = 4096;

static CAPABILITIES: OnceLock<MachineCapabilities> = OnceLock::new();

/// This machine's capabilities: what [`detect`] found, else a native-only machine.
pub fn capabilities() -> &'static MachineCapabilities {
    CAPABILITIES.get_or_init(|| native(None))
}

/// Whether runs here can be containers.
pub fn can_contain() -> bool {
    capabilities()
        .isolation
        .iter()
        .any(|mode| mode == "container")
}

fn native(runtime: Option<String>) -> MachineCapabilities {
    let mut isolation = vec!["none".to_owned()];
    if runtime.is_some() {
        isolation.push("container".to_owned());
    }
    MachineCapabilities {
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        isolation,
        container_runtime: runtime,
    }
}

/// Looks for rootless podman (Linux only) and records the result for every
/// later `Hello`. Blocks for one `podman version`.
pub fn detect(machine_env: &BTreeMap<String, String>) -> &'static MachineCapabilities {
    let runtime = if cfg!(target_os = "linux")
        && Path::new("/dev/shm").is_dir()
        && on_path(machine_env, "crun")
    {
        podman(machine_env, &["version", "--format", "{{.Client.Version}}"])
            .filter(|(code, _)| *code == Some(0))
            .map(|(_, stdout)| stdout.trim().to_owned())
            .filter(|version| !version.is_empty())
            .map(|version| format!("podman {version}"))
    } else {
        None
    };
    CAPABILITIES.get_or_init(|| native(runtime))
}

/// podman's global options: cgroupfs, since a service user has no systemd
/// user session, and crun, the runtime that runs a container without cgroups
/// of its own (runc refuses `--cgroups=disabled`).
pub(crate) const GLOBAL: [&str; 2] = ["--cgroup-manager=cgroupfs", "--runtime=crun"];

/// How long a podman housekeeping command (version, ps, rm) may take.
#[cfg(target_os = "linux")]
const PODMAN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Runs podman with [`GLOBAL`] and only [`podman_env`]: (exit code, stdout),
/// or `None` when it did not start or end in time, and always off Linux.
#[cfg(target_os = "linux")]
fn podman(machine_env: &BTreeMap<String, String>, args: &[&str]) -> Option<(Option<i32>, String)> {
    let all: Vec<&str> = GLOBAL.iter().chain(args).copied().collect();
    devrounds_sys_linux::spawn::capture_env(
        "podman",
        &all,
        &podman_env(machine_env),
        PODMAN_TIMEOUT,
    )
    .ok()
    .flatten()
    .map(|captured| (captured.code, captured.stdout))
}

#[cfg(not(target_os = "linux"))]
fn podman(_: &BTreeMap<String, String>, _: &[&str]) -> Option<(Option<i32>, String)> {
    None
}

/// Whether `program` is in a directory of `PATH`.
fn on_path(machine_env: &BTreeMap<String, String>, program: &str) -> bool {
    machine_env
        .get("PATH")
        .is_some_and(|path| std::env::split_paths(path).any(|dir| dir.join(program).is_file()))
}

/// The part of the executor's environment podman runs with.
pub fn podman_env(machine_env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    machine_env
        .iter()
        .filter(|(name, _)| PODMAN_ENV.contains(&name.as_str()))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect()
}

/// The container's name for run `run`.
pub fn name(run: &str) -> String {
    format!("devrounds-{run}")
}

/// The tmpfs directory holding run `run`'s environment file.
fn env_dir(run: &str) -> PathBuf {
    let uid = owner_uid().map_or_else(|| "x".to_owned(), |uid| uid.to_string());
    PathBuf::from(format!("/dev/shm/devrounds-{uid}")).join(run)
}

#[cfg(unix)]
fn owner_uid() -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata("/proc/self").ok().map(|meta| meta.uid())
}

#[cfg(not(unix))]
fn owner_uid() -> Option<u32> {
    None
}

/// The image to run: the job type's, or the checkout's devcontainer image,
/// which must be pinned by digest as well.
pub fn image(isolation: &IsolationSpec, cwd: &Path) -> Result<String, String> {
    if let Some(image) = &isolation.image {
        return Ok(image.clone());
    }
    if !isolation.from_devcontainer {
        return Err("the isolation names no image".to_owned());
    }
    let files = [
        cwd.join(".devcontainer").join("devcontainer.json"),
        cwd.join(".devcontainer.json"),
    ];
    let file = files
        .iter()
        .find(|file| file.is_file())
        .ok_or_else(|| format!("no .devcontainer/devcontainer.json in {}", cwd.display()))?;
    let text =
        std::fs::read_to_string(file).map_err(|error| format!("{}: {error}", file.display()))?;
    // devcontainer.json allows // comment lines, which JSON does not.
    let json: String = text
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    let value: serde_json::Value =
        serde_json::from_str(&json).map_err(|error| format!("{}: {error}", file.display()))?;
    let image = value
        .get("image")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| {
            format!(
                "{} names no image (a Dockerfile build is not supported)",
                file.display()
            )
        })?;
    if pinned(image) {
        Ok(image.to_owned())
    } else {
        Err(format!(
            "the devcontainer image {image} is not pinned by digest (DR107)"
        ))
    }
}

/// `name@sha256:<64 hex>`, as the control plane requires of a job type's image.
pub fn pinned(image: &str) -> bool {
    image.split_once("@sha256:").is_some_and(|(name, digest)| {
        !name.is_empty()
            && digest.len() == 64
            && digest
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// Writes `env` (less `hidden` and what the image owns) as a file of
/// `export NAME='value'` lines, owner-only, on tmpfs. Returns its directory.
fn write_env(
    run: &str,
    env: &BTreeMap<String, String>,
    hidden: &[&str],
) -> Result<PathBuf, String> {
    let dir = env_dir(run);
    create_private_dir(&dir).map_err(|error| format!("{}: {error}", dir.display()))?;
    let mut text = String::new();
    for (name, value) in env {
        let skip = IMAGE_OWNED.contains(&name.as_str())
            || hidden
                .iter()
                .any(|hidden| hidden.eq_ignore_ascii_case(name))
            || !shell_name(name);
        if !skip {
            text.push_str(&format!(
                "export {name}='{}'\n",
                value.replace('\'', r"'\''")
            ));
        }
    }
    let file = dir.join("env");
    write_private(&file, text.as_bytes())
        .map_err(|error| format!("{}: {error}", file.display()))?;
    Ok(dir)
}

fn shell_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|first| first == b'_' || first.is_ascii_alphabetic())
        && bytes.all(|byte| byte == b'_' || byte.is_ascii_alphanumeric())
}

#[cfg(unix)]
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    if let Some(parent) = dir.parent() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
    }
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
}

#[cfg(not(unix))]
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)
}

#[cfg(unix)]
fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let _ = std::fs::remove_file(file);
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(file)?
        .write_all(bytes)
}

#[cfg(not(unix))]
fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::write(file, bytes)
}

/// podman's arguments up to the image: one container for run `run` with the
/// checkout `cwd` at `/workspace` (read-only when the spec says so), the
/// environment file and, for a command, the run directory at its own path
/// (`DEVROUNDS_RUN_DIR`).
fn run_args(
    run: &str,
    isolation: &IsolationSpec,
    cwd: &Path,
    env_dir: &Path,
    run_dir: Option<&Path>,
    detached: bool,
) -> Vec<String> {
    let mut args: Vec<String> = GLOBAL.map(str::to_owned).to_vec();
    args.extend(
        [
            "run",
            "--rm",
            "--cgroups=disabled",
            "--cap-drop=all",
            "--security-opt=no-new-privileges",
            "--userns=keep-id",
            "--log-driver=none",
            "--pull=never",
        ]
        .map(str::to_owned),
    );
    if detached {
        args.push("--detach".to_owned());
    }
    args.push(format!("--name={}", name(run)));
    args.push(format!("--label={LABEL}={run}"));
    if isolation.network != "egress" {
        args.push("--network=none".to_owned());
    }
    if isolation.read_only {
        args.push("--read-only".to_owned());
    }
    let checkout_mode = if isolation.checkout_read_only {
        ":ro"
    } else {
        ""
    };
    args.push(format!(
        "--volume={}:/workspace{checkout_mode}",
        cwd.display()
    ));
    args.push("--workdir=/workspace".to_owned());
    args.push(format!("--volume={}:/run/devrounds:ro", env_dir.display()));
    if let Some(run_dir) = run_dir {
        args.push(format!("--volume={0}:{0}", run_dir.display()));
    }
    args
}

/// Turns a command run's launch spec into `podman run` of the same program in
/// the container. `spec.env` becomes podman's own environment; the run's goes
/// into the environment file.
pub fn command_launch(
    spec: &mut LaunchSpec,
    run: &str,
    isolation: &IsolationSpec,
    run_dir: &Path,
    machine_env: &BTreeMap<String, String>,
) -> Result<(), String> {
    let image = image(isolation, &spec.cwd)?;
    let env_dir = write_env(run, &spec.env, &[])?;
    let mut args = run_args(run, isolation, &spec.cwd, &env_dir, Some(run_dir), false);
    args.push(image);
    args.extend(
        [
            "/bin/sh",
            "-c",
            ". /run/devrounds/env && exec \"$@\"",
            "devrounds",
        ]
        .map(str::to_owned),
    );
    args.push(std::mem::take(&mut spec.program));
    args.append(&mut spec.args);
    spec.program = "podman".to_owned();
    spec.args = args;
    spec.env = podman_env(machine_env);
    Ok(())
}

/// The plan of an agent session's container: started detached and idle by
/// the session process, its tools reaching it by `podman exec`. The model
/// credential and the hub token stay out of its environment file; the run
/// directory (the transcript) is not mounted.
#[cfg(target_os = "linux")]
pub fn session_plan(
    spec: &LaunchSpec,
    run: &str,
    isolation: &IsolationSpec,
    hidden: &[&str],
    machine_env: &BTreeMap<String, String>,
) -> Result<devrounds_agent_session::ContainerPlan, String> {
    let image = image(isolation, &spec.cwd)?;
    let env_dir = write_env(run, &spec.env, hidden)?;
    let mut run_args = run_args(run, isolation, &spec.cwd, &env_dir, None, true);
    run_args.push(image);
    run_args.extend(["sleep", "infinity"].map(str::to_owned));
    Ok(devrounds_agent_session::ContainerPlan {
        name: name(run),
        run_args,
        podman_env: podman_env(machine_env),
    })
}

/// Writes the container's limits into the run's unit cgroup, right after the
/// leader (podman) started and before podman creates the container.
#[cfg(target_os = "linux")]
pub fn limit(cgroup: &Path, isolation: &IsolationSpec) -> std::io::Result<()> {
    if let Some(mb) = isolation.memory_mb {
        let bytes = u64::from(mb) * 1024 * 1024;
        devrounds_sys_linux::cgroup::write_control(cgroup, "memory.max", &bytes.to_string())?;
    }
    devrounds_sys_linux::cgroup::write_control(cgroup, "pids.max", &PIDS_MAX.to_string())
}

/// After run `run` ended: removes its container (gone already when its
/// processes exited, unless they were killed) and its environment file. Blocks.
pub fn cleanup(run: &str, machine_env: &BTreeMap<String, String>) {
    let _ = podman(
        machine_env,
        &["rm", "--force", "--time", "0", "--ignore", &name(run)],
    );
    let _ = std::fs::remove_dir_all(env_dir(run));
}

/// Containers earlier executor processes left: each is reported; those no
/// longer running are removed with their environment files. Returns the
/// report lines. Blocks.
pub fn sweep(machine_env: &BTreeMap<String, String>) -> Vec<String> {
    let filter = format!("label={LABEL}");
    let format = format!("{{{{.Names}}}} {{{{.State}}}} {{{{index .Labels \"{LABEL}\"}}}}");
    let Some((Some(0), listed)) = podman(
        machine_env,
        &["ps", "--all", "--filter", &filter, "--format", &format],
    ) else {
        return Vec::new();
    };
    let mut report = Vec::new();
    for line in listed.lines() {
        let mut parts = line.split_whitespace();
        let (Some(container), Some(state), Some(run)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if state == "running" {
            report.push(format!(
                "container {container} of run {run} still runs; left to its run's orphan policy"
            ));
        } else {
            cleanup(run, machine_env);
            report.push(format!(
                "container {container} of run {run} ({state}) removed"
            ));
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    fn isolation() -> IsolationSpec {
        IsolationSpec {
            mode: "container".to_owned(),
            image: Some(format!(
                "docker.io/library/alpine@sha256:{}",
                "a".repeat(64)
            )),
            network: "none".to_owned(),
            memory_mb: None,
            read_only: false,
            from_devcontainer: false,
            checkout_read_only: false,
        }
    }

    #[test]
    fn a_read_only_checkout_leaves_the_run_directory_the_only_writable_mount() {
        let dir = Path::new("/env");
        let args = run_args("r", &isolation(), Path::new("/src"), dir, None, false);
        assert!(args.contains(&"--volume=/src:/workspace".to_owned()));
        let code_node = IsolationSpec {
            checkout_read_only: true,
            ..isolation()
        };
        let run_dir = Path::new("/runs/r");
        let args = run_args(
            "r",
            &code_node,
            Path::new("/src"),
            dir,
            Some(run_dir),
            false,
        );
        let mounts: Vec<&str> = args
            .iter()
            .map(String::as_str)
            .filter(|arg| arg.starts_with("--volume="))
            .collect();
        assert!(
            mounts.contains(&"--volume=/src:/workspace:ro"),
            "{mounts:?}"
        );
        // out/result.json is written to the run directory, so it alone stays writable.
        assert!(
            mounts
                .iter()
                .all(|mount| mount.ends_with(":ro") || *mount == "--volume=/runs/r:/runs/r"),
            "{mounts:?}"
        );
    }

    #[test]
    fn only_a_digest_pins_an_image() {
        assert!(pinned(&format!("alpine@sha256:{}", "0".repeat(64))));
        assert!(!pinned("alpine:3.22"));
        assert!(!pinned(&format!("alpine@sha256:{}", "0".repeat(63))));
        assert!(!pinned(&format!("@sha256:{}", "0".repeat(64))));
        assert!(!pinned(&format!("alpine@sha256:{}", "A".repeat(64))));
    }

    #[test]
    fn the_network_is_none_unless_egress_is_asked() {
        let dir = Path::new("/env");
        let args = run_args("r", &isolation(), Path::new("/src"), dir, None, false);
        assert!(args.contains(&"--network=none".to_owned()));
        assert!(args.contains(&"--cgroups=disabled".to_owned()));
        assert!(args.contains(&"--label=devrounds.run=r".to_owned()));
        let egress = IsolationSpec {
            network: "egress".to_owned(),
            ..isolation()
        };
        let args = run_args("r", &egress, Path::new("/src"), dir, None, false);
        assert!(!args.iter().any(|arg| arg.starts_with("--network")));
    }

    #[test]
    fn a_devcontainer_image_must_be_pinned() {
        let checkout =
            std::env::temp_dir().join(format!("devrounds-devcontainer-{}", std::process::id()));
        std::fs::create_dir_all(checkout.join(".devcontainer")).expect("dir");
        let file = checkout.join(".devcontainer").join("devcontainer.json");
        let from = IsolationSpec {
            image: None,
            from_devcontainer: true,
            ..isolation()
        };
        std::fs::write(&file, "{\n  // the base\n  \"image\": \"node:22\"\n}").expect("write");
        assert!(
            image(&from, &checkout)
                .expect_err("unpinned")
                .contains("DR107")
        );
        let pinned_image = format!("node@sha256:{}", "b".repeat(64));
        std::fs::write(&file, format!("{{\"image\": \"{pinned_image}\"}}")).expect("write");
        assert_eq!(image(&from, &checkout).expect("pinned"), pinned_image);
        let _ = std::fs::remove_dir_all(&checkout);
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn values_are_quoted_for_the_shell_and_hidden_names_left_out() {
        let mut env = BTreeMap::new();
        env.insert("TOKEN".to_owned(), "it's $HOME".to_owned());
        env.insert("PATH".to_owned(), "/host/bin".to_owned());
        env.insert("MODEL_KEY".to_owned(), "secret".to_owned());
        env.insert("bad-name".to_owned(), "x".to_owned());
        let run = format!("test-{}", std::process::id());
        let dir = write_env(&run, &env, &["model_key"]).expect("env file written");
        let text = std::fs::read_to_string(dir.join("env")).expect("env file");
        assert_eq!(text, "export TOKEN='it'\\''s $HOME'\n");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
