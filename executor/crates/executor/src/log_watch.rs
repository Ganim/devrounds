//! Which runs' live output leaves this executor (feature `log-watch`, P5-T40).
//! A `LogChunk` only matters to someone watching that run's log in the web, so
//! on a session that negotiated the feature the output tasks read live lines
//! only for the runs the control plane named in `LogWatch`; every other run's
//! output goes to its stored segments alone. A control plane without the
//! feature gets every run's chunks, as before it.

use std::{
    collections::HashSet,
    sync::{Arc, Mutex, PoisonError},
};

use devrounds_protocol::ClientMessage;
use tokio::sync::mpsc;

/// Where a run's live lines go: the connection's live queue
/// (`Connection::live`) and the runs its session wants
/// (`Connection::watched_logs`).
#[derive(Debug, Clone)]
pub struct LiveLog {
    pub queue: mpsc::Sender<ClientMessage>,
    pub watched: Arc<WatchedLogs>,
}

/// Shared by the connection (which applies `HelloAck`, `LogWatch` and
/// `LogUnwatch`) and the output tasks (which ask [`WatchedLogs::wants`] before
/// each poll).
#[derive(Debug)]
pub struct WatchedLogs {
    /// `None`: every run (the session did not negotiate `log-watch`).
    runs: Mutex<Option<HashSet<String>>>,
}

impl Default for WatchedLogs {
    /// No run: nothing goes out before a session says what to send.
    fn default() -> Self {
        Self {
            runs: Mutex::new(Some(HashSet::new())),
        }
    }
}

impl WatchedLogs {
    /// A session dials: no run goes out until its `HelloAck`.
    pub fn reset(&self) {
        *self.lock() = Some(HashSet::new());
    }

    /// The session's `HelloAck`: with the feature, only the runs its
    /// `LogWatch`es name from now on; without it, every run.
    pub fn acked(&self, log_watch: bool) {
        *self.lock() = log_watch.then(HashSet::new);
    }

    pub fn watch(&self, run: &str) {
        if let Some(runs) = self.lock().as_mut() {
            runs.insert(run.to_owned());
        }
    }

    pub fn unwatch(&self, run: &str) {
        if let Some(runs) = self.lock().as_mut() {
            runs.remove(run);
        }
    }

    /// Whether run `run`'s new lines go out as `LogChunk`s.
    pub fn wants(&self, run: &str) -> bool {
        self.lock().as_ref().is_none_or(|runs| runs.contains(run))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<HashSet<String>>> {
        // The set holds no invariant a panicking holder could break.
        self.runs.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::WatchedLogs;

    #[test]
    /// Only watched runs go out on a session with the feature; all of them on
    /// one without it; none between sessions.
    fn only_watched_runs_are_wanted() {
        let watched = WatchedLogs::default();
        assert!(!watched.wants("r1"));
        watched.acked(true);
        assert!(!watched.wants("r1"));
        watched.watch("r1");
        assert!(watched.wants("r1"));
        assert!(!watched.wants("r2"));
        watched.unwatch("r1");
        assert!(!watched.wants("r1"));
        watched.watch("r1");
        // A new session forgets the old one's watches: its control plane sends them again.
        watched.reset();
        watched.acked(true);
        assert!(!watched.wants("r1"));
        watched.acked(false);
        assert!(watched.wants("r1") && watched.wants("r2"));
    }
}
