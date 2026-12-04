//! Whether the scheduled task's copy of the executor is the binary running
//! now (feature `installed-binary`, F-0069). `upgrade` hands over to a stamped
//! copy and then replaces `<home>/bin/devrounds-executor.exe`; when that
//! replacement does not land, the executor keeps running the new build while
//! the next logon starts the old one. The reading shows it on the machine's
//! report until the copy is replaced.

use std::{
    fs::File,
    hash::{DefaultHasher, Hasher},
    io::{self, Read},
    path::{Path, PathBuf},
    time::SystemTime,
};

use devrounds_protocol::BinaryReading;

/// Compares the running image with the task's copy. Each file is hashed once
/// per change of its size or last write time, so a reading every report costs
/// two metadata calls.
#[derive(Debug)]
pub struct InstalledBinary {
    running: Hashed,
    installed: Hashed,
}

#[derive(Debug)]
struct Hashed {
    path: PathBuf,
    // (size, last write) the hash was taken at, and the hash.
    seen: Option<((u64, SystemTime), u64)>,
}

impl Hashed {
    fn new(path: PathBuf) -> Self {
        Self { path, seen: None }
    }

    /// `None` when the file is not there or cannot be read.
    fn hash(&mut self) -> Option<u64> {
        let meta = std::fs::metadata(&self.path).ok()?;
        let key = (meta.len(), meta.modified().ok()?);
        if let Some((seen, hash)) = self.seen
            && seen == key
        {
            return Some(hash);
        }
        let hash = hash_file(&self.path).ok()?;
        self.seen = Some((key, hash));
        Some(hash)
    }
}

impl InstalledBinary {
    pub fn new(running: PathBuf, installed: PathBuf) -> Self {
        Self {
            running: Hashed::new(running),
            installed: Hashed::new(installed),
        }
    }

    /// Blocking: hashes a file whose size or write time changed.
    pub fn read(&mut self) -> BinaryReading {
        let installed = self.installed.hash();
        let same = self.running.path == self.installed.path
            || installed.is_some_and(|installed| self.running.hash() == Some(installed));
        BinaryReading {
            running: self.running.path.display().to_string(),
            installed: installed.map(|_| self.installed.path.display().to_string()),
            same,
        }
    }
}

/// Makes `installed` (the task's copy) a copy of `new` and checks it reads
/// the same. A copy that fails is tried again every 500 ms, `attempts` times
/// in all, while the old image is still being released (or an antivirus scan
/// holds it); one still held is then renamed aside as
/// `devrounds-executor-replaced-<stamp>.exe`, which Windows allows for a
/// mapped image, and the copy goes into its place. The aside file is removed
/// by the next upgrade's sweep of stamped copies. `Err` says why it did not
/// land: the task's next start would run the old build (F-0069).
pub fn replace_installed(
    new: &Path,
    installed: &Path,
    stamp: u128,
    attempts: u32,
) -> Result<(), String> {
    let mut failed = None;
    for attempt in 0..attempts.max(1) {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        match std::fs::copy(new, installed) {
            Ok(_) => return check_same(new, installed),
            Err(error) => failed = Some(error),
        }
    }
    let failed = failed.map_or_else(String::new, |error| error.to_string());
    let aside = installed.with_file_name(format!("devrounds-executor-replaced-{stamp}.exe"));
    std::fs::rename(installed, &aside).map_err(|error| {
        format!(
            "{} not replaced ({failed}) nor moved aside ({error})",
            installed.display()
        )
    })?;
    std::fs::copy(new, installed).map_err(|error| {
        format!(
            "{} moved aside to {} but the new binary was not copied in ({error})",
            installed.display(),
            aside.display()
        )
    })?;
    check_same(new, installed)
}

fn check_same(new: &Path, installed: &Path) -> Result<(), String> {
    let reading = InstalledBinary::new(new.to_path_buf(), installed.to_path_buf()).read();
    if reading.same {
        Ok(())
    } else {
        Err(format!(
            "{} does not read the same as {} after the copy",
            installed.display(),
            new.display()
        ))
    }
}

/// Not a digest anyone checks against: it only tells two local files apart.
fn hash_file(path: &Path) -> io::Result<u64> {
    let mut file = File::open(path)?;
    let mut hasher = DefaultHasher::new();
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(hasher.finish());
        }
        hasher.write(&buffer[..read]);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};

    use super::{InstalledBinary, replace_installed};

    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_SHARE_DELETE: u32 = 0x4;

    #[test]
    /// A copy that was not replaced reads as different until it is.
    fn a_stale_copy_reads_as_different_until_replaced() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let running = dir.path().join("devrounds-executor-2.exe");
        let installed = dir.path().join("devrounds-executor.exe");
        std::fs::write(&running, b"the new build")?;
        std::fs::write(&installed, b"old build")?;
        let mut binary = InstalledBinary::new(running.clone(), installed.clone());
        assert!(!binary.read().same);
        std::fs::copy(&running, &installed)?;
        let reading = binary.read();
        assert!(reading.same, "{reading:?}");
        std::fs::remove_file(&installed)?;
        let reading = binary.read();
        assert!(!reading.same && reading.installed.is_none(), "{reading:?}");
        Ok(())
    }

    #[test]
    /// A copy held like a running image (no write sharing) is moved aside and
    /// replaced; one that cannot even be renamed fails the upgrade.
    fn a_held_copy_is_moved_aside_or_fails() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let new = dir.path().join("devrounds-executor-2.exe");
        let installed = dir.path().join("devrounds-executor.exe");
        std::fs::write(&new, b"the new build")?;
        std::fs::write(&installed, b"old build")?;

        let image = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .open(&installed)?;
        assert_eq!(replace_installed(&new, &installed, 7, 1), Ok(()));
        assert_eq!(std::fs::read(&installed)?, b"the new build");
        assert!(
            dir.path()
                .join("devrounds-executor-replaced-7.exe")
                .exists()
        );
        drop(image);

        std::fs::write(&installed, b"old build")?;
        let locked = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&installed)?;
        let error =
            replace_installed(&new, &installed, 8, 2).expect_err("held without delete sharing");
        assert!(error.contains("nor moved aside"), "{error}");
        drop(locked);
        assert_eq!(std::fs::read(&installed)?, b"old build");
        Ok(())
    }
}
