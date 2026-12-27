//! Unix PTY. Each session has three threads:
//!
//! - *wait* resumes the process if it stops, and when it ends tells the others
//!   and reaps it;
//! - *read* moves output to the history and publishes every tick;
//! - *write* moves input from the queue to the terminal.
//!
//! The terminal is non-blocking and the threads sleep in `poll`, so they can
//! always be woken: other processes may keep the terminal open forever.

use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::io::Errno;
use rustix::process::{Pid, Signal, WaitId, WaitIdOptions, getsid, kill_process_group, waitid};

use super::{IO_CHUNK, InputQueue, Output, Result, SessionError, lock, spawn_thread};

const KILL_GRACE: Duration = Duration::from_secs(2);

/// Between two times that a process is resumed, for one that keeps stopping.
const RESUME_INTERVAL: Duration = Duration::from_millis(100);

/// More than the kernel keeps in a PTY (about 64 KiB). Bounds the last read
/// when a background process keeps writing after the main one exited.
const FINAL_READ_CAP: usize = 256 * 1024;

pub struct Pty {
    shared: Arc<Shared>,
}

struct Shared {
    pid: Pid,
    /// Only for resizing; `None` once the process has exited.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    paused: AtomicBool,
    /// Set when the process ends, with its exit code if known.
    exit: OnceLock<Option<i32>>,
    /// Wakes the reader after `paused` or `exit` changes.
    reader_wake: UnixStream,
    group: Mutex<Group>,
    group_changed: Condvar,
}

/// The process group has the pid of the process as its id. That id cannot be
/// reused before the process is reaped, so signals are only sent until then.
#[derive(Default)]
struct Group {
    kill_requested: bool,
    /// SIGHUP was sent and SIGKILL was not yet: the reaping has to wait.
    kill_pending: bool,
    reaped: bool,
}

impl Pty {
    pub fn spawn(
        command: CommandBuilder,
        size: PtySize,
        output: Arc<Output>,
        input: Arc<InputQueue>,
    ) -> Result<Self> {
        let pair = native_pty_system()
            .openpty(size)
            .map_err(SessionError::Pty)?;
        let fd = pair
            .master
            .as_raw_fd()
            .expect("a Unix PTY has a descriptor");
        // SAFETY: `pair.master` owns `fd` and outlives this borrow.
        let reader = File::from(unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()?);
        // Shared by every duplicate of the descriptor, the writer included.
        rustix::io::ioctl_fionbio(&reader, true).map_err(std::io::Error::from)?;
        let writer = reader.try_clone()?;

        let (reader_wake, reader_woken) = UnixStream::pair()?;
        reader_wake.set_nonblocking(true)?;
        reader_woken.set_nonblocking(true)?;
        // Becomes readable forever once the wait thread drops its end.
        let (exit_guard, exited) = UnixStream::pair()?;

        let child = pair
            .slave
            .spawn_command(command)
            .map_err(SessionError::Pty)?;
        // The terminal only reports its end if we do not hold it open.
        drop(pair.slave);
        let pid = child
            .process_id()
            .and_then(|pid| Pid::from_raw(pid as i32))
            .expect("a running child has a pid");

        // From here on, dropping `pty` ends the process.
        let pty = Self {
            shared: Arc::new(Shared {
                pid,
                master: Mutex::new(Some(pair.master)),
                paused: AtomicBool::new(false),
                exit: OnceLock::new(),
                reader_wake,
                group: Mutex::default(),
                group_changed: Condvar::new(),
            }),
        };
        let name = |role| format!("pty-{role}-{}", pid.as_raw_nonzero());

        let shared = pty.shared.clone();
        let queue = input.clone();
        let result = output.clone();
        let started = spawn_thread(name("x"), move || {
            wait_loop(&shared, child, &queue, exit_guard);
            result.gone.send_replace(true);
        })
        .and_then(|()| {
            let shared = pty.shared.clone();
            spawn_thread(name("r"), move || {
                read_loop(&shared, &reader, &reader_woken, &output)
            })
        })
        .and_then(|()| spawn_thread(name("w"), move || write_loop(&input, &writer, &exited)));
        if let Err(error) = started {
            pty.kill();
            return Err(error.into());
        }
        Ok(pty)
    }

    pub fn resize(&self, size: PtySize) -> Result<()> {
        match &*lock(&self.shared.master) {
            Some(master) => master.resize(size).map_err(SessionError::Pty),
            None => Ok(()),
        }
    }

    pub fn set_paused(&self, paused: bool) {
        self.shared.paused.store(paused, Ordering::SeqCst);
        self.shared.wake_reader();
    }

    pub fn kill(&self) {
        self.shared.kill();
    }

    /// Whether `pid` runs in this terminal. portable-pty makes the process the
    /// leader of a session of its own, so its pid is the id of that session and
    /// all that it starts has it, except for what leaves the terminal.
    pub fn has_process(&self, pid: u32) -> bool {
        // Without a pid the system would answer about this very process.
        let pid = i32::try_from(pid).ok().and_then(Pid::from_raw);
        pid.is_some_and(|pid| getsid(Some(pid)) == Ok(self.shared.pid))
    }
}

impl Shared {
    fn kill(self: &Arc<Self>) {
        let mut group = lock(&self.group);
        if group.reaped || group.kill_requested {
            return;
        }
        group.kill_requested = true;
        // Errors mean there is nobody left to signal.
        let _ = kill_process_group(self.pid, Signal::HUP);

        let killer = self.clone();
        let name = format!("pty-k-{}", self.pid.as_raw_nonzero());
        let scheduled = spawn_thread(name, move || {
            std::thread::sleep(KILL_GRACE);
            let mut group = lock(&killer.group);
            // `kill_pending` kept the process from being reaped until now.
            let _ = kill_process_group(killer.pid, Signal::KILL);
            group.kill_pending = false;
            killer.group_changed.notify_all();
        });
        match scheduled {
            Ok(()) => group.kill_pending = true,
            // Without a thread to wait for the grace period, force it now.
            Err(_) => {
                let _ = kill_process_group(self.pid, Signal::KILL);
            }
        }
    }

    /// Lets the process go on after it stopped, as Claude Code does on Ctrl+Z:
    /// it leads the session, so there is no shell to run `fg`. The jobs that a
    /// shell stopped are in groups of their own, and stay as they are.
    fn resume(&self) {
        // Held for the same reason as in `kill`.
        let _group = lock(&self.group);
        // Takes the news that it stopped, or waiting would return it again.
        let options = WaitIdOptions::STOPPED | WaitIdOptions::NOHANG;
        let _ = waitid(WaitId::Pid(self.pid), options);
        let _ = kill_process_group(self.pid, Signal::CONT);
    }

    fn wake_reader(&self) {
        // A full socket means that a wake-up is already pending.
        let _ = (&self.reader_wake).write(&[0]);
    }
}

fn wait_loop(
    shared: &Shared,
    mut child: Box<dyn Child + Send + Sync>,
    input: &InputQueue,
    exit_guard: UnixStream,
) {
    // Leaves the process as a zombie, which reserves its pid.
    let options = WaitIdOptions::EXITED | WaitIdOptions::STOPPED | WaitIdOptions::NOWAIT;
    let mut resumed: Option<Instant> = None;
    let status = loop {
        match waitid(WaitId::Pid(shared.pid), options) {
            Err(Errno::INTR) => {}
            Ok(Some(status)) if status.stopped() => {
                if let Some(last) = resumed {
                    std::thread::sleep(RESUME_INTERVAL.saturating_sub(last.elapsed()));
                }
                shared.resume();
                resumed = Some(Instant::now());
            }
            Ok(status) => break status,
            Err(_) => break None,
        }
    };
    let exit_code = status.and_then(|status| {
        let signal = status.terminating_signal().map(|signal| 128 + signal);
        status.exit_status().or(signal)
    });

    let _ = shared.exit.set(exit_code);
    input.close();
    drop(exit_guard);
    shared.wake_reader();

    let mut group = lock(&shared.group);
    while group.kill_pending {
        group = shared
            .group_changed
            .wait(group)
            .unwrap_or_else(PoisonError::into_inner);
    }
    let _ = child.wait();
    group.reaped = true;
}

/// `poll` that only fails for reasons that trying again would not solve.
fn wait_ready(fds: &mut [PollFd], timeout: Option<&Timespec>) -> Result<(), Errno> {
    loop {
        match poll(fds, timeout) {
            Ok(_) => return Ok(()),
            Err(Errno::INTR) => {}
            Err(error) => return Err(error),
        }
    }
}

fn read_loop(shared: &Arc<Shared>, mut master: &File, mut woken: &UnixStream, output: &Output) {
    let mut chunk = vec![0; IO_CHUNK];
    let mut disconnected = false;
    let exit_code = loop {
        // Clear the wake-ups before looking at the state they announce.
        while matches!(woken.read(&mut [0; 64]), Ok(1..)) {}
        if let Some(exit_code) = shared.exit.get() {
            break *exit_code;
        }

        let mut fds = vec![PollFd::new(woken, PollFlags::IN)];
        let mut retry = None;
        if disconnected {
            // Nobody has the terminal open, and `poll` would return at once.
            // The process can still open it again through /dev/tty.
            retry = Some(Timespec {
                tv_sec: 0,
                tv_nsec: 50_000_000,
            });
            disconnected = false;
        } else if !shared.paused.load(Ordering::SeqCst) {
            fds.push(PollFd::new(master, PollFlags::IN));
        }
        if wait_ready(&mut fds, retry.as_ref()).is_err() {
            // Without a reader the process would hang on its next output.
            shared.kill();
            break *shared.exit.wait();
        }

        if fds.get(1).is_some_and(|fd| !fd.revents().is_empty()) {
            match master.read(&mut chunk) {
                Ok(0) => disconnected = true,
                Ok(len) => output.push(&chunk[..len]),
                Err(error) => {
                    disconnected =
                        !matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted);
                }
            }
        }
    };

    // All that the process wrote is already in the kernel. Do not wait for the
    // end of the stream: background processes may keep the terminal open.
    let mut total = 0;
    while total < FINAL_READ_CAP {
        match master.read(&mut chunk) {
            Ok(0) => break,
            Ok(len) => {
                output.push(&chunk[..len]);
                total += len;
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    lock(&shared.master).take();
    output.finish(exit_code);
}

fn write_loop(input: &InputQueue, mut master: &File, exited: &UnixStream) {
    let mut chunk = vec![0; IO_CHUNK];
    while let Some(len) = input.peek(&mut chunk) {
        match master.write(&chunk[..len]) {
            Ok(written) => input.consume(written),
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                let mut fds = [
                    PollFd::new(&exited, PollFlags::IN),
                    PollFd::from_borrowed_fd(master.as_fd(), PollFlags::OUT),
                ];
                if wait_ready(&mut fds, None).is_err() {
                    // Refuse further input instead of queueing it for nobody.
                    return input.close();
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            // Nobody has the terminal open: there is no one to read this.
            Err(_) => input.consume(len),
        }
    }
}
