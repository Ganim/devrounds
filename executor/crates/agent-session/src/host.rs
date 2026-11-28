//! The host tool executor: tool calls run on this machine as the executor's
//! user. File tools stay inside the checkout ([`Checkout::resolve`]); a shell
//! command starts in the checkout root, but nothing on the host keeps it
//! there, as with a CLI-mode agent. Containing the shell is the container
//! executor's job (P6-T03).

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
    time::Duration,
};

use async_trait::async_trait;
use devrounds_core::{LaunchSpec, RunOutput, StopPolicy};
use devrounds_runner_windows::{ExitReport, WindowsRunner};
use serde_json::Value;

use crate::tools::{Checkout, ToolCall, ToolExecutor, ToolOutput};

/// Output a tool returns to the model at most; the rest is cut with a note.
/// The model's context, not the disk, is what this protects.
const MAX_OUTPUT: usize = 64 * 1024;
/// Entries `list_files` returns at most.
const MAX_ENTRIES: usize = 1000;

pub struct HostToolExecutor {
    checkout: Checkout,
    runner: WindowsRunner,
    /// The run's environment without the model credential.
    env: BTreeMap<String, String>,
    /// Where shell output files go: the run directory.
    scratch: PathBuf,
    timeout: Duration,
    calls: AtomicU32,
}

impl HostToolExecutor {
    /// `env` must not hold the model credential: every shell command gets it.
    pub fn new(
        checkout: Checkout,
        runner: WindowsRunner,
        env: BTreeMap<String, String>,
        scratch: PathBuf,
        timeout: Duration,
    ) -> Self {
        Self {
            checkout,
            runner,
            env,
            scratch,
            timeout,
            calls: AtomicU32::new(0),
        }
    }

    async fn shell(&self, command: &str) -> ToolOutput {
        let n = self.calls.fetch_add(1, Ordering::SeqCst);
        let output = self.scratch.join(format!("tool-{n}.out"));
        let spec = LaunchSpec {
            program: "/bin/sh".to_owned(),
            args: vec!["-c".to_owned(), command.to_owned()],
            cwd: self.checkout.root().to_path_buf(),
            env: self.env.clone(),
            output: RunOutput {
                stdout: output.clone(),
                stderr: output.clone(),
            },
        };
        let unit = match self.runner.spawn_unit(spec).await {
            Ok(unit) => unit,
            Err(error) => return ToolOutput::error(format!("the shell did not start: {error}")),
        };
        let (report, timed_out) = match tokio::time::timeout(self.timeout, unit.wait_report()).await
        {
            Ok(report) => (report, false),
            Err(_) => (unit.stop_with_report(StopPolicy::default()).await, true),
        };
        let printed = read_cut(&output).await;
        let _ = tokio::fs::remove_file(&output).await;
        match report {
            _ if timed_out => ToolOutput::error(format!(
                "stopped after {} s\n{printed}",
                self.timeout.as_secs()
            )),
            Ok(ExitReport { outcome, .. }) => {
                let code = outcome
                    .code
                    .map_or("none".to_owned(), |code| code.to_string());
                let text = format!("exit code {code}\n{printed}");
                if outcome.code == Some(0) {
                    ToolOutput::ok(text)
                } else {
                    ToolOutput::error(text)
                }
            }
            Err(error) => ToolOutput::error(format!("the shell's exit could not be read: {error}")),
        }
    }

    async fn read_file(&self, path: &str) -> ToolOutput {
        let file = match self.checkout.resolve("read_file", path) {
            Ok(file) => file,
            Err(error) => return ToolOutput::refused(&error),
        };
        match tokio::fs::read(&file).await {
            Ok(bytes) => ToolOutput::ok(cut(&String::from_utf8_lossy(&bytes))),
            Err(error) => ToolOutput::error(format!("{path}: {error}")),
        }
    }

    async fn write_file(&self, path: &str, content: &str) -> ToolOutput {
        let file = match self.checkout.resolve("write_file", path) {
            Ok(file) => file,
            Err(error) => return ToolOutput::refused(&error),
        };
        if let Some(dir) = file.parent()
            && let Err(error) = tokio::fs::create_dir_all(dir).await
        {
            return ToolOutput::error(format!("{path}: {error}"));
        }
        match tokio::fs::write(&file, content).await {
            Ok(()) => ToolOutput::ok(format!("wrote {} bytes to {path}", content.len())),
            Err(error) => ToolOutput::error(format!("{path}: {error}")),
        }
    }

    async fn list_files(&self, path: &str) -> ToolOutput {
        let dir = match self.checkout.resolve("list_files", path) {
            Ok(dir) => dir,
            Err(error) => return ToolOutput::refused(&error),
        };
        let mut entries = match tokio::fs::read_dir(&dir).await {
            Ok(entries) => entries,
            Err(error) => return ToolOutput::error(format!("{path}: {error}")),
        };
        let mut names = Vec::new();
        while let Ok(Some(entry)) = entries.next_entry().await {
            let mut name = entry.file_name().to_string_lossy().into_owned();
            if entry.file_type().await.is_ok_and(|kind| kind.is_dir()) {
                name.push('/');
            }
            names.push(name);
        }
        names.sort();
        let more = names.len().saturating_sub(MAX_ENTRIES);
        names.truncate(MAX_ENTRIES);
        if more > 0 {
            names.push(format!("[{more} more entries]"));
        }
        ToolOutput::ok(names.join("\n"))
    }
}

#[async_trait]
impl ToolExecutor for HostToolExecutor {
    async fn execute(&self, call: &ToolCall) -> ToolOutput {
        let text = |key: &str| call.input.get(key).and_then(Value::as_str);
        match (
            call.name.as_str(),
            text("command"),
            text("path"),
            text("content"),
        ) {
            ("shell", Some(command), _, _) => self.shell(command).await,
            ("read_file", _, Some(path), _) => self.read_file(path).await,
            ("write_file", _, Some(path), Some(content)) => self.write_file(path, content).await,
            ("list_files", _, path, _) => self.list_files(path.unwrap_or("")).await,
            (name, ..) => ToolOutput::error(format!("{name}: missing or invalid input")),
        }
    }
}

async fn read_cut(path: &Path) -> String {
    match tokio::fs::read(path).await {
        Ok(bytes) => cut(&String::from_utf8_lossy(&bytes)),
        Err(_) => String::new(),
    }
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
