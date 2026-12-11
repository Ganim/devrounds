//! Hand-over on an upgrade: executor A hands a running run to executor B,
//! which adopts it and reports it to its end. A and B run in tokio runtimes
//! of their own in this one test process, as `orphans.rs` does, so the
//! handles A duplicates "into the successor" go into this process; the pipe
//! and the process switch around them are the bin's (`handover.rs` there).
//! Every line starts with an injected secret, so the successor must redact
//! with the forms the pipe brings it, as the old process did.
#![cfg(windows)]

use std::{collections::BTreeMap, ffi::OsString, io::Read, path::Path, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::Engine;
use devrounds_core::{
    Error, JobSpec,
    clock::{Clock, TokioClock},
    gate::{MemoryPressure, PressureSample, PressureSource},
};
use devrounds_executor::{
    admission::{Admission, AdmissionConfig, DEFAULT_MEMORY_NEED},
    redact::Redactor,
    runs::{RunLoop, RunLoopDeps, SegmentOptions, run_log_options},
};
use devrounds_logs::{LogLine, LogOptions};
use devrounds_protocol::{
    ClientMessage, FinishReason, Offer, RunEvent, SecretEnv, SecretValue, ServerMessage,
    decode_client,
};
use devrounds_runner_windows::{ConsoleHelper, HELPER_ARG, WindowsRunner};
use devrounds_store::Store;
use tokio::sync::watch;

const LIMIT: Duration = Duration::from_secs(60);
const GIB: u64 = 1 << 30;
const ENV_ALLOW: [&str; 5] = ["SystemRoot", "windir", "TEMP", "TMP", "PATH"];
/// Lines the run prints, one every [`EVERY_MS`]: about 4 s of output, with
/// the hand-over in the middle.
const LINES: u64 = 80;
const EVERY_MS: &str = "50";
/// The injected variable every line starts with, its vault name and value.
const SECRET_VAR: &str = "DEVROUNDS_HANDOVER_SECRET";
const SECRET_NAME: &str = "handover-key";
const SECRET: &str = "s3cr3t-handover-0123";

/// The test binary doubles as the runner's console helper (see `run_loop.rs`).
#[test]
fn helper_entry() {
    let args: Vec<OsString> = std::env::args_os().collect();
    if let Some(at) = args.iter().position(|arg| arg == HELPER_ARG) {
        let code = devrounds_runner_windows::console_ctrl_main(args[at + 1..].iter().cloned());
        std::process::exit(i32::from(code));
    }
}

struct Roomy;

#[async_trait]
impl PressureSource for Roomy {
    fn name(&self) -> &'static str {
        "roomy"
    }

    async fn sample(&self) -> Result<PressureSample, Error> {
        Ok(PressureSample {
            cpu_percent: Some(5.0),
            memory: Some(MemoryPressure::Normal),
            cpu_stall_percent: None,
        })
    }

    async fn available_memory(&self) -> Result<Option<u64>, Error> {
        Ok(Some(64 * GIB))
    }
}

struct Executor {
    store: Store,
    runs: RunLoop,
    _connected: watch::Sender<bool>,
}

/// Segments cut every 300 ms, so several ship before and after the hand-over.
async fn executor(home: &Path) -> Executor {
    devrounds_runner_windows::prepare_executor_process().expect("prepare");
    let store = Store::open(&home.join("executor.db")).await.expect("store");
    let clock: Arc<dyn Clock> = Arc::new(TokioClock::new());
    let admission = Arc::new(Admission::new(
        AdmissionConfig::default(),
        Arc::new(Roomy),
        clock,
    ));
    let helper = ConsoleHelper {
        program: std::env::current_exe().expect("test binary path"),
        args: ["--exact", "helper_entry", "--nocapture", HELPER_ARG]
            .map(OsString::from)
            .into(),
    };
    let (connected, connected_rx) = watch::channel(true);
    let runs = RunLoop::new(RunLoopDeps {
        store: store.clone(),
        admission,
        runner: WindowsRunner::default().with_console_helper(helper),
        connected: connected_rx,
        runs_dir: home.join("runs"),
        machine_env: std::env::vars().collect::<BTreeMap<_, _>>(),
        log_options: SegmentOptions {
            log: LogOptions {
                segment_age_ms: 300,
                ..run_log_options().log
            },
            ..run_log_options()
        },
        telemetry: None,
        live: None,
    });
    Executor {
        store,
        runs,
        _connected: connected,
    }
}

fn offer(run: &str, cwd: &Path) -> ServerMessage {
    let lines = LINES.to_string();
    ServerMessage::Offer(Box::new(Offer {
        run: run.to_owned(),
        job: JobSpec {
            job_type: "check".to_owned(),
            program: devrounds_test_fixtures::tree_fixture_path()
                .to_string_lossy()
                .into_owned(),
            args: [
                "--print",
                &lines,
                "--print-every-ms",
                EVERY_MS,
                "--print-prefix-var",
                SECRET_VAR,
            ]
            .map(str::to_owned)
            .into(),
            cwd: cwd.display().to_string(),
            env_allow: ENV_ALLOW.map(str::to_owned).into(),
            timeout_s: 600,
            env_set: Default::default(),
            environment_probe: None,
            stall_s: None,
            agent_session: None,
            pty: None,
            json_set: Vec::new(),
            files: Vec::new(),
            expect_result: false,
            capture: None,
            isolation: None,
            workspace: None,
        },
        memory_need: DEFAULT_MEMORY_NEED,
        trace_parent: None,
        secret_env: vec![SecretEnv {
            name: SECRET_VAR.to_owned(),
            secret: SECRET_NAME.to_owned(),
            value: SecretValue::new(SECRET.to_owned()),
        }],
    }))
}

async fn outbox(store: &Store) -> Vec<(u64, RunEvent)> {
    store
        .pending_after(0)
        .await
        .expect("outbox")
        .into_iter()
        .map(|(seq, frame)| match decode_client(&frame).expect("frame") {
            ClientMessage::Event(event) => (seq, event.event),
            other => panic!("the outbox holds only events, got {other:?}"),
        })
        .collect()
}

/// `(first_seq, last_seq, line texts)` of every `LogSegment`, in outbox order.
fn segments(events: &[(u64, RunEvent)]) -> Vec<(u64, u64, Vec<String>)> {
    let mut found = Vec::new();
    for (_, event) in events {
        let RunEvent::LogSegment {
            first_seq,
            last_seq,
            zstd_base64,
            ..
        } = event
        else {
            continue;
        };
        let compressed = base64::engine::general_purpose::STANDARD
            .decode(zstd_base64)
            .expect("base64");
        let mut text = String::new();
        zstd::stream::read::Decoder::new(compressed.as_slice())
            .expect("zstd")
            .read_to_string(&mut text)
            .expect("zstd text");
        let lines = text
            .lines()
            .map(|line| {
                serde_json::from_str::<LogLine>(line)
                    .expect("a LogLine")
                    .text
            })
            .collect();
        found.push((*first_seq, *last_seq, lines));
    }
    found
}

#[test]
fn a_handed_over_run_goes_on_with_no_gap_or_duplicate_in_its_log() {
    let home = tempfile::tempdir().expect("home");
    let run = "handed-1";

    // Executor A: the run prints for a while, then A hands it over mid-run.
    let runtime = tokio::runtime::Runtime::new().expect("runtime A");
    let handed = runtime.block_on(async {
        tokio::time::timeout(LIMIT, async {
            let a = executor(home.path()).await;
            a.runs.handle(offer(run, home.path()));
            // Some output in, a segment or more shipped, the run still going.
            while segments(&outbox(&a.store).await).len() < 2 {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            a.runs
                .hand_over(std::process::id(), Duration::from_secs(10))
                .await
                .expect("hand-over")
        })
        .await
        .expect("bounded")
    });
    runtime.shutdown_timeout(Duration::from_secs(5));
    assert_eq!(handed.len(), 1, "{handed:?}");

    // Executor B: takes the record and the handles, follows the run to its end.
    let runtime = tokio::runtime::Runtime::new().expect("runtime B");
    let events = runtime.block_on(async {
        tokio::time::timeout(LIMIT, async {
            let b = executor(home.path()).await;
            let records = b.store.take_handover().await.expect("records");
            assert!(
                !format!("{records:?}").contains(SECRET),
                "the hand-over record in the store holds no secret"
            );
            assert_eq!(records.len(), 1, "{records:?}");
            assert!(
                b.store.take_handover().await.expect("again").is_empty(),
                "a hand-over record is taken once"
            );
            let stored = b
                .store
                .runs_in_flight()
                .await
                .expect("runs")
                .into_iter()
                .find(|stored| stored.run_id == run)
                .expect("the handed run is still in the store");
            b.runs
                .adopt(
                    stored,
                    &records[0],
                    handed[0].handles,
                    // What the pipe carries: the forms, not the Offer's values.
                    Redactor::from_handover(handed[0].redactor.to_handover()),
                )
                .expect("adopted");
            loop {
                let events = outbox(&b.store).await;
                if events
                    .iter()
                    .any(|(_, event)| matches!(event, RunEvent::RunFinished { .. }))
                {
                    return events;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("bounded")
    });

    let started = events
        .iter()
        .filter(|(_, event)| matches!(event, RunEvent::RunStarted { .. }))
        .count();
    assert_eq!(started, 1, "one RunStarted, from A only");
    let finished: Vec<_> = events
        .iter()
        .filter_map(|(_, event)| match event {
            RunEvent::RunFinished {
                reason, exit_code, ..
            } => Some((*reason, *exit_code)),
            _ => None,
        })
        .collect();
    assert_eq!(finished, [(FinishReason::Exited, Some(0))]);
    assert!(
        !format!("{events:?}").contains(SECRET),
        "no event of A or B carries the secret (the RunFinished tail included)"
    );

    let segments = segments(&events);
    let mut next = 1;
    let mut lines = Vec::new();
    for (first_seq, last_seq, texts) in &segments {
        assert_eq!(*first_seq, next, "segments {:?}", seqs(&segments));
        next = last_seq + 1;
        lines.extend(texts.iter().cloned());
    }
    let expected: Vec<String> = (1..=LINES)
        .map(|line| format!("[secret:{SECRET_NAME}]line {line}"))
        .collect();
    assert_eq!(lines, expected, "every line once, in order, redacted");
}

fn seqs(segments: &[(u64, u64, Vec<String>)]) -> Vec<(u64, u64)> {
    segments
        .iter()
        .map(|(first, last, _)| (*first, *last))
        .collect()
}
