//! `devrounds-executor pty-host` end to end: a program in the host's pseudo
//! console answers input from one client, a client that connects later gets
//! the output so far, and the host exits with the program's code after
//! writing the session to its stdout.
#![cfg(windows)]

use std::{process::Command, time::Duration};

use devrounds_pty::wire::{Frame, read_frame, write_frame};
use tokio::net::windows::named_pipe::NamedPipeClient;

const PATIENCE: Duration = Duration::from_secs(20);

async fn connect(pipe: &str) -> NamedPipeClient {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        match devrounds_pty::connect(pipe).await {
            Ok(client) => return client,
            Err(error) if tokio::time::Instant::now() < deadline => {
                let _ = error;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => panic!("pipe {pipe}: {error}"),
        }
    }
}

/// Reads output frames until what came contains `needle`; the first frame
/// must be the snapshot at offset 0.
async fn read_until(client: &mut NamedPipeClient, needle: &str) -> String {
    let mut seen = String::new();
    let wait = async {
        while !seen.contains(needle) {
            match read_frame(client).await.expect("frame") {
                Some(Frame::Output { bytes, .. }) => {
                    seen.push_str(&String::from_utf8_lossy(&bytes))
                }
                other => panic!("unexpected {other:?}"),
            }
        }
    };
    tokio::time::timeout(PATIENCE, wait)
        .await
        .unwrap_or_else(|_| panic!("no {needle:?} in {seen:?}"));
    seen
}

/// A failed assertion leaves the host waiting for input, holding the test's
/// inherited stderr open, so the test run would never end.
struct KillOnDrop(std::process::Child);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}

#[tokio::test]
async fn a_hosted_program_talks_to_clients_and_its_output_is_kept() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("tempdir");
    let pipe = devrounds_pty::pipe_name(dir.path());
    let spec = devrounds_pty::HostSpec {
        program: "cmd.exe".to_owned(),
        args: [
            "/d",
            "/q",
            "/v:on",
            "/c",
            "set /p NAME=& echo hello !NAME!& set /p WAIT=& exit 7",
        ]
        .map(str::to_owned)
        .to_vec(),
        cols: 100,
        rows: 30,
        pipe: pipe.clone(),
    };
    let spec_file = dir.path().join(devrounds_pty::SPEC_FILE);
    std::fs::write(&spec_file, serde_json::to_vec(&spec).expect("spec")).expect("spec file");
    let stdout = dir.path().join("stdout.raw");
    let mut host = KillOnDrop(
        Command::new(env!("CARGO_BIN_EXE_devrounds-executor"))
            .arg(devrounds_pty::HOST_ARG)
            .arg(&spec_file)
            .current_dir(dir.path())
            .stdout(std::fs::File::create(&stdout).expect("stdout"))
            .spawn()
            .expect("host"),
    );

    let mut first = connect(&pipe).await;
    match read_frame(&mut first).await.expect("snapshot") {
        Some(Frame::Output { offset: 0, .. }) => {}
        other => panic!("expected the snapshot, got {other:?}"),
    }
    write_frame(
        &mut first,
        &Frame::Resize {
            cols: 120,
            rows: 40,
        },
    )
    .await
    .expect("resize");
    write_frame(&mut first, &Frame::Input(b"acme\r".to_vec()))
        .await
        .expect("input");
    read_until(&mut first, "hello acme").await;

    // A later client of another size sends it first, as the relay does: the
    // console repaints at that size, so the snapshot holds nothing laid out
    // for the old one (F-0027) and the screen comes after it.
    let mut second = connect(&pipe).await;
    write_frame(&mut second, &Frame::Resize { cols: 80, rows: 25 })
        .await
        .expect("resize");
    match read_frame(&mut second).await.expect("snapshot") {
        Some(Frame::Output { offset, .. }) => {
            assert!(
                offset > 0,
                "the snapshot kept output from before the resize"
            )
        }
        other => panic!("expected the snapshot, got {other:?}"),
    }
    read_until(&mut second, "hello acme").await;
    write_frame(&mut second, &Frame::Input(b"\r".to_vec()))
        .await
        .expect("input");

    let deadline = std::time::Instant::now() + PATIENCE;
    let status = loop {
        if let Some(status) = host.0.try_wait().expect("wait") {
            break status;
        }
        if std::time::Instant::now() > deadline {
            let _ = host.0.kill();
            panic!("the host did not exit after its program");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(status.code(), Some(7));
    let log = std::fs::read_to_string(&stdout).expect("log");
    assert!(log.contains("hello acme"), "{log:?}");
    assert!(!log.contains("\x1b[?9001h"), "{log:?}");
}
