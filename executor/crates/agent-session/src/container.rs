//! The container tool executor (feature `isolation`, P6 design §G 26): the
//! session process stays on the host with the model credential, the hub token
//! and the transcript; every tool call runs through `podman exec` in the run's
//! container, which sees only the checkout (at [`WORKSPACE`]) and the run's
//! environment file. The executor writes [`ContainerPlan`] next to the spec.

use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{io::AsyncWriteExt, process};

use crate::tools::{ToolCall, ToolExecutor, ToolOutput};

/// The file of the run directory that holds the [`ContainerPlan`].
pub const CONTAINER_FILE: &str = "agent-container.json";

/// Where the checkout is mounted in the container.
pub const WORKSPACE: &str = "/workspace";

/// The container's environment file, mounted from tmpfs; sourced before every
/// tool command so no value is on podman's argv or in its stored config.
pub const ENV_FILE: &str = "/run/devrounds/env";

/// Output a tool returns to the model at most; the rest is cut with a note.
const MAX_OUTPUT: usize = 64 * 1024;
/// Entries `list_files` returns at most.
const MAX_ENTRIES: usize = 1000;

/// How the session starts and reaches the run's container. Holds no secret:
/// values reach the container only through the environment file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContainerPlan {
    /// The container's name, `devrounds-<run>`.
    pub name: String,
    /// The `podman` arguments that start the container detached and idle.
    pub run_args: Vec<String>,
    /// podman's own environment (`PATH`, `HOME`, `XDG_RUNTIME_DIR`); never the run's.
    pub podman_env: BTreeMap<String, String>,
}

pub struct ContainerToolExecutor {
    plan: ContainerPlan,
    timeout: Duration,
}

impl ContainerToolExecutor {
    pub fn new(plan: ContainerPlan, timeout: Duration) -> Self {
        Self { plan, timeout }
    }

    /// Starts the container; an error names why.
    pub async fn start(&self) -> Result<(), String> {
        let output = self
            .podman(&self.plan.run_args)
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|error| format!("podman did not start: {error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "podman run failed ({}): {}",
                output.status,
                cut(&String::from_utf8_lossy(&output.stderr))
            ))
        }
    }

    /// Removes the container. Best effort: the executor's sweep removes what remains.
    pub async fn remove(&self) {
        let args = ["rm", "--force", "--time", "0", self.plan.name.as_str()].map(str::to_owned);
        let _ = self
            .podman(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }

    // Built by sys-linux's spawn module, the one place executor processes are
    // configured, and driven here with tokio for stdin and a timeout.
    fn podman(&self, args: &[String]) -> process::Command {
        let mut command = process::Command::from(devrounds_sys_linux::spawn::helper(
            "podman",
            &self.plan.podman_env,
        ));
        command
            // As the executor runs podman: no systemd user session here.
            .arg("--cgroup-manager=cgroupfs")
            .args(args)
            .kill_on_drop(true);
        command
    }

    /// `script` run by `/bin/sh` in the container after the environment file,
    /// with `args` as `$1`.., `input` on stdin; (exit code, stdout, stderr).
    /// podman's own warnings go to stderr, so a tool that must return only
    /// what ran in the container reads stdout.
    async fn exec(
        &self,
        script: &str,
        args: &[&str],
        input: Option<&str>,
    ) -> Result<(Option<i32>, String, String), String> {
        let mut argv = vec![
            "exec".to_owned(),
            "--interactive".to_owned(),
            "--workdir".to_owned(),
            WORKSPACE.to_owned(),
            self.plan.name.clone(),
            "/bin/sh".to_owned(),
            "-c".to_owned(),
            format!(". {ENV_FILE} && {script}"),
            "devrounds".to_owned(),
        ];
        argv.extend(args.iter().map(|arg| (*arg).to_owned()));
        let mut child = self
            .podman(&argv)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("podman did not start: {error}"))?;
        let mut stdin = child.stdin.take();
        let content = input.unwrap_or("").to_owned();
        let feed = async move {
            if let Some(stdin) = stdin.as_mut() {
                let _ = stdin.write_all(content.as_bytes()).await;
            }
            drop(stdin);
        };
        let (_, waited) = tokio::join!(
            feed,
            tokio::time::timeout(self.timeout, child.wait_with_output())
        );
        match waited {
            Ok(Ok(output)) => Ok((
                output.status.code(),
                cut(&String::from_utf8_lossy(&output.stdout)),
                cut(&String::from_utf8_lossy(&output.stderr)),
            )),
            Ok(Err(error)) => Err(format!("podman exec failed: {error}")),
            // Dropping the child kills podman exec; the command in the
            // container ends with the container at the latest.
            Err(_) => Err(format!("stopped after {} s", self.timeout.as_secs())),
        }
    }

    async fn shell(&self, command: &str) -> ToolOutput {
        // The command's stderr joins its stdout in the container, apart from podman's.
        match self
            .exec(&format!("{{ {command}\n}} 2>&1"), &[], None)
            .await
        {
            Ok((code, printed, _)) => {
                let shown = code.map_or("none".to_owned(), |code| code.to_string());
                let text = format!("exit code {shown}\n{printed}");
                if code == Some(0) {
                    ToolOutput::ok(text)
                } else {
                    ToolOutput::error(text)
                }
            }
            Err(error) => ToolOutput::error(error),
        }
    }

    async fn file_tool(
        &self,
        tool: &str,
        path: &str,
        script: &str,
        input: Option<&str>,
    ) -> Result<String, ToolOutput> {
        let inside = workspace_path(tool, path).map_err(|error| ToolOutput::refused(&error))?;
        let inside = inside.display().to_string();
        match self.exec(script, &[inside.as_str()], input).await {
            Ok((Some(0), printed, _)) => Ok(printed),
            Ok((_, printed, errors)) => Err(ToolOutput::error(format!(
                "{path}: {}{}",
                printed.trim_end(),
                errors.trim_end()
            ))),
            Err(error) => Err(ToolOutput::error(error)),
        }
    }
}

#[async_trait]
impl ToolExecutor for ContainerToolExecutor {
    async fn execute(&self, call: &ToolCall) -> ToolOutput {
        let text = |key: &str| call.input.get(key).and_then(Value::as_str);
        match (
            call.name.as_str(),
            text("command"),
            text("path"),
            text("content"),
        ) {
            ("shell", Some(command), _, _) => self.shell(command).await,
            ("read_file", _, Some(path), _) => {
                match self
                    .file_tool("read_file", path, r#"cat -- "$1""#, None)
                    .await
                {
                    Ok(printed) => ToolOutput::ok(printed),
                    Err(output) => output,
                }
            }
            ("write_file", _, Some(path), Some(content)) => {
                let script = r#"mkdir -p -- "$(dirname -- "$1")" && cat > "$1""#;
                match self
                    .file_tool("write_file", path, script, Some(content))
                    .await
                {
                    Ok(_) => ToolOutput::ok(format!("wrote {} bytes to {path}", content.len())),
                    Err(output) => output,
                }
            }
            ("list_files", _, path, _) => {
                let path = path.unwrap_or("");
                match self
                    .file_tool("list_files", path, r#"ls -1Ap -- "$1""#, None)
                    .await
                {
                    Ok(printed) => ToolOutput::ok(listing(&printed)),
                    Err(output) => output,
                }
            }
            (name, ..) => ToolOutput::error(format!("{name}: missing or invalid input")),
        }
    }
}

/// `path` (relative to the checkout, or absolute under [`WORKSPACE`]) as an
/// absolute path in the container, or DR155 when it leaves the workspace.
/// Lexical only: a symlink inside can lead elsewhere, but only within the
/// container, which holds nothing of the host but the checkout.
pub fn workspace_path(tool: &str, path: &str) -> Result<PathBuf, devrounds_core::DrError> {
    let root = Path::new(WORKSPACE);
    let refused = || {
        devrounds_core::DrError::new(
            "DR155",
            json!({ "tool": tool, "path": path, "checkout": WORKSPACE }),
        )
    };
    let mut normal = PathBuf::new();
    for component in root.join(path).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normal.pop() {
                    return Err(refused());
                }
            }
            other => normal.push(other),
        }
    }
    if normal.starts_with(root) {
        Ok(normal)
    } else {
        Err(refused())
    }
}

/// `ls -1Ap` output with at most [`MAX_ENTRIES`] entries.
fn listing(printed: &str) -> String {
    let mut names: Vec<&str> = printed.lines().filter(|line| !line.is_empty()).collect();
    names.sort_unstable();
    let more = names.len().saturating_sub(MAX_ENTRIES);
    names.truncate(MAX_ENTRIES);
    let mut text = names.join("\n");
    if more > 0 {
        text.push_str(&format!("\n[{more} more entries]"));
    }
    text
}

/// `text` within [`MAX_OUTPUT`] bytes, cut on a character boundary.
fn cut(text: &str) -> String {
    if text.len() <= MAX_OUTPUT {
        return text.to_owned();
    }
    let mut end = MAX_OUTPUT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[cut: {} bytes in all]", &text[..end], text.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_stays_in_the_workspace_or_is_refused() {
        assert_eq!(
            workspace_path("read_file", "src/lib.rs").expect("inside"),
            PathBuf::from("/workspace/src/lib.rs")
        );
        assert_eq!(
            workspace_path("list_files", "").expect("root"),
            PathBuf::from("/workspace")
        );
        assert_eq!(
            workspace_path("read_file", "a/../b").expect("inside"),
            PathBuf::from("/workspace/b")
        );
        for outside in ["../etc/passwd", "/etc/passwd", "a/../../x"] {
            let error = workspace_path("read_file", outside).expect_err(outside);
            assert_eq!(error.code, "DR155", "{outside}");
        }
    }
}
