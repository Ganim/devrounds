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
//! The credential arrives as the Offer's `secret_env` entries the spec names
//! in `secret_env`. The run loop takes them out before the run's environment
//! is built, and only `fetch` gets them (the other commands see the names
//! empty); they stay in the run's redactor like any secret.
//!
//! A run on this machine can write into the mirror's directory, and the next
//! fetch runs there with another run's credential. So the mirror is never
//! trusted between commands: right after `init` the spec's `pristine` files
//! are copied to `workspaces/pristine/<mirror>`, and before every command
//! series that uses the mirror they are put back and the `scrub` entries
//! deleted. A mirror with no copy (made by an older executor, or cut short)
//! is made again.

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
    pub pristine: PathBuf,
    pub checkout: PathBuf,
}

fn plain(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// The paths of `run`'s workspace, or why the spec is unusable: a mirror
/// name, and each pristine and scrub entry, must be one plain path segment.
pub(crate) fn paths(runs_dir: &Path, run: &str, spec: &WorkspaceSpec) -> Result<Paths, String> {
    if !plain(&spec.mirror) {
        return Err(format!(
            "workspace mirror {:?} is not a plain directory name",
            spec.mirror
        ));
    }
    if let Some(name) = spec
        .pristine
        .iter()
        .chain(&spec.scrub)
        .find(|name| !plain(name))
    {
        return Err(format!("workspace entry {name:?} is not a plain name"));
    }
    let root = runs_dir.parent().unwrap_or(runs_dir).join("workspaces");
    Ok(Paths {
        mirror: root.join("mirrors").join(&spec.mirror),
        pristine: root.join("pristine").join(&spec.mirror),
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

/// Brings the job's ref into the mirror (made first when missing or not
/// trusted) and checks it out in the run's directory. `env` is the run's
/// environment; the commands get the spec's `env` over it, and `fetch` the
/// `secrets` too.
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
    let plain_env = step_env(env, spec, &[]);
    let cwd = paths.mirror.parent().unwrap_or(&paths.mirror).to_path_buf();
    if paths.mirror.exists() && !paths.pristine.exists() {
        remove_entry(&paths.mirror).map_err(|error| {
            format!(
                "untrusted mirror {} not removed: {error}",
                paths.mirror.display()
            )
        })?;
    }
    if !paths.mirror.exists() {
        std::fs::create_dir_all(&cwd).map_err(|error| {
            format!(
                "workspaces directory {} not created: {error}",
                cwd.display()
            )
        })?;
        let made =
            match run_steps(runner, &spec.init, "init", paths, &cwd, &plain_env, run_dir).await {
                Ok(()) => snapshot(spec, paths),
                Err(error) => Err(error),
            };
        if let Err(error) = made {
            // A half-made mirror would fail every later fetch.
            let _ = remove_entry(&paths.mirror);
            let _ = remove_entry(&paths.pristine);
            return Err(error);
        }
    }
    restore(spec, paths)?;
    let fetch_env = step_env(env, spec, secrets);
    run_steps(
        runner,
        &spec.fetch,
        "fetch",
        paths,
        &cwd,
        &fetch_env,
        run_dir,
    )
    .await?;
    run_steps(
        runner,
        &spec.checkout,
        "checkout",
        paths,
        &cwd,
        &plain_env,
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
    if paths.mirror.exists() && paths.pristine.exists() {
        match restore(spec, paths) {
            Ok(()) => {
                for (index, step) in spec.remove.iter().enumerate() {
                    let tag = format!("remove{index}");
                    if let Err(error) =
                        run_step(runner, step, &tag, paths, &cwd, &env, run_dir).await
                    {
                        tracing::warn!(checkout = %paths.checkout.display(), %error, "workspace remove step failed");
                    }
                }
            }
            Err(error) => {
                tracing::warn!(mirror = %paths.mirror.display(), %error, "mirror not restored")
            }
        }
    }
    // A checkout can hold many files: removed off the async threads.
    let checkout = paths.checkout.clone();
    let removed = tokio::task::spawn_blocking(move || remove_entry(&checkout)).await;
    if let Ok(Err(error)) = removed {
        tracing::warn!(checkout = %paths.checkout.display(), %error, "checkout not removed");
    }
}

/// Copies the pristine files of a mirror `init` just made. The copy is
/// built aside and renamed into place, so a copy that exists is whole.
fn snapshot(spec: &WorkspaceSpec, paths: &Paths) -> Result<(), String> {
    let failed = |error: std::io::Error| {
        format!(
            "pristine copy {} not made: {error}",
            paths.pristine.display()
        )
    };
    let aside = paths.pristine.with_extension("new");
    remove_entry(&aside).map_err(failed)?;
    std::fs::create_dir_all(&aside).map_err(failed)?;
    for name in &spec.pristine {
        let source = paths.mirror.join(name);
        if source.is_file() {
            std::fs::copy(&source, aside.join(name)).map_err(failed)?;
        }
    }
    remove_entry(&paths.pristine).map_err(failed)?;
    std::fs::rename(&aside, &paths.pristine).map_err(failed)
}

/// Puts the mirror's pristine files back as `init` left them (absent ones
/// are deleted) and deletes its scrub entries. An entry is deleted before it
/// is written, so a link a run left in its place is replaced, not followed.
pub(crate) fn restore(spec: &WorkspaceSpec, paths: &Paths) -> Result<(), String> {
    let failed =
        |name: &str, error: std::io::Error| format!("mirror entry {name} not restored: {error}");
    for name in &spec.pristine {
        let target = paths.mirror.join(name);
        remove_entry(&target).map_err(|error| failed(name, error))?;
        let copy = paths.pristine.join(name);
        if copy.is_file() {
            std::fs::copy(&copy, &target).map_err(|error| failed(name, error))?;
        }
    }
    for name in &spec.scrub {
        remove_entry(&paths.mirror.join(name)).map_err(|error| failed(name, error))?;
    }
    Ok(())
}

/// Deletes a file, a directory tree or a link (never what it points at); a
/// missing entry is no error.
fn remove_entry(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(path),
        // A link to a directory is removed as a directory on Windows.
        Ok(_) => std::fs::remove_file(path).or_else(|_| std::fs::remove_dir(path)),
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
    // A command without the credential still sees its names, empty: the
    // spec's env may count on them (a list of numbered entries).
    all.extend(
        spec.secret_env
            .iter()
            .map(|name| (name.clone(), String::new())),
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
            pristine: vec!["config".to_owned()],
            scrub: vec!["hooks".to_owned()],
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
            let mut entry = spec("m");
            entry.scrub.push(bad.to_owned());
            assert!(paths(runs, "r1", &entry).is_err(), "scrub {bad:?}");
        }
    }

    // A run planted a hook and rewrote the config of its mirror; the next
    // run's commands must find both as init left them.
    #[test]
    fn a_run_s_changes_to_the_mirror_are_undone_before_the_next_command()
    -> Result<(), Box<dyn std::error::Error>> {
        let root = std::env::temp_dir().join(format!("devrounds-ws-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let spec = spec("m");
        let paths = paths(&root.join("runs"), "r1", &spec)?;
        std::fs::create_dir_all(paths.mirror.join("hooks"))?;
        std::fs::write(paths.mirror.join("config"), "clean")?;
        snapshot(&spec, &paths)?;

        std::fs::write(paths.mirror.join("config"), "planted")?;
        std::fs::write(paths.mirror.join("hooks").join("after-fetch"), "planted")?;
        restore(&spec, &paths)?;

        assert_eq!(
            std::fs::read_to_string(paths.mirror.join("config"))?,
            "clean"
        );
        assert!(!paths.mirror.join("hooks").exists());
        std::fs::remove_dir_all(&root)?;
        Ok(())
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
