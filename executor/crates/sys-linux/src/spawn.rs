//! The one place the executor starts processes (the guard test in
//! `executor-guards.test.ts` fails any other): a run's leader starts inside
//! its cgroup and in a session of its own, and short commands the executor
//! reads (`docker info`, `systemctl`) run with captured output and a timeout.

use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read, Write},
    os::unix::process::CommandExt,
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use crate::cgroup::Cgroup;

/// What starts a unit's leader.
pub struct Spawn<'a> {
    /// Resolved against `PATH` in `env` when it has no slash.
    pub program: &'a str,
    pub args: &'a [String],
    pub cwd: &'a Path,
    /// Exactly the child's environment; nothing is inherited.
    pub env: &'a BTreeMap<String, String>,
    pub stdout: File,
    pub stderr: File,
    /// The cgroup the leader joins before it executes anything, so no
    /// descendant can start outside it.
    pub cgroup: Option<&'a Cgroup>,
}

/// Starts the leader with `/dev/null` as stdin, in a new session, inside
/// `cgroup`.
pub fn spawn(spec: Spawn<'_>) -> io::Result<Child> {
    let procs = spec.cgroup.map(Cgroup::open_procs).transpose()?;
    let mut command = Command::new(spec.program);
    command
        .args(spec.args)
        .current_dir(spec.cwd)
        .env_clear()
        .envs(spec.env)
        .stdin(Stdio::null())
        .stdout(spec.stdout)
        .stderr(spec.stderr);
    // SAFETY: the closure runs in the forked child before exec and only
    // makes two async-signal-safe syscalls on an already open descriptor and
    // no allocation: write to cgroup.procs ("0" moves the writing process)
    // and setsid.
    unsafe {
        command.pre_exec(move || {
            if let Some(mut procs) = procs.as_ref() {
                procs.write_all(b"0")?;
            }
            rustix::process::setsid()?;
            Ok(())
        });
    }
    command.spawn()
}

/// What a short command printed and how it ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Captured {
    /// `None` when a signal ended it.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Runs `program args` with captured output; `Ok(None)` when it did not end
/// within `timeout` (it is killed). Both pipes drain on threads of their
/// own so a full pipe cannot stall the command.
pub fn capture(program: &str, args: &[&str], timeout: Duration) -> io::Result<Option<Captured>> {
    run_captured(Command::new(program).args(args), timeout)
}

/// [`capture`] with exactly `env` as the command's environment; nothing is
/// inherited (podman, which must not see a run's values).
pub fn capture_env(
    program: &str,
    args: &[&str],
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> io::Result<Option<Captured>> {
    run_captured(
        Command::new(program).args(args).env_clear().envs(env),
        timeout,
    )
}

/// A helper the caller drives itself (stdin, async wait): `program` with
/// exactly `env`. Built here so every process the executor starts is
/// configured in this module.
pub fn helper(program: &str, env: &BTreeMap<String, String>) -> Command {
    let mut command = Command::new(program);
    command.env_clear().envs(env);
    command
}

fn run_captured(command: &mut Command, timeout: Duration) -> io::Result<Option<Captured>> {
    // A group of its own, so the timeout kills what the command started too: `docker info` runs its CLI plugins
    // as children, and killing docker alone left them orphaned, spinning and holding the pipes open, one batch per
    // 30 s poll once a loaded host made docker slower than the timeout.
    let mut child = command
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if Instant::now() >= deadline {
            let group = i32::try_from(child.id())
                .ok()
                .and_then(rustix::process::Pid::from_raw);
            match group {
                Some(group) => {
                    let _ =
                        rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
                }
                None => {
                    let _ = child.kill();
                }
            }
            let _ = child.wait();
            break None;
        }
        thread::sleep(Duration::from_millis(10));
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    Ok(status.map(|status| Captured {
        code: status.code(),
        stdout,
        stderr,
    }))
}

fn drain(pipe: Option<impl Read + Send + 'static>) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_string(&mut text);
        }
        text
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_returns_output_and_code() {
        let done = capture(
            "sh",
            &["-c", "echo out; echo err >&2; exit 3"],
            Duration::from_secs(5),
        )
        .expect("starts")
        .expect("ends in time");
        assert_eq!(done.code, Some(3));
        assert_eq!(done.stdout, "out\n");
        assert_eq!(done.stderr, "err\n");
    }

    #[test]
    fn capture_gives_up_on_a_slow_command() {
        let done = capture("sleep", &["5"], Duration::from_millis(100)).expect("starts");
        assert_eq!(done, None);
    }
}
