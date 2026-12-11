//! Wire messages between the executor and the control plane: JSON text
//! frames over WebSocket, the message type in the envelope field `type`.
//! `control-plane/src/executor/protocol.ts` mirrors every type here 1:1, and
//! both sides test against the files in `fixtures/`.
//!
//! Field names are the JSON keys (snake_case). The executor sends
//! [`ClientMessage`] and receives [`ServerMessage`].

use devrounds_core::{DrError, JobSpec, gate::MemoryPressure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use zeroize::Zeroize;

/// The protocol version both sides send in `Hello` and `HelloAck`.
pub const PROTOCOL: u32 = 1;

/// Optional capabilities this build speaks; a session uses the intersection.
pub const FEATURES: [&str; 31] = [
    "seq",
    "steps",
    "log-segments",
    "orphans",
    "trace-context",
    "acked-through",
    "withdraw",
    "job-env",
    "environment",
    "stall",
    "secret-env",
    "adopt",
    "agent-session",
    "memory-categories",
    "pty",
    "json-set",
    "run-jobs",
    "disk-scan",
    "notify",
    "machine-commands",
    "reclaim",
    "docker",
    "log-watch",
    "installed-binary",
    "run-files",
    "run-result",
    "capture",
    "isolation",
    "workspace",
    "pool-host",
    "checkout-ro",
];

/// The features both sides speak, in the order of `ours`.
pub fn negotiate<A: AsRef<str>, B: AsRef<str>>(ours: &[A], theirs: &[B]) -> Vec<String> {
    ours.iter()
        .map(AsRef::as_ref)
        .filter(|feature| theirs.iter().any(|their| their.as_ref() == *feature))
        .map(str::to_owned)
        .collect()
}

/// Executor → control plane.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ClientMessage {
    Hello(Hello),
    MachineReport(MachineReport),
    LogChunk(LogChunk),
    Event(Event),
    PtyOutput(PtyOutput),
    PtyClosed(PtyClosed),
    CommandDone(CommandDone),
    /// A type this build does not know, sent by a newer executor; the
    /// control plane ignores it.
    #[serde(other)]
    Unknown,
}

/// Control plane → executor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ServerMessage {
    HelloAck(HelloAck),
    // Boxed: an Offer is several times the size of every other message.
    Offer(Box<Offer>),
    Stop(Stop),
    Ack(Ack),
    Resync(Resync),
    PtyOpen(PtyOpen),
    PtyInput(PtyInput),
    PtyResize(PtyResize),
    PtyClose(PtyClose),
    Notify(Notify),
    Restart(Restart),
    Rescan(Rescan),
    Reclaim(Reclaim),
    LogWatch(LogWatch),
    LogUnwatch(LogUnwatch),
    PoolProvision(PoolProvision),
    PoolRelease(PoolRelease),
    PoolList(PoolList),
    /// A type this build does not know, sent by a newer control plane; the
    /// executor ignores it.
    #[serde(other)]
    Unknown,
}

/// The first message of every session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub protocol: u32,
    /// The executor's release version.
    pub version: String,
    pub features: Vec<String>,
    pub boot_id: String,
    /// Feature `acked-through`: every seq up to this one was acked by some
    /// control plane (the seq before the oldest event kept, or the last seq
    /// ever appended when none is kept). A control plane whose last applied
    /// seq is lower (the home was paired again as a new machine, or its
    /// database was restored) moves it up, so the next event is not a gap.
    /// Absent from executors that predate the feature.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked_through: Option<u64>,
    /// Feature `adopt`: runs this process took over from the executor process
    /// it replaced on an upgrade, still running under it, on every session of that process.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adopted: Vec<String>,
    /// Feature `isolation`: what the machine can run, which the control plane
    /// stores for placement. Absent from executors that predate the feature.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<MachineCapabilities>,
}

/// The OS, architecture and isolation modes of a machine. `isolation` always
/// holds `none`; `container` only where a rootless container runtime answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachineCapabilities {
    pub os: String,
    pub arch: String,
    pub isolation: Vec<String>,
    /// The container runtime and its version, such as `podman 5.7.0`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container_runtime: Option<String>,
}

/// Machine state, sent periodically. Memory figures are bytes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MachineReport {
    pub total_memory: u64,
    pub available_memory: u64,
    pub commit_total: u64,
    pub commit_limit: u64,
    /// Busy share of all CPUs, 0-100.
    pub cpu_percent: f64,
    pub memory_pressure: MemoryPressure,
    pub running: u32,
    /// Private bytes of the executor's own processes.
    pub executor_private_bytes: u64,
    /// Feature `memory-categories`: every process's private working set by
    /// category. Absent from older executors and when the process table
    /// could not be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<MemoryReading>,
    /// Feature `run-jobs`: each running run's job as the kernel counts it, so
    /// a run that starts processes of its own (the hub's browsers) is measured
    /// whole. Absent from older executors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jobs: Option<Vec<RunJob>>,
    /// Feature `disk-scan`: a bounded, read-only scan of the machine's watched
    /// paths and worktrees. Sent once per new scan and once per session (after
    /// `HelloAck`); the control plane keeps it across the reports without one.
    /// Absent from older executors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk: Option<DiskReading>,
    /// Feature `machine-commands`: the machine's logical processors. Absent
    /// from older executors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_count: Option<u32>,
    /// Feature `docker`: the container engine's latest reading, on every
    /// report once read. Absent from older executors and before the first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker: Option<Box<DockerReading>>,
    /// Feature `installed-binary`: whether the copy the scheduled task
    /// starts is the binary running now. Absent from older executors and
    /// before the first reading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<BinaryReading>,
}

/// The executor's own binary against the scheduled task's copy
/// (`<home>/bin/devrounds-executor.exe`): an upgrade that could not replace
/// that copy leaves the next logon running the old build (F-0069), which
/// `same: false` shows until it is replaced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BinaryReading {
    /// The image this process runs.
    pub running: String,
    /// The task's copy; absent when there is none (no service installed).
    pub installed: Option<String>,
    /// True when the task's copy has the running image's bytes.
    pub same: bool,
}

/// One reading of the container engine (`devrounds_executor::docker`): its
/// VM's size, each running container, and the message broker the machine's
/// `docker.json` names. `error` when the engine did not answer (stopped),
/// and then the rest is empty; `broker_error` likewise for the broker alone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DockerReading {
    /// When the reading ended, RFC 3339 UTC.
    pub read_at: String,
    /// The engine VM's memory cap and CPUs, as `docker info` reports them.
    pub vm_memory_bytes: Option<u64>,
    pub vm_cpus: Option<u32>,
    pub containers: Vec<DockerContainer>,
    pub broker: Option<BrokerReading>,
    pub error: Option<String>,
    pub broker_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DockerContainer {
    pub name: String,
    pub memory_bytes: u64,
    pub memory_limit_bytes: u64,
    /// Share of one core, as the engine prints it: 318 is a bit over three.
    pub cpu_percent: f64,
}

/// A RabbitMQ node's memory watermark: above it the broker blocks every
/// publisher while its APIs still answer, the failure this reading exists
/// to show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrokerReading {
    pub memory_used_bytes: u64,
    pub memory_limit_bytes: u64,
    pub memory_alarm: bool,
    pub disk_alarm: bool,
}

/// One disk scan (`devrounds_executor::disk`): the volumes that hold what it
/// measured, the named paths of the machine's watch file, and the worktrees
/// it found. A scan stops at its time and entry budgets; what it did not
/// finish says `complete: false`, and its bytes are a lower bound.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskReading {
    /// When the scan ended, RFC 3339 UTC.
    pub scanned_at: String,
    pub duration_ms: u64,
    /// False when the scan hit a budget.
    pub complete: bool,
    pub volumes: Vec<DiskVolume>,
    pub paths: Vec<DiskPath>,
    pub worktrees: Vec<DiskWorktree>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskVolume {
    /// The volume's root, `C:\`.
    pub root: String,
    pub total_bytes: u64,
    /// Free to this user, quotas applied.
    pub free_bytes: u64,
}

/// A named file or directory of the watch file (a VM disk image, a cache).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskPath {
    /// The rule's key, `[a-z][a-z0-9-]*`, at most 32 characters.
    pub name: String,
    pub path: String,
    pub bytes: u64,
    pub complete: bool,
}

/// A worktree on disk: one of a known repository's git worktrees, or a
/// directory under a watched root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskWorktree {
    pub path: String,
    /// The branch its `HEAD` names, a short commit when detached; `None` for
    /// a directory that is not a git worktree.
    pub branch: Option<String>,
    /// Bytes of its files; links and junctions are never followed.
    pub bytes: u64,
    pub entries: u64,
    pub complete: bool,
}

/// One run's job at its latest sample: its live members, their private
/// bytes, and the most the job ever committed at once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunJob {
    pub run: String,
    pub members: u32,
    pub private_bytes: u64,
    pub peak_bytes: u64,
}

/// The machine's process memory by category, largest first, and the largest
/// consumers. Bytes are private working set, what Task Manager's Memory
/// column shows; memory outside processes (kernel, drivers, file cache) is
/// what the total in use leaves over.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryReading {
    pub categories: Vec<MemoryCategory>,
    pub top: Vec<MemoryConsumer>,
    /// Feature `reclaim`: the process trees nobody owns any more that a
    /// `Reclaim` may end, largest first; their processes are the `residual`
    /// category. Empty, and absent, when there is none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reclaim: Vec<ReclaimCandidate>,
}

/// The root of one residual tree (`devrounds_executor::reclaim`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReclaimCandidate {
    pub pid: u32,
    pub name: String,
    /// Private working set of the whole tree.
    pub bytes: u64,
    pub processes: u32,
    /// Why it is residual, in the web's words.
    pub reason: String,
    /// The root's command line, at most 240 characters.
    pub command_line: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryCategory {
    /// `executor`, `runs`, `system`, `apps`, or a key of the executor's
    /// category rules.
    pub category: String,
    pub bytes: u64,
    pub processes: u32,
}

/// The processes of one executable within one category.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryConsumer {
    pub name: String,
    pub category: String,
    pub bytes: u64,
    pub processes: u32,
}

/// Live output for watchers. Not sequenced and never acked: the durable copy
/// travels as `LogSegment` events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogChunk {
    pub run: String,
    pub stream: LogStream,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogStream {
    Stdout,
    Stderr,
}

/// A durable run event. `seq` grows by one per event of the executor; the
/// control plane acks it and answers a gap with one `Resync`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub seq: u64,
    /// RFC 3339 UTC.
    pub at: String,
    pub event: RunEvent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum RunEvent {
    Admitted {
        run: String,
    },
    Delayed {
        run: String,
        reason: DelayReason,
        /// 1-based place among the runs waiting.
        position: u32,
        /// Bytes.
        need: u64,
        /// Bytes; `None` before the first memory reading.
        available: Option<u64>,
    },
    RunStarted {
        run: String,
        pid: u32,
        /// The process birth token of [`devrounds_core::ProcessIdentity`].
        /// A Windows FILETIME exceeds 2^53, so it travels as a decimal string
        /// that a JavaScript number cannot round.
        #[serde(with = "decimal")]
        start_time: u64,
        boot_id: String,
        /// Feature `environment`: what the job's `environment_probe` read,
        /// for a job that has one. Absent from older executors.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        environment: Option<EnvironmentReading>,
    },
    StepStarted {
        run: String,
        step: u32,
        name: String,
    },
    StepFinished {
        run: String,
        step: u32,
        outcome: StepOutcome,
    },
    LogSegment {
        run: String,
        first_seq: u64,
        last_seq: u64,
        records: u32,
        zstd_base64: String,
    },
    RunFinished {
        run: String,
        reason: FinishReason,
        exit_code: Option<i64>,
        /// Footprint in private bytes: exact peak, then percentiles of the samples.
        peak: u64,
        p95: u64,
        p50: u64,
        cpu_seconds: f64,
        /// Processes still alive at the end and killed with the job.
        swept: u32,
        visible_windows: u32,
        /// Last output lines.
        tail: Vec<String>,
        summary: Option<String>,
        /// Feature `run-result`: the parsed `out/result.json` of a run whose
        /// job asked for one (`JobSpec::expect_result`) and that exited 0.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        /// Feature `capture`: what the job's last `after` capture command
        /// printed (at most 5 MiB, cut with a marker line), redacted.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capture: Option<String>,
    },
    /// Runs found from a previous executor process at start.
    Orphans {
        runs: Vec<Orphan>,
    },
    /// A kind this build does not know; the receiver ignores it.
    #[serde(other)]
    Unknown,
}

/// The outcome of a job's `environment_probe`: its stdout as JSON in
/// `output`, or `error` saying why there is none (it did not start, ran past
/// its time, printed too much or printed no JSON). The exit code stands apart:
/// a probe may describe a failed environment and still print it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EnvironmentReading {
    pub output: Option<Value>,
    pub exit_code: Option<i64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelayReason {
    Memory,
    Concurrency,
    MemoryCritical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepOutcome {
    Finished,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishReason {
    Exited,
    Stopped,
    Timeout,
    SpawnFailed,
    Infra,
    /// Feature `stall`: no output growth and no CPU for the job's `stall_s`,
    /// so the executor stopped it. Only a job with `stall_s` ends this way,
    /// and only a control plane that speaks `stall` sends one.
    Stalled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Orphan {
    pub run: String,
    pub alive: bool,
}

/// The control plane's answer to `Hello`: the negotiated features and the last
/// event seq it applied, after which the executor resends.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HelloAck {
    pub protocol: u32,
    pub features: Vec<String>,
    pub machine_id: String,
    pub last_seq: u64,
    /// Feature `withdraw`: runs of this machine the control plane withdrew
    /// in the last 7 days (an offer that ran out, or a stop while the machine
    /// was offline). The executor drops, without an event, any it holds that
    /// has not spawned, and stops one that has as for a Stop cancel. Empty
    /// without the feature, and absent from control planes that predate it.
    #[serde(default)]
    pub withdrawn: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Offer {
    pub run: String,
    pub job: JobSpec,
    /// Bytes the run is expected to need.
    pub memory_need: u64,
    /// W3C `traceparent` of the dispatch span.
    pub trace_parent: Option<String>,
    /// Feature `secret-env`: vault values the job type declares, set in the
    /// run's environment after the allowlist and `env_set`. They live on the
    /// Offer, never on [`JobSpec`], so the store (which keeps the job) never
    /// holds them, and they are redacted from everything the run reports.
    /// Absent when the run gets none, and from control planes that predate
    /// the feature.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secret_env: Vec<SecretEnv>,
}

/// One injected variable: `name` is the variable, `secret` the vault name
/// (what the redaction marker shows, as on the control plane), `value` the
/// secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretEnv {
    pub name: String,
    pub secret: String,
    pub value: SecretValue,
}

/// A secret's plain value. `Debug` prints a placeholder, so a logged Offer
/// or a panic message never shows it, and the bytes are zeroed when it is
/// dropped (copies the serializer or the OS environment make are not).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SecretValue(String);

impl SecretValue {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for SecretValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[secret]")
    }
}

impl Drop for SecretValue {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stop {
    pub run: String,
    pub reason: StopReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    Cancel,
    OrphanPolicy,
}

/// Every event up to and including `seq` is applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ack {
    pub seq: u64,
}

/// Resend every event from `from_seq` on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resync {
    pub from_seq: u64,
}

/// Feature `pty`: relay the terminal of run `run` (a run with
/// [`JobSpec::pty`]) to this session, resized to `cols` x `rows`. The
/// executor answers with a `PtyOutput` snapshot, then live output. Sent
/// again after a reconnect or a hand-over, as the executor drops every relay
/// at a `HelloAck`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtyOpen {
    pub run: String,
    pub cols: u16,
    pub rows: u16,
}

/// Feature `pty`: bytes typed into the terminal of run `run`, base64.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtyInput {
    pub run: String,
    pub data: String,
}

/// Feature `pty`: a new size for the terminal of run `run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtyResize {
    pub run: String,
    pub cols: u16,
    pub rows: u16,
}

/// Feature `pty`: stop relaying run `run`'s terminal; the terminal itself
/// lives on with its run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtyClose {
    pub run: String,
}

/// Feature `pty`: terminal output of run `run`, redacted, base64. The
/// first one after each `PtyOpen` has `snapshot`: the output the host still
/// holds, from the oldest byte, so a viewer resets its screen and draws it;
/// the others follow it live. `offset` is where `data` starts in that stream
/// (the snapshot's offset is the host's count of bytes it dropped), so a
/// gap shows a chunk was lost and the control plane opens the terminal again.
/// Not sequenced and never acked, like `LogChunk`: the durable copy is the
/// run's log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtyOutput {
    pub run: String,
    pub offset: u64,
    pub data: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub snapshot: bool,
}

/// Feature `pty`: the executor relays run `run`'s terminal no more: the
/// run ended, or it has no terminal (`DR355` in `error`), or its host
/// failed (`DR559`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtyClosed {
    pub run: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Feature `notify`: a member notification to show as a system toast on
/// this machine. Best effort and never acked: a toast that cannot show is
/// logged. `url` is the web's absolute address of the item, opened on click.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Notify {
    pub id: String,
    pub title: String,
    pub body: String,
    pub url: String,
}

/// Feature `machine-commands`: restart the executor in place, as an upgrade
/// to the image already running (`devrounds_executor::handover`), so its runs
/// carry on. Answered by `CommandDone` once the successor started; the new
/// process then opens a session of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Restart {
    pub id: String,
}

/// Feature `machine-commands`: scan the disk now instead of at the next
/// interval. Answered by `CommandDone` once the scan is asked for; the scan
/// rides on the next report, as every scan does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rescan {
    pub id: String,
}

/// Feature `reclaim`: end the residual trees rooted at `pids`. The executor
/// reads the process table again and ends only roots that are still
/// candidates, so a stale list never reaches a process someone owns now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reclaim {
    pub id: String,
    pub pids: Vec<u32>,
}

/// Feature `log-watch`: someone watches run `run`'s live output, so its new
/// lines go out as `LogChunk`s. A session that negotiated the feature starts
/// with no run watched and sends no `LogChunk` for any other; the control
/// plane sends the watches again after every `HelloAck`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogWatch {
    pub run: String,
}

/// Feature `log-watch`: nobody watches run `run`'s live output any more.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogUnwatch {
    pub run: String,
}

/// Feature `pool-host`: start pool machine `name` of pool `pool` as a
/// rootless container from `image`, labelled with `deployment` and `pool` so
/// [`PoolList`] finds it. The container runs this executor's own binary,
/// mounted read-only, which pairs with the single-use `code` at `url` and
/// serves; no other credential goes in. `memory_mb` and `cpus` are its
/// limits. Answered by `CommandDone` with the instance in `pool`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PoolProvision {
    pub id: String,
    pub name: String,
    pub pool: String,
    pub deployment: String,
    pub image: String,
    pub url: String,
    pub code: String,
    pub memory_mb: u32,
    pub cpus: u32,
}

/// Feature `pool-host`: remove pool machine `name`'s container, running or
/// not; one already gone counts as removed. Answered by `CommandDone`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PoolRelease {
    pub id: String,
    pub name: String,
}

/// Feature `pool-host`: list every pool container on this host, of any pool
/// or deployment. Answered by `CommandDone` with them in `pool`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PoolList {
    pub id: String,
}

/// One pool container a `pool-host` executor started or found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PoolInstance {
    pub name: String,
    pub pool: String,
    pub deployment: String,
    pub running: bool,
}

/// The answer to the `Restart`, `Rescan`, `Reclaim`, `PoolProvision`,
/// `PoolRelease` or `PoolList` of the same `id`: `error` says why it was
/// refused, `reclaim` is a `Reclaim`'s outcome, `pool` the containers a
/// `PoolProvision` started or a `PoolList` found. Not sequenced and never
/// acked: after a control plane restart nobody waits for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandDone {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reclaim: Option<ReclaimOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool: Option<Vec<PoolInstance>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReclaimOutcome {
    /// Roots whose tree was ended.
    pub killed: Vec<u32>,
    /// Roots asked for that were no longer candidates, or did not end.
    pub skipped: Vec<u32>,
    /// What the ended trees held, private working set.
    pub freed_bytes: u64,
}

/// Decodes a control plane frame. An unknown `type` decodes to
/// [`ServerMessage::Unknown`]; a known one with a bad shape answers DR150.
pub fn decode_server(text: &str) -> Result<ServerMessage, DrError> {
    decode(text)
}

/// Decodes an executor frame, the control plane's direction; used by tests and tools.
pub fn decode_client(text: &str) -> Result<ClientMessage, DrError> {
    decode(text)
}

pub fn encode_client(message: &ClientMessage) -> Result<String, DrError> {
    encode(message)
}

pub fn encode_server(message: &ServerMessage) -> Result<String, DrError> {
    encode(message)
}

// Through a Value first so DR150 can name the message type. serde reports no
// JSON pointer, so `path` is `/` unless the envelope itself is wrong.
fn decode<T: DeserializeOwned>(text: &str) -> Result<T, DrError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| invalid(None, "/", &format!("not JSON: {error}")))?;
    let Some(kind) = value.get("type").and_then(Value::as_str).map(str::to_owned) else {
        return Err(invalid(None, "/type", "missing or not a string"));
    };
    serde_json::from_value(value).map_err(|error| invalid(Some(&kind), "/", &error.to_string()))
}

fn encode<T: Serialize>(message: &T) -> Result<String, DrError> {
    serde_json::to_string(message).map_err(|error| invalid(None, "/", &error.to_string()))
}

fn invalid(kind: Option<&str>, path: &str, reason: &str) -> DrError {
    let mut data = json!({ "path": path, "reason": reason });
    if let Some(kind) = kind {
        data["type"] = json!(kind);
    }
    DrError::new("DR150", data)
}

/// `u64` as a decimal JSON string.
mod decimal {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(value)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        let text = String::deserialize(deserializer)?;
        text.parse().map_err(D::Error::custom)
    }
}
