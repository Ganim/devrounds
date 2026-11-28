//! Resource readings for the metrics collector and the start gate: CPU time
//! and memory of one process, the memory of every process, and the
//! machine's CPU times, memory and low-memory state.

use std::io;
use std::os::windows::io::OwnedHandle;
use std::ptr;
use std::sync::OnceLock;

use windows_sys::Wdk::System::SystemInformation::{
    NtQuerySystemInformation, SystemProcessInformation,
};
use windows_sys::Win32::Foundation::{HANDLE, STATUS_INFO_LENGTH_MISMATCH, UNICODE_STRING};
use windows_sys::Win32::System::Memory::{
    CreateMemoryResourceNotification, LowMemoryResourceNotification,
    QueryMemoryResourceNotification,
};
use windows_sys::Win32::System::ProcessStatus::{
    GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2,
};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetSystemTimes};

use crate::proc::{cpu_time, open_query_verified};
use crate::util::{owned, raw};

/// CPU time and memory of one process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessUsage {
    /// Kernel plus user CPU time over the process's life, in 100 ns units.
    pub cpu_time: u64,
    /// Working set: resident pages, shared ones (DLLs) included.
    pub working_set: u64,
    /// Private working set: resident pages no other process shares, what Task
    /// Manager's Memory column shows.
    pub private_working_set: u64,
    /// Private bytes: memory the process committed that no other process
    /// shares, resident or not. A run's footprint, because commit is what
    /// the system can run out of (spec §16.5).
    pub private_bytes: u64,
}

/// Machine-wide CPU times since boot, in 100 ns units summed over all CPUs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SystemTimes {
    /// Idle time.
    pub idle: u64,
    /// Kernel time, idle time included.
    pub kernel: u64,
    /// User time.
    pub user: u64,
}

/// Physical memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryStatus {
    /// Installed memory usable by Windows.
    pub total_physical: u64,
    /// Memory available without paging anything out: free, zeroed and
    /// standby (cache) pages.
    pub available_physical: u64,
    /// Commit charge limit: physical memory plus page files.
    pub commit_limit: u64,
    /// Memory committed now, against `commit_limit`.
    pub commit_total: u64,
}

/// The memory of one process in the table [`process_memory`] reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessMemory {
    pub pid: u32,
    /// The parent's PID at creation; the parent may be gone and its PID reused.
    pub ppid: u32,
    /// The creation time, as [`crate::proc::ProcessEntry::start_time`]; 0
    /// for the idle and system pseudo processes.
    pub start_time: u64,
    /// The Terminal Services session; 0 for services and the system.
    pub session_id: u32,
    /// The executable's file name, such as `node.exe`; empty for the idle
    /// process.
    pub name: String,
    /// Private working set, what Task Manager's Memory column shows.
    pub private_working_set: u64,
    /// Private bytes (commit).
    pub private_bytes: u64,
}

/// The memory of every process on the machine, other users' and protected
/// ones included, from one `NtQuerySystemInformation(SystemProcessInformation)`
/// call: no process is opened, so the read costs the same whatever the
/// process count and no process can refuse it. The kernel fills the table in
/// one pass, so every figure is from the same moment.
pub fn process_memory() -> io::Result<Vec<ProcessMemory>> {
    // u64 elements: the entries hold 8-byte fields and start 8-aligned.
    let mut buffer: Vec<u64> = vec![0; 128 * 1024];
    loop {
        let bytes = u32::try_from(buffer.len() * 8)
            .map_err(|_| io::Error::other("process table too large"))?;
        let mut needed = 0_u32;
        // SAFETY: `buffer` holds `bytes` writable, 8-aligned bytes and
        // `needed` is writable.
        let status = unsafe {
            NtQuerySystemInformation(
                SystemProcessInformation,
                buffer.as_mut_ptr().cast(),
                bytes,
                &raw mut needed,
            )
        };
        if status == STATUS_INFO_LENGTH_MISMATCH {
            // Processes start between two calls, so ask for some room more.
            let grown = (needed as usize).max(bytes as usize * 2) + 64 * 1024;
            buffer.resize(grown.div_ceil(8), 0);
            continue;
        }
        if status < 0 {
            return Err(io::Error::other(format!("NTSTATUS {status:#x}")));
        }
        return Ok(parse_process_table(&buffer, bytes as usize));
    }
}

/// The head of `SYSTEM_PROCESS_INFORMATION` with the fields `winternl.h`
/// hides as `Reserved*` named, in the 64-bit layout; each entry says where
/// the next one starts, so the thread array after it is skipped.
#[repr(C)]
struct SystemProcessEntry {
    next_entry_offset: u32,
    _number_of_threads: u32,
    working_set_private_size: i64,
    _hard_fault_count: u32,
    _number_of_threads_high_watermark: u32,
    _cycle_time: u64,
    create_time: i64,
    _user_time: i64,
    _kernel_time: i64,
    image_name: UNICODE_STRING,
    _base_priority: i32,
    unique_process_id: usize,
    inherited_from_unique_process_id: usize,
    _handle_count: u32,
    session_id: u32,
    _unique_process_key: usize,
    _peak_virtual_size: usize,
    _virtual_size: usize,
    _page_fault_count: u32,
    _peak_working_set_size: usize,
    _working_set_size: usize,
    _quota_peak_paged_pool_usage: usize,
    _quota_paged_pool_usage: usize,
    _quota_peak_non_paged_pool_usage: usize,
    _quota_non_paged_pool_usage: usize,
    _pagefile_usage: usize,
    _peak_pagefile_usage: usize,
    private_page_count: usize,
}

// The executor ships for 64-bit Windows only; a layout off by one field
// would read every figure from the wrong place.
#[cfg(target_pointer_width = "64")]
const _: () = assert!(size_of::<SystemProcessEntry>() == 208);

/// The entries of a `SystemProcessInformation` buffer the kernel filled,
/// `len` bytes long.
fn parse_process_table(buffer: &[u64], len: usize) -> Vec<ProcessMemory> {
    let base = buffer.as_ptr().cast::<u8>();
    let len = len.min(buffer.len() * 8);
    let mut found = Vec::new();
    let mut offset = 0_usize;
    while offset + size_of::<SystemProcessEntry>() <= len {
        // SAFETY: the kernel wrote a chain of entries from the start of the
        // buffer, each 8-aligned; the loop condition keeps the whole entry
        // inside the buffer.
        let entry = unsafe { &*base.add(offset).cast::<SystemProcessEntry>() };
        let name = if entry.image_name.Buffer.is_null() {
            String::new()
        } else {
            // SAFETY: the kernel points `Buffer` at `Length` bytes of UTF-16
            // inside the same buffer, which outlives this borrow.
            let units = unsafe {
                std::slice::from_raw_parts(
                    entry.image_name.Buffer,
                    usize::from(entry.image_name.Length) / 2,
                )
            };
            String::from_utf16_lossy(units)
        };
        found.push(ProcessMemory {
            // PIDs are multiples of 4 below 2^32 stored in a HANDLE-sized field.
            pid: entry.unique_process_id as u32,
            ppid: entry.inherited_from_unique_process_id as u32,
            start_time: entry.create_time.cast_unsigned(),
            session_id: entry.session_id,
            name,
            private_working_set: entry.working_set_private_size.cast_unsigned(),
            private_bytes: entry.private_page_count as u64,
        });
        if entry.next_entry_offset == 0 {
            break;
        }
        offset += entry.next_entry_offset as usize;
    }
    found
}

/// The usage of `pid`, or `None` when it is gone, has exited, refuses
/// queries, or its PID names a process started at another time than
/// `start_time`. Needs only `PROCESS_QUERY_LIMITED_INFORMATION`, so elevated
/// processes of the same user can be read too.
pub fn process_usage(pid: u32, start_time: u64) -> io::Result<Option<ProcessUsage>> {
    let Some(handle) = open_query_verified(pid, start_time)? else {
        return Ok(None);
    };
    let counters = memory_counters(raw(&handle))?;
    Ok(Some(ProcessUsage {
        cpu_time: cpu_time(&handle)?,
        working_set: counters.WorkingSetSize as u64,
        private_working_set: counters.PrivateWorkingSetSize as u64,
        private_bytes: counters.PrivateUsage as u64,
    }))
}

/// Private bytes of the calling process, the number the executor's idle
/// budget is checked against.
pub fn self_private_bytes() -> io::Result<u64> {
    // SAFETY: plain call; the pseudo handle needs no closing.
    let process = unsafe { GetCurrentProcess() };
    Ok(memory_counters(process)?.PrivateUsage as u64)
}

/// Idle, kernel and user time of all CPUs since boot.
pub fn system_times() -> io::Result<SystemTimes> {
    let mut times = [0_u64; 3];
    let [idle, kernel, user] = times.each_mut().map(ptr::from_mut);
    // SAFETY: a FILETIME is two u32 halves, low half first, so on
    // little-endian Windows each writable u64 has its layout, with stricter
    // alignment.
    if unsafe { GetSystemTimes(idle.cast(), kernel.cast(), user.cast()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let [idle, kernel, user] = times;
    Ok(SystemTimes { idle, kernel, user })
}

/// Total and available physical memory.
pub fn memory_status() -> io::Result<MemoryStatus> {
    let mut status = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: `status` is writable and `dwLength` is set as the API requires.
    if unsafe { GlobalMemoryStatusEx(&raw mut status) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(MemoryStatus {
        total_physical: status.ullTotalPhys,
        available_physical: status.ullAvailPhys,
        // "PageFile" here is the commit limit and what is left of it.
        commit_limit: status.ullTotalPageFile,
        commit_total: status
            .ullTotalPageFile
            .saturating_sub(status.ullAvailPageFile),
    })
}

/// Whether Windows reports low physical memory. The system sets the state
/// when available memory falls below its own threshold, about 32 MB per 4 GB
/// of RAM and at most 64 MB, so it means memory is nearly exhausted.
pub fn low_memory() -> io::Result<bool> {
    // The notification object is shared system state, so one handle per
    // process is enough; it lives as long as the process.
    static LOW_MEMORY: OnceLock<OwnedHandle> = OnceLock::new();
    let handle = match LOW_MEMORY.get() {
        Some(handle) => handle,
        None => {
            // SAFETY: plain call with a valid notification type; a null
            // result is checked by `owned`.
            let created =
                owned(unsafe { CreateMemoryResourceNotification(LowMemoryResourceNotification) })?;
            // A racing caller may have stored its handle first; either works.
            LOW_MEMORY.get_or_init(|| created)
        }
    };
    let mut state = 0;
    // SAFETY: `handle` is a live notification object; `state` is writable.
    if unsafe { QueryMemoryResourceNotification(raw(handle), &raw mut state) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(state != 0)
}

/// The memory counters of an open process (`handle` with query rights, or
/// the current-process pseudo handle).
fn memory_counters(handle: HANDLE) -> io::Result<PROCESS_MEMORY_COUNTERS_EX2> {
    let mut counters = PROCESS_MEMORY_COUNTERS_EX2 {
        cb: size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32,
        ..Default::default()
    };
    // SAFETY: the handle has query rights; `counters` is writable and `cb` is
    // the size passed. EX2 starts with the base layout, so the cast is the
    // documented way to pass it.
    let ok = unsafe {
        GetProcessMemoryInfo(
            handle,
            (&raw mut counters).cast::<PROCESS_MEMORY_COUNTERS>(),
            counters.cb,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(counters)
}
