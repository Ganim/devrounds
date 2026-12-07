//! Features `run-files` and `run-result`: the files a run starts with under
//! `in/` of its directory, and the result it leaves in `out/result.json`.
//! The control plane checks the same limits when it takes a job, so these
//! refuse what an older or hand-written offer could still carry.

use std::{
    collections::BTreeSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use base64::Engine as _;
use devrounds_core::{DrError, RunFile};
use serde_json::{Value, json};

/// Bytes of all of a run's files, after decoding.
pub const MAX_FILES_BYTES: usize = 1 << 20;
/// Bytes of `out/result.json`.
pub const MAX_RESULT_BYTES: u64 = 64 * 1024;

const IN_DIR: &str = "in";
const OUT_DIR: &str = "out";
const RESULT_FILE: &str = "result.json";

/// Writes `files` under `<run_dir>/in/`. The reason, naming the path, when
/// the files are refused (nothing is written then) or one cannot be written.
pub fn write_files(run_dir: &Path, files: &[RunFile]) -> Result<(), String> {
    if files.is_empty() {
        return Ok(());
    }
    let mut seen = BTreeSet::new();
    let mut total = 0usize;
    let mut decoded = Vec::with_capacity(files.len());
    for file in files {
        let relative = relative_path(&file.path)?;
        if !seen.insert(file.path.to_ascii_lowercase()) {
            return Err(format!("{}: listed twice", file.path));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&file.content_b64)
            .map_err(|_| format!("{}: content is not base64", file.path))?;
        total += bytes.len();
        if total > MAX_FILES_BYTES {
            return Err(format!("files are over {MAX_FILES_BYTES} bytes in all"));
        }
        decoded.push((relative, bytes));
    }
    let root = run_dir.join(IN_DIR);
    for (relative, bytes) in decoded {
        let target = root.join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("{}: {error}", parent.display()))?;
        }
        fs::write(&target, bytes).map_err(|error| format!("{}: {error}", target.display()))?;
    }
    Ok(())
}

/// A `/`-separated path below `in/`: plain names only, so nothing leaves the
/// directory (no `..`, drive, stream or reserved name, and no `\`).
fn relative_path(path: &str) -> Result<PathBuf, String> {
    let refuse = |why: &str| format!("{path}: {why}");
    if path.is_empty() {
        return Err(refuse("empty path"));
    }
    let mut relative = PathBuf::new();
    for name in path.split('/') {
        let trimmed = name.trim_end_matches([' ', '.']);
        if name.is_empty() || trimmed.is_empty() || trimmed != name {
            return Err(refuse("not a plain relative path"));
        }
        if name.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
            || name.chars().any(char::is_control)
        {
            return Err(refuse("name has a character a file name cannot hold"));
        }
        let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
        let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || (stem.len() == 4
                && (stem.starts_with("COM") || stem.starts_with("LPT"))
                && stem.ends_with(|c: char| c.is_ascii_digit()));
        if reserved {
            return Err(refuse("reserved device name"));
        }
        relative.push(name);
    }
    Ok(relative)
}

/// Creates `<run_dir>/out/`, where the run leaves its result.
pub fn prepare_out(run_dir: &Path) -> Result<(), String> {
    let out = run_dir.join(OUT_DIR);
    fs::create_dir_all(&out).map_err(|error| format!("{}: {error}", out.display()))
}

/// Reads `<run_dir>/out/result.json` as JSON, at most [`MAX_RESULT_BYTES`].
pub fn read_result(run: &str, run_dir: &Path) -> Result<Value, DrError> {
    let invalid = |reason: String| DrError::new("DR562", json!({ "run": run, "reason": reason }));
    let file = run_dir.join(OUT_DIR).join(RESULT_FILE);
    let opened = fs::File::open(&file).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => invalid(format!("{OUT_DIR}/{RESULT_FILE} is missing")),
        _ => invalid(format!("{OUT_DIR}/{RESULT_FILE} cannot be read: {error}")),
    })?;
    // One byte past the limit tells a file over it from one exactly at it,
    // without reading the whole of a file a run filled.
    let mut bytes = Vec::new();
    opened
        .take(MAX_RESULT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| invalid(format!("{OUT_DIR}/{RESULT_FILE} cannot be read: {error}")))?;
    if bytes.len() as u64 > MAX_RESULT_BYTES {
        return Err(invalid(format!(
            "{OUT_DIR}/{RESULT_FILE} is over {MAX_RESULT_BYTES} bytes"
        )));
    }
    serde_json::from_slice(&bytes).map_err(|error| {
        invalid(format!(
            "{OUT_DIR}/{RESULT_FILE} is not valid JSON: {error}"
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, content: &[u8]) -> RunFile {
        RunFile {
            path: path.to_owned(),
            content_b64: base64::engine::general_purpose::STANDARD.encode(content),
        }
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dr-run-io-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("dir");
        dir
    }

    #[test]
    /// Files land under `in/`, nested paths included.
    fn writes_files_under_in() {
        let dir = temp("write");
        write_files(&dir, &[file("a.txt", b"one"), file("deep/b.json", b"{}")]).expect("written");
        assert_eq!(fs::read(dir.join("in/a.txt")).expect("a"), b"one");
        assert_eq!(fs::read(dir.join("in/deep/b.json")).expect("b"), b"{}");
        fs::remove_dir_all(dir).expect("clean");
    }

    #[test]
    /// A path that could leave `in/`, or that a file system reads another
    /// way, is refused before anything is written.
    fn refuses_paths_outside_in() {
        let dir = temp("paths");
        for path in [
            "../x", "a/../x", "/abs", "C:/x", "a\\b", "", "a//b", "a/", ".", "x.", "con", "a:s",
            "NUL.txt", "com1",
        ] {
            let error =
                write_files(&dir, &[file("ok.txt", b"1"), file(path, b"x")]).expect_err(path);
            assert!(error.contains(path) || path.is_empty(), "{path}: {error}");
            assert!(!dir.join("in").exists(), "{path}: nothing is written");
        }
        fs::remove_dir_all(dir).expect("clean");
    }

    #[test]
    /// The limit counts decoded bytes over all files; a path listed twice
    /// (also by case, as Windows reads it) and bad base64 are refused.
    fn refuses_oversize_duplicates_and_bad_content() {
        let dir = temp("limits");
        let big = vec![b'x'; MAX_FILES_BYTES];
        write_files(&dir, &[file("a", &big)]).expect("exactly the limit");
        let over = write_files(&dir, &[file("a", &big), file("b", b"1")]).expect_err("over");
        assert!(over.contains("over"), "{over}");
        let twice = write_files(&dir, &[file("a", b"1"), file("A", b"2")]).expect_err("twice");
        assert!(twice.contains("twice"), "{twice}");
        let bad = RunFile {
            path: "a".to_owned(),
            content_b64: "***".to_owned(),
        };
        assert!(
            write_files(&dir, &[bad])
                .expect_err("b64")
                .contains("base64")
        );
        fs::remove_dir_all(dir).expect("clean");
    }

    #[test]
    /// A result is JSON up to the limit; missing, oversize and invalid files
    /// are DR562 with the reason.
    fn reads_the_result_or_says_why_not() {
        let dir = temp("result");
        let reason = |error: DrError| error.data["reason"].as_str().unwrap_or_default().to_owned();
        assert!(reason(read_result("r", &dir).expect_err("missing")).contains("missing"));
        prepare_out(&dir).expect("out");
        let path = dir.join("out/result.json");
        fs::write(&path, b"{\"ok\":true}").expect("write");
        assert_eq!(read_result("r", &dir).expect("read"), json!({"ok": true}));
        fs::write(&path, b"{not json").expect("write");
        let error = read_result("r", &dir).expect_err("invalid");
        assert_eq!(error.code, "DR562");
        assert!(reason(error).contains("not valid JSON"));
        let mut exact = b"\"".to_vec();
        exact.resize(MAX_RESULT_BYTES as usize - 1, b'x');
        exact.push(b'"');
        fs::write(&path, &exact).expect("write");
        assert!(read_result("r", &dir).is_ok(), "exactly the limit");
        exact.push(b' ');
        fs::write(&path, &exact).expect("write");
        assert!(reason(read_result("r", &dir).expect_err("over")).contains("over"));
        fs::remove_dir_all(dir).expect("clean");
    }
}
