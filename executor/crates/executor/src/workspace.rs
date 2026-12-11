//! Feature `workspace`: a job by repository (`JobSpec::workspace`) runs in a
//! checkout this executor makes from its mirror of the repository, so the
//! machine needs no checkout of its own. The control plane takes the
//! commands from the repository's provider, so this module names no tool.
//!
//! Layout, under the directory that holds the runs directory:
//! `workspaces/mirrors/<mirror>` (kept across runs, so a second run of the
//! repository only fetches what is new), `workspaces/stage/<run>` (made for
//! the fetch, dropped right after) and `workspaces/checkouts/<run>` (made
//! before the run, dropped after it). Commands of one mirror take turns: two
//! fetches into one repository at once can fail on its locks.
//!
//! The credential arrives as the Offer's `secret_env` entries the spec names
//! in `secret_env`. The run loop takes them out before the run's environment
//! is built, and only `fetch` gets them (the other commands see the names
//! empty); they stay in the run's redactor like any secret. `fetch` works in
//! the staging directory this module has just made, so the credential is
//! never in a command that reads the shared mirror.
//!
//! The mirror is not trusted between commands: before every series of
//! commands that uses it, every top-level entry outside the spec's `keep`
//! goes, each `write` file is written afresh and each `scrub` path goes. The
//! checkout is a copy, never sharing the mirror's objects, so what one run
//! writes into its checkout no later run reads.
//!
//! Residual risk, by design: a native run works as this executor's OS user,
//! so it can write into the mirror between the reset and a command; it has
//! that user's whole access anyway. A container run never sees the
//! workspaces directory: only its checkout is mounted.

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
    pub root: PathBuf,
    pub mirror: PathBuf,
    pub stage: PathBuf,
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

/// The paths of `run`'s workspace, or why the spec is unusable: the mirror
/// name and each keep and write entry must be one plain path segment, each
/// scrub path plain segments joined by `/`.
pub(crate) fn paths(runs_dir: &Path, run: &str, spec: &WorkspaceSpec) -> Result<Paths, String> {
    if !plain(&spec.mirror) {
        return Err(format!(
            "workspace mirror {:?} is not a plain directory name",
            spec.mirror
        ));
    }
    if let Some(name) = spec
        .keep
        .iter()
        .chain(spec.write.keys())
        .find(|name| !plain(name))
    {
        return Err(format!("workspace entry {name:?} is not a plain name"));
    }
    if let Some(path) = spec.scrub.iter().find(|path| !path.split('/').all(plain)) {
        return Err(format!("workspace scrub path {path:?} is not plain"));
    }
    let root = runs_dir.parent().unwrap_or(runs_dir).join("workspaces");
    Ok(Paths {
        mirror: root.join("mirrors").join(&spec.mirror),
        stage: root.join("stage").join(run),
        checkout: root.join("checkouts").join(run),
        root,
    })
}

/// Makes the run's checkout directory, empty, so the run can be prepared in
/// it before the checkout fills it. A directory left by an earlier attempt
/// of the run goes first.
pub(crate) fn reserve(paths: &Paths) -> Result<(), String> {
    remove_entry(&paths.checkout).map_err(|error| {
        format!(
            "old checkout {} not removed: {error}",
            paths.checkout.display()
        )
    })?;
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

/// Brings the job's ref into the mirror (made first when missing) through
/// the run's staging directory and copies it into the run's checkout. `env`
/// is the run's environment; the commands get the spec's `env` over it, and
/// `fetch` the `secrets` too.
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
    let plain_env = step_env(env, spec, &[], paths);
    let cwd = paths.root.clone();
    std::fs::create_dir_all(paths.stage.parent().unwrap_or(&paths.root)).map_err(|error| {
        format!(
            "workspaces directory {} not created: {error}",
            paths.root.display()
        )
    })?;
    if !paths.mirror.exists() {
        std::fs::create_dir_all(paths.mirror.parent().unwrap_or(&paths.root)).map_err(|error| {
            format!(
                "workspaces directory {} not created: {error}",
                paths.root.display()
            )
        })?;
        if let Err(error) =
            run_steps(runner, &spec.init, "init", paths, &cwd, &plain_env, run_dir).await
        {
            // A half-made mirror would fail every later fetch.
            let _ = remove_entry(&paths.mirror);
            return Err(error);
        }
    }
    remove_entry(&paths.stage)
        .map_err(|error| format!("old stage {} not removed: {error}", paths.stage.display()))?;
    let made = async {
        reset(spec, paths)?;
        run_steps(
            runner,
            &spec.stage,
            "stage",
            paths,
            &cwd,
            &plain_env,
            run_dir,
        )
        .await?;
        let fetch_env = step_env(env, spec, secrets, paths);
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
        reset(spec, paths)?;
        run_steps(
            runner,
            &spec.store,
            "store",
            paths,
            &cwd,
            &plain_env,
            run_dir,
        )
        .await?;
        reset(spec, paths)?;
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
    .await;
    if let Err(error) = remove_entry(&paths.stage) {
        tracing::warn!(stage = %paths.stage.display(), %error, "stage not removed");
    }
    made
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
    let env = step_env(env, spec, &[], paths);
    if paths.mirror.exists() {
        match reset(spec, paths) {
            Ok(()) => {
                for (index, step) in spec.remove.iter().enumerate() {
                    let tag = format!("remove{index}");
                    if let Err(error) =
                        run_step(runner, step, &tag, paths, &paths.root, &env, run_dir).await
                    {
                        tracing::warn!(checkout = %paths.checkout.display(), %error, "workspace remove step failed");
                    }
                }
            }
            Err(error) => {
                tracing::warn!(mirror = %paths.mirror.display(), %error, "mirror not reset")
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

/// Puts the mirror back to what the spec allows: top-level entries outside
/// `keep` and `write` deleted, `write` files written afresh, `scrub` paths
/// deleted. An entry is deleted before it is written, so a link a run left
/// in its place is replaced, not followed.
pub(crate) fn reset(spec: &WorkspaceSpec, paths: &Paths) -> Result<(), String> {
    let failed =
        |name: &str, error: std::io::Error| format!("mirror entry {name} not reset: {error}");
    let entries = std::fs::read_dir(&paths.mirror).map_err(|error| failed(".", error))?;
    for entry in entries {
        let entry = entry.map_err(|error| failed(".", error))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !spec.keep.contains(&name) && !spec.write.contains_key(&name) {
            remove_entry(&entry.path()).map_err(|error| failed(&name, error))?;
        }
    }
    for (name, content) in &spec.write {
        let target = paths.mirror.join(name);
        remove_entry(&target).map_err(|error| failed(name, error))?;
        std::fs::write(&target, content).map_err(|error| failed(name, error))?;
    }
    for path in &spec.scrub {
        let target = path
            .split('/')
            .fold(paths.mirror.clone(), |dir, segment| dir.join(segment));
        remove_entry(&target).map_err(|error| failed(path, error))?;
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
    paths: &Paths,
) -> BTreeMap<String, String> {
    let mut all = env.clone();
    all.extend(
        spec.env
            .iter()
            .map(|(name, value)| (name.clone(), substitute(value, paths))),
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

/// `{mirror}`, `{stage}`, `{checkout}` and `{workspaces}` become the run's
/// paths.
fn substitute(text: &str, paths: &Paths) -> String {
    text.replace("{mirror}", &paths.mirror.to_string_lossy())
        .replace("{stage}", &paths.stage.to_string_lossy())
        .replace("{checkout}", &paths.checkout.to_string_lossy())
        .replace("{workspaces}", &paths.root.to_string_lossy())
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
            stage: Vec::new(),
            fetch: Vec::new(),
            store: Vec::new(),
            checkout: Vec::new(),
            remove: Vec::new(),
            keep: vec!["objects".to_owned(), "refs".to_owned()],
            write: BTreeMap::from([("config".to_owned(), "clean".to_owned())]),
            scrub: vec!["objects/info/alternates".to_owned()],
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
            entry.keep.push(bad.to_owned());
            assert!(paths(runs, "r1", &entry).is_err(), "keep {bad:?}");
        }
        let mut climbing = spec("m");
        climbing.scrub.push("objects/../../x".to_owned());
        assert!(paths(runs, "r1", &climbing).is_err());
    }

    // A run planted a hook, a pointer to another repository and borrowed
    // objects, and rewrote the config of its mirror; the next run's commands
    // must find only what the spec allows.
    #[test]
    fn a_run_s_changes_to_the_mirror_are_undone_before_the_next_command()
    -> Result<(), Box<dyn std::error::Error>> {
        let root = std::env::temp_dir().join(format!("devrounds-ws-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let spec = spec("m");
        let paths = paths(&root.join("runs"), "r1", &spec)?;
        let info = paths.mirror.join("objects").join("info");
        std::fs::create_dir_all(&info)?;
        std::fs::create_dir_all(paths.mirror.join("refs"))?;
        std::fs::create_dir_all(paths.mirror.join("hooks"))?;
        std::fs::write(paths.mirror.join("objects").join("kept"), "object")?;
        std::fs::write(paths.mirror.join("config"), "planted")?;
        std::fs::write(paths.mirror.join("hooks").join("after-fetch"), "planted")?;
        for planted in [".git", "commondir", "gitdir", "config.worktree"] {
            std::fs::write(paths.mirror.join(planted), "planted")?;
        }
        std::fs::write(info.join("alternates"), "/elsewhere")?;

        reset(&spec, &paths)?;

        let mut left: Vec<String> = std::fs::read_dir(&paths.mirror)?
            .map(|entry| entry.map(|e| e.file_name().to_string_lossy().into_owned()))
            .collect::<Result<_, _>>()?;
        left.sort();
        assert_eq!(left, ["config", "objects", "refs"]);
        assert_eq!(
            std::fs::read_to_string(paths.mirror.join("config"))?,
            "clean"
        );
        assert!(!info.join("alternates").exists());
        assert!(paths.mirror.join("objects").join("kept").exists());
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
