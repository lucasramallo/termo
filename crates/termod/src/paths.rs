//! Where the engine keeps its files and how clients reach it.

use std::ffi::OsString;
use std::io;
use std::path::PathBuf;

fn var(name: &str) -> Option<OsString> {
    std::env::var_os(name).filter(|value| !value.is_empty())
}

/// Directory of the lock and, on Unix, of the socket.
pub fn runtime_dir() -> PathBuf {
    if let Some(dir) = var("TERMO_RUNTIME_DIR") {
        return dir.into();
    }
    #[cfg(unix)]
    {
        match var("XDG_RUNTIME_DIR") {
            Some(dir) => PathBuf::from(dir).join("termo"),
            None => {
                let uid = rustix::process::geteuid().as_raw();
                shared_runtime_dir(var("TMPDIR"), uid)
            }
        }
    }
    #[cfg(windows)]
    std::env::temp_dir().join(format!("termo-{}", user_name()))
}

/// Not `std::env::temp_dir()`, which on macOS is not `/tmp` without `TMPDIR`:
/// clients compute this path too.
#[cfg(unix)]
fn shared_runtime_dir(tmpdir: Option<OsString>, uid: u32) -> PathBuf {
    let temp = tmpdir.map_or_else(|| "/tmp".into(), PathBuf::from);
    temp.join(format!("termo-{uid}"))
}

/// Path of the Unix socket.
#[cfg(unix)]
pub fn endpoint() -> PathBuf {
    runtime_dir().join("termod.sock")
}

/// Path of the named pipe.
#[cfg(windows)]
pub fn endpoint() -> PathBuf {
    let runtime_dir = var("TERMO_RUNTIME_DIR");
    let runtime_dir = runtime_dir.as_ref().map(|dir| dir.to_string_lossy());
    pipe_name(&user_name(), runtime_dir.as_deref()).into()
}

pub fn lock_file() -> PathBuf {
    runtime_dir().join("termod.lock")
}

/// Directory of the projects and the log.
pub fn data_dir() -> io::Result<PathBuf> {
    if let Some(dir) = var("TERMO_DATA_DIR") {
        return Ok(dir.into());
    }
    dirs::data_dir()
        .map(|dir| dir.join("termo"))
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no data directory for this user"))
}

pub fn projects_file() -> io::Result<PathBuf> {
    Ok(data_dir()?.join("projects.json"))
}

pub fn services_file() -> io::Result<PathBuf> {
    Ok(data_dir()?.join("services.json"))
}

#[cfg(unix)]
pub fn environments_file() -> io::Result<PathBuf> {
    Ok(data_dir()?.join("environments.json"))
}

#[cfg(windows)]
fn user_name() -> String {
    var("USERNAME").map_or_else(
        || "default".into(),
        |name| name.to_string_lossy().into_owned(),
    )
}

/// The suffix is the FNV-1a hash (64 bits, in hexadecimal) of the UTF-8 bytes
/// of `TERMO_RUNTIME_DIR`, exactly as written. Clients compute it too.
#[cfg(any(windows, test))]
fn pipe_name(user: &str, runtime_dir: Option<&str>) -> String {
    let mut name = format!(r"\\.\pipe\termo-{user}");
    if let Some(dir) = runtime_dir {
        let hash = dir.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01b3)
        });
        name.push_str(&format!("-{hash:016x}"));
    }
    name
}

/// Creates the runtime directory, private to this user.
pub fn create_runtime_dir() -> io::Result<()> {
    let dir = runtime_dir();
    create_private_dir(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // The name under the shared temporary directory is predictable, so
        // somebody else may have created it first.
        let metadata = std::fs::symlink_metadata(&dir)?;
        if !metadata.is_dir() || metadata.uid() != rustix::process::geteuid().as_raw() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "it is not a directory owned by this user",
            ));
        }
        if metadata.mode() & 0o777 != 0o700 {
            std::fs::set_permissions(&dir, PermissionsExt::from_mode(0o700))?;
        }
    }
    Ok(())
}

/// Creates `dir` and its parents. Those that exist stay as they are.
pub fn create_private_dir(dir: &std::path::Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn without_tmpdir_the_shared_directory_is_tmp() {
        for (tmpdir, expected) in [(None, "/tmp/termo-7"), (Some("/x"), "/x/termo-7")] {
            assert_eq!(
                shared_runtime_dir(tmpdir.map(OsString::from), 7),
                PathBuf::from(expected)
            );
        }
    }

    #[test]
    fn pipe_names_are_the_documented_ones() {
        assert_eq!(pipe_name("ana", None), r"\\.\pipe\termo-ana");
        // Test vector published with the algorithm.
        assert_eq!(
            pipe_name("ana", Some("foobar")),
            r"\\.\pipe\termo-ana-85944171f73967e8"
        );
    }
}
