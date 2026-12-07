//! Private directories and files: owned by the current user, reachable by
//! nobody else. The machine token and the executor home depend on it.

use std::{
    fs, io,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::Path,
};

/// Why a directory or file is not private to the current user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Problem {
    /// A file or device is where a directory was expected.
    NotADirectory,
    /// A directory or device is where a file was expected.
    NotAFile,
    /// A symlink, which could point anywhere.
    Link,
    /// Owned by this other user id.
    Owner(u32),
    /// Group or other have these permission bits.
    Mode(u32),
    /// The file has this many names; another one may sit in a directory
    /// other users can reach.
    HardLinks(u64),
}

/// What [`ensure_private_dir`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// It was missing and was created private.
    Created,
    /// It existed and was private already.
    Present,
    /// It existed, owned by this user, group or other had access, and it is
    /// now mode 0700.
    Tightened,
}

/// Checks that `path` is a real directory private to the current user. A
/// missing directory is an error of kind `NotFound`.
pub fn check_private_dir(path: &Path) -> io::Result<Result<(), Problem>> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() {
        return Ok(Err(Problem::Link));
    }
    if !meta.is_dir() {
        return Ok(Err(Problem::NotADirectory));
    }
    Ok(judge(&meta))
}

/// Creates `path` as mode 0700 when missing, or tightens an existing
/// directory this user owns; any other problem is returned as it is.
pub fn ensure_private_dir(path: &Path) -> io::Result<Result<Outcome, Problem>> {
    match check_private_dir(path) {
        Ok(Ok(())) => Ok(Ok(Outcome::Present)),
        Ok(Err(Problem::Mode(_))) => {
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            Ok(check_private_dir(path)?.map(|()| Outcome::Tightened))
        }
        Ok(Err(problem)) => Ok(Err(problem)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::DirBuilder::new().mode(0o700).create(path)?;
            Ok(check_private_dir(path)?.map(|()| Outcome::Created))
        }
        Err(error) => Err(error),
    }
}

/// Checks that `path` is a regular file private to the current user with
/// one name.
pub fn check_private_file(path: &Path) -> io::Result<Result<(), Problem>> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() {
        return Ok(Err(Problem::Link));
    }
    if !meta.is_file() {
        return Ok(Err(Problem::NotAFile));
    }
    if meta.nlink() > 1 {
        return Ok(Err(Problem::HardLinks(meta.nlink())));
    }
    Ok(judge(&meta))
}

/// The owner and the group and other bits of `meta`.
fn judge(meta: &fs::Metadata) -> Result<(), Problem> {
    let me = rustix::process::geteuid().as_raw();
    if meta.uid() != me {
        return Err(Problem::Owner(meta.uid()));
    }
    let open = meta.mode() & 0o077;
    if open != 0 {
        return Err(Problem::Mode(open));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_directory_is_created_private_and_a_loose_one_tightened() {
        let root = tempfile::tempdir().expect("temp dir");
        let home = root.path().join("home");
        assert_eq!(ensure_private_dir(&home).expect("io"), Ok(Outcome::Created));
        assert_eq!(ensure_private_dir(&home).expect("io"), Ok(Outcome::Present));
        fs::set_permissions(&home, fs::Permissions::from_mode(0o755)).expect("chmod");
        assert_eq!(
            check_private_dir(&home).expect("io"),
            Err(Problem::Mode(0o055))
        );
        assert_eq!(
            ensure_private_dir(&home).expect("io"),
            Ok(Outcome::Tightened)
        );
    }

    #[test]
    fn a_readable_or_linked_token_file_is_refused() {
        let root = tempfile::tempdir().expect("temp dir");
        let file = root.path().join("token");
        fs::write(&file, "secret").expect("write");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).expect("chmod");
        assert_eq!(check_private_file(&file).expect("io"), Ok(()));
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).expect("chmod");
        assert_eq!(
            check_private_file(&file).expect("io"),
            Err(Problem::Mode(0o044))
        );
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).expect("chmod");
        fs::hard_link(&file, root.path().join("second")).expect("link");
        assert_eq!(
            check_private_file(&file).expect("io"),
            Err(Problem::HardLinks(2))
        );
    }
}
