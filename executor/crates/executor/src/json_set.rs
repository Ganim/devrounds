//! Feature `json-set`: values merged into JSON files of the machine before a
//! run starts ([`JobSpec::json_set`](devrounds_core::JobSpec)). The file is
//! shared with the program that owns it, which may be running in other runs
//! and rewriting it meanwhile, so a value is merged into what the file holds
//! now, written whole to a temporary file and renamed over it (a reader never
//! sees half a file), then read back: a writer that replaced the file between
//! our read and our rename dropped the value, which is merged again.

use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::Duration,
};

use devrounds_core::JsonSet;
use serde_json::{Map, Value};

/// Runs of this executor starting at once merge one after the other, so they
/// never drop each other's value.
static WRITING: Mutex<()> = Mutex::new(());

/// Writes of one value before another writer is taken to keep replacing it.
const WRITES: usize = 5;
/// A rename over a file another process has open fails on Windows until it
/// closes it; readers hold it for milliseconds.
const RENAME_TRIES: usize = 20;
const RENAME_PAUSE: Duration = Duration::from_millis(25);

/// Merges every value of `sets` into its file, with `env` the run's
/// environment. The reason, naming the file, when one could not be merged; the
/// file is then left as it was.
pub fn apply(sets: &[JsonSet], env: &BTreeMap<String, String>) -> Result<(), String> {
    if sets.is_empty() {
        return Ok(());
    }
    let _writing = WRITING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    sets.iter().try_for_each(|set| merge(set, env))
}

fn merge(set: &JsonSet, env: &BTreeMap<String, String>) -> Result<(), String> {
    let file = target(set, env)?;
    let fail = |reason: String| format!("{}: {reason}", file.display());
    if set.path.is_empty() {
        return Err(fail("no key to set".to_owned()));
    }
    for write in 0..=WRITES {
        let mut root = read(&file).map_err(fail)?;
        if lookup(&root, &set.path) == Some(&set.value) {
            return Ok(());
        }
        if write == WRITES {
            break;
        }
        place(&mut root, &set.path, set.value.clone()).map_err(fail)?;
        replace(&file, &root).map_err(|error| fail(error.to_string()))?;
    }
    Err(fail(format!(
        "another writer replaced it {WRITES} times before the value held"
    )))
}

/// `<dir>/<file>`, the directory from the first of `dir_env` that `env` sets
/// to a non-blank value (names compared ignoring case, as Windows does).
fn target(set: &JsonSet, env: &BTreeMap<String, String>) -> Result<PathBuf, String> {
    let plain = !set.file.is_empty()
        && !set.file.contains(['/', '\\', ':'])
        && set.file != "."
        && set.file != "..";
    if !plain {
        return Err(format!("{:?} is not a plain file name", set.file));
    }
    set.dir_env
        .iter()
        .find_map(|name| {
            env.iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.trim())
                .filter(|value| !value.is_empty())
        })
        .map(|dir| Path::new(dir).join(&set.file))
        .ok_or_else(|| {
            format!(
                "the run's environment sets none of {} for {}",
                set.dir_env.join(", "),
                set.file
            )
        })
}

/// The file's object; an empty one for a file that does not exist yet.
fn read(file: &Path) -> Result<Value, String> {
    let text = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(Value::Object(Map::new()));
        }
        Err(error) => return Err(error.to_string()),
    };
    let root: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|error| format!("not JSON ({error}), left as it is"))?;
    if root.is_object() {
        Ok(root)
    } else {
        Err("not a JSON object, left as it is".to_owned())
    }
}

fn lookup<'a>(root: &'a Value, path: &[String]) -> Option<&'a Value> {
    path.iter().try_fold(root, |value, key| value.get(key))
}

/// Sets `value` at `path`, creating missing objects on the way; refuses to
/// replace a value on the way that is not an object.
fn place(root: &mut Value, path: &[String], value: Value) -> Result<(), String> {
    let Some((last, parents)) = path.split_last() else {
        return Err("no key to set".to_owned());
    };
    let mut at = root;
    for key in parents {
        let Value::Object(map) = at else {
            return Err(format!("the value above {key:?} is not an object"));
        };
        at = map
            .entry(key.clone())
            .or_insert_with(|| Value::Object(Map::new()));
    }
    let Value::Object(map) = at else {
        return Err(format!("the value above {last:?} is not an object"));
    };
    map.insert(last.clone(), value);
    Ok(())
}

/// Writes `root` to a temporary file next to `file` and renames it over
/// `file`, so a reader sees the old file or the new one.
fn replace(file: &Path, root: &Value) -> io::Result<()> {
    let name = file
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temporary = file.with_file_name(format!("{name}.devrounds-{}.tmp", std::process::id()));
    let text = serde_json::to_string_pretty(root).map_err(io::Error::other)?;
    fs::write(&temporary, text)?;
    let mut tries = 0;
    loop {
        match fs::rename(&temporary, file) {
            Ok(()) => return Ok(()),
            Err(error)
                if error.kind() == io::ErrorKind::PermissionDenied && tries + 1 < RENAME_TRIES =>
            {
                tries += 1;
                thread::sleep(RENAME_PAUSE);
            }
            Err(error) => {
                let _ = fs::remove_file(&temporary);
                return Err(error);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("devrounds-json-set-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("test io");
        dir
    }

    fn set(path: &[&str], value: Value) -> JsonSet {
        JsonSet {
            dir_env: vec!["FIRST_DIR".to_owned(), "SECOND_DIR".to_owned()],
            file: "config.json".to_owned(),
            path: path.iter().map(|key| (*key).to_owned()).collect(),
            value,
        }
    }

    #[test]
    fn merges_into_the_first_set_directory_keeping_every_other_key() {
        let dir = dir("merge");
        let file = dir.join("config.json");
        fs::write(
            &file,
            r#"{"z":1,"projects":{"C:/a":{"keep":true}},"a":[1]}"#,
        )
        .expect("test io");
        // A blank first variable falls through to the next one, matched ignoring case.
        let env = BTreeMap::from([
            ("FIRST_DIR".to_owned(), " ".to_owned()),
            ("second_dir".to_owned(), dir.display().to_string()),
        ]);
        let sets = [
            set(&["projects", "C:/a", "trusted"], json!(true)),
            set(&["projects", "C:/b", "trusted"], json!(true)),
        ];
        apply(&sets, &env).expect("test io");
        let text = fs::read_to_string(&file).expect("test io");
        let root: Value = serde_json::from_str(&text).expect("test io");
        assert_eq!(
            root,
            json!({"z":1,"projects":{"C:/a":{"keep":true,"trusted":true},"C:/b":{"trusted":true}},"a":[1]})
        );
        // Key order stays the file's.
        assert!(text.find("\"z\"").expect("test io") < text.find("\"a\"").expect("test io"));
        let modified = fs::metadata(&file)
            .expect("test io")
            .modified()
            .expect("test io");
        apply(&sets, &env).expect("test io");
        assert_eq!(
            fs::metadata(&file)
                .expect("test io")
                .modified()
                .expect("test io"),
            modified,
            "an equal value is not rewritten"
        );
        assert_eq!(
            fs::read_dir(&dir).expect("test io").count(),
            1,
            "no temporary file is left"
        );
        fs::remove_dir_all(dir).expect("test io");
    }

    #[test]
    fn refuses_what_it_cannot_merge_and_leaves_the_file() {
        let dir = dir("refuse");
        let file = dir.join("config.json");
        let env = BTreeMap::from([("FIRST_DIR".to_owned(), dir.display().to_string())]);
        // A missing file starts empty.
        apply(&[set(&["k"], json!(1))], &env).expect("test io");
        assert_eq!(
            fs::read_to_string(&file).expect("test io"),
            "{\n  \"k\": 1\n}"
        );
        assert!(
            apply(&[set(&["k", "deeper"], json!(1))], &env)
                .expect_err("refused")
                .contains("not an object")
        );
        fs::write(&file, "{ half").expect("test io");
        assert!(
            apply(&[set(&["k"], json!(2))], &env)
                .expect_err("refused")
                .contains("not JSON")
        );
        assert_eq!(fs::read_to_string(&file).expect("test io"), "{ half");
        assert!(
            apply(&[set(&["k"], json!(2))], &BTreeMap::new())
                .expect_err("refused")
                .contains("sets none of")
        );
        let mut escape = set(&["k"], json!(2));
        escape.file = "..\\config.json".to_owned();
        assert!(
            apply(&[escape], &env)
                .expect_err("refused")
                .contains("plain file name")
        );
        fs::remove_dir_all(dir).expect("test io");
    }
}
