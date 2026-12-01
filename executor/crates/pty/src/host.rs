//! `devrounds-executor pty-host`: the leader process of a terminal run.

use std::{
    io::{Read, Write},
    os::windows::io::AsHandle,
    path::Path,
    sync::{Arc, Mutex, PoisonError, Weak},
    time::Duration,
};

use devrounds_sys_windows::{
    conpty::PseudoConsole,
    handoff,
    spawn::{CreationFlags, Spawn, Stdio, pipe, spawn},
};
use tokio::{net::windows::named_pipe::NamedPipeServer, sync::mpsc};

use crate::{
    HostSpec, RING_BYTES, Ring, Toggles,
    wire::{Frame, read_frame, write_frame},
};

/// Frames queued for one client. A client this far behind is dropped; it
/// connects again and gets the ring.
const CLIENT_QUEUE: usize = 256;
/// One read of the console's output.
const READ_BYTES: usize = 16 * 1024;
/// How long a new client has to send its size before it gets the ring as it
/// is. The executor's relay and `devrounds-executor attach` send it as their
/// first frame.
const FIRST_FRAME_WAIT: Duration = Duration::from_millis(250);

/// What the output reader and the clients share.
struct Shared {
    ring: Ring,
    clients: Vec<mpsc::Sender<Frame>>,
    /// The console's size, columns and rows.
    size: (u16, u16),
}

/// Hosts the terminal `spec_file` describes in the current directory (the
/// run's) with this process's environment (the run's) and returns the exit
/// code of the program it started: the run's exit code. 2 with `DR559` on
/// stderr when the terminal could not be set up.
pub async fn host_main(spec_file: &Path) -> u32 {
    match host(spec_file).await {
        Ok(code) => code,
        Err(error) => {
            let error = devrounds_core::DrError::new(
                "DR559",
                serde_json::json!({ "reason": error.to_string() }),
            );
            eprintln!("{error}");
            2
        }
    }
}

async fn host(spec_file: &Path) -> std::io::Result<u32> {
    let spec: HostSpec = serde_json::from_slice(&std::fs::read(spec_file)?)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    let cwd = std::env::current_dir()?;
    let env = std::env::vars().collect();
    let (application, command_line) =
        devrounds_runner_windows::resolve_command(&spec.program, &spec.args, &env, &cwd)?;
    // Before the program starts, so the name is this host's and a client that
    // connects early only waits for output.
    let first = handoff::private_async_server(&spec.pipe, true)?;

    let (input_read, input_write) = pipe()?;
    let (output_read, output_write) = pipe()?;
    let console = Arc::new(PseudoConsole::create(
        spec.cols,
        spec.rows,
        input_read.as_handle(),
        output_write.as_handle(),
    )?);
    // The console holds its own duplicates; output only ends once it closes.
    drop((input_read, output_write));
    // In this process's job, the run's, with no flag of its own.
    let child = spawn(&Spawn {
        program: &application,
        command_line: &command_line,
        environment: None,
        cwd: None,
        stdio: Stdio::PseudoConsole(&console),
        inherit: &[],
        job: None,
        flags: CreationFlags::default(),
    })?;

    let shared = Arc::new(Mutex::new(Shared {
        ring: Ring::new(RING_BYTES),
        clients: Vec::new(),
        size: (spec.cols, spec.rows),
    }));
    let reader = {
        let shared = Arc::clone(&shared);
        std::thread::Builder::new()
            .name("pty-output".into())
            .spawn(move || read_output(output_read, &shared))?
    };
    let input = input_writer(input_write)?;
    let server = tokio::spawn(serve(
        first,
        spec.pipe.clone(),
        Arc::clone(&shared),
        Arc::downgrade(&console),
        input,
    ));

    let code = tokio::task::spawn_blocking(move || child.wait())
        .await
        .map_err(std::io::Error::other)??;
    server.abort();
    // Closing the console ends its output once what it holds was read, so the
    // reader is joined after the console is gone (on a blocking thread: the
    // close waits for that read). Clients hold the console weakly, so this is
    // its last owner.
    tokio::task::spawn_blocking(move || {
        drop(console);
        let _ = reader.join();
    })
    .await
    .map_err(std::io::Error::other)?;
    Ok(code)
}

/// Copies the console's output to stdout (the run's output file), the ring
/// and every client, until the console closes.
fn read_output(mut output: std::io::PipeReader, shared: &Mutex<Shared>) {
    let mut toggles = Toggles::default();
    let mut stdout = std::io::stdout().lock();
    let mut buf = vec![0; READ_BYTES];
    loop {
        let (bytes, ended) = match output.read(&mut buf) {
            Ok(0) | Err(_) => (toggles.finish(), true),
            Ok(read) => (toggles.filter(&buf[..read]), false),
        };
        if !bytes.is_empty() {
            // The run's log; a failed write still serves the clients.
            let _ = stdout.write_all(&bytes).and_then(|()| stdout.flush());
            let mut shared = shared.lock().unwrap_or_else(PoisonError::into_inner);
            let offset = shared.ring.push(&bytes);
            shared.clients.retain(|client| {
                client
                    .try_send(Frame::Output {
                        offset,
                        bytes: bytes.clone(),
                    })
                    .is_ok()
            });
        }
        if ended {
            return;
        }
    }
}

/// The console's input, written in order on a thread of its own: a write
/// blocks while the console does not read. The pipe closes once every sender
/// is gone.
fn input_writer(mut pipe: std::io::PipeWriter) -> std::io::Result<mpsc::Sender<Vec<u8>>> {
    let (sender, mut queue) = mpsc::channel::<Vec<u8>>(64);
    std::thread::Builder::new()
        .name("pty-input".into())
        .spawn(move || {
            while let Some(bytes) = queue.blocking_recv() {
                if pipe.write_all(&bytes).is_err() {
                    return;
                }
            }
        })?;
    Ok(sender)
}

/// Accepts clients on the pipe for as long as the host runs.
async fn serve(
    mut server: NamedPipeServer,
    name: String,
    shared: Arc<Mutex<Shared>>,
    console: Weak<PseudoConsole>,
    input: mpsc::Sender<Vec<u8>>,
) {
    loop {
        if let Err(error) = server.connect().await {
            eprintln!("pty host: a client did not connect: {error}");
        } else {
            // The next instance first, so the name stays held.
            let next = match handoff::private_async_server(&name, false) {
                Ok(next) => next,
                Err(error) => {
                    eprintln!("pty host: the pipe has no next instance: {error}");
                    return;
                }
            };
            let connected = std::mem::replace(&mut server, next);
            tokio::spawn(client(
                connected,
                Arc::clone(&shared),
                Weak::clone(&console),
                input.clone(),
            ));
            continue;
        }
        match handoff::private_async_server(&name, false) {
            Ok(next) => server = next,
            Err(_) => return,
        }
    }
}

/// One client: its size, the ring, then live output; its input and resizes go
/// to the console.
async fn client(
    pipe: NamedPipeServer,
    shared: Arc<Mutex<Shared>>,
    console: Weak<PseudoConsole>,
    input: mpsc::Sender<Vec<u8>>,
) {
    let (mut read, mut write) = tokio::io::split(pipe);
    // Frames come through a task of their own, so waiting for the first one
    // with a timeout never cuts a frame in half.
    let (received, mut incoming) = mpsc::channel(1);
    let reader = tokio::spawn(async move {
        while let Ok(Some(frame)) = read_frame(&mut read).await {
            if received.send(frame).await.is_err() {
                return;
            }
        }
    });
    // The client's size goes to the console before the snapshot, so a client
    // of another size gets the console's repaint at its size instead of a ring
    // laid out for the old one (F-0027).
    let first = match tokio::time::timeout(FIRST_FRAME_WAIT, incoming.recv()).await {
        Ok(Some(frame)) => Some(frame),
        Ok(None) => return,
        Err(_) => None,
    };
    if let Some(frame) = first
        && !handle(frame, &shared, &console, &input).await
    {
        reader.abort();
        return;
    }
    let (sender, mut frames) = mpsc::channel(CLIENT_QUEUE);
    {
        // Under the lock, so no output falls between the snapshot and live.
        let mut shared = shared.lock().unwrap_or_else(PoisonError::into_inner);
        let (offset, bytes) = shared.ring.snapshot();
        if sender.try_send(Frame::Output { offset, bytes }).is_err() {
            reader.abort();
            return;
        }
        shared.clients.push(sender);
    }
    let writer = tokio::spawn(async move {
        while let Some(frame) = frames.recv().await {
            if write_frame(&mut write, &frame).await.is_err() {
                return;
            }
        }
    });
    while let Some(frame) = incoming.recv().await {
        if !handle(frame, &shared, &console, &input).await {
            break;
        }
    }
    reader.abort();
    writer.abort();
}

/// Acts on one frame of a client; false when the client is done.
async fn handle(
    frame: Frame,
    shared: &Mutex<Shared>,
    console: &Weak<PseudoConsole>,
    input: &mpsc::Sender<Vec<u8>>,
) -> bool {
    match frame {
        Frame::Input(bytes) => input.send(bytes).await.is_ok(),
        Frame::Resize { cols, rows } => {
            let Some(console) = console.upgrade() else {
                return false;
            };
            {
                let mut shared = shared.lock().unwrap_or_else(PoisonError::into_inner);
                if shared.size == (cols, rows) {
                    return true;
                }
                shared.size = (cols, rows);
                // ConPTY repaints its whole screen at the new size right
                // after; what the ring held was laid out for the old size and
                // wraps on a client of the new one (F-0027). Outside the lock
                // for the resize itself: the console may wait on the reader,
                // which takes the lock.
                shared.ring.clear();
            }
            if let Err(error) = console.resize(cols, rows) {
                eprintln!("pty host: resize to {cols}x{rows} failed: {error}");
            }
            true
        }
        Frame::Output { .. } => false,
    }
}
