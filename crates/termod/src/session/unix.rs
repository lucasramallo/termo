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
//! program. Then all its processes are ended, and not just a group: a shell with
//! job control gives each job a group of its own.

use std::collections::BTreeSet;
use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{
    Arc, Condvar, Mutex, OnceLock, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard,
};
use std::time::{Duration, Instant};

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::io::Errno;
use rustix::process::{Pid, Signal, WaitId, WaitIdOptions, kill_process_group, waitid};
use rustix::termios::{Winsize, tcsetwinsize};
use serde::{Deserialize, Serialize};

use crate::{handoff, log, members};

use super::{IO_CHUNK, InputQueue, Output, Result, SessionError, lock, spawn_thread};

const KILL_GRACE: Duration = Duration::from_secs(2);

/// For a whole session to end by itself once it was asked to.
const STOP_GRACE: Duration = Duration::from_secs(10);

/// For the system to end processes after SIGKILL, if they are stuck in it.
const KILL_LIMIT: Duration = Duration::from_secs(5);

/// Between two looks at what is left of a whole session.
const LEFT_CHECK: Duration = Duration::from_millis(20);

/// Between two looks at a program that is taking long to end.
const LEADER_CHECK: Duration = Duration::from_millis(100);

/// Between two times that a process is resumed, for one that keeps stopping.
const RESUME_INTERVAL: Duration = Duration::from_millis(100);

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
}

#[derive(Serialize, Deserialize)]
struct SavedEnding {
    /// Until SIGKILL, in milliseconds.
    left: u64,
    asked: BTreeSet<i32>,
}

/// The three threads of a session, before they start.
pub struct Threads {
    shared: Arc<Shared>,
    /// The terminal as another engine left it, open until the threads start.
    left: Option<RawFd>,
    /// For the reader and the writer. `None` once all the output was read.
    master: Option<(File, File)>,
    reader_woken: UnixStream,
    /// Tells `exited` when it is dropped.
    exit_guard: UnixStream,
    exited: UnixStream,
    output: Arc<Output>,
    input: Arc<InputQueue>,
}

struct Shared {
    pid: Pid,
    /// Only for resizing; `None` once the process has exited.
    master: Mutex<Option<OwnedFd>>,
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

#[derive(Default)]
struct Whole {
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
}

impl Group {
    /// How the program of a whole session is being ended, until it does.
    fn leader_ending(&mut self) -> Option<&mut Ending> {
        let whole = self.whole.as_mut().filter(|whole| !whole.exited)?;
        whole.ending.as_mut()
    }
}

impl Ending {
    fn within(grace: Duration) -> Self {
        Self {
            deadline: Instant::now() + grace,
            asked: BTreeSet::new(),
        }
    }

    /// Sends SIGTERM to all that did not get it yet.
    fn ask(&mut self, session: Pid) {
        let mut members = members::of(session);
        // First the shell, or it could go on to its next command.
        members.sort_by_key(|pid| *pid != session);
        for pid in members {
            // A shell ignores it until it is about to run the command, and is
            // asked again later.
            if pid == session && members::ignores_term(pid) {
                continue;
            }
            if self.asked.insert(pid.as_raw_nonzero().get()) {
                let _ = members::signal(pid, session, Signal::TERM);
                // One that is stopped would not notice.
                let _ = members::signal(pid, session, Signal::CONT);
            }
        }
    }
}

/// Returns whether there was anyone to signal.
fn kill_all(session: Pid) -> bool {
    let members = members::of(session).into_iter();
    // Not `any`, which would stop at the first one.
    let killed = members.filter(|pid| members::signal(*pid, session, Signal::KILL).is_ok());
    killed.count() > 0
}

impl Threads {
    fn new(
        pid: Pid,
        master: Option<(OwnedFd, File, File)>,
        group: Group,
        output: Arc<Output>,
        input: Arc<InputQueue>,
    ) -> std::io::Result<Self> {
        let (reader_wake, reader_woken) = UnixStream::pair()?;
        reader_wake.set_nonblocking(true)?;
        reader_woken.set_nonblocking(true)?;
        // Becomes readable forever once the wait thread drops its end.
        let (exit_guard, exited) = UnixStream::pair()?;
        let (master, files) = match master {
            Some((master, reader, writer)) => (Some(master), Some((reader, writer))),
            None => (None, None),
        };
        Ok(Self {
            shared: Arc::new(Shared {
                pid,
                master: Mutex::new(master),
                paused: AtomicBool::new(false),
                exit: OnceLock::new(),
                reader_wake,
                group: Mutex::new(group),
                group_changed: Condvar::new(),
            }),
            left: None,
            master: files,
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
        let pid = pid.ok_or_else(|| anyhow::anyhow!("invalid process"))?;
        let master = match saved.master {
            Some(master) => Some(copies(handoff::copy(master)?.as_fd())?),
            None => None,
        };
        let group = Group {
            kill_requested: saved.kill_requested,
            kill_pending: saved.kill_pending,
            reaped: saved.reaped,
            whole: saved.whole.as_ref().map(|whole| Whole {
                ending: whole.ending.as_ref().map(|ending| Ending {
                    deadline: Instant::now() + Duration::from_millis(ending.left).min(STOP_GRACE),
                    asked: ending.asked.clone(),
                }),
                exited: false,
            }),
        };
        let mut threads = Self::new(pid, master, group, output, input)?;
        threads.left = saved.master;
        if saved.reaped {
            let _ = threads.shared.exit.set(exit_code);
            threads.input.close();
            threads.output.gone.send_replace(true);
        }
        Ok(threads)
    }

    /// Dropping the terminal does not end the process: that is up to the caller.
    pub fn start(self) -> (Pty, std::io::Result<()>) {
        let Self {
            shared,
            left,
            master,
            reader_woken,
            exit_guard,
            exited,
            output,
            input,
        } = self;
        // SAFETY: nothing else in this process owns it.
        drop(left.map(|left| unsafe { OwnedFd::from_raw_fd(left) }));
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
            started = spawn_thread(name("x"), move || {
                wait_loop(&shared, &queue, exit_guard, &result);
                result.gone.send_replace(true);
            });
        }
        if let Some((reader, writer)) = master {
            let read = name("r");
            let write = name("w");
            started = started
                .and_then(|()| {
                    spawn_thread(read, move || {
                        read_loop(&shared, &reader, &reader_woken, &output)
                    })
                })
                .and_then(|()| spawn_thread(write, move || write_loop(&input, &writer, &exited)));
        }
        (pty, started)
    }
}

/// One descriptor to resize, one to read and one to write.
fn copies(master: BorrowedFd) -> std::io::Result<(OwnedFd, File, File)> {
    let copy = || master.try_clone_to_owned();
    Ok((copy()?, copy()?.into(), copy()?.into()))
}

impl Pty {
    pub fn spawn(
        command: CommandBuilder,
        size: PtySize,
        whole: bool,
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
        let master = copies(unsafe { BorrowedFd::borrow_raw(fd) })?;
        // Shared by every duplicate of the descriptor.
        rustix::io::ioctl_fionbio(&master.0, true).map_err(std::io::Error::from)?;

        let child = pair
            .slave
            .spawn_command(command)
            .map_err(SessionError::Pty)?;
        // The terminal only reports its end if we do not hold it open.
        drop(pair);
        let pid = child
            .process_id()
            .and_then(|pid| Pid::from_raw(pid as i32))
            .expect("a running child has a pid");
        // Dropping it does nothing. From here on only the pid is used, which is
        // all that is left after another engine took over.
        drop(child);

        let group = Group {
            whole: whole.then(Whole::default),
            ..Group::default()
        };
        let threads = Threads::new(pid, Some(master), group, output, input);
        let (pty, started) = match threads {
            Ok(threads) => threads.start(),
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
                ending: whole.ending.as_ref().map(|ending| {
                    let left = ending.deadline.saturating_duration_since(Instant::now());
                    SavedEnding {
                        left: left.as_millis() as u64,
                        asked: ending.asked.clone(),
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

    /// The program, which leads the session.
    pub fn leader(&self) -> Pid {
        self.shared.pid
    }

    /// Whether `pid` runs in this terminal. portable-pty makes the process the
    /// leader of a session of its own, so its pid is the id of that session and
    /// all that it starts has it, except for what leaves the terminal.
    pub fn has_process(&self, pid: u32) -> bool {
        // Without a pid the system would answer about this very process.
        let pid = i32::try_from(pid).ok().and_then(Pid::from_raw);
        pid.is_some_and(|pid| members::is_member(pid, self.shared.pid))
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
        let mut new = Ending::within(grace);
        if let Some(ending) = &mut whole.ending {
            ending.deadline = ending.deadline.min(new.deadline);
            self.group_changed.notify_all();
            return;
        }
        new.ask(self.pid);
        whole.ending = Some(new);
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
        if let Some(ending) = group.whole.as_mut().and_then(|whole| whole.ending.as_mut()) {
            ending.deadline = Instant::now();
        }
        kill_all(self.pid);
    }

    fn enforce(&self) {
        let leader = self.pid.as_raw_nonzero().get();
        let mut group = lock(&self.group);
        while let Some(ending) = group.leader_ending() {
            let late = ending.deadline <= Instant::now();
            let mut wait = ending.deadline.saturating_duration_since(Instant::now());
            if late || !ending.asked.contains(&leader) {
                wait = LEADER_CHECK;
                // The gate comes first.
                drop(group);
                {
                    let _gate = pass();
                    let mut group = lock(&self.group);
                    match group.leader_ending() {
                        Some(_) if late => drop(kill_all(self.pid)),
                        Some(ending) if !members::ignores_term(self.pid) => ending.ask(self.pid),
                        _ => {}
                    }
                }
                group = lock(&self.group);
            }
            let waited = self.group_changed.wait_timeout(group, wait);
            group = waited.unwrap_or_else(PoisonError::into_inner).0;
        }
    }

    /// Ends what the program of a whole session left behind. While it is not
    /// reaped, no other session can have the same id.
    fn clear(&self, output: &Output) {
        let start = Instant::now();
        {
            let _gate = pass();
            let mut group = lock(&self.group);
            let Some(whole) = &mut group.whole else {
                return;
            };
            whole.exited = true;
            if !members::of(self.pid).is_empty() {
                let ending = whole
                    .ending
                    .get_or_insert_with(|| Ending::within(STOP_GRACE));
                ending.ask(self.pid);
            }
            self.group_changed.notify_all();
        }
        let mut forced = None;
        while !members::of(self.pid).is_empty() {
            {
                let _gate = pass();
                let group = lock(&self.group);
                let ending = group.whole.as_ref().and_then(|whole| whole.ending.as_ref());
                if ending.is_none_or(|ending| ending.deadline <= Instant::now()) {
                    let forced = forced.get_or_insert_with(Instant::now);
                    let killed = kill_all(self.pid);
                    if forced.elapsed() > KILL_LIMIT || !killed && !members::of(self.pid).is_empty()
                    {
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
