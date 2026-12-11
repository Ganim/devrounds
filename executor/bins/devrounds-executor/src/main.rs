//! `devrounds-executor`: runs DevRounds jobs on this machine.

#[cfg(any(windows, target_os = "linux"))]
use std::ffi::OsString;
use std::process::ExitCode;

#[cfg(windows)]
mod serve;
#[cfg(target_os = "linux")]
#[path = "serve_linux.rs"]
mod serve;

#[cfg(not(target_os = "linux"))]
const USAGE: &str = "usage: devrounds-executor pair --url <url> --code <code> | run | supervise | attach <run> \
                     | service install [--unsigned]|uninstall | upgrade <binary> [--unsigned] | version";
#[cfg(target_os = "linux")]
const USAGE: &str = "usage: devrounds-executor pair --url <url> --code <code> | run | pool-boot \
                     | service install [--user <name>] [--memory-max <size>] [--memory-high <size>] [--memory-swap-max <size>] [--cpu-quota <percent>]|uninstall | version";

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    // The hidden helper the Windows runner starts to send a console event to a
    // run's console; it must not parse anything else or touch stdout.
    #[cfg(windows)]
    if first
        .as_deref()
        .is_some_and(|arg| arg == devrounds_runner_windows::HELPER_ARG)
    {
        return ExitCode::from(devrounds_runner_windows::console_ctrl_main(args));
    }
    // Before any run is spawned: runs inherit this process's ignore-Ctrl-C
    // flag. A failure only costs graceful Ctrl-C stops, so it is not fatal.
    #[cfg(windows)]
    if let Err(error) = devrounds_runner_windows::prepare_executor_process() {
        eprintln!("devrounds-executor: clearing the ignore-Ctrl-C flag failed: {error}");
    }
    match first.as_deref().and_then(|arg| arg.to_str()) {
        Some("version") => {
            println!("devrounds-executor {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        #[cfg(any(windows, target_os = "linux"))]
        Some("pair") => pair(args.collect()),
        #[cfg(target_os = "linux")]
        Some("run") if args.next().is_none() => run(),
        // A compute pool machine's container command (feature pool-host).
        #[cfg(target_os = "linux")]
        Some("pool-boot") if args.next().is_none() => pool_boot(),
        #[cfg(target_os = "linux")]
        Some("service") => service(args.collect()),
        #[cfg(windows)]
        Some("run") => {
            let (mut supervised, mut take_over) = (false, false);
            for arg in args {
                if arg == devrounds_executor::supervise::SUPERVISED_ARG && !supervised {
                    supervised = true;
                } else if arg == devrounds_executor::handover::TAKE_OVER_ARG && !take_over {
                    take_over = true;
                } else {
                    return usage();
                }
            }
            if supervised {
                devrounds_executor::supervise::exit_with_supervisor();
            }
            run(take_over)
        }
        #[cfg(windows)]
        Some("supervise") => match (args.next(), args.next()) {
            (None, _) => supervise(false),
            (Some(flag), None) if flag == devrounds_executor::handover::TAKE_OVER_ARG => {
                supervise(true)
            }
            _ => usage(),
        },
        // The process of a session-mode agent run, started by the run loop.
        #[cfg(any(windows, target_os = "linux"))]
        Some(devrounds_agent_session::SESSION_ARG) => match (args.next(), args.next()) {
            (Some(spec), None) => match runtime() {
                Ok(runtime) => ExitCode::from(
                    runtime.block_on(devrounds_agent_session::session_main(spec.as_ref())),
                ),
                Err(error) => fail(&error),
            },
            _ => usage(),
        },
        // The leader of a terminal run, started by the run loop; it exits
        // with the code of the program it hosts.
        #[cfg(windows)]
        Some(devrounds_pty::HOST_ARG) => match (args.next(), args.next()) {
            (Some(spec), None) => match runtime() {
                Ok(runtime) => {
                    let code = runtime.block_on(devrounds_pty::host_main(spec.as_ref()));
                    drop(runtime);
                    std::process::exit(i32::from_ne_bytes(code.to_ne_bytes()))
                }
                Err(error) => fail(&error),
            },
            _ => usage(),
        },
        #[cfg(windows)]
        Some("attach") => match (
            args.next().and_then(|run| run.into_string().ok()),
            args.next(),
        ) {
            (Some(run), None) => attach(&run),
            _ => usage(),
        },
        #[cfg(windows)]
        Some("upgrade") => match (args.next(), args.next(), args.next()) {
            (Some(binary), None, _) => upgrade(binary.into(), false),
            (Some(binary), Some(flag), None) if flag == "--unsigned" => {
                upgrade(binary.into(), true)
            }
            _ => usage(),
        },
        #[cfg(windows)]
        Some("service") => match (args.next(), args.next()) {
            (Some(verb), None) if verb == "install" => service(true, false),
            (Some(verb), Some(flag)) if verb == "install" && flag == "--unsigned" => {
                if args.next().is_some() {
                    return usage();
                }
                service(true, true)
            }
            (Some(verb), None) if verb == "uninstall" => service(false, false),
            _ => usage(),
        },
        _ => usage(),
    }
}

fn usage() -> ExitCode {
    eprintln!("{USAGE}");
    ExitCode::from(2)
}

/// `supervise`: keeps `run --supervised` going and logs to `<home>/logs`.
/// `take_over`: started by the `run` of an upgrade as its successor, so the
/// old supervisor still holds the lock (see `supervise::supervise`).
#[cfg(windows)]
fn supervise(take_over: bool) -> ExitCode {
    let prepared = devrounds_executor::config::executor_home().and_then(|home| {
        runtime()?.block_on(devrounds_executor::config::prepare_home(&home))?;
        Ok(home)
    });
    let home = match prepared {
        Ok(home) => home,
        Err(error) => return fail(&error),
    };
    // A successor's lock comes once the old supervisor exits.
    let successor = take_over.then(|| devrounds_executor::supervise::lock_supervisor_later(&home));
    // Held until this process ends; another supervisor of this home means
    // there is nothing to do.
    let locked = if successor.is_some() {
        Ok(None)
    } else {
        devrounds_executor::supervise::lock_supervisor(&home).map(|lock| lock.map(Some))
    };
    let _lock = match locked {
        Ok(Some(lock)) => lock,
        Ok(None) if successor.is_some() => None,
        Ok(None) => return ExitCode::SUCCESS,
        Err(error) => {
            return fail(&devrounds_core::DrError::new(
                "DR550",
                serde_json::json!({
                    "path": home.join("supervise.lock").display().to_string(),
                    "reason": error.to_string(),
                }),
            ));
        }
    };
    let supervised = std::env::current_exe().and_then(|exe| {
        devrounds_executor::supervise::supervise(&exe, &home.join("logs"), successor)
    });
    match supervised {
        Err(error) => fail(&devrounds_core::DrError::new(
            "DR501",
            serde_json::json!({ "reason": format!("supervise: {error}") }),
        )),
    }
}

/// `service install` registers and starts the `DevRoundsExecutor` task for
/// a paired home; `service uninstall` stops and removes it. `--unsigned`
/// skips the signature check.
#[cfg(windows)]
fn service(install: bool, unsigned: bool) -> ExitCode {
    use devrounds_executor::service::{
        TASK_NAME, check_removed, current_target, register_script, run_powershell,
        unregister_script,
    };
    let done = devrounds_executor::config::executor_home().and_then(|home| {
        if install {
            // A task without a pairing would restart a failing `run` forever.
            runtime()?.block_on(devrounds_executor::config::load_pairing(&home))?;
        }
        let target = current_target(&home).map_err(|error| {
            devrounds_core::DrError::new(
                "DR501",
                serde_json::json!({ "reason": format!("current executable: {error}") }),
            )
        })?;
        // Also when run from the installed copy: a copy in bin is not trusted
        // because it is there, an unsigned one would be deleted by the
        // antivirus as soon as the task starts it (F-0096).
        if install && !unsigned {
            check_signed(&target.source)?;
        }
        let script = if install {
            register_script(&target)
        } else {
            unregister_script(&target)
        };
        run_powershell(&script)?;
        if !install {
            check_removed(&target)?;
        }
        Ok(target)
    });
    match done {
        Ok(target) if install => {
            println!(
                "scheduled task {TASK_NAME} registered and started\nexe: {}\nlogs: {}",
                target.exe.display(),
                target.home.join("logs").display()
            );
            ExitCode::SUCCESS
        }
        Ok(_) => {
            println!("scheduled task {TASK_NAME} removed");
            ExitCode::SUCCESS
        }
        Err(error) => fail(&error),
    }
}

/// `service install [--user <name>] [--memory-max <size>] [--memory-high <size>]
/// [--memory-swap-max <size>] [--cpu-quota <percent>]`
/// writes the systemd service and the slice that bounds it and its runs, then
/// enables and starts the service (needs root); `service uninstall` stops and
/// removes them. The service runs as `--user`, else the account that ran
/// `sudo`, else root.
#[cfg(target_os = "linux")]
fn service(args: Vec<OsString>) -> ExitCode {
    use devrounds_executor::systemd::{self, Install};
    let invalid = |reason: &str| {
        devrounds_core::DrError::new("DR551", serde_json::json!({ "reason": reason }))
    };
    let mut args = args.into_iter().map(OsString::into_string);
    let verb = args.next().and_then(Result::ok);
    let done = match verb.as_deref() {
        Some("install") => {
            let mut user = std::env::var("SUDO_USER")
                .ok()
                .filter(|user| !user.is_empty() && user != "root");
            let mut memory_max = systemd::DEFAULT_MEMORY_MAX.to_owned();
            let mut cpu_quota = systemd::DEFAULT_CPU_QUOTA.to_owned();
            let mut memory_high = systemd::DEFAULT_MEMORY_HIGH.to_owned();
            let mut memory_swap_max = systemd::DEFAULT_MEMORY_SWAP_MAX.to_owned();
            while let Some(flag) = args.next() {
                let value = args.next().and_then(Result::ok);
                match (flag.as_deref(), value) {
                    (Ok("--user"), Some(value)) => user = Some(value),
                    (Ok("--memory-max"), Some(value)) => memory_max = value,
                    (Ok("--cpu-quota"), Some(value)) => cpu_quota = value,
                    (Ok("--memory-high"), Some(value)) => memory_high = value,
                    (Ok("--memory-swap-max"), Some(value)) => memory_swap_max = value,
                    _ => return usage(),
                }
            }
            devrounds_executor::config::executor_home().and_then(|home| {
                // A service without a pairing would restart a failing `run` forever.
                runtime()?.block_on(devrounds_executor::config::load_pairing(&home))?;
                let exe = std::env::current_exe()
                    .map_err(|error| invalid(&format!("current executable: {error}")))?;
                let install = Install {
                    exe,
                    home,
                    user,
                    memory_max,
                    cpu_quota,
                    memory_high,
                    memory_swap_max,
                };
                systemd::install(std::path::Path::new(systemd::UNIT_DIR), &install, true)?;
                Ok(Some(install))
            })
        }
        Some("uninstall") if args.next().is_none() => {
            systemd::uninstall(std::path::Path::new(systemd::UNIT_DIR), true).map(|()| None)
        }
        _ => return usage(),
    };
    match done {
        Ok(Some(install)) => {
            println!(
                "{} installed and started in {}\nexe: {}\nhome: {}\nlimits: MemoryHigh={} MemoryMax={} MemorySwapMax={} CPUQuota={}",
                systemd::SERVICE,
                systemd::SLICE,
                install.exe.display(),
                install.home.display(),
                install.memory_high,
                install.memory_max,
                install.memory_swap_max,
                install.cpu_quota
            );
            ExitCode::SUCCESS
        }
        Ok(None) => {
            println!("{} removed", systemd::SERVICE);
            ExitCode::SUCCESS
        }
        Err(error) => fail(&error),
    }
}

/// `upgrade <binary>`: replaces the running executor of this home by
/// `binary` without stopping its runs (`devrounds_executor::handover`).
/// Copies `binary` into `<home>/bin` under a new name, asks the running `run`
/// to start it, waits for the new `run` to be connected, then makes the
/// scheduled task's copy the new binary, so the task's next start runs it
/// too. DR554 when the running executor refuses or cannot be reached (none
/// runs, or it predates hand-over: then `service install` replaces it, which
/// stops it). `--unsigned` skips the signature check, as for `service install`.
#[cfg(windows)]
fn upgrade(binary: std::path::PathBuf, unsigned: bool) -> ExitCode {
    // 20 s of copies every 500 ms before the held copy is moved aside.
    const REPLACE_ATTEMPTS: u32 = 40;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use devrounds_executor::handover::{Reply, Request, request};
    let refused = |reason: String| {
        devrounds_core::DrError::new("DR554", serde_json::json!({ "reason": reason }))
    };
    let status = |home: &std::path::Path| match request(home, &Request::Status) {
        Ok((Reply::Status { pid, connected, .. }, _)) => Ok((pid, connected)),
        Ok((other, _)) => Err(format!("unexpected reply {other:?}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(
            "no executor of this home serves hand-over: none runs, or it predates hand-over \
             (replace that one with `service install`)"
                .to_owned(),
        ),
        Err(error) => Err(format!("the running executor did not answer: {error}")),
    };
    let done = devrounds_executor::config::executor_home().and_then(|home| {
        let target = devrounds_executor::service::current_target(&home)
            .map_err(|error| refused(format!("current executable: {error}")))?;
        if !unsigned {
            // DR553 names `service install`; the same refusal here reads as a hand-over refused.
            check_signed(&binary).map_err(|error| {
                refused(format!("{}: {}", binary.display(), error.data["status"].as_str().unwrap_or("not signed")))
            })?;
        }
        let (old, connected) = status(&home).map_err(refused)?;
        if !connected {
            return Err(refused(
                "the running executor is not connected to the control plane".to_owned(),
            ));
        }
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis());
        let bin = target.exe.parent().unwrap_or(&target.home).to_path_buf();
        let copy = bin.join(format!("devrounds-executor-{stamp}.exe"));
        std::fs::create_dir_all(&bin)
            .map_err(|error| refused(format!("{} not created: {error}", bin.display())))?;
        std::fs::copy(&binary, &copy)
            .map_err(|error| refused(format!("{} not copied: {error}", copy.display())))?;
        match request(&home, &Request::Upgrade { exe: copy.clone() }) {
            Ok((Reply::Upgrading { .. }, _)) => {}
            Ok((Reply::Refused { reason }, _)) => return Err(refused(reason)),
            Ok((other, _)) => return Err(refused(format!("unexpected reply {other:?}"))),
            Err(error) => return Err(refused(format!("the running executor did not answer: {error}"))),
        }
        let deadline = Instant::now() + Duration::from_secs(120);
        let new = loop {
            std::thread::sleep(Duration::from_millis(500));
            if let Ok((pid, true)) = status(&home)
                && pid != old
            {
                break pid;
            }
            if Instant::now() > deadline {
                return Err(refused(format!(
                    "the new executor was not connected within 120 s; see {}",
                    target.home.join("logs").display()
                )));
            }
        };
        // The old image is no longer running: the task's copy becomes the new
        // binary. Not landing fails the upgrade (F-0069): the new executor
        // runs, but the next logon would start the old build.
        devrounds_executor::binary::replace_installed(&copy, &target.exe, stamp, REPLACE_ATTEMPTS)
            .map_err(|reason| {
                refused(format!(
                    "pid {new} runs the new binary, but {reason}; the task's next start would run the old one.                      Run `upgrade` again, or `service install` from the new binary"
                ))
            })?;
        // Copies of earlier upgrades; the running one is in use and stays.
        if let Ok(entries) = std::fs::read_dir(&bin) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if path != copy && name.starts_with("devrounds-executor-") && name.ends_with(".exe") {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
        Ok((old, new, copy))
    });
    match done {
        Ok((old, new, copy)) => {
            println!(
                "executor upgraded: pid {old} handed its runs to pid {new}\nexe: {}",
                copy.display()
            );
            ExitCode::SUCCESS
        }
        Err(error) => fail(&error),
    }
}

/// DR553 unless `exe` carries a trusted Authenticode signature. An antivirus
/// with machine-learning heuristics (Kaspersky KSN, 25/11/2026) deletes an
/// unsigned rebuild once it lands in `bin`, which leaves the scheduled task
/// pointing at nothing; refusing before the copy keeps the running service.
#[cfg(windows)]
fn check_signed(exe: &std::path::Path) -> Result<(), devrounds_core::DrError> {
    use devrounds_sys_windows::trust::{Signature, file_signature};
    let status = match file_signature(exe) {
        Ok(Signature::Valid) => return Ok(()),
        Ok(Signature::Unsigned) => "unsigned".to_owned(),
        Ok(Signature::Invalid(hresult)) => format!("signature not trusted (0x{hresult:08X})"),
        Err(error) => format!("signature unreadable: {error}"),
    };
    Err(devrounds_core::DrError::new(
        "DR553",
        serde_json::json!({ "path": exe.display().to_string(), "status": status }),
    ))
}

#[cfg(any(windows, target_os = "linux"))]
fn runtime() -> Result<tokio::runtime::Runtime, devrounds_core::DrError> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| {
            devrounds_core::DrError::new(
                "DR501",
                serde_json::json!({ "reason": format!("tokio runtime: {error}") }),
            )
        })
}

/// `attach <run>`: this console becomes the terminal of run `run` of this
/// machine's executor until Ctrl-] detaches it.
#[cfg(windows)]
fn attach(run: &str) -> ExitCode {
    let home = match devrounds_executor::config::executor_home() {
        Ok(home) => home,
        Err(error) => return fail(&error),
    };
    let pipe = devrounds_pty::pipe_name(&home.join("runs").join(run));
    match runtime() {
        Ok(runtime) => ExitCode::from(runtime.block_on(devrounds_pty::attach_main(&pipe))),
        Err(error) => fail(&error),
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn fail(error: &devrounds_core::DrError) -> ExitCode {
    eprintln!("{error}\nsee docs/errors.md");
    ExitCode::from(exit_code(error.code))
}

/// `pair --url <url> --code <code>`: pairs this machine into the tenant that
/// made the code.
#[cfg(any(windows, target_os = "linux"))]
fn pair(args: Vec<OsString>) -> ExitCode {
    let mut url = None;
    let mut code = None;
    let mut args = args.into_iter().map(|arg| arg.into_string());
    while let Some(arg) = args.next() {
        let value = args.next().and_then(Result::ok);
        match (arg.as_deref(), value) {
            (Ok("--url"), Some(value)) => url = Some(value),
            (Ok("--code"), Some(value)) => code = Some(value),
            _ => {
                eprintln!("{USAGE}");
                return ExitCode::from(2);
            }
        }
    }
    let (Some(url), Some(code)) = (url, code) else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    let paired = devrounds_executor::config::executor_home().and_then(|home| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| {
                devrounds_core::DrError::new(
                    "DR501",
                    serde_json::json!({ "reason": format!("tokio runtime: {error}") }),
                )
            })?;
        runtime
            .block_on(devrounds_executor::pair::pair(&home, &url, &code))
            .map(|()| home)
    });
    match paired {
        Ok(home) => {
            println!("paired; wrote {}", home.display());
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}\nsee docs/errors.md");
            ExitCode::from(exit_code(error.code))
        }
    }
}

/// `run`: keeps the session with the control plane and runs what it offers,
/// until the token is revoked or a newer session of this machine takes over.
#[cfg(windows)]
fn run(take_over: bool) -> ExitCode {
    serve_forever(serve::serve(take_over))
}

/// `run` on Linux: there is no hand-over to take over from.
#[cfg(target_os = "linux")]
fn run() -> ExitCode {
    serve_forever(serve::serve())
}

/// `pool-boot`, the command of a pool container (P6-T02): pairs with the
/// single-use code its host put in the environment, unless a token from an
/// earlier boot of the same container is there, then serves. The code is
/// spent by then, so a restart of the container never pairs twice.
#[cfg(target_os = "linux")]
fn pool_boot() -> ExitCode {
    use devrounds_executor::{config, pool_host};
    let paired = config::executor_home().and_then(|home| {
        if home.join(config::TOKEN_FILE).is_file() {
            return Ok(());
        }
        let value = |name: &str| {
            std::env::var(name).map_err(|_| {
                devrounds_core::DrError::new(
                    "DR501",
                    serde_json::json!({ "reason": format!("{name} is not set; pool-boot runs only in a pool container") }),
                )
            })
        };
        let (url, code) = (value(pool_host::POOL_URL_ENV)?, value(pool_host::POOL_CODE_ENV)?);
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| {
                devrounds_core::DrError::new(
                    "DR501",
                    serde_json::json!({ "reason": format!("tokio runtime: {error}") }),
                )
            })?
            .block_on(devrounds_executor::pair::pair(&home, &url, &code))
    });
    if let Err(error) = paired {
        eprintln!("{error}\nsee docs/errors.md");
        return ExitCode::from(exit_code(error.code));
    }
    run()
}

#[cfg(any(windows, target_os = "linux"))]
fn serve_forever(
    serving: impl std::future::Future<Output = Result<(), devrounds_core::DrError>>,
) -> ExitCode {
    let served = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| {
            devrounds_core::DrError::new(
                "DR501",
                serde_json::json!({ "reason": format!("tokio runtime: {error}") }),
            )
        })
        .and_then(|runtime| runtime.block_on(serving));
    match served {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}\nsee docs/errors.md");
            ExitCode::from(exit_code(error.code))
        }
    }
}

/// The CLI exit codes of AGENTS.md by code range: 1 conflict, 2 input,
/// 3 not found, 5 auth, 6 internal.
#[cfg(any(windows, target_os = "linux"))]
fn exit_code(code: &str) -> u8 {
    match code.as_bytes().get(2) {
        Some(b'1') => 2,
        Some(b'2') => 3,
        Some(b'3') => 1,
        Some(b'4') => 5,
        _ => 6,
    }
}
