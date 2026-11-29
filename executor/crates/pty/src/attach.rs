//! `devrounds-executor attach <run>`: this console becomes the run's terminal
//! until Ctrl-] detaches it or the run ends. Local only: it reads the host's
//! pipe, which only the executor's user can open.

use std::{io::Write, time::Duration};

use devrounds_sys_windows::console;
use tokio::sync::mpsc;

use crate::wire::{Frame, read_frame, write_frame};

/// Ctrl-]: detaches, as telnet's escape does; the run goes on.
const DETACH: u16 = 0x1d;
const RESIZE_EVERY: Duration = Duration::from_millis(250);

/// Attaches this console to the terminal served on pipe `name`. 0 once
/// detached or ended, 1 when there is no terminal to attach to or this is
/// not a console.
pub async fn attach_main(name: &str) -> u8 {
    match attach(name).await {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("attach: {error}");
            1
        }
    }
}

async fn attach(name: &str) -> std::io::Result<()> {
    let pipe = crate::connect(name).await?;
    let input = console::open_input()?;
    let screen = console::open_output()?;
    console::enable_vt_output();
    let (mut read, mut write) = tokio::io::split(pipe);
    let (typed, mut keys) = mpsc::channel::<Vec<u8>>(64);
    let reader_input = input.try_clone()?;
    // Raw VT input until this function returns, then the console's own mode.
    let _raw = console::raw_vt_input(input)?;
    std::thread::Builder::new()
        .name("attach-input".into())
        .spawn(move || {
            let mut buf = [0_u16; 512];
            loop {
                let Ok(read) = console::read_console_utf16(&reader_input, &mut buf) else {
                    return;
                };
                let units = &buf[..read];
                let detach = units.iter().position(|unit| *unit == DETACH);
                let text = String::from_utf16_lossy(&units[..detach.unwrap_or(units.len())]);
                if !text.is_empty() && typed.blocking_send(text.into_bytes()).is_err() {
                    return;
                }
                if detach.is_some() {
                    return;
                }
            }
        })?;
    let mut size = console::window_size(&screen)?;
    write_frame(
        &mut write,
        &Frame::Resize {
            cols: size.0,
            rows: size.1,
        },
    )
    .await?;
    let mut resizes = tokio::time::interval(RESIZE_EVERY);
    let mut next = 0_u64;
    let mut stdout = std::io::stdout();
    loop {
        tokio::select! {
            frame = read_frame(&mut read) => match frame? {
                Some(Frame::Output { offset, bytes }) => {
                    // A chunk overlapping what was shown only shows the rest.
                    let skip = usize::try_from(next.saturating_sub(offset)).unwrap_or(usize::MAX);
                    if let Some(new) = bytes.get(skip..) {
                        stdout.write_all(new)?;
                        stdout.flush()?;
                    }
                    next = next.max(offset + bytes.len() as u64);
                }
                Some(_) => {}
                None => return Ok(()),
            },
            key = keys.recv() => match key {
                Some(bytes) => write_frame(&mut write, &Frame::Input(bytes)).await?,
                None => return Ok(()),
            },
            _ = resizes.tick() => {
                if let Ok(now) = console::window_size(&screen)
                    && now != size
                {
                    size = now;
                    write_frame(&mut write, &Frame::Resize { cols: now.0, rows: now.1 }).await?;
                }
            }
        }
    }
}
