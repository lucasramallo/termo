//! A process running in a pseudo terminal.

use std::collections::{BTreeMap, VecDeque};
use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, PoisonError};
#[cfg(unix)]
use std::time::Instant;

use bytes::Bytes;
use portable_pty::PtySize;
#[cfg(unix)]
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

#[cfg(unix)]
use crate::handoff::{Blob, Snapshot, Writer};
use crate::history::{History, Replay};
use crate::lock;
#[cfg(unix)]
use crate::members;
#[cfg(unix)]
use crate::modes::ModeTracker;
use crate::protocol::{SessionKind, SessionStatus};

#[cfg(any(windows, test))]
#[path = "session/cursor_query.rs"]
mod cursor_query;
#[cfg(unix)]
#[path = "session/unix.rs"]
mod sys;
#[cfg(unix)]
pub use sys::freeze;
#[cfg(windows)]
#[path = "session/windows.rs"]
mod sys;

/// Output kept per session.
pub const HISTORY_CAP: usize = 2 * 1024 * 1024;

/// Input accepted but not yet read by the process. It fits two frames of the
/// largest size, so only a process that stopped reading ever reaches it.
pub const INPUT_CAP: usize = 16 * 1024 * 1024;

const IO_CHUNK: usize = 64 * 1024;

pub type Env = BTreeMap<OsString, OsString>;

/// Program to run, with its complete environment (nothing is inherited).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub env: Env,
}

#[derive(Debug, Clone)]
pub struct SpawnSpec {
    pub command: CommandSpec,
    pub cwd: PathBuf,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, thiserror::Error)]
pub enum SessionError {
    #[error("working directory does not exist: {0}")]
    CwdMissing(PathBuf),
    #[error("terminal error: {0:#}")]
    Pty(anyhow::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

pub type Result<T, E = SessionError> = std::result::Result<T, E>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WriteError {
    #[error("the process is not reading its input and the queue is full")]
    QueueFull,
    #[error("the process has exited")]
    Exited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionTick {
    /// Offset right after the last byte of output.
    pub end: u64,
    pub status: SessionStatus,
    /// `128 + signal` when a signal ended the process. `None` while running, or
    /// if the system could not tell.
    pub exit_code: Option<i32>,
    /// The program of a service ended, and what it left is being ended too.
    pub ending: bool,
}

/// A function that bash takes from this variable, even as a login shell.
#[cfg(unix)]
const CODEX_FUNCTION_VAR: &str = "BASH_FUNC_codex%%";

/// Runs Codex without the server that all the terminals share, whose hooks do
/// not know the session. Only for what opens its interface, and only if this
/// version of Codex has the option. A prompt of one word looks like a command,
/// and so does the value of an option: that only costs the status.
#[cfg(unix)]
const CODEX_FUNCTION: &str = r#"() {
  local arg
  case "${1-}" in
    '' | -* | resume | fork | *[[:space:]]*) ;;
    *) command codex "$@"; return ;;
  esac
  for arg in "$@"; do
    case "$arg" in
      --) break ;;
      --no-daemon | --remote | --remote=* | \
        queue | remote-control | exec | mcp | app-server) command codex "$@"; return ;;
    esac
  done
  if type -P codex >/dev/null; then
    case "$(command codex --help 2>/dev/null </dev/null)" in
      *--no-daemon*) command codex --no-daemon "$@"; return ;;
    esac
  fi
  command codex "$@"
}"#;

/// Runs an agent and then leaves a terminal like any other in its place, in
/// whatever shell the person uses. Fish gives a meaning to backslashes, so there
/// are none. Ctrl+C is for the agent, which starts without the trap. An agent may
/// leave the terminal as it was using it.
#[cfg(unix)]
macro_rules! then_shell {
    ($agent:literal, $run:literal) => {
        concat!(
            "exec sh -c 'trap : INT QUIT; modes=$(stty -g); ",
            $run,
            "; code=$?; stty \"$modes\"; ",
            "test -z \"$TERMO_HOOK\" || \"$TERMO_HOOK\" ended ",
            $agent,
            " $code 2>/dev/null; exec \"${SHELL:-/bin/bash}\" -l'"
        )
    };
}

#[cfg(unix)]
const RUN_CLAUDE: &str = then_shell!("claude", "command claude");

/// With the id in the place of `CONVERSATION`.
#[cfg(unix)]
const RUN_RESUMED_CLAUDE: &str = then_shell!("claude", "command claude --resume CONVERSATION");

#[cfg(unix)]
const RUN_CODEX: &str = then_shell!("codex", "command codex");

/// Like [`CODEX_FUNCTION`].
#[cfg(unix)]
const RUN_OWN_CODEX: &str = then_shell!(
    "codex",
    "case \"$(command codex --help 2>/dev/null </dev/null)\" in \
     *--no-daemon*) command codex --no-daemon ;; *) command codex ;; esac"
);

/// Builds the command for `kind` from the environment of the engine.
/// `codex_own_process` is the setting, which does nothing on Windows.
pub fn command_for(kind: SessionKind, env: &Env, codex_own_process: bool) -> CommandSpec {
    let (program, args) = program_for(kind, env, codex_own_process);
    #[cfg_attr(windows, allow(unused_mut))]
    let mut env = session_env(env);
    #[cfg(unix)]
    if codex_own_process {
        env.insert(CODEX_FUNCTION_VAR.into(), CODEX_FUNCTION.into());
    }
    CommandSpec {
        program,
        args: args.iter().map(Into::into).collect(),
        env,
    }
}

/// Whether it can be the id of a conversation, and is safe in a command line.
pub fn is_conversation(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && !id.starts_with('-')
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Builds the command that opens Claude Code in a conversation from before,
/// which has to be [one](is_conversation).
pub fn resume_command(conversation: &str, env: &Env) -> CommandSpec {
    let mut command = command_for(SessionKind::Claude, env, false);
    #[cfg(unix)]
    {
        let run = RUN_RESUMED_CLAUDE.replace("CONVERSATION", conversation);
        *command.args.last_mut().expect("it has a script") = run.into();
    }
    #[cfg(windows)]
    command
        .args
        .extend(["--resume".into(), conversation.into()]);
    command
}

/// Builds the command of a service, which ends along with it.
pub fn service_command(command: &str, env: &Env) -> CommandSpec {
    let (program, mut args) = service_shell(env);
    #[cfg(unix)]
    let script = {
        let shell = std::path::Path::new(&program).file_name();
        let shell = shell.and_then(OsStr::to_str).unwrap_or_default();
        if TRAPPING_SHELLS.contains(&shell) {
            format!("{TRAP_TERM}\n{command}")
        } else {
            command.into()
        }
    };
    // Otherwise it only tells whether the last command worked.
    #[cfg(windows)]
    let script = format!("{command}\nexit $LASTEXITCODE");
    args.push(script.into());
    CommandSpec {
        program,
        args,
        env: session_env(env),
    }
}

/// An interactive shell ignores SIGTERM, and would go on to the next command of
/// a list when only the current one ends.
#[cfg(unix)]
const TRAP_TERM: &str = "trap 'exit 143' TERM";

/// The others either end on SIGTERM or have another syntax.
#[cfg(unix)]
const TRAPPING_SHELLS: [&str; 7] = ["bash", "zsh", "sh", "dash", "ash", "ksh", "mksh"];

/// `-i` as in [`program_for`].
#[cfg(unix)]
pub fn service_shell(env: &Env) -> (OsString, Vec<OsString>) {
    let args = ["-l", "-i", "-c"].map(Into::into);
    (login_shell(env), args.into())
}

#[cfg(windows)]
pub fn service_shell(env: &Env) -> (OsString, Vec<OsString>) {
    let args = ["-NoLogo", "-Command"].map(Into::into);
    (powershell(env).into(), args.into())
}

/// The environment of the engine as a session gets it.
pub fn session_env(env: &Env) -> Env {
    let mut env: Env = env
        .iter()
        .filter(|(name, _)| !is_private_var(name))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    for (name, value) in [
        ("TERM", "xterm-256color"),
        ("COLORTERM", "truecolor"),
        ("TERM_PROGRAM", "termo"),
    ] {
        env.insert(name.into(), value.into());
    }
    env
}

/// Variables about how the engine itself was started, or about the terminal
/// that the app was opened from.
fn is_private_var(name: &OsStr) -> bool {
    let name = name.to_string_lossy();
    // Variable names are case insensitive on Windows.
    #[cfg(windows)]
    let name = name.to_uppercase();
    name.starts_with("TERMO_")
        || [
            "ELECTRON_RUN_AS_NODE",
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            "CHROME_DESKTOP",
            "TMUX",
            "TMUX_PANE",
            "VTE_VERSION",
            "KITTY_WINDOW_ID",
            "TERM_PROGRAM_VERSION",
            // Of the session that the engine was started from, if any.
            #[cfg(unix)]
            CODEX_FUNCTION_VAR,
        ]
        .contains(&&*name)
}

#[cfg(unix)]
fn login_shell(env: &Env) -> OsString {
    env.get(OsStr::new("SHELL"))
        .filter(|shell| !shell.is_empty())
        .cloned()
        .unwrap_or_else(|| "/bin/bash".into())
}

/// Services have a command of their own, see [`service_command`], and logs come
/// from Docker.
#[cfg(unix)]
fn program_for(
    kind: SessionKind,
    env: &Env,
    codex_own_process: bool,
) -> (OsString, &'static [&'static str]) {
    // Agents are often installed by version managers set up in the shell's
    // interactive startup files, hence `-i`.
    let args: &[&str] = match kind {
        SessionKind::Shell | SessionKind::Service | SessionKind::Logs => &["-l"],
        SessionKind::Claude => &["-l", "-i", "-c", RUN_CLAUDE],
        SessionKind::Codex if codex_own_process => &["-l", "-i", "-c", RUN_OWN_CODEX],
        SessionKind::Codex => &["-l", "-i", "-c", RUN_CODEX],
    };
    (login_shell(env), args)
}

#[cfg(windows)]
fn powershell(env: &Env) -> &'static str {
    let has_pwsh = env
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("PATH"))
        .is_some_and(|(_, path)| {
            std::env::split_paths(path).any(|dir| dir.join("pwsh.exe").is_file())
        });
    if has_pwsh {
        "pwsh.exe"
    } else {
        "powershell.exe"
    }
}

#[cfg(windows)]
fn program_for(
    kind: SessionKind,
    env: &Env,
    _codex_own_process: bool,
) -> (OsString, &'static [&'static str]) {
    match kind {
        SessionKind::Shell | SessionKind::Service | SessionKind::Logs => {
            (powershell(env).into(), &["-NoLogo"])
        }
        // Leaves a prompt when the agent ends.
        SessionKind::Claude => ("cmd.exe".into(), &["/k", "claude"]),
        SessionKind::Codex => ("cmd.exe".into(), &["/k", "codex"]),
    }
}

/// A session as one engine leaves it to the next.
#[cfg(unix)]
#[derive(Serialize, Deserialize)]
pub struct Saved {
    history: Blob,
    /// The modes at the start of the history.
    modes: ModeTracker,
    /// Offset of the end of the output.
    end: u64,
    input: Blob,
    /// All the output was read.
    finished: bool,
    /// Only if `finished` or if the process was reaped. Otherwise the system
    /// still knows it.
    exit_code: Option<i32>,
    process: sys::Saved,
}

/// The contents of a session, which may still turn out to be of no use.
#[cfg(unix)]
pub struct Restored<'a> {
    history: History,
    input: VecDeque<u8>,
    saved: &'a Saved,
}

/// A session ready to go on. Unlike a [`PtySession`], dropping it does nothing
/// to the process.
#[cfg(unix)]
pub struct Adopted {
    output: Arc<Output>,
    input: Arc<InputQueue>,
    threads: sys::Threads,
}

#[cfg(unix)]
impl Saved {
    pub fn restore(&self, snapshot: &Snapshot) -> anyhow::Result<Restored<'_>> {
        let data = snapshot.blob(&self.history)?;
        let history = History::from_parts(HISTORY_CAP, self.modes.clone(), data, self.end);
        Ok(Restored {
            history: history.ok_or_else(|| anyhow::anyhow!("history before the start"))?,
            input: snapshot.blob(&self.input)?.to_vec().into(),
            saved: self,
        })
    }

    /// For one that could not be [adopted](Restored::adopt), and will not be.
    pub fn give_up(&self) {
        self.process.hang_up();
    }
}

#[cfg(unix)]
impl Restored<'_> {
    /// Takes nothing yet: until the start another engine can still go on.
    pub fn adopt(self) -> anyhow::Result<Adopted> {
        let Saved {
            finished,
            exit_code,
            process,
            ..
        } = self.saved;
        let (finished, exit_code) = (*finished, *exit_code);
        let status = if finished {
            SessionStatus::Exited
        } else {
            SessionStatus::Running
        };
        let output = Arc::new(Output {
            tick: watch::Sender::new(SessionTick {
                end: self.history.end(),
                status,
                exit_code: exit_code.filter(|_| finished),
                ending: false,
            }),
            history: Mutex::new(self.history),
            gone: watch::Sender::new(false),
        });
        let input = Arc::new(InputQueue::default());
        lock(&input.state).data = self.input;
        let threads = sys::Threads::adopt(process, exit_code, output.clone(), input.clone())?;
        Ok(Adopted {
            output,
            input,
            threads,
        })
    }
}

#[cfg(unix)]
impl Adopted {
    /// Until `patience` it waits for the system to have what it needs.
    pub fn start(self, patience: Instant) -> Arc<PtySession> {
        let (pty, started) = self.threads.start(None, Some(patience));
        if let Err(error) = started {
            crate::log::write(format_args!("session lost: {error}"));
            pty.kill();
        }
        Arc::new(PtySession {
            output: self.output,
            input: self.input,
            pty,
        })
    }
}

/// A process in a pseudo terminal. Dropping it is the same as [`kill`].
///
/// [`kill`]: PtySession::kill
pub struct PtySession {
    output: Arc<Output>,
    input: Arc<InputQueue>,
    pty: sys::Pty,
}

impl PtySession {
    pub fn spawn(spec: SpawnSpec) -> Result<Arc<Self>> {
        Self::spawn_with(spec, false)
    }

    /// One that lasts as long as its program: what that leaves running is ended
    /// before the end is told.
    pub fn spawn_service(spec: SpawnSpec) -> Result<Arc<Self>> {
        Self::spawn_with(spec, true)
    }

    fn spawn_with(spec: SpawnSpec, whole: bool) -> Result<Arc<Self>> {
        if !spec.cwd.is_dir() {
            return Err(SessionError::CwdMissing(spec.cwd));
        }
        let output = Arc::new(Output::new());
        let input = Arc::new(InputQueue::default());
        let pty = sys::Pty::spawn(&spec, whole, output.clone(), input.clone())?;
        Ok(Arc::new(Self { output, input, pty }))
    }

    /// Queues input for the process, in order, and returns immediately. Data
    /// that would take the queue past [`INPUT_CAP`] is refused as a whole.
    pub fn write(&self, data: Bytes) -> Result<(), WriteError> {
        self.input.push(&data)
    }

    /// Tells the program that the terminal lost the focus, if it asked to know.
    pub fn blur(&self) {
        if lock(&self.output.history).reports_focus() {
            // One that exited, or that reads nothing, has no use for it.
            let _ = self.write(Bytes::from_static(b"\x1b[O"));
        }
    }

    /// Does nothing after the process has exited.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        self.pty.resize(pty_size(cols, rows))
    }

    /// Asks the process group to end and forces it after two seconds. Returns
    /// immediately; the end is reported through [`subscribe`] and [`gone`].
    ///
    /// Does nothing once the process has exited: background jobs that it left
    /// behind are not signalled, because its process group may already belong
    /// to somebody else.
    ///
    /// [`subscribe`]: PtySession::subscribe
    /// Of a service it ends all the processes, and not only the group.
    ///
    /// [`gone`]: PtySession::gone
    pub fn kill(&self) {
        self.pty.kill();
    }

    /// Asks a service to end and forces it after ten seconds, with all that it
    /// started. Does nothing to other sessions, except on Windows, where it is
    /// the same as [`kill`](Self::kill).
    pub fn stop(&self) {
        self.pty.stop();
    }

    /// Remembers what a service started, to find it even after it loses its
    /// parent. Returns `false` for other sessions, or once the program ended.
    #[cfg(unix)]
    pub fn track(&self, table: &mut members::Table) -> bool {
        self.pty.track(table)
    }

    /// All that a service started and is running. `None` for other sessions, or
    /// once its program ended.
    #[cfg(unix)]
    pub fn members(&self, table: &mut members::Table) -> Option<Vec<members::Member>> {
        self.pty.members(table)
    }

    /// Whether the shell of a service got to its command. May be `false` for
    /// longer if the command itself ignores SIGTERM.
    #[cfg(unix)]
    pub fn is_prepared(&self) -> bool {
        self.pty.is_prepared()
    }

    /// The process that leads the terminal, which may have ended.
    #[cfg(unix)]
    pub fn leader(&self) -> rustix::process::Pid {
        self.pty.leader()
    }

    /// The last bytes that were printed.
    #[cfg(unix)]
    pub fn recent(&self, max: usize) -> Bytes {
        let history = lock(&self.output.history);
        let from = history.end().saturating_sub(max as u64);
        history.read_from(from.max(history.start()), max).1
    }

    /// Whether the process `pid` runs in this terminal.
    #[cfg(unix)]
    pub fn has_process(&self, pid: u32) -> bool {
        self.pty.has_process(pid)
    }

    /// Only while [frozen](freeze). Input that arrives later is not included.
    #[cfg(unix)]
    pub fn save(&self, writer: &mut Writer) -> std::io::Result<Saved> {
        let tick = *self.output.tick.borrow();
        let finished = tick.status == SessionStatus::Exited;
        let process = self.pty.save();
        let exit_code = if finished {
            tick.exit_code
        } else {
            self.pty.exit_code()
        };
        let history = lock(&self.output.history);
        let (modes, data) = history.parts();
        let input = lock(&self.input.state);
        let (front, back) = input.data.as_slices();
        Ok(Saved {
            history: writer.blob(&data)?,
            modes: modes.clone(),
            end: history.end(),
            input: writer.blob(&[front, back])?,
            finished,
            exit_code: exit_code.filter(|_| finished || process.reaped),
            process,
        })
    }

    /// The terminal, for the next engine. `None` once all was read from it.
    #[cfg(unix)]
    pub fn descriptor(&self) -> Option<std::os::fd::RawFd> {
        self.pty.descriptor()
    }

    /// While paused the output is left in the terminal, which ends up blocking
    /// the process. Output left when the process exits is read even if paused.
    pub fn set_paused(&self, paused: bool) {
        self.pty.set_paused(paused);
    }

    /// The receiver starts with the current state already seen: look at
    /// `borrow()` before the first `changed()`. Once the status is `Exited`,
    /// all the output is available and `end` no longer changes.
    pub fn subscribe(&self) -> watch::Receiver<SessionTick> {
        self.output.tick.subscribe()
    }

    /// Waits until the process has exited and a pending [`kill`] was carried
    /// through, which needs this program to stay alive.
    ///
    /// [`kill`]: PtySession::kill
    pub async fn gone(&self) {
        // Fails only without a sender, and `self` keeps it.
        let _ = self.output.gone.subscribe().wait_for(|gone| *gone).await;
    }

    /// Whether [`gone`](Self::gone) would return at once.
    pub fn is_gone(&self) -> bool {
        *self.output.gone.borrow()
    }

    /// See [`History::replay`]. Comes with the offset of the end of the output.
    pub fn replay(&self) -> (Replay, u64) {
        let history = lock(&self.output.history);
        (history.replay(), history.end())
    }

    /// See [`History::read_from`].
    pub fn read_from(&self, offset: u64, max: usize) -> (u64, Bytes) {
        lock(&self.output.history).read_from(offset, max)
    }

    /// The output from `offset` or, if that was dropped, from where a replay
    /// would start.
    pub fn read_or_replay(&self, offset: u64, max: usize) -> (Option<Replay>, u64, Bytes) {
        let history = lock(&self.output.history);
        let replay = (offset < history.start()).then(|| history.replay());
        let offset = replay.as_ref().map_or(offset, |replay| replay.start);
        let (offset, data) = history.read_from(offset, max);
        (replay, offset, data)
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        self.pty.kill();
    }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        ..PtySize::default()
    }
}

fn spawn_thread(name: String, body: impl FnOnce() + Send + 'static) -> std::io::Result<()> {
    std::thread::Builder::new().name(name).spawn(body)?;
    Ok(())
}

struct Output {
    history: Mutex<History>,
    /// Written only by the reader thread, so ticks are always in order. Only
    /// `ending` comes from the wait thread.
    tick: watch::Sender<SessionTick>,
    /// Set by the wait thread when it is done. See [`PtySession::gone`].
    gone: watch::Sender<bool>,
}

impl Output {
    fn new() -> Self {
        Self {
            history: Mutex::new(History::new(HISTORY_CAP)),
            tick: watch::Sender::new(SessionTick {
                end: 0,
                status: SessionStatus::Running,
                exit_code: None,
                ending: false,
            }),
            gone: watch::Sender::new(false),
        }
    }

    fn push(&self, bytes: &[u8]) {
        let end = {
            let mut history = lock(&self.history);
            history.push(bytes);
            history.end()
        };
        self.tick.send_modify(|tick| tick.end = end);
    }

    #[cfg(unix)]
    fn ending(&self) {
        self.tick
            .send_if_modified(|tick| !std::mem::replace(&mut tick.ending, true));
    }

    fn finish(&self, exit_code: Option<i32>) {
        self.tick.send_modify(|tick| {
            tick.status = SessionStatus::Exited;
            tick.exit_code = exit_code;
        });
    }
}

/// Input waiting for the writer thread.
#[derive(Default)]
struct InputQueue {
    state: Mutex<InputState>,
    changed: Condvar,
}

#[derive(Default)]
struct InputState {
    /// A single buffer, so that many tiny writes cost no more than their size.
    data: VecDeque<u8>,
    closed: bool,
}

impl InputQueue {
    fn push(&self, data: &[u8]) -> Result<(), WriteError> {
        let mut state = lock(&self.state);
        if state.closed {
            return Err(WriteError::Exited);
        }
        if state.data.len() + data.len() > INPUT_CAP {
            return Err(WriteError::QueueFull);
        }
        state.data.extend(data);
        self.changed.notify_one();
        Ok(())
    }

    /// Waits for input and copies the beginning of it into `chunk`. The data
    /// stays queued until [`consume`](Self::consume). `None` means closed.
    fn peek(&self, chunk: &mut [u8]) -> Option<usize> {
        let mut state = lock(&self.state);
        loop {
            if state.closed {
                return None;
            }
            if !state.data.is_empty() {
                // Reading from a slice of `u8` cannot fail.
                return state.data.as_slices().0.read(chunk).ok();
            }
            state = self
                .changed
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn consume(&self, len: usize) {
        let mut state = lock(&self.state);
        // Closing discards the data, possibly while a write was in progress.
        let len = len.min(state.data.len());
        state.data.drain(..len);
        if state.data.is_empty() {
            // Give the memory of a large paste back.
            state.data.shrink_to(IO_CHUNK);
        }
    }

    fn close(&self) {
        let mut state = lock(&self.state);
        state.closed = true;
        state.data = VecDeque::new();
        self.changed.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(vars: &[(&str, &str)]) -> Env {
        vars.iter().map(|(k, v)| (k.into(), v.into())).collect()
    }

    #[cfg(unix)]
    #[test]
    fn unix_commands_go_through_the_login_shell() {
        let env = env(&[("SHELL", "/bin/zsh")]);
        for (kind, args) in [
            (SessionKind::Shell, vec!["-l"]),
            (SessionKind::Claude, vec!["-l", "-i", "-c", RUN_CLAUDE]),
            (SessionKind::Codex, vec!["-l", "-i", "-c", RUN_CODEX]),
        ] {
            let command = command_for(kind, &env, false);
            assert_eq!(command.program, "/bin/zsh");
            assert_eq!(command.args, args);
            assert!(!command.env.contains_key(OsStr::new(CODEX_FUNCTION_VAR)));
        }
    }

    #[cfg(unix)]
    #[test]
    fn codex_gets_a_process_of_its_own_if_set() {
        let mut env = env(&[("SHELL", "/bin/zsh")]);
        env.insert(CODEX_FUNCTION_VAR.into(), "() { old; }".into());
        for kind in [SessionKind::Shell, SessionKind::Claude, SessionKind::Codex] {
            let own = command_for(kind, &env, true);
            assert_eq!(own.env[OsStr::new(CODEX_FUNCTION_VAR)], CODEX_FUNCTION);
            // The rest is the same, but for Codex itself.
            let mut shared = command_for(kind, &env, false);
            assert!(!shared.env.contains_key(OsStr::new(CODEX_FUNCTION_VAR)));
            assert_eq!(own.args == shared.args, kind != SessionKind::Codex);
            shared
                .env
                .insert(CODEX_FUNCTION_VAR.into(), CODEX_FUNCTION.into());
            assert_eq!(own.env, shared.env);
        }
        for script in [RUN_CLAUDE, RUN_CODEX, RUN_OWN_CODEX] {
            assert!(!script.contains('\\'), "{script}");
            assert_eq!(script.matches('\'').count(), 2, "{script}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_conversation_is_resumed_in_the_same_way_as_a_new_one() {
        let env = env(&[("SHELL", "/bin/zsh")]);
        let new = command_for(SessionKind::Claude, &env, false);
        let resumed = resume_command("0a-1b", &env);
        assert_eq!((&resumed.program, &resumed.env), (&new.program, &new.env));
        let script = RUN_CLAUDE.replace("command claude", "command claude --resume 0a-1b");
        assert_eq!(resumed.args, ["-l", "-i", "-c", &script]);
    }

    #[test]
    fn only_ids_are_conversations() {
        assert!(is_conversation("6f1c2a9e-0b7d-4c55-9f0e-1a2b3c4d5e6f"));
        let long = "a".repeat(65);
        for id in ["", "-p", "a b", "a;b", "a'b", "$a", "a\nb", "é", &long] {
            assert!(!is_conversation(id), "{id}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn services_run_in_the_login_shell_and_end_with_it() {
        let command = "npm run dev -- 'a b' # \"c\"";
        for (shell, script) in [
            ("/bin/zsh", format!("trap 'exit 143' TERM\n{command}")),
            ("/usr/bin/fish", command.into()),
        ] {
            let mut env = env(&[("SHELL", shell), ("TERMO_DATA_DIR", "/d")]);
            env.insert(CODEX_FUNCTION_VAR.into(), "() { old; }".into());
            let service = service_command(command, &env);
            assert_eq!(service.program, shell);
            assert_eq!(service.args, ["-l", "-i", "-c", &script]);
            assert_eq!(
                service.env,
                command_for(SessionKind::Shell, &env, false).env
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn falls_back_to_bash_without_a_shell_variable() {
        for env in [env(&[]), env(&[("SHELL", "")])] {
            assert_eq!(
                command_for(SessionKind::Shell, &env, true).program,
                "/bin/bash"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_commands() {
        let shell = command_for(SessionKind::Shell, &env(&[]), true);
        assert_eq!(shell.program, "powershell.exe");
        assert_eq!(shell.args, ["-NoLogo"]);
        let claude = command_for(SessionKind::Claude, &env(&[]), true);
        assert_eq!(claude.program, "cmd.exe");
        assert_eq!(claude.args, ["/k", "claude"]);
        let codex = command_for(SessionKind::Codex, &env(&[]), true);
        assert_eq!(codex.args, ["/k", "codex"]);
        let service = service_command("npm run dev", &env(&[]));
        assert_eq!(service.program, "powershell.exe");
        assert_eq!(
            service.args,
            ["-NoLogo", "-Command", "npm run dev\nexit $LASTEXITCODE"]
        );
    }

    #[test]
    fn cleans_and_completes_the_environment() {
        let command = command_for(
            SessionKind::Shell,
            &env(&[
                ("PATH", "/bin"),
                ("TERM", "dumb"),
                ("ELECTRON_RUN_AS_NODE", "1"),
                ("CLAUDECODE", "1"),
                ("CLAUDE_CODE_ENTRYPOINT", "cli"),
                ("CLAUDE_CONFIG_DIR", "/c"),
                ("CHROME_DESKTOP", "local.termo.Termo.desktop"),
                ("TMUX", "/tmp/tmux-1000/default,1,0"),
                ("TMUX_PANE", "%0"),
                ("VTE_VERSION", "8000"),
                ("KITTY_WINDOW_ID", "1"),
                ("TERM_PROGRAM_VERSION", "3.5"),
                ("TERMO_RUNTIME_DIR", "/r"),
                ("TERMO_DATA_DIR", "/d"),
                ("TERMO_SESSION_KEY", "k"),
            ]),
            false,
        );
        assert_eq!(
            command.env,
            env(&[
                ("PATH", "/bin"),
                ("CLAUDE_CONFIG_DIR", "/c"),
                ("TERM", "xterm-256color"),
                ("COLORTERM", "truecolor"),
                ("TERM_PROGRAM", "termo"),
            ])
        );
    }
}
