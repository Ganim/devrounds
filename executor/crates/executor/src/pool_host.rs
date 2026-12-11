//! Feature `pool-host` (P6-T02): this Linux executor starts the machines of
//! a `vps-container` compute pool as rootless Podman containers inside its
//! own delegated cgroup, so every pool machine and every run on it stays in
//! the host's slice (`devrounds.slice` on the VPS) and under its limits.
//!
//! A pool container gets this executor's binary read-only, the host's CA
//! bundle read-only, the control plane URL and one single-use pairing code;
//! nothing else of the host. It pairs with the code (`pool-boot`) and serves.
//! The control plane lists the containers by label and removes the ones it
//! does not know (its reaper), so a leaked container never outlives a reap.

use std::path::Path;

use devrounds_protocol::{PoolInstance, PoolProvision};

/// Labels every pool container carries; [`list`] reads them back.
pub const LABEL_POOL: &str = "devrounds.pool";
pub const LABEL_DEPLOYMENT: &str = "devrounds.deployment";
pub const LABEL_MACHINE: &str = "devrounds.machine";

/// What `pool-boot` reads to pair, set only in a pool container. A run never
/// sees them (serve drops them from the machine environment).
pub const POOL_URL_ENV: &str = "DEVROUNDS_POOL_URL";
pub const POOL_CODE_ENV: &str = "DEVROUNDS_POOL_CODE";
pub const POOL_BOOT_ENV: [&str; 2] = [POOL_URL_ENV, POOL_CODE_ENV];

/// Where the binary and the executor home are inside a pool container.
pub const CONTAINER_BINARY: &str = "/usr/local/bin/devrounds-executor";
pub const CONTAINER_HOME: &str = "/var/lib/devrounds";
/// The host CA bundle the executor's TLS (native roots) reads: slim images
/// often ship none.
pub const CA_BUNDLE: &str = "/etc/ssl/certs/ca-certificates.crt";

/// The cgroup below the host's delegated one that holds the pool containers,
/// beside `executor` and `runs`.
pub const POOLS_CGROUP: &str = "pools";

/// Processes one pool container may hold, like a run's container.
const PIDS_MAX: u32 = 4096;

/// The container name of pool machine `name`.
pub fn container_name(name: &str) -> String {
    format!("devrounds-pool-{name}")
}

/// A machine name the control plane would mint (`MACHINE_NAME`): it becomes
/// a container name and a label, so nothing else gets through.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.'))
        && !name.starts_with(['-', '.'])
}

/// The `podman run` arguments that start pool machine `p` under the cgroup
/// `parent` (relative to the cgroup mount, as `--cgroup-parent` takes it),
/// running `binary` from the host. The code goes in through the environment
/// podman runs with (`-e NAME` copies it), never on its command line.
pub fn run_args(
    p: &PoolProvision,
    parent: &str,
    binary: &Path,
    ca_bundle: Option<&Path>,
) -> Result<Vec<String>, String> {
    if !valid_name(&p.name) || !valid_name(&p.pool) {
        return Err(format!(
            "refused pool machine name {:?} of pool {:?}",
            p.name, p.pool
        ));
    }
    if !crate::container::pinned(&p.image) {
        return Err(format!("image {} is not pinned by digest", p.image));
    }
    if p.memory_mb < 256 || p.cpus == 0 {
        return Err("a pool machine needs at least 256 MiB and one CPU".to_owned());
    }
    let mut args: Vec<String> = [
        "run",
        "--detach",
        "--replace",
        "--name",
        &container_name(&p.name),
        "--label",
        &format!("{LABEL_POOL}={}", p.pool),
        "--label",
        &format!("{LABEL_DEPLOYMENT}={}", p.deployment),
        "--label",
        &format!("{LABEL_MACHINE}={}", p.name),
        // The executor is PID 1 with a writable cgroup of its own, which its
        // runner needs (it moves itself into a leaf and starts runs beside).
        "--systemd=always",
        "--stop-signal=TERM",
        // pasta is refused network namespaces under the executor's runtime
        // directory by AppArmor on Ubuntu; slirp4netns is not.
        "--network=slirp4netns",
        &format!("--cgroup-parent={parent}"),
        &format!("--memory={}m", p.memory_mb),
        // No swap beyond the memory: the host slice's swap is small and shared.
        &format!("--memory-swap={}m", p.memory_mb),
        &format!("--cpus={}", p.cpus),
        &format!("--pids-limit={PIDS_MAX}"),
        "--volume",
        &format!("{}:{CONTAINER_BINARY}:ro", binary.display()),
        "--env",
        POOL_URL_ENV,
        "--env",
        POOL_CODE_ENV,
        "--env",
        &format!("DEVROUNDS_EXECUTOR_HOME={CONTAINER_HOME}"),
    ]
    .iter()
    .map(|arg| (*arg).to_owned())
    .collect();
    if let Some(bundle) = ca_bundle {
        args.push("--volume".to_owned());
        args.push(format!("{}:{CA_BUNDLE}:ro", bundle.display()));
        args.push("--env".to_owned());
        args.push(format!("SSL_CERT_FILE={CA_BUNDLE}"));
    }
    args.push(p.image.clone());
    args.push(CONTAINER_BINARY.to_owned());
    args.push("pool-boot".to_owned());
    Ok(args)
}

/// The `podman ps` format [`parse_list`] reads: name, state and the three
/// labels, tab-separated.
pub fn list_format() -> String {
    format!(
        "{{{{.Names}}}}\t{{{{.State}}}}\t{{{{index .Labels \"{LABEL_MACHINE}\"}}}}\t{{{{index .Labels \"{LABEL_POOL}\"}}}}\t{{{{index .Labels \"{LABEL_DEPLOYMENT}\"}}}}"
    )
}

/// The pool containers in `podman ps --format` output of [`list_format`].
pub fn parse_list(stdout: &str) -> Vec<PoolInstance> {
    stdout
        .lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let (_container, state, name, pool, deployment) = (
                parts.next()?,
                parts.next()?,
                parts.next()?,
                parts.next()?,
                parts.next()?,
            );
            (!name.is_empty()).then(|| PoolInstance {
                name: name.to_owned(),
                pool: pool.to_owned(),
                deployment: deployment.trim().to_owned(),
                running: state == "running",
            })
        })
        .collect()
}

#[cfg(target_os = "linux")]
pub use linux::PoolHost;

#[cfg(target_os = "linux")]
mod linux {
    use super::{
        CA_BUNDLE, POOL_CODE_ENV, POOL_URL_ENV, POOLS_CGROUP, PoolInstance, PoolProvision,
        container_name, list_format, parse_list, run_args, valid_name,
    };
    use devrounds_sys_linux::cgroup::{self, Cgroup};
    use std::collections::BTreeMap;
    use std::path::Path;
    use std::time::Duration;

    /// A host that starts pool containers: the cgroup they go under and the
    /// environment podman runs with.
    #[derive(Debug, Clone)]
    pub struct PoolHost {
        parent: String,
        machine_env: BTreeMap<String, String>,
    }

    /// `podman run` may pull nothing (the image is held) but still takes a
    /// few seconds to set the container up; the control plane waits 90 s.
    const RUN_TIMEOUT: Duration = Duration::from_secs(75);
    const HOUSEKEEPING_TIMEOUT: Duration = Duration::from_secs(25);
    const CONTROLLERS: [&str; 3] = ["memory", "pids", "cpu"];

    impl PoolHost {
        /// Creates `pools` beside `runs` (the runner's cgroup, see
        /// `cgroup::prepare_runs`) with the controllers passed down, so the
        /// containers' limits apply inside the host's own.
        pub fn prepare(
            runs: &Cgroup,
            machine_env: &BTreeMap<String, String>,
        ) -> Result<Self, String> {
            let base = runs
                .path()
                .parent()
                .ok_or_else(|| "the runs cgroup has no parent".to_owned())?;
            let pools = Cgroup::at(base.join(POOLS_CGROUP));
            if !pools.exists() {
                Cgroup::at(base)
                    .create_child(POOLS_CGROUP)
                    .map_err(|error| format!("pools cgroup not created: {error}"))?;
            }
            pools
                .enable_controllers(&CONTROLLERS)
                .map_err(|error| format!("pools cgroup controllers not enabled: {error}"))?;
            let relative = pools.path().strip_prefix(cgroup::MOUNT).map_err(|_| {
                format!("{} is not under {}", pools.path().display(), cgroup::MOUNT)
            })?;
            Ok(Self {
                parent: format!("/{}", relative.display()),
                machine_env: crate::container::podman_env(machine_env),
            })
        }

        /// The cgroup the containers go under, relative to the cgroup mount.
        pub fn parent(&self) -> &str {
            &self.parent
        }

        fn podman(
            &self,
            args: &[String],
            extra_env: &[(&str, &str)],
            timeout: Duration,
        ) -> Result<String, String> {
            let mut env = self.machine_env.clone();
            for (name, value) in extra_env {
                env.insert((*name).to_owned(), (*value).to_owned());
            }
            let all: Vec<&str> = crate::container::GLOBAL
                .iter()
                .copied()
                .chain(args.iter().map(String::as_str))
                .collect();
            match devrounds_sys_linux::spawn::capture_env("podman", &all, &env, timeout) {
                Ok(Some(captured)) if captured.code == Some(0) => Ok(captured.stdout),
                Ok(Some(captured)) => Err(format!(
                    "podman {} exited {:?}: {}",
                    args.first().map_or("", String::as_str),
                    captured.code,
                    captured.stderr.trim()
                )),
                Ok(None) => Err(format!(
                    "podman {} timed out",
                    args.first().map_or("", String::as_str)
                )),
                Err(error) => Err(format!("podman did not start: {error}")),
            }
        }

        /// Starts pool machine `p`. Blocks.
        pub fn provision(&self, p: &PoolProvision) -> Result<PoolInstance, String> {
            let binary = std::env::current_exe()
                .map_err(|error| format!("own binary not found: {error}"))?;
            let bundle = Path::new(CA_BUNDLE);
            let args = run_args(p, &self.parent, &binary, bundle.is_file().then_some(bundle))?;
            self.podman(
                &args,
                &[(POOL_URL_ENV, &p.url), (POOL_CODE_ENV, &p.code)],
                RUN_TIMEOUT,
            )?;
            Ok(PoolInstance {
                name: p.name.clone(),
                pool: p.pool.clone(),
                deployment: p.deployment.clone(),
                running: true,
            })
        }

        /// Every pool container on this host. Blocks.
        pub fn list(&self) -> Result<Vec<PoolInstance>, String> {
            let args: Vec<String> = [
                "ps",
                "--all",
                "--filter",
                &format!("label={}", super::LABEL_POOL),
                "--format",
                &list_format(),
            ]
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect();
            Ok(parse_list(&self.podman(
                &args,
                &[],
                HOUSEKEEPING_TIMEOUT,
            )?))
        }

        /// Removes pool machine `name`'s container; gone already is fine. Blocks.
        pub fn release(&self, name: &str) -> Result<(), String> {
            if !valid_name(name) {
                return Err(format!("refused pool machine name {name:?}"));
            }
            let args: Vec<String> = [
                "rm",
                "--force",
                "--time",
                "10",
                "--ignore",
                &container_name(name),
            ]
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect();
            self.podman(&args, &[], HOUSEKEEPING_TIMEOUT).map(|_| ())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provision() -> PoolProvision {
        PoolProvision {
            id: "c1".to_owned(),
            name: "ci-3f9a2c".to_owned(),
            pool: "ci".to_owned(),
            deployment: "cp.example/t1".to_owned(),
            image: format!("docker.io/library/node@sha256:{}", "a".repeat(64)),
            url: "https://cp.example".to_owned(),
            code: "7QK3M9XA".to_owned(),
            memory_mb: 1536,
            cpus: 1,
        }
    }

    #[test]
    fn run_args_keep_the_code_off_the_command_line_and_limit_the_container() {
        let args = run_args(
            &provision(),
            "/devrounds.slice/host.service/pools",
            Path::new("/opt/devrounds/devrounds-executor"),
            Some(Path::new(CA_BUNDLE)),
        )
        .expect("valid provision");
        assert!(!args.iter().any(|arg| arg.contains("7QK3M9XA")));
        for expected in [
            "--cgroup-parent=/devrounds.slice/host.service/pools",
            "--memory=1536m",
            "--memory-swap=1536m",
            "--cpus=1",
            "--network=slirp4netns",
            "--systemd=always",
            "devrounds.pool=ci",
            "devrounds.machine=ci-3f9a2c",
            "/opt/devrounds/devrounds-executor:/usr/local/bin/devrounds-executor:ro",
            POOL_CODE_ENV,
        ] {
            assert!(args.iter().any(|arg| arg == expected), "missing {expected}");
        }
        assert_eq!(&args[args.len() - 2..], [CONTAINER_BINARY, "pool-boot"]);
    }

    #[test]
    fn run_args_refuse_unpinned_images_and_odd_names() {
        let mut p = provision();
        p.image = "node:24-slim".to_owned();
        assert!(run_args(&p, "/x", Path::new("/b"), None).is_err());
        let mut p = provision();
        p.name = "--privileged".to_owned();
        assert!(run_args(&p, "/x", Path::new("/b"), None).is_err());
    }

    #[test]
    fn parse_list_reads_labels_and_state() {
        let out = "devrounds-pool-ci-1\trunning\tci-1\tci\tcp.example/t1\n\
                   devrounds-pool-ci-2\texited\tci-2\tci\tcp.example/t1\n\
                   junk\n";
        assert_eq!(
            parse_list(out),
            vec![
                PoolInstance {
                    name: "ci-1".to_owned(),
                    pool: "ci".to_owned(),
                    deployment: "cp.example/t1".to_owned(),
                    running: true
                },
                PoolInstance {
                    name: "ci-2".to_owned(),
                    pool: "ci".to_owned(),
                    deployment: "cp.example/t1".to_owned(),
                    running: false
                },
            ]
        );
    }
}
