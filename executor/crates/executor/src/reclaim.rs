//! What "Otimizar memória" may end (feature `reclaim`): process trees nobody
//! owns any more, such as the servers of a closed agent session or a
//! `--watch` left by a run that ended.
//!
//! Narrow on purpose: an end is irreversible and the member is not looking
//! at a terminal when they click. A root is a process whose parent is gone
//! (the parent PID names no process, or a younger one), whose executable is
//! one of `images`, and whose command line holds one of `command_line`;
//! session 0, the executor's tree and every process a run of this executor
//! recorded are never one. Any other orphan is a service someone started on
//! purpose: it stays in its category and is never offered. Both lists are
//! data, embedded from `reclaim.json` and replaced by `<home>/reclaim.json`
//! when that file exists, so no tool or folder is named in code (manifesto
//! §4, §5).
//!
//! A `Reclaim` never trusts the pids it gets: the executor reads the table
//! again and ends only the trees still rooted at a candidate, each process
//! checked against its start time on the handle that ends it.

use std::collections::{HashMap, HashSet};

use devrounds_protocol::ReclaimCandidate;
use serde::Deserialize;

use crate::memory::ProcessReading;

/// The file in the executor home that replaces the embedded rules.
pub const RULES_FILE: &str = "reclaim.json";
const DEFAULT_RULES: &str = include_str!("../reclaim.json");
/// What a candidate's command line keeps, in characters.
const COMMAND_LINE_CHARS: usize = 240;
/// Parent links followed at most, as `crate::memory`.
const MAX_DEPTH: usize = 64;

/// The reason a root shows, in the web's words (Portuguese, as the panel).
pub const ORPHAN_REASON: &str = "o processo que o abriu já morreu";

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rules {
    /// Executable file names, compared without case.
    pub images: Vec<String>,
    /// Pieces of the command line, compared without case; one is enough.
    pub command_line: Vec<String>,
}

impl Rules {
    pub fn embedded() -> Self {
        // The embedded file is checked by a test, so this never falls back.
        Self::from_json(DEFAULT_RULES).unwrap_or_else(|reason| {
            tracing::warn!(%reason, "embedded reclaim rules do not parse; nothing is offered");
            Self {
                images: Vec::new(),
                command_line: Vec::new(),
            }
        })
    }

    pub fn from_json(text: &str) -> Result<Self, String> {
        let mut rules: Self = serde_json::from_str(text).map_err(|error| error.to_string())?;
        for image in &mut rules.images {
            *image = image.to_lowercase();
        }
        rules.command_line.retain(|piece| !piece.is_empty());
        for piece in &mut rules.command_line {
            *piece = piece.to_lowercase();
        }
        Ok(rules)
    }
}

/// One residual tree: what the report shows, and each process with its start
/// time and private bytes, root first, for the end.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub candidate: ReclaimCandidate,
    pub tree: Vec<(u32, u64, u64)>,
}

/// The residual trees of `processes`, largest first. `protected`: the
/// executor's own process and every process a run recorded; none of them,
/// nor anything under them, is ever part of a tree. `command_line` reads a
/// root's command line (`None` when it is gone or refuses), asked only for
/// orphans whose image matches.
pub fn candidates(
    processes: &[ProcessReading],
    protected: &HashSet<u32>,
    rules: &Rules,
    command_line: &mut dyn FnMut(&ProcessReading) -> Option<String>,
) -> Vec<Found> {
    let by_pid: HashMap<u32, &ProcessReading> = processes.iter().map(|p| (p.pid, p)).collect();
    let parent = |p: &ProcessReading| {
        by_pid
            .get(&p.ppid)
            .copied()
            .filter(|parent| parent.pid != p.pid && parent.start_time <= p.start_time)
    };
    // A process under a protected one is protected too: a run's child that
    // the sampler has not recorded yet still has its live parent chain.
    let shielded = |p: &ProcessReading| {
        let mut at = p;
        for _ in 0..MAX_DEPTH {
            if protected.contains(&at.pid) {
                return true;
            }
            let Some(up) = parent(at) else { return false };
            at = up;
        }
        false
    };
    let mut children: HashMap<u32, Vec<&ProcessReading>> = HashMap::new();
    for p in processes {
        if let Some(up) = parent(p) {
            children.entry(up.pid).or_default().push(p);
        }
    }
    let mut found = Vec::new();
    for root in processes {
        let orphan = root.ppid != 0 && parent(root).is_none();
        if !orphan
            || root.session_id == 0
            || protected.contains(&root.pid)
            || !rules.images.contains(&root.name.to_lowercase())
        {
            continue;
        }
        let Some(line) = command_line(root) else {
            continue;
        };
        let lower = line.to_lowercase();
        if !rules.command_line.iter().any(|piece| lower.contains(piece)) {
            continue;
        }
        let mut tree = Vec::new();
        let mut stack = vec![root];
        while let Some(p) = stack.pop() {
            if tree.len() >= 4096 || shielded(p) && p.pid != root.pid {
                continue;
            }
            tree.push((p.pid, p.start_time, p.private_working_set));
            stack.extend(children.get(&p.pid).into_iter().flatten().copied());
        }
        let bytes = tree.iter().map(|(_, _, bytes)| bytes).sum();
        found.push(Found {
            candidate: ReclaimCandidate {
                pid: root.pid,
                name: root.name.clone(),
                bytes,
                processes: u32::try_from(tree.len()).unwrap_or(u32::MAX),
                reason: ORPHAN_REASON.to_owned(),
                command_line: line.chars().take(COMMAND_LINE_CHARS).collect(),
            },
            tree,
        });
    }
    found.sort_by(|a, b| {
        b.candidate
            .bytes
            .cmp(&a.candidate.bytes)
            .then_with(|| a.candidate.pid.cmp(&b.candidate.pid))
    });
    found
}

/// Every pid of the trees, for the `residual` category.
pub fn residual_pids(found: &[Found]) -> HashSet<u32> {
    found
        .iter()
        .flat_map(|f| f.tree.iter().map(|(pid, _, _)| *pid))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, ppid: u32, start: u64, session: u32, name: &str, mb: u64) -> ProcessReading {
        ProcessReading {
            pid,
            ppid,
            start_time: start,
            session_id: session,
            name: name.to_owned(),
            private_working_set: mb << 20,
        }
    }

    #[test]
    /// Only orphans of a listed image whose command line matches are roots;
    /// protected processes, session 0, live parents and other orphans stay.
    fn roots_are_matching_orphans_only() -> Result<(), String> {
        let rules = Rules::from_json(r#"{"images": ["Node.exe"], "command_line": ["\\_npx\\"]}"#)?;
        let table = [
            p(10, 1, 1, 1, "explorer.exe", 50),
            // Orphan npx server with a child; the child's grandchild too.
            p(20, 999, 5, 1, "node.exe", 100),
            p(21, 20, 6, 1, "node.exe", 30),
            p(22, 21, 7, 1, "esbuild.exe", 10),
            // Orphan node that is a service on purpose: no matching command line.
            p(30, 998, 5, 1, "node.exe", 200),
            // Live parent.
            p(40, 10, 8, 1, "node.exe", 60),
            // Parent PID reused by a younger process: still an orphan.
            p(50, 10, 0, 1, "node.exe", 70),
            // A run's process the executor recorded, orphaned.
            p(60, 997, 9, 1, "node.exe", 80),
            // Session 0.
            p(70, 996, 9, 0, "node.exe", 90),
        ];
        let lines: HashMap<u32, &str> = [
            (
                20,
                r"node C:\Users\me\AppData\Local\npm-cache\_npx\x\mcp.js",
            ),
            (30, r"node C:\tools\bridge.js"),
            (50, r"node C:\npm\_npx\a\server.js"),
            (60, r"node C:\npm\_npx\run.js"),
            (70, r"node C:\npm\_npx\svc.js"),
        ]
        .into_iter()
        .collect();
        let protected: HashSet<u32> = [60].into_iter().collect();
        let mut asked = Vec::new();
        let found = candidates(&table, &protected, &rules, &mut |q| {
            asked.push(q.pid);
            lines.get(&q.pid).map(|line| (*line).to_owned())
        });
        let roots: Vec<(u32, u64, u32)> = found
            .iter()
            .map(|f| {
                (
                    f.candidate.pid,
                    f.candidate.bytes >> 20,
                    f.candidate.processes,
                )
            })
            .collect();
        assert_eq!(roots, [(20, 140, 3), (50, 70, 1)]);
        assert_eq!(found[0].candidate.reason, ORPHAN_REASON);
        // Command lines are read for orphans of the listed images only.
        asked.sort_unstable();
        assert_eq!(asked, [20, 30, 50]);
        let mut residual: Vec<u32> = residual_pids(&found).into_iter().collect();
        residual.sort_unstable();
        assert_eq!(residual, [20, 21, 22, 50]);
        Ok(())
    }

    #[test]
    /// A recorded run process under a residual root is never part of its tree.
    fn a_protected_child_stays_out_of_the_tree() -> Result<(), String> {
        let rules = Rules::from_json(r#"{"images": ["node.exe"], "command_line": ["mcp"]}"#)?;
        let table = [
            p(20, 999, 5, 1, "node.exe", 100),
            p(21, 20, 6, 1, "node.exe", 30),
            p(22, 21, 7, 1, "node.exe", 10),
        ];
        let protected: HashSet<u32> = [21].into_iter().collect();
        let found = candidates(&table, &protected, &rules, &mut |_| {
            Some("node mcp".to_owned())
        });
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].tree, [(20, 5, 100 << 20)]);
        Ok(())
    }

    #[test]
    fn embedded_rules_parse_and_bad_files_are_refused() {
        let rules = Rules::from_json(DEFAULT_RULES);
        assert!(rules.is_ok_and(|rules| !rules.images.is_empty()));
        assert!(Rules::from_json(r#"{"images": []}"#).is_err());
        assert!(Rules::from_json(r#"{"images": [], "command_line": [], "x": 1}"#).is_err());
    }
}
