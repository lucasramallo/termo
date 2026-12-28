//! Another program takes the place of this engine, in the same process: the
//! sessions stay its children and their terminals stay open.
//!
//! The state goes in a file without a name. Its terminals, its socket and its
//! lock are numbers in it, of descriptors that stay open through `execve`. The
//! programs agree on this file, and on these commands:
//!
//! - `handoff-check` reads the state from its standard input, touches nothing
//!   and prints [`CHECKED`] if it understands all of it;
//! - `serve --resume <state> <program>` goes on from the state. If it cannot, it
//!   has to run `program`, the engine that was there before;
//! - `serve --return <state> <program>` is how it does that.

use std::ffi::{CString, OsStr};
use std::fs::File;
use std::io::{self, ErrorKind, Read, Seek, Write};
use std::os::fd::{AsRawFd, BorrowedFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, ensure};
use rustix::io::{FdFlags, fcntl_setfd};
use serde::{Deserialize, Serialize};

use crate::registry::Contents;
use crate::{descriptors, paths, registry, session, signals, store};

/// Changes when an older engine writes something that this one cannot read. What
/// is only added needs a default instead.
pub const FORMAT: u32 = 1;

const MAGIC: &[u8; 8] = b"termod>>";

/// Where the description starts, the format and the mark, at the end.
const TRAILER: usize = 8 + 4 + MAGIC.len();

pub const CHECKED: &str = "termod handoff ok\n";

/// The sessions stand still meanwhile.
const CHECK_LIMIT: Duration = Duration::from_secs(5);

#[derive(Serialize, Deserialize)]
pub struct State {
    pub left: Left,
    /// What the hooks of the agents run, for the engine that wrote this.
    pub hook: Option<PathBuf>,
    /// The program that takes over, as it was asked for.
    pub binary: PathBuf,
    pub registry: registry::Saved<session::Saved>,
    /// See [`descriptors::original`].
    #[serde(default)]
    pub open_files: Option<u64>,
}

/// By the engine that wrote the state.
#[derive(Serialize, Deserialize)]
pub struct Left {
    /// For the log.
    pub version: String,
    pub lock: RawFd,
    pub listener: RawFd,
}

/// Bytes stored apart from the description.
#[derive(Serialize, Deserialize)]
pub struct Blob {
    at: usize,
    len: usize,
}

pub struct Writer {
    file: File,
    len: usize,
}

impl Writer {
    pub fn new() -> io::Result<Self> {
        Ok(Self {
            file: nameless_file()?,
            len: 0,
        })
    }

    pub fn blob(&mut self, pieces: &[&[u8]]) -> io::Result<Blob> {
        let at = self.len;
        for piece in pieces {
            self.file.write_all(piece)?;
            self.len += piece.len();
        }
        Ok(Blob {
            at,
            len: self.len - at,
        })
    }

    pub fn finish(mut self, state: &State) -> anyhow::Result<File> {
        let mut end = serde_json::to_vec(state)?;
        end.extend((self.len as u64).to_le_bytes());
        end.extend(FORMAT.to_le_bytes());
        end.extend(MAGIC);
        self.file.write_all(&end)?;
        Ok(self.file)
    }
}

/// It has what the terminals show, so nobody else should find it.
fn nameless_file() -> io::Result<File> {
    #[cfg(target_os = "linux")]
    {
        use rustix::fs::{MemfdFlags, memfd_create};
        Ok(memfd_create("termod-state", MemfdFlags::CLOEXEC)?.into())
    }
    #[cfg(not(target_os = "linux"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let path = crate::paths::runtime_dir().join("termod.state");
        let _ = std::fs::remove_file(&path);
        let mut options = File::options();
        options.read(true).write(true).create_new(true).mode(0o600);
        let file = options.open(&path)?;
        std::fs::remove_file(&path)?;
        Ok(file)
    }
}

/// The contents of the file of a state.
pub struct Snapshot {
    bytes: Vec<u8>,
    blobs: usize,
}

impl Snapshot {
    pub fn read(mut file: &File) -> anyhow::Result<(State, Self)> {
        // The position is shared with whoever read or wrote it before.
        file.rewind()?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;

        let trailer = bytes.len().checked_sub(TRAILER).context("too short")?;
        let (description, trailer) = bytes.split_at(trailer);
        let (blobs, trailer) = trailer.split_first_chunk().context("too short")?;
        let (format, magic) = trailer.split_first_chunk().context("too short")?;
        ensure!(magic == MAGIC, "not the state of an engine");
        let format = u32::from_le_bytes(*format);
        ensure!(format == FORMAT, "unknown format {format}");
        let blobs = u64::from_le_bytes(*blobs) as usize;
        let state = description.get(blobs..).context("no description")?;
        let state = serde_json::from_slice(state)?;
        Ok((state, Self { bytes, blobs }))
    }

    pub fn blob(&self, blob: &Blob) -> anyhow::Result<&[u8]> {
        let end = blob.at.checked_add(blob.len);
        end.filter(|end| *end <= self.blobs)
            .map(|end| &self.bytes[blob.at..end])
            .context("incomplete state")
    }
}

/// `termod handoff-check`.
pub fn check() -> anyhow::Result<()> {
    // SAFETY: the standard input stays open for as long as this process runs.
    let input = unsafe { BorrowedFd::borrow_raw(0) }.try_clone_to_owned()?;
    let (state, snapshot) = Snapshot::read(&input.into())?;
    let registry = &state.registry;
    // This one has the limit that the engine has now, as it will after `execve`.
    descriptors::raise();
    let enough = descriptors::are_enough_for(registry.terminals().count());
    ensure!(enough, "too many sessions for the limit of open files");
    for pty in registry.terminals() {
        pty.restore(&snapshot)?;
    }
    if !registry.has_contents() {
        store::check(&paths::projects_file()?, &paths::services_file()?)
            .context("cannot read the projects or the services")?;
    }
    let contents = registry.contents.as_ref();
    if !contents.is_some_and(Contents::has_environments) {
        store::EnvironmentStore::new(paths::environments_file()?)
            .check()
            .context("cannot read the environments")?;
    }
    io::stdout().write_all(CHECKED.as_bytes())?;
    Ok(())
}

/// Whether `binary` runs here and understands this state.
pub fn try_program(binary: &Path, state: &File) -> anyhow::Result<()> {
    let mut command = Command::new(binary);
    command
        .arg("handoff-check")
        .stdin(state.try_clone()?)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let prepare = || {
        signals::restore();
        Ok(())
    };
    // SAFETY: it only makes system calls.
    unsafe { command.pre_exec(prepare) };
    let mut child = command.spawn().context("cannot run")?;
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() < CHECK_LIMIT => {
                std::thread::sleep(Duration::from_millis(1));
            }
            late => {
                let _ = child.kill();
                let _ = child.wait();
                late?;
                anyhow::bail!("the check took too long");
            }
        }
    };
    ensure!(status.success(), "the check failed: {status}");
    // Any other program could end well too. The answer fits in the pipe, and
    // something that it left running could keep the pipe open.
    let mut answer = [0; CHECKED.len()];
    let mut stdout = child.stdout.take().context("no output")?;
    rustix::io::ioctl_fionbio(&stdout, true)?;
    let answered = stdout.read_exact(&mut answer).is_ok() && answer == *CHECKED.as_bytes();
    ensure!(answered, "it is not an engine");
    Ok(())
}

/// Descriptors that the next program gets, unless this is dropped.
struct Inherited(Vec<RawFd>);

impl Inherited {
    /// All of them have to stay open until this is dropped.
    fn new(descriptors: Vec<RawFd>) -> io::Result<Self> {
        let inherited = Self(descriptors);
        inherited.set(FdFlags::empty())?;
        Ok(inherited)
    }

    fn set(&self, flags: FdFlags) -> io::Result<()> {
        for descriptor in &self.0 {
            // SAFETY: open, as `new` asks for.
            fcntl_setfd(unsafe { BorrowedFd::borrow_raw(*descriptor) }, flags)?;
        }
        Ok(())
    }
}

impl Drop for Inherited {
    fn drop(&mut self) {
        let _ = self.set(FdFlags::CLOEXEC);
    }
}

/// Runs `binary` in the place of this program. Returns only if that failed, and
/// then nothing has changed. The caller keeps `descriptors` open.
pub fn replace(
    binary: &Path,
    state: &File,
    program: &File,
    mut descriptors: Vec<RawFd>,
) -> io::Error {
    let (state, program) = (state.as_raw_fd(), program.as_raw_fd());
    descriptors.extend([state, program]);
    let inherited = Inherited::new(descriptors);
    let error = match &inherited {
        Ok(_) => execute(binary.as_os_str(), "--resume", state, program),
        Err(error) => io::Error::new(error.kind(), error.to_string()),
    };
    drop(inherited);
    error
}

/// Runs the previous engine again, which gets what this one got.
pub fn go_back(state: RawFd, program: RawFd) -> io::Error {
    #[cfg(target_os = "linux")]
    let binary = std::ffi::OsString::from(format!("/proc/self/fd/{program}"));
    #[cfg(not(target_os = "linux"))]
    // SAFETY: the previous engine left it open.
    let binary = match rustix::fs::getpath(unsafe { BorrowedFd::borrow_raw(program) }) {
        Ok(path) => OsStr::from_bytes(path.as_bytes()).to_owned(),
        Err(error) => return error.into(),
    };
    execute(&binary, "--return", state, program)
}

/// Not `Command::exec`, which leaves the signals changed when it fails.
fn execute(binary: &OsStr, how: &str, state: RawFd, program: RawFd) -> io::Error {
    let (state, program) = (state.to_string(), program.to_string());
    let args = [binary, "serve".as_ref(), how.as_ref()]
        .into_iter()
        .chain([state.as_ref(), program.as_ref()])
        .map(|arg| CString::new(arg.as_bytes()));
    let Ok(args) = args.collect::<Result<Vec<_>, _>>() else {
        return ErrorKind::InvalidInput.into();
    };
    let mut pointers: Vec<_> = args.iter().map(|arg| arg.as_ptr()).collect();
    pointers.push(std::ptr::null());
    // SAFETY: a list of texts that end with a NUL, which ends with a null.
    unsafe { libc::execv(pointers[0], pointers.as_ptr()) };
    io::Error::last_os_error()
}

/// A copy of a descriptor that another engine left, for this process only.
pub fn copy(descriptor: RawFd) -> anyhow::Result<OwnedFd> {
    ensure!(descriptor > 2, "invalid descriptor");
    // SAFETY: only asks for a copy, which fails if it is not open.
    let left = unsafe { BorrowedFd::borrow_raw(descriptor) };
    left.try_clone_to_owned().context("a descriptor is missing")
}

/// Keeps SIGTERM, SIGINT and SIGHUP from this thread and from those it starts.
/// They wait, even for the next program, while no thread takes them.
pub fn hold_stop_signals(hold: bool) {
    let how = if hold {
        libc::SIG_BLOCK
    } else {
        libc::SIG_UNBLOCK
    };
    // SAFETY: `set` is valid once it was emptied, and nothing else is kept.
    unsafe {
        let mut set = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::sigaddset(&mut set, signal);
        }
        libc::pthread_sigmask(how, &set, std::ptr::null_mut());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> State {
        State {
            left: Left {
                version: "0".into(),
                lock: 3,
                listener: 4,
            },
            hook: None,
            binary: "/b".into(),
            registry: registry::Saved::default(),
            open_files: None,
        }
    }

    #[test]
    fn blobs_and_description_come_back() {
        let mut writer = Writer::new().unwrap();
        let empty = writer.blob(&[]).unwrap();
        let blob = writer.blob(&[b"ab", b"", b"c"]).unwrap();
        let file = writer.finish(&state()).unwrap();
        for _ in 0..2 {
            let (state, snapshot) = Snapshot::read(&file).unwrap();
            assert_eq!((state.left.lock, state.left.listener), (3, 4));
            assert_eq!(snapshot.blob(&empty).unwrap(), b"");
            assert_eq!(snapshot.blob(&blob).unwrap(), b"abc");
            for (at, len) in [(0, 4), (4, 0), (usize::MAX, 1)] {
                assert!(snapshot.blob(&Blob { at, len }).is_err(), "{at} {len}");
            }
        }
    }

    #[test]
    fn a_state_from_before_there_were_services_is_understood() {
        let pty = serde_json::json!({
            "history": {"at": 0, "len": 0}, "modes": crate::modes::ModeTracker::default(),
            "end": 0, "input": {"at": 0, "len": 0}, "finished": false, "exit_code": null,
            "process": {
                "pid": 7, "master": 5, "reaped": false, "kill_requested": false,
                "kill_pending": false,
            },
        });
        let old = serde_json::json!({
            "left": {"version": "0", "lock": 3, "listener": 4}, "hook": null, "binary": "/b",
            "registry": {
                "next_session": 2,
                "sessions": [{
                    "info": {
                        "id": 1, "projectId": "p", "kind": "shell", "title": "t", "cwd": "/",
                        "status": "running", "exitCode": null, "cols": 80, "rows": 24,
                        "createdAt": 5, "agent": null, "unread": false,
                    },
                    "key": "k", "owner": null, "watched": true, "pty": pty,
                }],
                "closing": [[1, pty]],
            },
        });
        let old = serde_json::from_value::<State>(old).unwrap();
        assert!(!old.registry.has_contents());

        // From before there were environments.
        let old = serde_json::json!({"projects": [], "services": [{
            "id": "s", "projectId": "p", "name": "n", "command": "c",
        }], "settings": {"codexOwnProcess": true, "autoServices": false}});
        let old = serde_json::from_value::<Contents>(old).unwrap();
        assert!(!old.has_environments());
    }

    #[test]
    fn a_file_that_is_not_a_state_is_refused() {
        let mut file = Writer::new().unwrap().finish(&state()).unwrap();
        file.rewind().unwrap();
        let mut good = Vec::new();
        file.read_to_end(&mut good).unwrap();

        let mut newer = good.clone();
        let format = newer.len() - TRAILER + 8;
        newer[format] += 1;
        let mut lost = good.clone();
        let start = lost.len() - TRAILER;
        lost[start..start + 8].fill(0xff);
        for bytes in [&b""[..], b"short", &good[..good.len() - 1], &newer, &lost] {
            let mut file = nameless_file().unwrap();
            file.write_all(bytes).unwrap();
            assert!(Snapshot::read(&file).is_err());
        }
    }
}
