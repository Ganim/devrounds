//! Feature `workspace`: a job by repository (`JobSpec::workspace`) runs in a
//! checkout this executor makes from its mirror of the repository, so the
//! machine needs no checkout of its own. The control plane takes the
//! commands from the repository's provider, so this module names no tool.
//!
//! Layout, under the directory that holds the runs directory:
//! `workspaces/mirrors/<mirror>` (kept across runs, so a second run of the
//! repository only fetches) and `workspaces/checkouts/<run>` (made before
//! the run, dropped after it). Commands of one mirror take turns: two
//! fetches into one repository at once can fail on its locks.
//!
//! The credential the commands use arrives as the Offer's `secret_env`
//! entries the spec names in `secret_env`. The run loop takes them out
//! before the run's environment is built, so they reach these commands only;
//! they stay in the run's redactor like any secret.

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use crate::platform::{ExitReport, Runner};
use devrounds_core::{LaunchSpec, Probe, RunOutput, StopPolicy, WorkspaceSpec};
use devrounds_protocol::SecretEnv;

/// One command's time: a first fetch of a large repository is slow, a hung
/// one must still end.
const STEP_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Stderr bytes a failure's summary keeps (the redactor runs over it).
const STDERR_TAIL: usize = 600;

/// The directories of one run's workspace.
#[derive(Debug, Clone)]
pub(crate) struct Paths {
    pub mirror: PathBuf,
    pub checkout: PathBuf,
}

/// The paths of `run`'s workspace, or why the spec is unusable: a mirror
/// name must be one plain path segment.
pub(crate) fn paths(runs_dir: &Path, run: &str, spec: &WorkspaceSpec) -> Result<Paths, String> {
    let plain = !spec.mirror.is_empty()
        && spec.mirror != "."
        && spec.mirror != ".."
        && spec
            .mirror
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    if !plain {
        return Err(format!(
            "workspace mirror {:?} is not a plain directory name",
            spec.mirror
        ));
    }
    let root = runs_dir.parent().unwrap_or(runs_dir).join("workspaces");
    Ok(Paths {
        mirror: root.join("mirrors").join(&spec.mirror),
        checkout: root.join("checkouts").join(run),
    })
}

/// Makes the run's checkout directory, empty, so the run can be prepared in
/// it before the checkout fills it. A directory left by an earlier attempt
/// of the run goes first.
pub(crate) fn reserve(paths: &Paths) -> Result<(), String> {
    if paths.checkout.exists() {
        std::fs::remove_dir_all(&paths.checkout).map_err(|error| {
            format!(
                "old checkout {} not removed: {error}",
                paths.checkout.display()
            )
        })?;
    }
    std::fs::create_dir_all(&paths.checkout)
        .map_err(|error| format!("checkout {} not created: {error}", paths.checkout.display()))
}

/// Splits the Offer's secrets into the run's and the workspace commands'.
pub(crate) fn split_secrets(
    secrets: Vec<SecretEnv>,
    spec: Option<&WorkspaceSpec>,
) -> (Vec<SecretEnv>, Vec<SecretEnv>) {
    let Some(spec) = spec else {
        return (secrets, Vec::new());
    };
    secrets
        .into_iter()
        .partition(|secret| !spec.secret_env.iter().any(|name| name == &secret.name))
}

fn mirror_lock(mirror: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Arc::clone(locks.entry(mirror.to_path_buf()).or_default())
}

/// Brings the job's ref into the mirror (made first when missing) and
/// checks it out in the run's directory. `env` is the run's environment;
/// the commands get the spec's `env` and `secrets` over it.
pub(crate) async fn make(
    runner: &Runner,
    spec: &WorkspaceSpec,
    paths: &Paths,
    env: &BTreeMap<String, String>,
    secrets: &[SecretEnv],
    run_dir: &Path,
) -> Result<(), String> {
    let lock = mirror_lock(&paths.mirror);
    let _turn = lock.lock().await;
    let env = step_env(env, spec, secrets);
    let cwd = paths.mirror.parent().unwrap_or(&paths.mirror).to_path_buf();
    if !paths.mirror.exists() {
        std::fs::create_dir_all(&cwd).map_err(|error| {
            format!(
                "workspaces directory {} not created: {error}",
                cwd.display()
            )
        })?;
        if let Err(error) = run_steps(runner, &spec.init, "init", paths, &cwd, &env, run_dir).await
        {
            // A half-made mirror would fail every later fetch.
            let _ = std::fs::remove_dir_all(&paths.mirror);
            return Err(error);
        }
    }
    run_steps(runner, &spec.fetch, "fetch", paths, &cwd, &env, run_dir).await?;
    run_steps(
        runner,
        &spec.checkout,
        "checkout",
        paths,
        &cwd,
        &env,
        run_dir,
    )
    .await
}

/// Drops the run's checkout: every `remove` command runs even when one
/// before it failed, then whatever is left of the directory goes.
pub(crate) async fn remove(
    runner: &Runner,
    spec: &WorkspaceSpec,
    paths: &Paths,
    env: &BTreeMap<String, String>,
    run_dir: &Path,
) {
    let lock = mirror_lock(&paths.mirror);
    let _turn = lock.lock().await;
    let env = step_env(env, spec, &[]);
    let cwd = paths.mirror.parent().unwrap_or(&paths.mirror).to_path_buf();
    if paths.mirror.exists() {
        for (index, step) in spec.remove.iter().enumerate() {
            let tag = format!("remove{index}");
            if let Err(error) = run_step(runner, step, &tag, paths, &cwd, &env, run_dir).await {
                tracing::warn!(checkout = %paths.checkout.display(), %error, "workspace remove step failed");
            }
        }
    }
    // A checkout can hold many files: removed off the async threads.
    let checkout = paths.checkout.clone();
    let removed = tokio::task::spawn_blocking(move || {
        if checkout.exists() {
            std::fs::remove_dir_all(&checkout)
        } else {
            Ok(())
        }
    })
    .await;
    if let Ok(Err(error)) = removed {
        tracing::warn!(checkout = %paths.checkout.display(), %error, "checkout not removed");
    }
}

fn step_env(
    env: &BTreeMap<String, String>,
    spec: &WorkspaceSpec,
    secrets: &[SecretEnv],
) -> BTreeMap<String, String> {
    let mut all = env.clone();
    all.extend(
        spec.env
            .iter()
            .map(|(name, value)| (name.clone(), value.clone())),
    );
    all.extend(
        secrets
            .iter()
            .map(|secret| (secret.name.clone(), secret.value.expose().to_owned())),
    );
    all
}

async fn run_steps(
    runner: &Runner,
    steps: &[Probe],
    tag: &str,
    paths: &Paths,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    run_dir: &Path,
) -> Result<(), String> {
    for (index, step) in steps.iter().enumerate() {
        run_step(
            runner,
            step,
            &format!("{tag}{index}"),
            paths,
            cwd,
            env,
            run_dir,
        )
        .await?;
    }
    Ok(())
}

/// `{mirror}` and `{checkout}` in an argument become the run's paths.
fn substitute(arg: &str, paths: &Paths) -> String {
    arg.replace("{mirror}", &paths.mirror.to_string_lossy())
        .replace("{checkout}", &paths.checkout.to_string_lossy())
}

async fn run_step(
    runner: &Runner,
    step: &Probe,
    tag: &str,
    paths: &Paths,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    run_dir: &Path,
) -> Result<(), String> {
    let stderr = run_dir.join(format!("workspace.{tag}.stderr.raw"));
    let spec = LaunchSpec {
        program: step.program.clone(),
        args: step.args.iter().map(|arg| substitute(arg, paths)).collect(),
        cwd: cwd.to_path_buf(),
        env: env.clone(),
        output: RunOutput {
            stdout: run_dir.join(format!("workspace.{tag}.stdout.raw")),
            stderr: stderr.clone(),
        },
    };
    let unit = runner
        .spawn_unit(spec)
        .await
        .map_err(|error| format!("workspace {tag}: {} could not start: {error}", step.program))?;
    let report = match tokio::time::timeout(STEP_TIMEOUT, unit.wait_report()).await {
        Ok(report) => report,
        Err(_) => {
            let _ = unit.stop_with_report(StopPolicy::default()).await;
            return Err(format!(
                "workspace {tag}: ran past {} s",
                STEP_TIMEOUT.as_secs()
            ));
        }
    };
    let ExitReport { outcome, .. } =
        report.map_err(|error| format!("workspace {tag}: no exit report: {error}"))?;
    if outcome.code == Some(0) {
        return Ok(());
    }
    let tail = std::fs::read(&stderr)
        .map(|bytes| {
            let text = String::from_utf8_lossy(&bytes);
            let text = text.trim();
            let start = text
                .char_indices()
                .rev()
                .nth(STDERR_TAIL)
                .map_or(0, |(index, _)| index);
            text[start..].to_owned()
        })
        .unwrap_or_default();
    Err(format!(
        "workspace {tag} failed (exit {}): {tail}",
        outcome
            .code
            .map_or_else(|| "none".to_owned(), |code| code.to_string())
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(mirror: &str) -> WorkspaceSpec {
        WorkspaceSpec {
            mirror: mirror.to_owned(),
            init: Vec::new(),
            fetch: Vec::new(),
            checkout: Vec::new(),
            remove: Vec::new(),
            env: BTreeMap::new(),
            secret_env: vec!["CRED".to_owned()],
        }
    }

    #[test]
    fn mirror_must_be_one_plain_segment() {
        let runs = Path::new("/data/runs");
        assert!(paths(runs, "r1", &spec("p__acme__app")).is_ok());
        for bad in ["", "..", "a/b", "a\\b", "x y"] {
            assert!(paths(runs, "r1", &spec(bad)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn workspace_secrets_never_reach_the_run() {
        let secret = |name: &str| SecretEnv {
            name: name.to_owned(),
            secret: "s".to_owned(),
            value: devrounds_protocol::SecretValue::new("value-0123456789".to_owned()),
        };
        let (run, steps) = split_secrets(vec![secret("CRED"), secret("OTHER")], Some(&spec("m")));
        assert_eq!(
            run.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["OTHER"]
        );
        assert_eq!(
            steps.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["CRED"]
        );
    }
}
