//! `tree-fixture`: a process tree with known shape, output, memory and
//! Ctrl-C behaviour, for the executor's live tests.
//!
//! ```text
//! tree-fixture [--children N] [--depth D] [--run-ms MS] [--linger-ms MS]
//!              [--print N [--print-every-ms MS] [--print-prefix-var NAME]] [--steps NAME,...]
//!              [--print-env] [--exit CODE]
//!              [--alloc-mb MB [--touch] [--alloc-hold-ms MS]]
//!              [--ctrl-c ignore|bye] [--ready] [--breakaway] [--raw-hex HEX]
//!              [--fail-once PATH] [--print-encoded NAME]
//! ```
//!
//! - `--children N --depth D`: every process above depth `D` starts `N`
//!   children of this same program, so the tree has `1 + N + ... + N^D`
//!   processes (`--depth` defaults to 1). Children inherit the console and
//!   the standard handles; they print nothing but `ready` and `bye`.
//! - `--run-ms MS`: the leader keeps running `MS` ms after its output.
//!   Without it the leader exits right away, unless `--ctrl-c` is given,
//!   which keeps it running until Ctrl-C.
//! - `--linger-ms MS`: children outlive the leader by `MS` ms (they run
//!   `--run-ms + MS`); under a leader that runs until Ctrl-C they do too.
//! - `--print N`: the leader prints `line 1` to `line N` on stdout.
//!   `--print-every-ms MS` spaces them `MS` ms apart, each flushed as it is
//!   printed, so the output goes on while the run does (hand-over tests).
//!   `--print-prefix-var NAME` starts each of them with the value of variable
//!   `NAME`, as a run printing an injected secret would (redaction tests).
//! - `--steps a,b`: the leader prints `::devrounds::step-start name=a` then
//!   `::devrounds::step-end name=a outcome=finished` per name.
//! - `--print-env`: the leader prints its environment as sorted `NAME=value`
//!   lines.
//! - `--exit CODE`: the leader's exit code (default 0); children exit 0.
//! - `--alloc-mb MB`: every process of the tree commits `MB` MiB
//!   (`MB << 20` bytes) of private memory without touching it; `--touch`
//!   also writes every page, so it is in the working set too.
//!   `--alloc-hold-ms MS` frees it after `MS` ms; without it the memory is
//!   held until exit.
//! - `--ctrl-c ignore`: every process ignores Ctrl-C. `--ctrl-c bye`: every
//!   process prints `bye` on Ctrl-C and exits 0.
//! - `--ready`: every process prints `ready` once its Ctrl-C handler (with
//!   `--ctrl-c`) is installed and its `--alloc-mb` memory is committed, so a
//!   test can wait for the whole tree instead of sleeping.
//! - `--breakaway`: the leader starts a child with `CREATE_BREAKAWAY_FROM_JOB`
//!   and prints `breakaway: denied` when Windows refuses it,
//!   `breakaway: allowed` when it starts.
//! - `--raw-hex HEX`: the leader writes these bytes to stdout last, as they
//!   are: no newline is added, and they need not be UTF-8.
//! - `--fail-once PATH`: when `PATH` (relative to the working directory)
//!   does not exist, the leader creates it and exits 1 before anything else;
//!   when it exists, the flag does nothing. A job of it is red on its first
//!   run in a directory and green from then on (retry and dependency tests).
//! - `--print-encoded NAME`: the leader prints the value of variable `NAME`
//!   as is, in base64 (alone and inside `user:<value>`, so at another byte
//!   alignment), percent-encoded and as hex, on stdout and stderr, then as a
//!   step name; nothing when it is unset (the secret redaction tests).
//! - `--print-in NAME`: the leader prints the text of `in/NAME` in the
//!   directory `DEVROUNDS_RUN_DIR` names (run files tests).
//! - `--write-result TEXT`: the leader writes `TEXT` as it is to
//!   `out/result.json` there (run result tests).
//!
//! Exits 2 on an unknown or malformed argument.

use std::{
    fs::OpenOptions,
    io::{self, Write},
    path::PathBuf,
    process::{Command, ExitCode},
    time::Duration,
};

/// `CREATE_BREAKAWAY_FROM_JOB`.
#[cfg(windows)]
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
/// `ERROR_ACCESS_DENIED`, which `CreateProcess` returns when the job does
/// not allow breakaway.
#[cfg(windows)]
const ERROR_ACCESS_DENIED: i32 = 5;

/// What `--ctrl-c` listens to: Ctrl-C on Windows; SIGINT and SIGTERM on Unix,
/// the two signals a stop sends first.
struct Interrupts {
    #[cfg(windows)]
    ctrl_c: tokio::signal::windows::CtrlC,
    #[cfg(unix)]
    interrupt: tokio::signal::unix::Signal,
    #[cfg(unix)]
    terminate: tokio::signal::unix::Signal,
}

impl Interrupts {
    fn install() -> io::Result<Self> {
        #[cfg(windows)]
        return Ok(Self {
            ctrl_c: tokio::signal::windows::ctrl_c()?,
        });
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            Ok(Self {
                interrupt: signal(SignalKind::interrupt())?,
                terminate: signal(SignalKind::terminate())?,
            })
        }
    }

    async fn recv(&mut self) -> Option<()> {
        #[cfg(windows)]
        return self.ctrl_c.recv().await;
        #[cfg(unix)]
        tokio::select! {
            signal = self.interrupt.recv() => signal,
            signal = self.terminate.recv() => signal,
        }
    }
}

/// What to do on Ctrl-C.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CtrlC {
    Ignore,
    Bye,
}

impl CtrlC {
    /// The `--ctrl-c` value.
    fn name(self) -> &'static str {
        match self {
            Self::Ignore => "ignore",
            Self::Bye => "bye",
        }
    }
}

/// Parsed arguments.
#[derive(Debug)]
struct Args {
    children: u32,
    depth: u32,
    run_ms: Option<u64>,
    linger_ms: u64,
    print: u64,
    print_every_ms: u64,
    print_prefix_var: Option<String>,
    steps: Vec<String>,
    print_env: bool,
    exit: u8,
    alloc_mb: usize,
    touch: bool,
    alloc_hold_ms: Option<u64>,
    ctrl_c: Option<CtrlC>,
    ready: bool,
    breakaway: bool,
    raw: Vec<u8>,
    fail_once: Option<PathBuf>,
    print_encoded: Option<String>,
    print_in: Option<String>,
    write_result: Option<String>,
    /// Set on the children this program starts.
    child: bool,
}

/// Parses `value` given for `flag`.
fn number<T: std::str::FromStr>(flag: &str, value: &str) -> Result<T, String> {
    value
        .parse()
        .map_err(|_| format!("{flag}: bad number {value:?}"))
}

/// Parses `value`, pairs of hex digits, for `flag`.
fn hex(flag: &str, value: &str) -> Result<Vec<u8>, String> {
    let bad = || format!("{flag}: bad hex {value:?}");
    if !value.len().is_multiple_of(2) {
        return Err(bad());
    }
    (0..value.len())
        .step_by(2)
        .map(|at| {
            value
                .get(at..at + 2)
                .and_then(|pair| u8::from_str_radix(pair, 16).ok())
                .ok_or_else(bad)
        })
        .collect()
}

/// Parses `args`; `Err` names the offending argument.
fn parse(args: impl IntoIterator<Item = String>) -> Result<Args, String> {
    let mut parsed = Args {
        children: 0,
        depth: 1,
        run_ms: None,
        linger_ms: 0,
        print: 0,
        print_every_ms: 0,
        print_prefix_var: None,
        steps: Vec::new(),
        print_env: false,
        exit: 0,
        alloc_mb: 0,
        touch: false,
        alloc_hold_ms: None,
        ctrl_c: None,
        ready: false,
        breakaway: false,
        raw: Vec::new(),
        fail_once: None,
        print_encoded: None,
        print_in: None,
        write_result: None,
        child: false,
    };
    let mut args = args.into_iter();
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or_else(|| format!("{flag} needs a value"));
        match flag.as_str() {
            "--children" => parsed.children = number(&flag, &value()?)?,
            "--depth" => parsed.depth = number(&flag, &value()?)?,
            "--run-ms" => parsed.run_ms = Some(number(&flag, &value()?)?),
            "--linger-ms" => parsed.linger_ms = number(&flag, &value()?)?,
            "--print" => parsed.print = number(&flag, &value()?)?,
            "--print-every-ms" => parsed.print_every_ms = number(&flag, &value()?)?,
            "--print-prefix-var" => parsed.print_prefix_var = Some(value()?),
            "--steps" => {
                parsed.steps = value()?
                    .split(',')
                    .filter(|step| !step.is_empty())
                    .map(str::to_owned)
                    .collect();
            }
            "--print-env" => parsed.print_env = true,
            "--exit" => parsed.exit = number(&flag, &value()?)?,
            "--alloc-mb" => parsed.alloc_mb = number(&flag, &value()?)?,
            "--touch" => parsed.touch = true,
            "--alloc-hold-ms" => parsed.alloc_hold_ms = Some(number(&flag, &value()?)?),
            "--ctrl-c" => {
                parsed.ctrl_c = Some(match value()?.as_str() {
                    "ignore" => CtrlC::Ignore,
                    "bye" => CtrlC::Bye,
                    other => {
                        return Err(format!("--ctrl-c: expected ignore or bye, got {other:?}"));
                    }
                });
            }
            "--ready" => parsed.ready = true,
            "--breakaway" => parsed.breakaway = true,
            "--raw-hex" => parsed.raw = hex(&flag, &value()?)?,
            "--fail-once" => parsed.fail_once = Some(PathBuf::from(value()?)),
            "--print-encoded" => parsed.print_encoded = Some(value()?),
            "--print-in" => parsed.print_in = Some(value()?),
            "--write-result" => parsed.write_result = Some(value()?),
            "--child" => parsed.child = true,
            other => return Err(format!("unknown argument {other:?}")),
        }
    }
    Ok(parsed)
}

fn main() -> ExitCode {
    let args = match parse(std::env::args().skip(1)) {
        Ok(args) => args,
        Err(error) => {
            eprintln!("tree-fixture: {error}; see the usage in tree-fixture.rs");
            return ExitCode::from(2);
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    let result = runtime.and_then(|runtime| runtime.block_on(run(args)));
    match result {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("tree-fixture: {error}");
            ExitCode::from(1)
        }
    }
}

/// Builds the tree, prints, holds memory and waits as `args` say; returns
/// the exit code.
async fn run(args: Args) -> io::Result<u8> {
    if let Some(path) = &args.fail_once {
        // create_new, so two runs in one directory never both see it missing.
        match OpenOptions::new().write(true).create_new(true).open(path) {
            Ok(_) => {
                eprintln!(
                    "tree-fixture: --fail-once: created {}, exiting 1",
                    path.display()
                );
                return Ok(1);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    // Installed first, so a stop arriving while the tree starts is handled.
    let mut ctrl_c = match args.ctrl_c {
        Some(_) => Some(Interrupts::install()?),
        None => None,
    };
    let memory = allocate(args.alloc_mb, args.touch);
    // After the allocation, so a test reading the footprint at `ready` sees
    // the memory committed.
    if args.ready {
        let mut out = io::stdout().lock();
        writeln!(out, "ready")?;
        out.flush()?;
    }
    let held = match args.alloc_hold_ms {
        Some(hold) => {
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(hold)).await;
                drop(memory);
            });
            None
        }
        None => Some(memory),
    };

    // The leader runs `--run-ms`, or until Ctrl-C when it handles Ctrl-C;
    // children are told their lifetime explicitly.
    let lifetime = match (args.run_ms, args.ctrl_c) {
        (Some(ms), _) => Some(Duration::from_millis(ms)),
        (None, Some(_)) => None,
        (None, None) => Some(Duration::ZERO),
    };
    if args.depth > 0 {
        let child_lifetime = if args.child {
            lifetime
        } else {
            lifetime.map(|run| run + Duration::from_millis(args.linger_ms))
        };
        for _ in 0..args.children {
            start_child(&args, child_lifetime)?;
        }
    }
    if !args.child {
        leader_output(&args)?;
    }

    let deadline = async {
        match lifetime {
            Some(run) => tokio::time::sleep(run).await,
            None => std::future::pending().await,
        }
    };
    tokio::pin!(deadline);
    loop {
        let interrupted = async {
            match &mut ctrl_c {
                Some(signal) => signal.recv().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            () = &mut deadline => break,
            Some(()) = interrupted => {
                if args.ctrl_c == Some(CtrlC::Bye) {
                    let mut out = io::stdout().lock();
                    writeln!(out, "bye")?;
                    out.flush()?;
                    return Ok(0);
                }
            }
        }
    }
    drop(held);
    Ok(if args.child { 0 } else { args.exit })
}

/// What the leader prints: environment, lines, steps, the breakaway result.
fn leader_output(args: &Args) -> io::Result<()> {
    let run_dir = || {
        std::env::var_os("DEVROUNDS_RUN_DIR")
            .map(PathBuf::from)
            .ok_or_else(|| io::Error::other("DEVROUNDS_RUN_DIR is not set"))
    };
    if let Some(text) = &args.write_result {
        std::fs::write(run_dir()?.join("out").join("result.json"), text)?;
    }
    let mut out = io::stdout().lock();
    if let Some(name) = &args.print_in {
        let text = std::fs::read_to_string(run_dir()?.join("in").join(name))?;
        writeln!(out, "{text}")?;
    }
    if args.print_env {
        let mut vars: Vec<(String, String)> = std::env::vars().collect();
        vars.sort();
        for (name, value) in vars {
            writeln!(out, "{name}={value}")?;
        }
    }
    let prefix = args
        .print_prefix_var
        .as_deref()
        .map(|name| std::env::var(name).unwrap_or_default())
        .unwrap_or_default();
    for line in 1..=args.print {
        writeln!(out, "{prefix}line {line}")?;
        if args.print_every_ms > 0 {
            out.flush()?;
            std::thread::sleep(Duration::from_millis(args.print_every_ms));
        }
    }
    for step in &args.steps {
        writeln!(out, "::devrounds::step-start name={step}")?;
        writeln!(out, "::devrounds::step-end name={step} outcome=finished")?;
    }
    if args.breakaway {
        writeln!(out, "breakaway: {}", try_breakaway())?;
    }
    if let Some(value) = args.print_encoded.as_ref().and_then(std::env::var_os) {
        let value = value.to_string_lossy().into_owned();
        let lines = [
            format!("raw {value}"),
            format!("base64 {}", base64(value.as_bytes())),
            format!("basic {}", base64(format!("user:{value}").as_bytes())),
            format!("url {}", percent(value.as_bytes())),
            format!(
                "hex {}",
                value
                    .bytes()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
            ),
        ];
        let mut err = io::stderr().lock();
        for line in &lines {
            writeln!(out, "{line}")?;
            writeln!(err, "{line}")?;
        }
        writeln!(out, "::devrounds::step-start name={value}")?;
        writeln!(out, "::devrounds::step-end name={value} outcome=finished")?;
    }
    out.write_all(&args.raw)?;
    out.flush()
}

/// Standard base64 with padding.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let group = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = u32::from(group[0]) << 16 | u32::from(group[1]) << 8 | u32::from(group[2]);
        for (index, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            if index <= chunk.len() {
                out.push(char::from(ALPHABET[((n >> shift) & 63) as usize]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Percent-encoding of everything but the URL unreserved characters.
fn percent(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|&byte| {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

/// Commits `mb` MiB, writing every page when `touch` is set.
fn allocate(mb: usize, touch: bool) -> Vec<u8> {
    let bytes = mb << 20;
    let mut memory = Vec::with_capacity(bytes);
    if touch {
        memory.resize(bytes, 1);
    }
    std::hint::black_box(memory)
}

/// Starts one child a level down that lives `lifetime` (until Ctrl-C when
/// `None`) and copies the memory and Ctrl-C behaviour.
fn start_child(args: &Args, lifetime: Option<Duration>) -> io::Result<()> {
    let mut command = Command::new(std::env::current_exe()?);
    command.arg("--child");
    command.args(["--children", &args.children.to_string()]);
    command.args(["--depth", &(args.depth - 1).to_string()]);
    if let Some(run) = lifetime {
        command.args(["--run-ms", &run.as_millis().to_string()]);
    }
    if let Some(ctrl_c) = args.ctrl_c {
        command.args(["--ctrl-c", ctrl_c.name()]);
    }
    if args.ready {
        command.arg("--ready");
    }
    if args.alloc_mb > 0 {
        command.args(["--alloc-mb", &args.alloc_mb.to_string()]);
        if args.touch {
            command.arg("--touch");
        }
        if let Some(hold) = args.alloc_hold_ms {
            command.args(["--alloc-hold-ms", &hold.to_string()]);
        }
    }
    // Not waited for: the child is on its own, as real descendants are.
    command.spawn().map(drop)
}

/// Tries to start a child outside this process's job; `denied`, `allowed`
/// or the unexpected error.
#[cfg(unix)]
fn try_breakaway() -> String {
    // No job to break away from: a cgroup cannot be left by a child.
    "unsupported".into()
}

#[cfg(windows)]
fn try_breakaway() -> String {
    use std::os::windows::process::CommandExt;
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(error) => return format!("error {error}"),
    };
    let started = Command::new(exe)
        .args(["--child", "--run-ms", "0"])
        .creation_flags(CREATE_BREAKAWAY_FROM_JOB)
        .spawn();
    match started {
        Ok(mut child) => {
            let _ = child.wait();
            "allowed".into()
        }
        Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED) => "denied".into(),
        Err(error) => format!("error {error}"),
    }
}
