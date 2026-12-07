//! Feature `capture`: the commands a job asks to run in its directory before
//! and after the run (`JobSpec::capture`). The last `after` command's stdout
//! goes back on `RunFinished` as the run's patch. The control plane takes the
//! commands from the job type's data, so this module names no tool.
//!
//! Capture never changes a run's outcome: a command that does not start, runs
//! past its time or fails only means there is no patch.

use std::{collections::BTreeMap, path::Path, time::Duration};

use devrounds_core::{Capture, LaunchSpec, Probe, RunOutput, StopPolicy};
use devrounds_runner_windows::{ExitReport, WindowsRunner};

/// One command's time, so a hung one delays the end of a run by at most this.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
/// Patch bytes kept; the rest is cut and a marker line says so.
pub const MAX_PATCH_BYTES: u64 = 5 * 1024 * 1024;
const TRUNCATED_MARKER: &str = "\n[devrounds: patch cut here, over 5 MiB]\n";

/// Runs the `before` commands in order and returns their trimmed stdout.
/// `None` when one fails: the `after` commands read them, so the capture
/// stops there.
pub(crate) async fn run_before(
    runner: &WindowsRunner,
    capture: &Capture,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    run_dir: &Path,
) -> Option<Vec<String>> {
    let mut outputs = Vec::new();
    for (index, command) in capture.before.iter().enumerate() {
        let text = run_command(
            runner,
            command,
            cwd,
            env,
            run_dir,
            &format!("before{index}"),
        )
        .await?;
        outputs.push(text.trim().to_owned());
    }
    Some(outputs)
}

/// Runs the `after` commands and returns the last one's stdout, cut to
/// [`MAX_PATCH_BYTES`]. `None` for no command or a failed one.
pub(crate) async fn run_after(
    runner: &WindowsRunner,
    capture: &Capture,
    before: &[String],
    cwd: &Path,
    env: &BTreeMap<String, String>,
    run_dir: &Path,
) -> Option<String> {
    let mut last = None;
    for (index, command) in capture.after.iter().enumerate() {
        let command = Probe {
            program: command.program.clone(),
            args: command
                .args
                .iter()
                .map(|arg| substitute(arg, before))
                .collect(),
        };
        last = Some(
            run_command(
                runner,
                &command,
                cwd,
                env,
                run_dir,
                &format!("after{index}"),
            )
            .await?,
        );
    }
    last
}

/// Replaces `{before.N}` in `arg` with the N-th `before` output; one that is
/// not there stays as it is, so the command fails visibly instead of running
/// with an empty argument.
fn substitute(arg: &str, before: &[String]) -> String {
    let mut text = arg.to_owned();
    for (index, output) in before.iter().enumerate() {
        text = text.replace(&format!("{{before.{index}}}"), output);
    }
    text
}

async fn run_command(
    runner: &WindowsRunner,
    command: &Probe,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    run_dir: &Path,
    tag: &str,
) -> Option<String> {
    let stdout = run_dir.join(format!("capture.{tag}.stdout.raw"));
    let spec = LaunchSpec {
        program: command.program.clone(),
        args: command.args.clone(),
        cwd: cwd.to_path_buf(),
        env: env.clone(),
        output: RunOutput {
            stdout: stdout.clone(),
            stderr: run_dir.join(format!("capture.{tag}.stderr.raw")),
        },
    };
    let unit = runner.spawn_unit(spec).await.ok()?;
    let report = match tokio::time::timeout(COMMAND_TIMEOUT, unit.wait_report()).await {
        Ok(report) => report,
        Err(_) => {
            let _ = unit.stop_with_report(StopPolicy::default()).await;
            return None;
        }
    };
    let Ok(ExitReport { outcome, .. }) = report else {
        return None;
    };
    if outcome.code != Some(0) {
        return None;
    }
    tokio::task::spawn_blocking(move || read_capped(&stdout))
        .await
        .ok()?
}

/// The file's text, cut at [`MAX_PATCH_BYTES`] with a marker line. Bytes that
/// are not UTF-8 are replaced, as a patch is for reading.
fn read_capped(path: &Path) -> Option<String> {
    use std::io::Read as _;
    let file = std::fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_PATCH_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let cut = bytes.len() as u64 > MAX_PATCH_BYTES;
    if cut {
        bytes.truncate(MAX_PATCH_BYTES as usize);
    }
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if cut {
        text.push_str(TRUNCATED_MARKER);
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn substitutes_before_outputs_by_index() {
        let before = vec!["abc123".to_owned(), "main".to_owned()];
        assert_eq!(
            substitute("{before.0}..{before.1}", &before),
            "abc123..main"
        );
        assert_eq!(substitute("{before.2}", &before), "{before.2}");
    }

    #[test]
    fn cuts_a_long_output_with_a_marker() {
        let dir = std::env::temp_dir().join(format!("capture-cap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let file = dir.join("out.raw");
        std::fs::write(&file, vec![b'x'; MAX_PATCH_BYTES as usize + 10]).expect("write");
        let text = read_capped(&file).expect("read");
        assert!(text.ends_with(TRUNCATED_MARKER));
        assert_eq!(
            text.len(),
            MAX_PATCH_BYTES as usize + TRUNCATED_MARKER.len()
        );
        std::fs::write(&file, b"short\n").expect("write");
        assert_eq!(read_capped(&file).as_deref(), Some("short\n"));
        std::fs::remove_dir_all(&dir).ok();
    }
}
