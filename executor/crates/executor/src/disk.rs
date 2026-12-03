//! The machine's disk for `MachineReport.disk` (feature `disk-scan`): the
//! named paths of the watch file (a VM disk image, a cache), the worktrees
//! of the git repositories the machine works in, and the free space of the
//! volumes holding them.
//!
//! What to watch is data, like the memory categories: `disk-watch.json` is
//! embedded and replaced by `<home>/disk-watch.json` when that file exists,
//! so no tool is named in code (manifesto §4, §5). Worktrees come from three
//! places: the `repos` of the file and the working directory of every run
//! this process was offered (each gives its repository's registered git
//! worktrees, read from `<git dir>/worktrees/*/gitdir`), and the `roots` of
//! the file (each immediate subdirectory, a git worktree or not, so a folder
//! git forgot still shows).
//!
//! A scan only reads: directory listings, metadata and git's `HEAD` files.
//! It never follows a link or junction and never deletes anything. It is
//! bounded by [`Budget`]: entries in all, entries per worktree, worktrees,
//! and time. What it did not finish reads `complete: false`.

use std::{
    collections::BTreeMap,
    fs,
    path::{Component, Path, PathBuf},
    time::{Instant, SystemTime},
};

use devrounds_core::clock::rfc3339_utc;
use devrounds_protocol::{DiskPath, DiskReading, DiskVolume, DiskWorktree};
use serde::Deserialize;

/// The file in the executor home that replaces the embedded watch file.
pub const WATCH_FILE: &str = "disk-watch.json";
const DEFAULT_WATCH: &str = include_str!("../disk-watch.json");

/// Directory entries read from a root or a repository's worktree list.
const MAX_LISTED: usize = 500;
/// Parent directories climbed from a run's cwd to find its `.git`.
const MAX_CLIMB: usize = 32;

/// One named path of the watch file. `%NAME%` expands from the environment;
/// a rule naming an unset variable, or a path that does not exist, is left
/// out of the reading.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PathRule {
    /// `[a-z][a-z0-9-]*`, at most 32 characters; several rules may share one.
    pub name: String,
    pub path: String,
}

/// `disk-watch.json`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Watch {
    #[serde(default)]
    pub paths: Vec<PathRule>,
    /// Git repositories (any of their worktrees) whose worktrees are listed.
    #[serde(default)]
    pub repos: Vec<String>,
    /// Directories whose immediate subdirectories are listed as worktrees.
    #[serde(default)]
    pub roots: Vec<String>,
}

impl Watch {
    /// The embedded watch file.
    pub fn embedded() -> Self {
        // The embedded file is checked by a test, so this never falls back.
        Self::from_json(DEFAULT_WATCH).unwrap_or_else(|reason| {
            tracing::warn!(%reason, "embedded disk watch does not parse; nothing named is watched");
            Self::default()
        })
    }

    /// A watch file's text; the reason when it does not parse or a name is
    /// not a key.
    pub fn from_json(text: &str) -> Result<Self, String> {
        let watch: Self = serde_json::from_str(text).map_err(|error| error.to_string())?;
        for rule in &watch.paths {
            let key = &rule.name;
            let valid = key.len() <= 32
                && key.starts_with(|c: char| c.is_ascii_lowercase())
                && key
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
            if !valid {
                return Err(format!("name {key:?} is not [a-z][a-z0-9-]*, 32 at most"));
            }
        }
        Ok(watch)
    }
}

/// How far one scan goes.
#[derive(Debug, Clone, Copy)]
pub struct Budget {
    /// Directory entries read in the whole scan.
    pub entries: u64,
    /// Directory entries read under one worktree or named path.
    pub per_tree: u64,
    /// Worktrees listed; the rest are left out.
    pub worktrees: usize,
    /// The scan stops measuring past this instant.
    pub deadline: Instant,
}

/// What the scan reads besides the file system.
pub struct Machine<'a> {
    /// `%NAME%` values.
    pub env: &'a dyn Fn(&str) -> Option<String>,
    /// Total and free bytes of the volume rooted at the given path.
    pub volume: &'a dyn Fn(&Path) -> Option<(u64, u64)>,
}

/// One scan. `cwds`: the working directories of the runs offered so far.
pub fn scan(watch: &Watch, cwds: &[PathBuf], machine: &Machine, budget: Budget) -> DiskReading {
    let started = Instant::now();
    let mut walk = Walk {
        left: budget.entries,
        deadline: budget.deadline,
        cut: false,
    };

    let mut paths = Vec::new();
    for rule in &watch.paths {
        let Some(path) = expand(&rule.path, machine.env) else {
            continue;
        };
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let (bytes, _, complete) = if meta.is_dir() {
            walk.measure(&path, budget.per_tree)
        } else {
            (meta.len(), 1, true)
        };
        paths.push(DiskPath {
            name: rule.name.clone(),
            path: path.display().to_string(),
            bytes,
            complete,
        });
    }

    // Keyed by the lowercase path, so `C:\x` and `c:\x` are one worktree.
    let mut found: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut add = |path: PathBuf| {
        found.entry(key(&path)).or_insert(path);
    };
    let repos = watch
        .repos
        .iter()
        .map(PathBuf::from)
        .chain(cwds.iter().cloned());
    for repo in repos {
        for worktree in repo_worktrees(&repo) {
            add(worktree);
        }
    }
    for root in &watch.roots {
        for dir in subdirectories(Path::new(root)) {
            add(dir);
        }
    }
    let listed = found.len() > budget.worktrees;
    let mut worktrees = Vec::new();
    for path in found.into_values().take(budget.worktrees) {
        let (bytes, entries, complete) = walk.measure(&path, budget.per_tree);
        worktrees.push(DiskWorktree {
            branch: branch(&path),
            path: path.display().to_string(),
            bytes,
            entries,
            complete,
        });
    }

    let mut volumes: Vec<DiskVolume> = Vec::new();
    let measured = paths
        .iter()
        .map(|p| p.path.as_str())
        .chain(worktrees.iter().map(|w| w.path.as_str()));
    for path in measured {
        let Some(root) = volume_root(Path::new(path)) else {
            continue;
        };
        let name = root.display().to_string();
        if volumes.iter().any(|v| v.root.eq_ignore_ascii_case(&name)) {
            continue;
        }
        if let Some((total_bytes, free_bytes)) = (machine.volume)(&root) {
            volumes.push(DiskVolume {
                root: name,
                total_bytes,
                free_bytes,
            });
        }
    }

    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    DiskReading {
        scanned_at: rfc3339_utc(now),
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        complete: !walk.cut && !listed,
        volumes,
        paths,
        worktrees,
    }
}

/// The scan's shared entry budget.
struct Walk {
    left: u64,
    deadline: Instant,
    /// A budget stopped some measurement.
    cut: bool,
}

impl Walk {
    /// Bytes of the files under `root` and the entries read, and whether
    /// every entry was read. Links and junctions count as entries, never as
    /// bytes, and are not followed.
    fn measure(&mut self, root: &Path, per_tree: u64) -> (u64, u64, bool) {
        let (mut bytes, mut entries) = (0_u64, 0_u64);
        let mut pending = vec![root.to_path_buf()];
        while let Some(dir) = pending.pop() {
            let Ok(listing) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in listing.flatten() {
                if self.left == 0 || entries >= per_tree || Instant::now() >= self.deadline {
                    self.cut = true;
                    return (bytes, entries, false);
                }
                self.left -= 1;
                entries += 1;
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                if kind.is_symlink() || is_reparse_point(&entry) {
                    continue;
                }
                if kind.is_dir() {
                    pending.push(entry.path());
                } else if let Ok(meta) = entry.metadata() {
                    bytes += meta.len();
                }
            }
        }
        (bytes, entries, true)
    }
}

/// A junction or any other reparse point (`FILE_ATTRIBUTE_REPARSE_POINT`),
/// which `is_symlink` may not report.
#[cfg(windows)]
fn is_reparse_point(entry: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    entry
        .metadata()
        .is_ok_and(|meta| meta.file_attributes() & 0x400 != 0)
}

#[cfg(not(windows))]
fn is_reparse_point(_entry: &fs::DirEntry) -> bool {
    false
}

/// `text` with each `%NAME%` replaced; `None` when a name is unset.
fn expand(text: &str, env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let end = after.find('%')?;
        out.push_str(&env(&after[..end]).filter(|value| !value.is_empty())?);
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Some(PathBuf::from(out))
}

fn key(path: &Path) -> String {
    path.display()
        .to_string()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// The repository's git directory shared by its worktrees, found from any
/// directory inside one of them.
fn common_dir(start: &Path) -> Option<PathBuf> {
    let mut at = Some(start);
    for _ in 0..MAX_CLIMB {
        let dir = at?;
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            return Some(dot_git);
        }
        if dot_git.is_file() {
            let git_dir = git_dir_of(dir)?;
            // A linked worktree's git dir is `<common>/worktrees/<name>`.
            let common = fs::read_to_string(git_dir.join("commondir"))
                .ok()
                .map(|text| git_dir.join(text.trim()))
                .unwrap_or_else(|| git_dir.join("..").join(".."));
            return fs::canonicalize(&common).ok().map(plain);
        }
        at = dir.parent();
    }
    None
}

/// The worktree at `dir`'s git directory: `.git` itself, or what its
/// `gitdir:` line points at.
fn git_dir_of(dir: &Path) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    let text = fs::read_to_string(&dot_git).ok()?;
    let target = text.lines().next()?.strip_prefix("gitdir:")?.trim();
    Some(dir.join(target))
}

/// Every worktree of the repository holding `start`: the main one and each
/// one registered under `<common>/worktrees`.
fn repo_worktrees(start: &Path) -> Vec<PathBuf> {
    let Some(common) = common_dir(start) else {
        return Vec::new();
    };
    let mut worktrees = Vec::new();
    if common.file_name().is_some_and(|name| name == ".git")
        && let Some(main) = common.parent()
    {
        worktrees.push(main.to_path_buf());
    }
    let Ok(listing) = fs::read_dir(common.join("worktrees")) else {
        return worktrees;
    };
    for entry in listing.flatten().take(MAX_LISTED) {
        let Ok(text) = fs::read_to_string(entry.path().join("gitdir")) else {
            continue;
        };
        // `gitdir` names the worktree's `.git` file.
        let dot_git = PathBuf::from(text.trim());
        if let Some(worktree) = dot_git.parent()
            && worktree.is_dir()
        {
            worktrees.push(plain(worktree.to_path_buf()));
        }
    }
    worktrees
}

/// The immediate subdirectories of `root`, links and junctions left out.
fn subdirectories(root: &Path) -> Vec<PathBuf> {
    let Ok(listing) = fs::read_dir(root) else {
        return Vec::new();
    };
    listing
        .flatten()
        .take(MAX_LISTED)
        .filter(|entry| {
            entry
                .file_type()
                .is_ok_and(|kind| kind.is_dir() && !kind.is_symlink())
                && !is_reparse_point(entry)
        })
        .map(|entry| entry.path())
        .collect()
}

/// The branch `HEAD` names, or the first 12 digits of a detached commit.
fn branch(worktree: &Path) -> Option<String> {
    let head = fs::read_to_string(git_dir_of(worktree)?.join("HEAD")).ok()?;
    let head = head.trim();
    match head.strip_prefix("ref:") {
        Some(name) => {
            let name = name.trim();
            Some(name.strip_prefix("refs/heads/").unwrap_or(name).to_owned())
        }
        None => Some(head.chars().take(12).collect()),
    }
}

/// `path` without the `\\?\` prefix `canonicalize` adds on Windows.
fn plain(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        _ => path,
    }
}

/// `C:\` for `C:\x\y`; `None` for a relative path.
fn volume_root(path: &Path) -> Option<PathBuf> {
    let mut components = path.components();
    match (components.next()?, components.next()?) {
        (Component::Prefix(prefix), Component::RootDir) => {
            let mut root = PathBuf::from(prefix.as_os_str());
            root.push(Component::RootDir.as_os_str());
            Some(root)
        }
        (Component::RootDir, _) => Some(PathBuf::from("/")),
        _ => None,
    }
}

#[cfg(all(test, windows))]
mod tests {
    use std::time::Duration;

    use super::*;

    fn budget() -> Budget {
        Budget {
            entries: 10_000,
            per_tree: 1_000,
            worktrees: 50,
            deadline: Instant::now() + Duration::from_secs(30),
        }
    }

    fn write(path: &Path, bytes: usize) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, vec![b'x'; bytes])
    }

    /// A main worktree, one linked worktree and a stray folder under a root.
    fn layout(base: &Path) -> std::io::Result<()> {
        let main = base.join("repo");
        write(&main.join("src/a.txt"), 100)?;
        write(&main.join(".git/HEAD"), 0)?;
        fs::write(main.join(".git/HEAD"), "ref: refs/heads/main\n")?;
        let lane = base.join("lanes/feature");
        write(&lane.join("b.txt"), 50)?;
        let admin = main.join(".git/worktrees/feature");
        fs::create_dir_all(&admin)?;
        fs::write(
            admin.join("gitdir"),
            format!("{}\n", lane.join(".git").display()),
        )?;
        fs::write(admin.join("commondir"), "../..\n")?;
        fs::write(admin.join("HEAD"), "0123456789abcdef0123\n")?;
        fs::write(lane.join(".git"), format!("gitdir: {}\n", admin.display()))?;
        write(&base.join("lanes/stray/c.txt"), 7)?;
        Ok(())
    }

    fn no_env(_: &str) -> Option<String> {
        None
    }

    fn fixed_volume(_: &Path) -> Option<(u64, u64)> {
        Some((1000, 400))
    }

    #[test]
    fn worktrees_come_from_repos_cwds_and_roots() -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let base = fs::canonicalize(temp.path()).map(plain)?;
        layout(&base)?;
        let watch = Watch {
            paths: Vec::new(),
            repos: Vec::new(),
            roots: vec![base.join("lanes").display().to_string()],
        };
        let machine = Machine {
            env: &no_env,
            volume: &fixed_volume,
        };
        // A run's cwd inside the linked worktree finds the whole repository.
        let cwds = [base.join("lanes/feature")];
        let reading = scan(&watch, &cwds, &machine, budget());
        let found: Vec<(String, Option<&str>, u64)> = reading
            .worktrees
            .iter()
            .map(|w| {
                let name = Path::new(&w.path)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                (name, w.branch.as_deref(), w.bytes)
            })
            .collect();
        // The git files count too, so the checked files set a floor.
        let has = |name: &str, branch: Option<&str>, floor: u64| {
            found
                .iter()
                .any(|(n, b, bytes)| n == name && *b == branch && *bytes >= floor)
        };
        assert!(has("repo", Some("main"), 100), "{found:?}");
        assert!(has("feature", Some("0123456789ab"), 50), "{found:?}");
        assert!(found.contains(&("stray".to_owned(), None, 7)), "{found:?}");
        assert_eq!(found.len(), 3, "{found:?}");
        assert!(reading.complete);
        assert_eq!(reading.volumes.len(), 1);
        assert_eq!(reading.volumes[0].free_bytes, 400);
        Ok(())
    }

    #[test]
    fn budgets_cut_the_scan() -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let base = fs::canonicalize(temp.path()).map(plain)?;
        for i in 0..20 {
            write(&base.join(format!("root/big/f{i}.txt")), 10)?;
        }
        write(&base.join("root/small/a.txt"), 3)?;
        let watch = Watch {
            roots: vec![base.join("root").display().to_string()],
            ..Watch::default()
        };
        let machine = Machine {
            env: &no_env,
            volume: &fixed_volume,
        };
        let per_tree = Budget {
            per_tree: 5,
            ..budget()
        };
        let reading = scan(&watch, &[], &machine, per_tree);
        assert!(!reading.complete);
        let big = reading.worktrees.iter().find(|w| w.path.ends_with("big"));
        assert_eq!(big.map(|w| (w.entries, w.complete)), Some((5, false)));
        let small = reading.worktrees.iter().find(|w| w.path.ends_with("small"));
        assert_eq!(small.map(|w| (w.bytes, w.complete)), Some((3, true)));

        let late = Budget {
            deadline: Instant::now(),
            ..budget()
        };
        let reading = scan(&watch, &[], &machine, late);
        assert!(
            reading
                .worktrees
                .iter()
                .all(|w| !w.complete && w.bytes == 0)
        );

        let few = Budget {
            worktrees: 1,
            ..budget()
        };
        let reading = scan(&watch, &[], &machine, few);
        assert_eq!(reading.worktrees.len(), 1);
        assert!(!reading.complete);
        Ok(())
    }

    #[test]
    fn named_paths_expand_and_skip_what_is_missing() -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let base = fs::canonicalize(temp.path()).map(plain)?;
        write(&base.join("vm/disk.img"), 64)?;
        write(&base.join("cache/x/y.bin"), 16)?;
        let text = r#"{"paths": [
                {"name": "vm", "path": "%BASE%/vm/disk.img"},
                {"name": "vm", "path": "%BASE%/vm/other.img"},
                {"name": "cache", "path": "%BASE%/cache"},
                {"name": "unset", "path": "%NOPE%/x"}
            ]}"#;
        let watch = Watch::from_json(text)?;
        let base_text = base.display().to_string();
        let env = move |name: &str| (name == "BASE").then(|| base_text.clone());
        let volume = |_: &Path| None;
        let machine = Machine {
            env: &env,
            volume: &volume,
        };
        let reading = scan(&watch, &[], &machine, budget());
        let paths: Vec<(&str, u64)> = reading
            .paths
            .iter()
            .map(|p| (p.name.as_str(), p.bytes))
            .collect();
        assert_eq!(paths, [("vm", 64), ("cache", 16)]);
        assert!(reading.volumes.is_empty());
        Ok(())
    }

    /// A directory link inside a worktree is an entry, never followed. Making
    /// one needs the symbolic-link privilege (developer mode); without it the
    /// test has nothing to check.
    #[test]
    fn links_are_not_followed() -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let base = fs::canonicalize(temp.path()).map(plain)?;
        write(&base.join("elsewhere/big.bin"), 1000)?;
        write(&base.join("root/wt/a.txt"), 5)?;
        let link = base.join("root/wt/linked");
        if std::os::windows::fs::symlink_dir(base.join("elsewhere"), &link).is_err() {
            return Ok(());
        }
        let watch = Watch {
            roots: vec![base.join("root").display().to_string()],
            ..Watch::default()
        };
        let machine = Machine {
            env: &no_env,
            volume: &fixed_volume,
        };
        let reading = scan(&watch, &[], &machine, budget());
        let wt = reading.worktrees.iter().find(|w| w.path.ends_with("wt"));
        assert_eq!(wt.map(|w| (w.bytes, w.entries)), Some((5, 2)));
        assert!(fs::metadata(base.join("elsewhere/big.bin")).is_ok());
        Ok(())
    }

    #[test]
    fn embedded_watch_parses_and_bad_names_are_refused() {
        assert!(Watch::from_json(DEFAULT_WATCH).is_ok());
        for bad in [
            r#"{"paths": [{"name": "Docker", "path": "x"}]}"#,
            r#"{"paths": [{"name": "a", "path": "x", "extra": 1}]}"#,
            r#"{"other": []}"#,
        ] {
            assert!(Watch::from_json(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn expand_and_volume_root() {
        let env = |name: &str| (name == "A").then(|| "C:\\a".to_owned());
        assert_eq!(expand("%A%\\b", &env), Some(PathBuf::from("C:\\a\\b")));
        assert_eq!(expand("%B%\\b", &env), None);
        assert_eq!(expand("plain", &env), Some(PathBuf::from("plain")));
        assert_eq!(volume_root(Path::new("relative/x")), None);
    }
}
