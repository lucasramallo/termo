//! Unix PTY. Each session has three threads:
//!
//! - *wait* resumes the process if it stops, and when it ends tells the others
//!   and reaps it;
//! - *read* moves output to the history and publishes every tick;
//! - *write* moves input from the queue to the terminal.
//!
//! The terminal is non-blocking and the threads sleep in `poll`, so they can
//! always be woken: other processes may keep the terminal open forever.
//!
//! Another program may take the place of this one at any time, see [`freeze`].
//! The threads then vanish without notice, so each step that must not be cut in
//! half holds [`GATE`]. Never while waiting for anything that may take long, nor
//! twice in a thread. It comes after the registry and before every lock here.
//!
//! A session is [whole](Whole) if nothing that it started may outlive its
//! program. Then all its [`Family`] is ended, and not just a group: a shell with
//! job control gives each job a group of its own.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CString;
use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{
    Arc, Condvar, Mutex, OnceLock, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard,
};
use std::time::{Duration, Instant};

use anyhow::{Context, ensure};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::io::{Errno, FdFlags, fcntl_setfd};
use rustix::process::{
    Pid, Resource, Rlimit, Signal, WaitId, WaitIdOptions, getrlimit, kill_process_group, setrlimit,
    waitid,
};
use rustix::termios::{Winsize, isatty, tcsetwinsize};
use serde::{Deserialize, Serialize};

use crate::members::{self, Family, Member, Table, Term};
use crate::{descriptors, detect, log, signals};

use super::{
    CommandSpec, IO_CHUNK, InputQueue, Output, Result, SessionError, SpawnSpec, lock, pty_size,
    spawn_thread,
};

const KILL_GRACE: Duration = Duration::from_secs(2);

/// For a whole session to end by itself once it was asked to.
const STOP_GRACE: Duration = Duration::from_secs(10);

/// For the system to end processes after SIGKILL, if they are stuck in it.
const KILL_LIMIT: Duration = Duration::from_secs(5);

/// Between two looks at what is left of a whole session.
const LEFT_CHECK: Duration = Duration::from_millis(20);

/// Between two looks at a program that is taking long to end, and at what it
/// starts meanwhile.
const LEADER_CHECK: Duration = Duration::from_millis(100);

/// Between two times that a thread is started, if there are too many.
const THREAD_RETRY: Duration = Duration::from_millis(50);

/// Between two times that a process is resumed, for one that keeps stopping.
const RESUME_INTERVAL: Duration = Duration::from_millis(100);

/// For the command of a service to show up, if its shell was asked to end just
/// before starting it.
const LATE_START: Duration = Duration::from_secs(1);

/// Looks in a row, [`LEADER_CHECK`] apart, after which a program that blocks
/// SIGTERM is not just a shell that is starting something.
const ALWAYS_BLOCKED: u32 = 5;

/// More than the kernel keeps in a PTY (about 64 KiB). Bounds the last read
/// when a background process keeps writing after the main one exited.
const FINAL_READ_CAP: usize = 256 * 1024;

static GATE: RwLock<()> = RwLock::new(());

fn pass() -> RwLockReadGuard<'static, ()> {
    GATE.read().unwrap_or_else(PoisonError::into_inner)
}

/// Until the guard is dropped nothing is read from any terminal, written to it
/// or reaped, and no process is signalled. Then all goes on as if nothing had
/// happened.
pub fn freeze() -> RwLockWriteGuard<'static, ()> {
    GATE.write().unwrap_or_else(PoisonError::into_inner)
}

pub struct Pty {
    shared: Arc<Shared>,
}

/// What the next engine needs to know about a process and its terminal.
#[derive(Serialize, Deserialize)]
pub struct Saved {
    pid: i32,
    master: Option<RawFd>,
    pub reaped: bool,
    kill_requested: bool,
    kill_pending: bool,
    #[serde(default)]
    whole: Option<SavedWhole>,
}

#[derive(Serialize, Deserialize)]
struct SavedWhole {
    ending: Option<SavedEnding>,
    /// See [`Family::known`].
    #[serde(default)]
    known: BTreeMap<i32, u64>,
}

#[derive(Serialize, Deserialize)]
struct SavedEnding {
    /// Until SIGKILL, in milliseconds.
    left: u64,
    asked: BTreeSet<i32>,
    /// Somebody is still to be asked.
    #[serde(default)]
    late: bool,
}

/// The three threads of a session, before they start.
pub struct Threads {
    shared: Arc<Shared>,
    /// The terminal that another engine left. Not owned before the start, so
    /// that the other one can still have it.
    left: Option<RawFd>,
    reader_woken: UnixStream,
    /// Tells `exited` when it is dropped.
    exit_guard: UnixStream,
    exited: UnixStream,
    output: Arc<Output>,
    input: Arc<InputQueue>,
}

struct Shared {
    pid: Pid,
    /// `None` once the process has exited and all the output was read.
    master: Mutex<Option<Arc<File>>>,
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
    /// Only for the sessions of which nothing may be left.
    whole: Option<Whole>,
}

struct Whole {
    family: Family,
    ending: Option<Ending>,
    /// The program ended: what is left is up to the wait thread.
    exited: bool,
}

struct Ending {
    /// When SIGKILL replaces SIGTERM.
    deadline: Instant,
    /// Already got SIGTERM. Many programs take a second one as an order to end
    /// at once.
    asked: BTreeSet<i32>,
    /// Since when to look for a command that the shell was about to start when it
    /// was asked. The shell would then wait for it.
    late: Option<Instant>,
    /// At how many looks in a row the shell blocked it.
    blocked: u32,
    /// The shell did not take it at some look.
    waited: bool,
    /// The shell stopped taking it just as it was sent. If it ignores it then, it
    /// never knows. Any other program that ignores it later already knows.
    may_be_lost: bool,
}

impl Whole {
    fn new(leader: Pid, known: BTreeMap<i32, u64>, ending: Option<Ending>) -> Self {
        Self {
            family: Family::new(leader, known),
            ending,
            exited: false,
        }
    }

    fn look(&mut self) {
        self.family.look(&mut Table::read());
    }

    fn is_empty(&self) -> bool {
        self.family.known().is_empty()
    }

    /// Sends SIGTERM to all that did not get it yet, with this long to end if
    /// nobody was asked before. Unless it is the `last` time, what the shell is
    /// about to turn into a command is left for the next one.
    fn ask(&mut self, leader: Pid, grace: Duration, last: bool) {
        let ending = self.ending.get_or_insert_with(|| Ending {
            deadline: Instant::now() + grace,
            asked: BTreeSet::new(),
            late: None,
            blocked: 0,
            waited: false,
            may_be_lost: false,
        });
        let mut members: Vec<Member> = self.family.members().collect();
        // First the shell, or it could go on to its next command.
        members.sort_by_key(|(pid, _)| *pid != leader);
        let parents = self.family.parents();
        let is_parent = |pid: Pid| parents.contains(&pid.as_raw_nonzero().get());
        for member in members {
            let (pid, _) = member;
            if pid == leader {
                // A shell ignores it until it is about to run the command, and is
                // asked again later. Who always blocks it reads it in another way.
                let term = members::term(pid);
                ending.blocked = if term == Term::Blocks {
                    ending.blocked + 1
                } else {
                    0
                };
                if term == Term::Ignores || (1..ALWAYS_BLOCKED).contains(&ending.blocked) {
                    ending.waited = true;
                    continue;
                }
            } else if !last && !is_parent(pid) && members::is_copy(pid, leader) {
                // It still handles signals as the shell does, and forgets this one
                // when it becomes the command.
                ending.late.get_or_insert_with(Instant::now);
                continue;
            }
            if ending.asked.insert(pid.as_raw_nonzero().get()) {
                // With nothing under it, the shell may be about to start the
                // command, and only notices once that ends. What it starts while
                // something runs may be there to end it well, as may all that any
                // other program starts.
                if pid == leader
                    && (ending.waited || !is_parent(pid))
                    && detect::runs_text(pid.as_raw_nonzero().get())
                {
                    ending.late = Some(Instant::now());
                }
                let _ = members::signal(member, Signal::TERM);
                if pid == leader {
                    ending.may_be_lost = members::term(pid) != Term::Takes
                        && detect::runs_text(pid.as_raw_nonzero().get());
                }
                // One that is stopped would not notice.
                let _ = members::signal(member, Signal::CONT);
            }
        }
        // Those that were being started. They end with the others, or are forced.
        self.look();
    }

    /// Returns whether there was anyone to signal. Only before the program is
    /// reaped.
    fn kill(&self, leader: Pid) -> bool {
        // Even if the system told nothing about the processes.
        let _ = kill_process_group(leader, Signal::KILL);
        let members = self.family.members();
        // Not `any`, which would stop at the first one.
        let killed = members.filter(|member| members::signal(*member, Signal::KILL).is_ok());
        killed.count() > 0
    }
}

/// `Err` too if it is not one, because its number was used again.
fn check_terminal(descriptor: RawFd) -> anyhow::Result<()> {
    ensure!(descriptor > 2, "invalid descriptor");
    // SAFETY: only asks, which fails if it is not open.
    let is_terminal = isatty(unsafe { BorrowedFd::borrow_raw(descriptor) });
    ensure!(is_terminal, "the terminal is missing");
    Ok(())
}

/// The descriptors of a session, other than its terminal.
struct Wakers {
    reader_wake: UnixStream,
    reader_woken: UnixStream,
    exit_guard: UnixStream,
    exited: UnixStream,
}

impl Wakers {
    fn new() -> std::io::Result<Self> {
        let (reader_wake, reader_woken) = UnixStream::pair()?;
        reader_wake.set_nonblocking(true)?;
        reader_woken.set_nonblocking(true)?;
        // Becomes readable forever once the wait thread drops its end.
        let (exit_guard, exited) = UnixStream::pair()?;
        Ok(Self {
            reader_wake,
            reader_woken,
            exit_guard,
            exited,
        })
    }
}

impl Saved {
    /// For a session that cannot go on: its processes are told that the terminal
    /// is gone. Only if no engine is to have it anymore.
    pub fn hang_up(&self) {
        if let Some(pid) = Pid::from_raw(self.pid).filter(|_| !self.reaped && self.pid > 0) {
            let _ = kill_process_group(pid, Signal::HUP);
            let _ = spawn_thread(format!("pty-x-{}", self.pid), move || {
                while let Err(Errno::INTR) = waitid(WaitId::Pid(pid), WaitIdOptions::EXITED) {}
            });
        }
        if let Some(master) = self.master.filter(|master| check_terminal(*master).is_ok()) {
            // SAFETY: nothing else in this process owns it.
            drop(unsafe { File::from_raw_fd(master) });
        }
    }
}

impl Threads {
    fn new(
        pid: Pid,
        group: Group,
        output: Arc<Output>,
        input: Arc<InputQueue>,
    ) -> std::io::Result<Self> {
        let Wakers {
            reader_wake,
            reader_woken,
            exit_guard,
            exited,
        } = Wakers::new()?;
        Ok(Self {
            shared: Arc::new(Shared {
                pid,
                master: Mutex::default(),
                paused: AtomicBool::new(false),
                exit: OnceLock::new(),
                reader_wake,
                group: Mutex::new(group),
                group_changed: Condvar::new(),
            }),
            left: None,
            reader_woken,
            exit_guard,
            exited,
            output,
            input,
        })
    }

    /// Those of a session that another engine started. `exit_code` counts only
    /// if the process was reaped.
    pub fn adopt(
        saved: &Saved,
        exit_code: Option<i32>,
        output: Arc<Output>,
        input: Arc<InputQueue>,
    ) -> anyhow::Result<Self> {
        let pid = Pid::from_raw(saved.pid).filter(|pid| pid.as_raw_nonzero().get() > 0);
        let pid = pid.context("invalid process")?;
        if let Some(master) = saved.master {
            check_terminal(master)?;
        }
        let group = Group {
            kill_requested: saved.kill_requested,
            kill_pending: saved.kill_pending,
            reaped: saved.reaped,
            whole: saved.whole.as_ref().map(|whole| {
                let ending = whole.ending.as_ref().map(|ending| Ending {
                    deadline: Instant::now() + Duration::from_millis(ending.left).min(STOP_GRACE),
                    asked: ending.asked.clone(),
                    late: ending.late.then(Instant::now),
                    blocked: 0,
                    waited: false,
                    may_be_lost: false,
                });
                Whole {
                    exited: saved.reaped,
                    ..Whole::new(pid, whole.known.clone(), ending)
                }
            }),
        };
        let mut threads = Self::new(pid, group, output, input)?;
        threads.left = saved.master;
        if saved.reaped {
            let _ = threads.shared.exit.set(exit_code);
            threads.input.close();
            threads.output.gone.send_replace(true);
        }
        Ok(threads)
    }

    /// `master` is the terminal, unless another engine left one. Dropping it does
    /// not end the process: that is up to the caller. Until `patience`, a thread
    /// that cannot start is tried again.
    pub fn start(
        self,
        master: Option<File>,
        patience: Option<Instant>,
    ) -> (Pty, std::io::Result<()>) {
        let Self {
            shared,
            left,
            reader_woken,
            exit_guard,
            exited,
            output,
            input,
        } = self;
        let left = left.map(|left| {
            // SAFETY: open, as `adopt` checked, and nothing else owns it.
            let left = unsafe { File::from_raw_fd(left) };
            // The programs started from here on must not get it.
            let _ = fcntl_setfd(&left, FdFlags::CLOEXEC);
            left
        });
        let master = master.or(left).map(Arc::new);
        lock(&shared.master).clone_from(&master);
        let pty = Pty {
            shared: shared.clone(),
        };
        let name = |role| format!("pty-{role}-{}", shared.pid.as_raw_nonzero());
        let (kill_pending, reaped, ending) = {
            let group = lock(&shared.group);
            let whole = group.whole.as_ref();
            let ending = whole.is_some_and(|whole| whole.ending.is_some());
            (group.kill_pending, group.reaped, ending)
        };
        if kill_pending {
            shared.force_later(&mut lock(&shared.group));
        }
        if ending && !reaped {
            shared.enforce_later(&mut lock(&shared.group));
        }

        let mut started = Ok(());
        if !reaped {
            let shared = shared.clone();
            let queue = input.clone();
            let result = output.clone();
            started = start_thread(name("x"), patience, move || {
                wait_loop(&shared, &queue, exit_guard, &result);
                result.gone.send_replace(true);
            });
        }
        if let Some(master) = master {
            let read = name("r");
            let write = name("w");
            let writer = master.clone();
            started = started
                .and_then(|()| {
                    start_thread(read, patience, move || {
                        read_loop(&shared, &master, &reader_woken, &output)
                    })
                })
                .and_then(|()| {
                    start_thread(write, patience, move || {
                        write_loop(&input, &writer, &exited)
                    })
                });
        }
        (pty, started)
    }
}

fn start_thread(
    name: String,
    patience: Option<Instant>,
    body: impl FnOnce() + Send + 'static,
) -> std::io::Result<()> {
    let body = Arc::new(Mutex::new(Some(body)));
    loop {
        let body = body.clone();
        let started = spawn_thread(name.clone(), move || {
            let body = lock(&body).take();
            if let Some(body) = body {
                body();
            }
        });
        if started.is_ok() || patience.is_none_or(|until| until <= Instant::now()) {
            return started;
        }
        std::thread::sleep(THREAD_RETRY);
    }
}

/// Starts the program as the leader of a session of its own, in the terminal
/// `path`. Not with portable-pty, which would pass on the limit of open files of
/// the engine.
fn start_program(
    CommandSpec { program, args, env }: &CommandSpec,
    cwd: &std::path::Path,
    path: &std::path::Path,
) -> anyhow::Result<Pid> {
    let path = CString::new(std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str()))?;
    // Otherwise the engine could get it as its own terminal.
    let flags = libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC;
    // SAFETY: `path` ends with a NUL, and a new descriptor has no owner.
    let slave = unsafe {
        let slave = libc::open(path.as_ptr(), flags);
        if slave < 0 {
            return Err(std::io::Error::last_os_error()).context("cannot open the terminal");
        }
        File::from_raw_fd(slave)
    };
    let mut command = Command::new(program);
    command.args(args).current_dir(cwd).env_clear();
    // Programs expect it, and it may be missing in the environment.
    let mut shell = CommandBuilder::new(program);
    shell.env_clear();
    for (name, value) in env {
        shell.env(name, value);
    }
    command.env("SHELL", shell.get_shell()).envs(env);
    command
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    // Only the engine needs more.
    let limit = descriptors::original().map(|original| Rlimit {
        current: Some(original),
        ..getrlimit(Resource::Nofile)
    });
    let prepare = move || {
        signals::restore();
        // SAFETY: only calls that are allowed between `fork` and `exec`, with
        // values that outlive them.
        unsafe {
            if libc::setsid() == -1 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
        }
        if let Some(limit) = &limit {
            let _ = setrlimit(Resource::Nofile, *limit);
        }
        Ok(())
    };
    // SAFETY: see `prepare`.
    unsafe { command.pre_exec(prepare) };
    let child = command.spawn();
    let child = child.with_context(|| format!("cannot run {}", program.display()))?;
    // Dropping it does nothing. From here on only the pid is used, which is all
    // that is left after another engine took over.
    Pid::from_raw(child.id() as i32).context("a program without a pid")
}

impl Pty {
    pub fn spawn(
        spec: &SpawnSpec,
        whole: bool,
        output: Arc<Output>,
        input: Arc<InputQueue>,
    ) -> Result<Self> {
        let pair = native_pty_system()
            .openpty(pty_size(spec.cols, spec.rows))
            .map_err(SessionError::Pty)?;
        let fd = pair
            .master
            .as_raw_fd()
            .expect("a Unix PTY has a descriptor");
        // SAFETY: `pair.master` owns `fd` and outlives this borrow.
        let master = unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()?;
        // Shared by every duplicate of the descriptor.
        rustix::io::ioctl_fionbio(&master, true).map_err(std::io::Error::from)?;

        let pid = pair.master.tty_name().context("a terminal without a name");
        let pid = pid.and_then(|path| start_program(&spec.command, &spec.cwd, &path));
        let pid = pid.map_err(SessionError::Pty)?;
        // The terminal only reports its end if we do not hold it open.
        drop(pair);

        let group = Group {
            whole: whole.then(|| Whole::new(pid, BTreeMap::new(), None)),
            ..Group::default()
        };
        let threads = Threads::new(pid, group, output, input);
        let (pty, started) = match threads {
            Ok(threads) => threads.start(Some(master.into()), None),
            Err(error) => {
                let _ = kill_process_group(pid, Signal::KILL);
                let _ = waitid(WaitId::Pid(pid), WaitIdOptions::EXITED);
                return Err(error.into());
            }
        };
        if let Err(error) = started {
            pty.kill();
            return Err(error.into());
        }
        Ok(pty)
    }

    /// Only while frozen.
    pub fn save(&self) -> Saved {
        let group = lock(&self.shared.group);
        Saved {
            pid: self.shared.pid.as_raw_nonzero().get(),
            master: self.descriptor(),
            reaped: group.reaped,
            kill_requested: group.kill_requested,
            kill_pending: group.kill_pending,
            whole: group.whole.as_ref().map(|whole| SavedWhole {
                known: whole.family.known().clone(),
                ending: whole.ending.as_ref().map(|ending| {
                    let left = ending.deadline.saturating_duration_since(Instant::now());
                    SavedEnding {
                        left: left.as_millis() as u64,
                        asked: ending.asked.clone(),
                        late: ending.late.is_some(),
                    }
                }),
            }),
        }
    }

    pub fn exit_code(&self) -> Option<i32> {
        self.shared.exit.get().copied().flatten()
    }

    pub fn descriptor(&self) -> Option<RawFd> {
        lock(&self.shared.master).as_ref().map(AsRawFd::as_raw_fd)
    }

    pub fn resize(&self, size: PtySize) -> Result<()> {
        match &*lock(&self.shared.master) {
            Some(master) => {
                let size = Winsize {
                    ws_row: size.rows,
                    ws_col: size.cols,
                    ws_xpixel: size.pixel_width,
                    ws_ypixel: size.pixel_height,
                };
                Ok(tcsetwinsize(master, size).map_err(std::io::Error::from)?)
            }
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

    pub fn stop(&self) {
        self.shared.end(STOP_GRACE);
    }

    /// Of a whole session, all that the program started and is running. `None`
    /// for others, or once the program ended.
    pub fn members(&self, table: &mut Table) -> Option<Vec<Member>> {
        let mut group = lock(&self.shared.group);
        let whole = group.whole.as_mut().filter(|whole| !whole.exited)?;
        whole.family.look(table);
        Some(whole.family.members().collect())
    }

    /// Remembers what the program of a whole session started. Returns `false` for
    /// others, or once the program ended.
    pub fn track(&self, table: &mut Table) -> bool {
        let mut group = lock(&self.shared.group);
        let whole = group.whole.as_mut().filter(|whole| !whole.exited);
        whole.is_some_and(|whole| {
            whole.family.track(table);
            true
        })
    }

    /// An interactive shell ignores SIGTERM until it is about to run a command.
    pub fn is_prepared(&self) -> bool {
        members::term(self.shared.pid) != Term::Ignores
    }

    pub fn leader(&self) -> Pid {
        self.shared.pid
    }

    /// Whether `pid` runs in this terminal. The process of the session is the
    /// leader of a session of its own, so its pid is the id of that session and
    /// all that it starts has it, except for what leaves the terminal.
    pub fn has_process(&self, pid: u32) -> bool {
        // Without a pid the system would answer about this very process.
        let pid = i32::try_from(pid).ok().and_then(Pid::from_raw);
        pid.is_some_and(|pid| members::is_in_session(pid, self.shared.pid))
    }
}

impl Shared {
    fn kill(self: &Arc<Self>) {
        if lock(&self.group).whole.is_some() {
            return self.end(KILL_GRACE);
        }
        let _gate = pass();
        let mut group = lock(&self.group);
        if group.reaped || group.kill_requested {
            return;
        }
        group.kill_requested = true;
        // Errors mean there is nobody left to signal.
        let _ = kill_process_group(self.pid, Signal::HUP);
        self.force_later(&mut group);
    }

    /// Sends SIGKILL after the grace period.
    fn force_later(self: &Arc<Self>, group: &mut Group) {
        let killer = self.clone();
        let name = format!("pty-k-{}", self.pid.as_raw_nonzero());
        let scheduled = spawn_thread(name, move || {
            std::thread::sleep(KILL_GRACE);
            let _gate = pass();
            let mut group = lock(&killer.group);
            // `kill_pending` kept the process from being reaped until now.
            let _ = kill_process_group(killer.pid, Signal::KILL);
            group.kill_pending = false;
            killer.group_changed.notify_all();
        });
        group.kill_pending = scheduled.is_ok();
        // Without a thread to wait for the grace period, force it now.
        if scheduled.is_err() {
            let _ = kill_process_group(self.pid, Signal::KILL);
        }
    }

    /// Asks all the processes of a whole session to end, and forces those that
    /// are left after `grace`. Asking again can only make it shorter.
    fn end(self: &Arc<Self>, grace: Duration) {
        let _gate = pass();
        let mut group = lock(&self.group);
        if group.reaped {
            return;
        }
        let Some(whole) = &mut group.whole else {
            return;
        };
        if let Some(ending) = &mut whole.ending {
            ending.deadline = ending.deadline.min(Instant::now() + grace);
            self.group_changed.notify_all();
            return;
        }
        whole.look();
        whole.ask(self.pid, grace, false);
        self.enforce_later(&mut group);
    }

    /// Makes the program of a whole session end by the deadline.
    fn enforce_later(self: &Arc<Self>, group: &mut Group) {
        let shared = self.clone();
        let name = format!("pty-k-{}", self.pid.as_raw_nonzero());
        if spawn_thread(name, move || shared.enforce()).is_ok() {
            return;
        }
        // Without a thread to wait for the deadline, force it now.
        if let Some(whole) = &mut group.whole {
            if let Some(ending) = &mut whole.ending {
                ending.deadline = Instant::now();
            }
            whole.look();
            whole.kill(self.pid);
        }
    }

    fn enforce(&self) {
        let leader = self.pid.as_raw_nonzero().get();
        loop {
            let deadline = {
                let _gate = pass();
                let mut group = lock(&self.group);
                let Some(whole) = group.whole.as_mut().filter(|whole| !whole.exited) else {
                    return;
                };
                // Also to know those that lose their parents meanwhile.
                whole.look();
                let Some(ending) = &mut whole.ending else {
                    return;
                };
                let deadline = ending.deadline;
                let ignores = members::term(self.pid) == Term::Ignores;
                if ignores && ending.may_be_lost {
                    ending.asked.remove(&leader);
                }
                if deadline <= Instant::now() {
                    whole.kill(self.pid);
                } else if ending.late.is_some_and(|late| late.elapsed() >= LATE_START) {
                    ending.late = None;
                    whole.ask(self.pid, STOP_GRACE, true);
                } else if ending.late.is_some() || !ignores && !ending.asked.contains(&leader) {
                    whole.ask(self.pid, STOP_GRACE, false);
                }
                deadline
            };
            let left = deadline.saturating_duration_since(Instant::now());
            let wait = if left.is_zero() {
                LEADER_CHECK
            } else {
                left.min(LEADER_CHECK)
            };
            let group = lock(&self.group);
            if group.whole.as_ref().is_some_and(|whole| !whole.exited) {
                drop(self.group_changed.wait_timeout(group, wait));
            }
        }
    }

    /// Ends what the program of a whole session left behind. While it is not
    /// reaped, no other session can have the same id.
    fn clear(&self, output: &Output) {
        let start = Instant::now();
        let mut forced = None;
        loop {
            {
                let _gate = pass();
                let mut group = lock(&self.group);
                let Some(whole) = &mut group.whole else {
                    return;
                };
                whole.look();
                if !std::mem::replace(&mut whole.exited, true) {
                    if !whole.is_empty() {
                        whole.ask(self.pid, STOP_GRACE, true);
                    }
                    self.group_changed.notify_all();
                }
                if whole.is_empty() {
                    return;
                }
                let ending = whole.ending.as_ref();
                if ending.is_none_or(|ending| ending.deadline <= Instant::now()) {
                    let forced = forced.get_or_insert_with(Instant::now);
                    let before = whole.family.known().clone();
                    let killed = whole.kill(self.pid);
                    whole.look();
                    let refused = !killed && *whole.family.known() == before;
                    if !whole.is_empty() && (forced.elapsed() > KILL_LIMIT || refused) {
                        // Stuck in the system, or of another user.
                        log::write("some processes of a service could not be ended");
                        return;
                    }
                }
            }
            // Most take only an instant, which is not worth telling.
            if start.elapsed() > LEADER_CHECK {
                output.ending();
            }
            std::thread::sleep(LEFT_CHECK);
        }
    }

    /// Lets the process go on after it stopped, as Claude Code does on Ctrl+Z:
    /// it leads the session, so there is no shell to run `fg`. The jobs that a
    /// shell stopped are in groups of their own, and stay as they are.
    fn resume(&self) {
        let _gate = pass();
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

fn wait_loop(shared: &Shared, input: &InputQueue, exit_guard: UnixStream, output: &Output) {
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

    // Until here what is left can still use the terminal.
    shared.clear(output);
    let _ = shared.exit.set(exit_code);
    input.close();
    drop(exit_guard);
    shared.wake_reader();

    loop {
        let gate = pass();
        let mut group = lock(&shared.group);
        if !group.kill_pending {
            let options = WaitIdOptions::EXITED;
            while let Err(Errno::INTR) = waitid(WaitId::Pid(shared.pid), options) {}
            group.reaped = true;
            return;
        }
        // The killer has to pass too.
        drop(gate);
        drop(
            shared
                .group_changed
                .wait_while(group, |group| group.kill_pending)
                .unwrap_or_else(PoisonError::into_inner),
        );
    }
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
            let _gate = pass();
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
        let _gate = pass();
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
    let _gate = pass();
    lock(&shared.master).take();
    output.finish(exit_code);
}

fn write_loop(input: &InputQueue, mut master: &File, exited: &UnixStream) {
    let mut chunk = vec![0; IO_CHUNK];
    while let Some(len) = input.peek(&mut chunk) {
        let gate = pass();
        match master.write(&chunk[..len]) {
            Ok(written) => input.consume(written),
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                drop(gate);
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
