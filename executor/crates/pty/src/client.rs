use std::{io, time::Duration};

use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};

/// `ERROR_PIPE_BUSY`: every instance is taken; the host makes the next one.
const PIPE_BUSY: i32 = 231;

/// Connects to the terminal host serving pipe `name` ([`crate::pipe_name`]).
/// `NotFound` when no host serves it: the run ended or has no terminal.
pub async fn connect(name: &str) -> io::Result<NamedPipeClient> {
    let path = devrounds_sys_windows::handoff::pipe_path(name);
    let mut tries = 0;
    loop {
        match ClientOptions::new().open(&path) {
            Ok(client) => return Ok(client),
            Err(error) if error.raw_os_error() == Some(PIPE_BUSY) && tries < 50 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(error) => return Err(error),
        }
    }
}
