//! The machine's memory by category for `MachineReport.memory` (feature
//! `memory-categories`): every process's private working set, the figure
//! Task Manager's Memory column shows, summed into categories, plus the
//! largest consumers by executable.
//!
//! Five categories come from the process tree and need no names: `executor`
//! (this process and the supervisor that started it), `runs` (everything
//! started under the executor, whatever it is), `system` (session 0:
//! services and the kernel's own processes), `apps` (the rest) and
//! `residual` (trees nobody owns any more, from `crate::reclaim`). The others
//! are data: rules that match executable names, embedded from
//! `memory-categories.json` and replaced by `<home>/memory-categories.json`
//! when that file exists, so no tool is named in code (manifesto §4, §5).
//!
//! Precedence, first match wins: the executor itself; a residual tree; a descendant of the
//! executor (`runs`, so an agent run counts as a run, not as an agent); the
//! nearest ancestor (or the process itself) matching a `tree` rule, so the
//! servers and browsers an agent session starts count with the session; an
//! image rule on the process; session 0; `apps`.

use std::collections::{HashMap, HashSet};

use devrounds_protocol::{MemoryCategory, MemoryConsumer, MemoryReading};
use serde::Deserialize;

/// The file in the executor home that replaces the embedded rules.
pub const RULES_FILE: &str = "memory-categories.json";
const DEFAULT_RULES: &str = include_str!("../memory-categories.json");

pub const EXECUTOR: &str = "executor";
pub const RUNS: &str = "runs";
pub const SYSTEM: &str = "system";
pub const APPS: &str = "apps";
/// Trees nobody owns any more (`crate::reclaim`), the ones `Reclaim` may end.
pub const RESIDUAL: &str = "residual";
const STRUCTURAL: [&str; 5] = [EXECUTOR, RUNS, SYSTEM, APPS, RESIDUAL];

/// Consumers listed in the report, largest first.
pub const TOP: usize = 12;
/// Parent links followed at most: a deeper chain is cut there, and a PID
/// cycle (possible after reuse) cannot loop.
const MAX_DEPTH: usize = 64;

/// One process as the table reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessReading {
    pub pid: u32,
    pub ppid: u32,
    /// Creation time; a parent created after its child is a reused PID.
    pub start_time: u64,
    pub session_id: u32,
    pub name: String,
    pub private_working_set: u64,
}

/// One rule of `memory-categories.json`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CategoryRule {
    /// Lowercase key, `[a-z][a-z0-9-]*`, at most 32 characters; not one of
    /// the four tree categories.
    pub category: String,
    /// Executable file names, compared without case.
    pub images: Vec<String>,
    /// The processes a match starts count in its category too.
    #[serde(default)]
    pub tree: bool,
}

/// The rules in effect.
#[derive(Debug, Clone)]
pub struct Classifier {
    rules: Vec<CategoryRule>,
}

impl Classifier {
    /// The embedded rules.
    pub fn embedded() -> Self {
        // The embedded file is checked by a test, so this never falls back.
        Self::from_json(DEFAULT_RULES).unwrap_or_else(|reason| {
            tracing::warn!(%reason, "embedded memory categories do not parse; only tree categories");
            Self { rules: Vec::new() }
        })
    }

    /// Rules from a `memory-categories.json` text; the reason when it does
    /// not parse or names a bad category.
    pub fn from_json(text: &str) -> Result<Self, String> {
        let mut rules: Vec<CategoryRule> =
            serde_json::from_str(text).map_err(|error| error.to_string())?;
        for rule in &mut rules {
            let key = &rule.category;
            let valid = key.len() <= 32
                && key.starts_with(|c: char| c.is_ascii_lowercase())
                && key
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
            if !valid {
                return Err(format!(
                    "category {key:?} is not [a-z][a-z0-9-]*, 32 at most"
                ));
            }
            if STRUCTURAL.contains(&key.as_str()) {
                return Err(format!("category {key:?} is set by the process tree"));
            }
            for image in &mut rule.images {
                *image = image.to_lowercase();
            }
        }
        Ok(Self { rules })
    }

    /// The reading of `processes`, with `self_pid` the executor's own PID.
    pub fn classify(
        &self,
        processes: &[ProcessReading],
        self_pid: u32,
        residual: &HashSet<u32>,
    ) -> MemoryReading {
        let by_pid: HashMap<u32, &ProcessReading> = processes.iter().map(|p| (p.pid, p)).collect();
        let parent = |p: &ProcessReading| {
            by_pid
                .get(&p.ppid)
                .copied()
                .filter(|parent| parent.pid != p.pid && parent.start_time <= p.start_time)
        };
        let mut executor = vec![self_pid];
        // The supervisor is the same executable one level up.
        if let Some(me) = by_pid.get(&self_pid)
            && let Some(up) = parent(me)
            && up.name.eq_ignore_ascii_case(&me.name)
        {
            executor.push(up.pid);
        }
        let image_rule = |p: &ProcessReading, tree: bool| {
            let name = p.name.to_lowercase();
            self.rules
                .iter()
                .find(|rule| rule.tree == tree && rule.images.contains(&name))
                .map(|rule| rule.category.as_str())
        };

        let category_of = |p: &ProcessReading| -> &str {
            if executor.contains(&p.pid) {
                return EXECUTOR;
            }
            if residual.contains(&p.pid) {
                return RESIDUAL;
            }
            let mut nearest_tree = image_rule(p, true);
            let mut at = p;
            for _ in 0..MAX_DEPTH {
                let Some(up) = parent(at) else { break };
                if executor.contains(&up.pid) {
                    return RUNS;
                }
                if nearest_tree.is_none() {
                    nearest_tree = image_rule(up, true);
                }
                at = up;
            }
            if let Some(category) = nearest_tree.or_else(|| image_rule(p, false)) {
                return category;
            }
            if p.session_id == 0 { SYSTEM } else { APPS }
        };

        let mut categories: Vec<MemoryCategory> = Vec::new();
        // (category, lowercase name) → consumer.
        let mut consumers: HashMap<(String, String), MemoryConsumer> = HashMap::new();
        for p in processes {
            let category = category_of(p);
            match categories.iter_mut().find(|c| c.category == category) {
                Some(total) => {
                    total.bytes += p.private_working_set;
                    total.processes += 1;
                }
                None => categories.push(MemoryCategory {
                    category: category.to_owned(),
                    bytes: p.private_working_set,
                    processes: 1,
                }),
            }
            let name = match (p.pid, p.name.is_empty()) {
                (0, true) => "System Idle Process".to_owned(),
                _ => p.name.clone(),
            };
            let consumer = consumers
                .entry((category.to_owned(), name.to_lowercase()))
                .or_insert_with(|| MemoryConsumer {
                    name,
                    category: category.to_owned(),
                    bytes: 0,
                    processes: 0,
                });
            consumer.bytes += p.private_working_set;
            consumer.processes += 1;
        }
        categories.sort_by(|a, b| {
            b.bytes
                .cmp(&a.bytes)
                .then_with(|| a.category.cmp(&b.category))
        });
        let mut top: Vec<MemoryConsumer> = consumers.into_values().collect();
        top.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
        top.truncate(TOP);
        MemoryReading {
            categories,
            top,
            reclaim: Vec::new(),
        }
    }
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

    fn totals(reading: &MemoryReading) -> Vec<(&str, u64, u32)> {
        reading
            .categories
            .iter()
            .map(|c| (c.category.as_str(), c.bytes >> 20, c.processes))
            .collect()
    }

    const RULES: &str = r#"[
        {"category": "agents", "tree": true, "images": ["agent.exe"]},
        {"category": "browsers", "images": ["Browser.exe"]}
    ]"#;

    #[test]
    fn tree_and_image_rules_split_the_table() -> Result<(), String> {
        let rules = Classifier::from_json(RULES)?;
        let table = [
            p(4, 0, 0, 0, "System", 1),
            p(500, 4, 10, 0, "svchost.exe", 20),
            p(1000, 900, 20, 1, "explorer.exe", 100),
            // The supervisor, the executor and a run that is itself an agent.
            p(1100, 1000, 30, 1, "devrounds-executor.exe", 5),
            p(1101, 1100, 31, 1, "devrounds-executor.exe", 10),
            p(1102, 1101, 32, 1, "agent.exe", 300),
            p(1103, 1102, 33, 1, "node.exe", 40),
            // An agent session outside the executor and a browser it opened.
            p(2000, 1000, 40, 1, "agent.exe", 200),
            p(2001, 2000, 41, 1, "browser.exe", 50),
            p(2002, 1000, 42, 1, "browser.exe", 70),
            // A PID reused by a younger process is not the parent.
            p(3000, 2000, 5, 1, "browser.exe", 30),
        ];
        let reading = rules.classify(&table, 1101, &HashSet::new());
        assert_eq!(
            totals(&reading),
            [
                ("runs", 340, 2),
                ("agents", 250, 2),
                ("apps", 100, 1),
                ("browsers", 100, 2),
                ("system", 21, 2),
                ("executor", 15, 2),
            ]
        );
        assert_eq!(reading.top[0].name, "agent.exe");
        assert_eq!(reading.top[0].category, "runs");
        let browsers = reading.top.iter().find(|c| c.category == "browsers");
        assert_eq!(
            browsers.map(|c| (c.bytes >> 20, c.processes)),
            Some((100, 2))
        );
        Ok(())
    }

    #[test]
    fn a_parent_cycle_ends() -> Result<(), String> {
        let rules = Classifier::from_json(RULES)?;
        let table = [p(8, 12, 1, 1, "a.exe", 1), p(12, 8, 1, 1, "b.exe", 1)];
        assert_eq!(
            totals(&rules.classify(&table, 1, &HashSet::new())),
            [("apps", 2, 2)]
        );
        Ok(())
    }

    #[test]
    fn embedded_rules_parse_and_bad_keys_are_refused() {
        assert!(Classifier::from_json(DEFAULT_RULES).is_ok());
        for bad in [
            r#"[{"category": "runs", "images": []}]"#,
            r#"[{"category": "Agents", "images": []}]"#,
            r#"[{"category": "a", "images": [], "extra": 1}]"#,
        ] {
            assert!(Classifier::from_json(bad).is_err(), "{bad}");
        }
    }
}
