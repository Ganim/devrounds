//! The container engine and its message broker for `MachineReport.docker`
//! (feature `docker`): the engine VM's memory cap and CPUs, each running
//! container's memory and CPU, and the broker node's memory watermark.
//!
//! Which engine CLI to run and which broker to ask are data, embedded from
//! `docker.json` and replaced by `<home>/docker.json` when that file exists,
//! so no tool or address is named in code (manifesto §4, §5). The embedded
//! file names no broker: a machine shows one only when its file says where,
//! and where its credentials live (inline, or two keys of a dotenv file read
//! at each reading, so a rotated password needs no restart).
//!
//! A reading never fails: what did not answer becomes `error` (the engine)
//! or `broker_error`, and the rest of the reading stays.

use std::{
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use base64::Engine as _;
use devrounds_core::clock::rfc3339_utc;
use devrounds_protocol::{BrokerReading, DockerContainer, DockerReading};
use serde::Deserialize;
use serde_json::Value;

/// The file in the executor home that replaces the embedded config.
pub const CONFIG_FILE: &str = "docker.json";
const DEFAULT_CONFIG: &str = include_str!("../docker.json");
/// How long one CLI call may take before it is ended and reported.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(20);
const BROKER_TIMEOUT: Duration = Duration::from_secs(5);
/// What an error keeps, in characters.
const ERROR_CHARS: usize = 300;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// The engine CLI, a name on PATH or a full path.
    pub command: String,
    #[serde(default)]
    pub broker: Option<BrokerConfig>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrokerConfig {
    /// The management API's nodes endpoint.
    pub url: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    /// A dotenv file whose `user_key`/`password_key` give the credentials;
    /// a key it lacks falls back to `user`/`password`.
    #[serde(default)]
    pub env_file: Option<PathBuf>,
    #[serde(default)]
    pub user_key: Option<String>,
    #[serde(default)]
    pub password_key: Option<String>,
}

impl Config {
    pub fn embedded() -> Self {
        // The embedded file is checked by a test, so this never falls back.
        Self::from_json(DEFAULT_CONFIG).unwrap_or_else(|reason| {
            tracing::warn!(%reason, "embedded docker config does not parse");
            Self {
                command: String::new(),
                broker: None,
            }
        })
    }

    pub fn from_json(text: &str) -> Result<Self, String> {
        let config: Self = serde_json::from_str(text).map_err(|error| error.to_string())?;
        if config.command.trim().is_empty() {
            return Err("command is empty".to_owned());
        }
        Ok(config)
    }

    /// `<home>/docker.json` when it exists and parses, else the embedded one.
    pub fn load(home: &Path) -> Self {
        let path = home.join(CONFIG_FILE);
        match std::fs::read_to_string(&path) {
            Ok(text) => Self::from_json(&text).unwrap_or_else(|reason| {
                tracing::warn!(path = %path.display(), %reason, "docker config ignored");
                Self::embedded()
            }),
            Err(_) => Self::embedded(),
        }
    }
}

/// One reading; blocking (CLI calls and one HTTP call), so it runs off the
/// runtime's threads.
pub fn read(config: &Config) -> DockerReading {
    let mut reading = DockerReading {
        read_at: String::new(),
        vm_memory_bytes: None,
        vm_cpus: None,
        containers: Vec::new(),
        broker: None,
        error: None,
        broker_error: None,
    };
    match run(&config.command, &["info", "--format", "{{json .}}"]) {
        Ok(text) => {
            (reading.vm_memory_bytes, reading.vm_cpus) = parse_info(&text);
            match run(
                &config.command,
                &["stats", "--no-stream", "--format", "{{json .}}"],
            ) {
                Ok(text) => reading.containers = parse_stats(&text),
                Err(error) => reading.error = Some(error),
            }
        }
        Err(error) => reading.error = Some(error),
    }
    if let Some(broker) = &config.broker {
        match read_broker(broker) {
            Ok(node) => reading.broker = Some(node),
            Err(error) => reading.broker_error = Some(clip(&error)),
        }
    }
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    reading.read_at = rfc3339_utc(now);
    reading
}

/// The CLI's stdout, or what went wrong: its first stderr line, a spawn
/// failure, or the timeout. Started through sys-windows spawn, hidden
/// (`CREATE_NO_WINDOW`), so a console app started by the service does not
/// flash.
#[cfg(windows)]
fn run(command: &str, args: &[&str]) -> Result<String, String> {
    use std::{
        collections::BTreeMap,
        io::{PipeReader, Read},
        os::windows::io::AsHandle,
    };

    use devrounds_sys_windows::spawn::{self, CreationFlags, Spawn, Stdio, Stream};

    let env: BTreeMap<String, String> = std::env::vars().collect();
    let cwd = std::env::current_dir().map_err(|error| clip(&error.to_string()))?;
    let args: Vec<String> = args.iter().map(|&arg| arg.to_owned()).collect();
    let (program, line) = devrounds_runner_windows::resolve_command(command, &args, &env, &cwd)
        .map_err(|error| clip(&format!("{command} did not start: {error}")))?;
    let pipes = || spawn::pipe().map_err(|error| clip(&format!("pipe: {error}")));
    let (out_read, out_write) = pipes()?;
    let (err_read, err_write) = pipes()?;
    let child = spawn::spawn(&Spawn {
        program: &program,
        command_line: &line,
        environment: None,
        cwd: None,
        stdio: Stdio::Handles {
            stdin: Stream::Null,
            stdout: Stream::Handle(out_write.as_handle()),
            stderr: Stream::Handle(err_write.as_handle()),
        },
        inherit: &[],
        job: None,
        flags: CreationFlags {
            no_window: true,
            ..CreationFlags::default()
        },
    })
    .map_err(|error| clip(&format!("{command} did not start: {error}")))?;
    drop(out_write);
    drop(err_write);
    // Both pipes drain on their own threads so a full pipe cannot stall the
    // child while this one waits.
    let drain = |mut pipe: PipeReader| {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = pipe.read_to_string(&mut text);
            text
        })
    };
    let stdout = drain(out_read);
    let stderr = drain(err_read);
    let code = match child.wait_timeout(COMMAND_TIMEOUT) {
        Ok(Some(code)) => code,
        Ok(None) => {
            let _ = child.terminate(1);
            return Err(format!(
                "{command} {} did not answer in {} s",
                args.first().map_or("", String::as_str),
                COMMAND_TIMEOUT.as_secs()
            ));
        }
        Err(error) => return Err(clip(&error.to_string())),
    };
    let out = stdout.join().unwrap_or_default();
    let err = stderr.join().unwrap_or_default();
    if code == 0 {
        return Ok(out);
    }
    let line = err
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("exited with an error");
    Err(clip(line))
}

/// The CLI's stdout, or what went wrong, as on Windows; started through
/// sys-linux, the one place processes start.
#[cfg(target_os = "linux")]
fn run(command: &str, args: &[&str]) -> Result<String, String> {
    let done = devrounds_sys_linux::spawn::capture(command, args, COMMAND_TIMEOUT)
        .map_err(|error| clip(&format!("{command} did not start: {error}")))?
        .ok_or_else(|| {
            format!(
                "{command} {} did not answer in {} s",
                args.first().copied().unwrap_or(""),
                COMMAND_TIMEOUT.as_secs()
            )
        })?;
    if done.code == Some(0) {
        return Ok(done.stdout);
    }
    let line = done
        .stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("exited with an error");
    Err(clip(line))
}

/// Other systems have no spawn to start the CLI with.
#[cfg(not(any(windows, target_os = "linux")))]
fn run(command: &str, _args: &[&str]) -> Result<String, String> {
    Err(format!("{command} is read only on Windows and Linux"))
}

fn clip(text: &str) -> String {
    text.chars().take(ERROR_CHARS).collect()
}

/// `docker info`'s VM memory and CPUs.
pub fn parse_info(text: &str) -> (Option<u64>, Option<u32>) {
    let Ok(info) = serde_json::from_str::<Value>(text.trim()) else {
        return (None, None);
    };
    let memory = info.get("MemTotal").and_then(Value::as_u64);
    let cpus = info
        .get("NCPU")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    (memory, cpus)
}

/// One container per JSON line of `docker stats`, largest memory first;
/// a line that does not parse is skipped.
pub fn parse_stats(text: &str) -> Vec<DockerContainer> {
    let mut containers: Vec<DockerContainer> = text
        .lines()
        .filter_map(|line| {
            let row: Value = serde_json::from_str(line.trim()).ok()?;
            let name = row.get("Name")?.as_str()?.to_owned();
            let (used, limit) = row.get("MemUsage")?.as_str()?.split_once('/')?;
            let cpu = row
                .get("CPUPerc")
                .and_then(Value::as_str)
                .and_then(|cpu| cpu.trim().trim_end_matches('%').parse::<f64>().ok())
                .unwrap_or(0.0);
            Some(DockerContainer {
                name,
                memory_bytes: parse_size(used)?,
                memory_limit_bytes: parse_size(limit)?,
                cpu_percent: cpu,
            })
        })
        .collect();
    containers.sort_by(|a, b| {
        b.memory_bytes
            .cmp(&a.memory_bytes)
            .then_with(|| a.name.cmp(&b.name))
    });
    containers
}

/// `151.2MiB`, `1.5GiB`, `512kB`, `0B` → bytes.
pub fn parse_size(text: &str) -> Option<u64> {
    let text = text.trim();
    let split = text
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(text.len());
    let (number, unit) = text.split_at(split);
    let scale: u64 = match unit.trim() {
        "" | "B" => 1,
        "KiB" => 1 << 10,
        "MiB" => 1 << 20,
        "GiB" => 1 << 30,
        "TiB" => 1 << 40,
        "kB" | "KB" => 1_000,
        "MB" => 1_000_000,
        "GB" => 1_000_000_000,
        "TB" => 1_000_000_000_000,
        _ => return None,
    };
    // Integer arithmetic on the decimal digits, so no float is cast back.
    let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
    if whole.is_empty() && fraction.is_empty() {
        return None;
    }
    let fraction = &fraction[..fraction.len().min(6)];
    let digits: u64 = format!("{whole}{fraction}").parse().ok()?;
    let divisor = 10u64.checked_pow(u32::try_from(fraction.len()).ok()?)?;
    let bytes = u128::from(digits) * u128::from(scale);
    let divisor = u128::from(divisor);
    u64::try_from((bytes + divisor / 2) / divisor).ok()
}

fn read_broker(config: &BrokerConfig) -> Result<BrokerReading, String> {
    let (user, password) = credentials(config);
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(BROKER_TIMEOUT))
        .build()
        .into();
    let mut request = agent.get(&config.url);
    if let Some(user) = user {
        let token = base64::engine::general_purpose::STANDARD
            .encode(format!("{user}:{}", password.unwrap_or_default()));
        request = request.header("Authorization", format!("Basic {token}"));
    }
    let mut response = request.call().map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    if status != 200 {
        return Err(format!("the broker answered HTTP {status}"));
    }
    let text = response
        .body_mut()
        .read_to_string()
        .map_err(|error| error.to_string())?;
    parse_nodes(&text)
}

fn credentials(config: &BrokerConfig) -> (Option<String>, Option<String>) {
    let file = config
        .env_file
        .as_ref()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .unwrap_or_default();
    let from_file = |key: &Option<String>| key.as_deref().and_then(|key| dotenv_value(&file, key));
    (
        from_file(&config.user_key).or_else(|| config.user.clone()),
        from_file(&config.password_key).or_else(|| config.password.clone()),
    )
}

/// `KEY=value` from a dotenv text: the last assignment wins, `export ` and
/// one pair of matching quotes are dropped.
pub fn dotenv_value(text: &str, key: &str) -> Option<String> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let line = line.strip_prefix("export ").unwrap_or(line);
            let (name, value) = line.split_once('=')?;
            (name.trim() == key).then(|| {
                let value = value.trim();
                let unquoted = ['"', '\'']
                    .iter()
                    .find_map(|q| value.strip_prefix(*q)?.strip_suffix(*q));
                unquoted.unwrap_or(value).to_owned()
            })
        })
        .next_back()
}

/// The first node of the management API's nodes list.
pub fn parse_nodes(text: &str) -> Result<BrokerReading, String> {
    let nodes: Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
    let node = nodes
        .as_array()
        .and_then(|nodes| nodes.first())
        .ok_or("the broker listed no node")?;
    let number = |key: &str| node.get(key).and_then(Value::as_u64);
    let flag = |key: &str| node.get(key).and_then(Value::as_bool).unwrap_or(false);
    Ok(BrokerReading {
        memory_used_bytes: number("mem_used").ok_or("the node has no mem_used")?,
        memory_limit_bytes: number("mem_limit").ok_or("the node has no mem_limit")?,
        memory_alarm: flag("mem_alarm"),
        disk_alarm: flag("disk_free_alarm"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stats_lines_become_containers() {
        let text = concat!(
            r#"{"CPUPerc":"0.52%","MemUsage":"151.2MiB / 1.5GiB","Name":"rabbit"}"#,
            "\n",
            r#"{"CPUPerc":"318.04%","MemUsage":"2GiB / 4GiB","Name":"db"}"#,
            "\nnot json\n",
            r#"{"CPUPerc":"--","MemUsage":"0B / 0B","Name":"stopped"}"#,
        );
        let containers = parse_stats(text);
        let rows: Vec<(&str, u64, u64)> = containers
            .iter()
            .map(|c| {
                (
                    c.name.as_str(),
                    c.memory_bytes >> 20,
                    c.memory_limit_bytes >> 20,
                )
            })
            .collect();
        assert_eq!(
            rows,
            [("db", 2048, 4096), ("rabbit", 151, 1536), ("stopped", 0, 0)]
        );
        assert!((containers[0].cpu_percent - 318.04).abs() < 1e-9);
        assert!(containers[2].cpu_percent.abs() < f64::EPSILON);
        assert_eq!(parse_size("512kB"), Some(512_000));
        assert_eq!(parse_size("1.5 furlongs"), None);
    }

    #[test]
    fn info_nodes_and_dotenv_parse() {
        assert_eq!(
            parse_info(r#"{"MemTotal": 16624033792, "NCPU": 8}"#),
            (Some(16_624_033_792), Some(8))
        );
        assert_eq!(parse_info("nope"), (None, None));
        let node = parse_nodes(
            r#"[{"mem_used": 151000000, "mem_limit": 201326592, "mem_alarm": true, "disk_free_alarm": false}]"#,
        );
        assert_eq!(
            node,
            Ok(BrokerReading {
                memory_used_bytes: 151_000_000,
                memory_limit_bytes: 201_326_592,
                memory_alarm: true,
                disk_alarm: false,
            })
        );
        assert!(parse_nodes("[]").is_err());
        let env = "A=1\nexport USER_KEY=\"guest\"\n# c\nUSER_KEY='admin'\n";
        assert_eq!(dotenv_value(env, "USER_KEY").as_deref(), Some("admin"));
        assert_eq!(dotenv_value(env, "MISSING"), None);
    }

    #[test]
    fn embedded_config_parses_without_a_broker() {
        let config = Config::from_json(DEFAULT_CONFIG);
        assert!(config.is_ok_and(|config| config.broker.is_none()));
        assert!(Config::from_json(r#"{"command": " "}"#).is_err());
    }
}
