//! What an executor hands its successor on an upgrade: kernel handles moved
//! into another process, and a named pipe only the current user can open.
//!
//! A run's job object is unnamed and cannot be reopened from a PID, so the
//! old executor duplicates the job and leader handles into the new process
//! while both live. The pipe carries the handle values; it rejects remote
//! clients and its access list grants only the current user.

use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::io::{AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle};
use std::ptr;
use std::time::{Duration, Instant};

use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

use windows_sys::Win32::Foundation::{
    DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY,
    ERROR_PIPE_CONNECTED, GENERIC_READ, GENERIC_WRITE, GetHandleInformation, HANDLE,
    INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, OPEN_EXISTING, PIPE_ACCESS_DUPLEX,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, GetNamedPipeServerProcessId,
    PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES,
    PIPE_WAIT, WaitNamedPipeW,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, PROCESS_DUP_HANDLE};

use crate::proc::open;
use crate::security::{SecurityAttributes, SecurityDescriptor};
use crate::token;
use crate::util::{owned, raw, wide};

/// Duplicates `handle` into process `pid` with the same access, not
/// inheritable, and returns its value there. The copy belongs to `pid`; this
/// process never closes it.
pub fn duplicate_into(handle: BorrowedHandle<'_>, pid: u32) -> io::Result<u64> {
    let target = open(pid, PROCESS_DUP_HANDLE)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("process {pid} is gone")))?;
    let mut copy: HANDLE = ptr::null_mut();
    // SAFETY: the source handle is open in this process, `target` has
    // PROCESS_DUP_HANDLE and `copy` is writable.
    let ok = unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            handle.as_raw_handle(),
            raw(&target),
            &raw mut copy,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(copy as u64)
}

/// Takes ownership of a handle value another process duplicated into this
/// one ([`duplicate_into`]). The value must name an open handle here, which
/// is checked; what it is a handle to is the caller's to verify (a job by
/// querying it, a process by its id and start time) before it is trusted.
pub fn take_handle(value: u64) -> io::Result<OwnedHandle> {
    let handle = usize::try_from(value).map_err(io::Error::other)? as HANDLE;
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a handle value",
        ));
    }
    let mut flags = 0;
    // SAFETY: the call only reads the handle table entry for `handle`.
    if unsafe { GetHandleInformation(handle, &raw mut flags) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the value names an open handle of this process that the sender
    // duplicated for it; nothing else in this process knows the value, so
    // this is its only owner.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

/// The listening end of a private named pipe: every client gets its own
/// connection, and one instance always waits, so the name is never free for
/// another process to take while this lives.
pub struct PipeListener {
    name: Vec<u16>,
    attributes: SecurityAttributes,
    waiting: OwnedHandle,
}

impl PipeListener {
    /// Creates `\\.\pipe\<name>`, failing when it exists already (another
    /// process holds the name).
    pub fn bind(name: &str) -> io::Result<Self> {
        let name = wide(OsStr::new(&pipe_path(name)))?;
        let user = token::current_user()?;
        // Protected: nothing inherited, only the current user.
        let attributes = SecurityAttributes::new(SecurityDescriptor::from_sddl(&format!(
            "D:P(A;;GA;;;{user})"
        ))?);
        let waiting = create_instance(&name, &attributes, true)?;
        Ok(Self {
            name,
            attributes,
            waiting,
        })
    }

    /// Waits for the next client and returns its connection. Blocking.
    pub fn accept(&mut self) -> io::Result<PipeStream> {
        // SAFETY: the instance is open; a null overlapped makes it synchronous.
        let ok = unsafe { ConnectNamedPipe(raw(&self.waiting), ptr::null_mut()) };
        if ok == 0 {
            let error = io::Error::last_os_error();
            // A client that connected between creation and this call.
            if error.raw_os_error() != Some(ERROR_PIPE_CONNECTED.cast_signed()) {
                return Err(error);
            }
        }
        let next = create_instance(&self.name, &self.attributes, false)?;
        let connected = std::mem::replace(&mut self.waiting, next);
        let mut pid = 0;
        // SAFETY: `connected` is a connected server end; `pid` is writable.
        if unsafe { GetNamedPipeClientProcessId(raw(&connected), &raw mut pid) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(PipeStream {
            file: File::from(connected),
            peer_pid: pid,
        })
    }
}

/// One connection of a private pipe, either end.
pub struct PipeStream {
    file: File,
    peer_pid: u32,
}

impl PipeStream {
    /// The process at the other end, as the kernel reports it.
    pub fn peer_pid(&self) -> u32 {
        self.peer_pid
    }
}

impl Read for PipeStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.file.read(buffer)
    }
}

impl Write for PipeStream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.file.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

/// Connects to `\\.\pipe\<name>`, waiting up to `timeout` while every
/// instance is busy. `NotFound` when nothing serves the name. Blocking.
pub fn connect(name: &str, timeout: Duration) -> io::Result<PipeStream> {
    let path = wide(OsStr::new(&pipe_path(name)))?;
    let deadline = Instant::now() + timeout;
    loop {
        // SAFETY: `path` is NUL-terminated; no security attributes or template.
        let handle = unsafe {
            CreateFileW(
                path.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                0,
                ptr::null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE {
            let handle = owned(handle)?;
            let mut pid = 0;
            // SAFETY: `handle` is a connected client end; `pid` is writable.
            if unsafe { GetNamedPipeServerProcessId(raw(&handle), &raw mut pid) } == 0 {
                return Err(io::Error::last_os_error());
            }
            return Ok(PipeStream {
                file: File::from(handle),
                peer_pid: pid,
            });
        }
        let error = io::Error::last_os_error();
        let left = deadline.saturating_duration_since(Instant::now());
        match error.raw_os_error() {
            Some(code) if code == ERROR_PIPE_BUSY.cast_signed() && !left.is_zero() => {
                let millis = u32::try_from(left.as_millis()).unwrap_or(u32::MAX).max(1);
                // SAFETY: `path` is NUL-terminated. A failed wait is retried by the loop.
                unsafe { WaitNamedPipeW(path.as_ptr(), millis) };
            }
            Some(code) if code == ERROR_FILE_NOT_FOUND.cast_signed() => {
                return Err(io::Error::new(io::ErrorKind::NotFound, error));
            }
            _ => return Err(error),
        }
    }
}

/// One instance of `\\.\pipe\<name>` for tokio. Its handle is overlapped, so one
/// task can read while another writes; a synchronous pipe handle runs one
/// operation at a time. Same access as [`PipeListener`]: only the current
/// user, no remote clients. `first` fails when the name exists already
/// (another process holds it); a server creates the next instance before it
/// hands out a connected one, so the name stays held. Must be called inside a
/// tokio runtime; it does not block.
pub fn private_async_server(name: &str, first: bool) -> io::Result<NamedPipeServer> {
    let user = token::current_user()?;
    let attributes = SecurityAttributes::new(SecurityDescriptor::from_sddl(&format!(
        "D:P(A;;GA;;;{user})"
    ))?);
    let mut options = ServerOptions::new();
    options
        .first_pipe_instance(first)
        .reject_remote_clients(true);
    // SAFETY: `attributes` is a valid SECURITY_ATTRIBUTES that outlives the
    // call, which only reads it.
    unsafe {
        options.create_with_security_attributes_raw(
            pipe_path(name),
            attributes.as_ptr().cast_mut().cast(),
        )
    }
}

/// The path of pipe `name`, for clients that open it themselves.
pub fn pipe_path(name: &str) -> String {
    format!(r"\\.\pipe\{name}")
}

fn create_instance(
    name: &[u16],
    attributes: &SecurityAttributes,
    first: bool,
) -> io::Result<OwnedHandle> {
    let mut mode = PIPE_ACCESS_DUPLEX;
    if first {
        mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    // SAFETY: `name` is NUL-terminated and `attributes` outlives the call.
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            mode,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            64 * 1024,
            64 * 1024,
            0,
            attributes.as_ptr(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    owned(handle)
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader};
    use std::os::windows::io::AsHandle;

    use super::*;

    #[test]
    fn a_pipe_carries_lines_both_ways_and_names_its_peer() -> io::Result<()> {
        let name = format!("devrounds-sys-test-{}", std::process::id());
        let mut listener = PipeListener::bind(&name)?;
        assert!(
            PipeListener::bind(&name).is_err(),
            "a second listener of the same name"
        );
        let server = std::thread::spawn(move || -> io::Result<u32> {
            let mut stream = listener.accept()?;
            let mut line = String::new();
            BufReader::new(&mut stream).read_line(&mut line)?;
            stream.write_all(format!("echo {line}").as_bytes())?;
            Ok(stream.peer_pid())
        });
        let mut client = connect(&name, Duration::from_secs(5))?;
        assert_eq!(client.peer_pid(), std::process::id());
        client.write_all(b"hello\n")?;
        let mut reply = String::new();
        BufReader::new(&mut client).read_line(&mut reply)?;
        assert_eq!(reply, "echo hello\n");
        assert_eq!(server.join().expect("server thread")?, std::process::id());
        assert_eq!(
            connect("devrounds-sys-test-nobody", Duration::from_millis(10))
                .err()
                .map(|error| error.kind()),
            Some(io::ErrorKind::NotFound)
        );
        Ok(())
    }

    #[test]
    fn a_duplicated_handle_is_taken_once_and_refused_when_bogus() -> io::Result<()> {
        let job = crate::job::Job::create(crate::job::JobOptions::default())?;
        let value = duplicate_into(job.as_handle(), std::process::id())?;
        let taken = take_handle(value)?;
        assert_ne!(taken.as_raw_handle(), job.as_raw_handle());
        assert!(take_handle(0).is_err());
        Ok(())
    }
}
