//! Windows ConPTY. Its pipes cannot be polled, so the threads block in reads
//! and writes and are released by closing the pseudo console, which the *wait*
//! thread does as soon as the process ends.
//!
//! portable-pty creates the console with `PSEUDOCONSOLE_INHERIT_CURSOR`, which
//! makes it ask where the cursor is and possibly hold all output until it gets
//! an answer. The reader answers, see [`CursorQuery`].

use std::io::{ErrorKind, Read, Write};
use std::sync::{Arc, Condvar, Mutex, PoisonError};

use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};

use super::cursor_query::CursorQuery;
use super::{
    IO_CHUNK, InputQueue, Output, Result, SessionError, SpawnSpec, lock, pty_size, spawn_thread,
};

pub struct Pty {
    shared: Arc<Shared>,
    /// Holds a handle to the process, so a reused pid is never a concern.
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

struct Shared {
    /// `None` once the process has exited.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    state: Mutex<State>,
    state_changed: Condvar,
}

#[derive(Default)]
struct State {
    paused: bool,
    /// Set when the process ends, with its exit code if known.
    exit: Option<Option<i32>>,
}

impl Pty {
    pub fn spawn(
        spec: &SpawnSpec,
        _whole: bool,
        output: Arc<Output>,
        input: Arc<InputQueue>,
    ) -> Result<Self> {
        let pair = native_pty_system()
            .openpty(pty_size(spec.cols, spec.rows))
            .map_err(SessionError::Pty)?;
        let reader = pair.master.try_clone_reader().map_err(SessionError::Pty)?;
        let writer = pair.master.take_writer().map_err(SessionError::Pty)?;
        let child = pair
            .slave
            .spawn_command(command_of(spec))
            .map_err(SessionError::Pty)?;
        // The pseudo console closes only when both halves are gone.
        drop(pair.slave);

        let pid = child.process_id().unwrap_or_default();
        let pty = Self {
            killer: Mutex::new(child.clone_killer()),
            shared: Arc::new(Shared {
                master: Mutex::new(Some(pair.master)),
                state: Mutex::default(),
                state_changed: Condvar::new(),
            }),
        };

        let shared = pty.shared.clone();
        let queue = input.clone();
        let result = output.clone();
        let started = spawn_thread(format!("pty-x-{pid}"), move || {
            wait_loop(&shared, child, &queue);
            result.gone.send_replace(true);
        })
        .and_then(|()| {
            let shared = pty.shared.clone();
            let queue = input.clone();
            spawn_thread(format!("pty-r-{pid}"), move || {
                read_loop(&shared, reader, &output, &queue)
            })
        })
        .and_then(|()| spawn_thread(format!("pty-w-{pid}"), move || write_loop(&input, writer)));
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
        lock(&self.shared.state).paused = paused;
        self.shared.state_changed.notify_all();
    }

    /// Terminates the process at once: Windows has no SIGHUP. The console is
    /// closed next, and that ends the other processes attached to it.
    pub fn kill(&self) {
        // portable-pty 0.9 reports success as an error here.
        let _ = lock(&self.killer).kill();
    }

    /// There is no way to ask first.
    pub fn stop(&self) {
        self.kill();
    }
}

fn command_of(spec: &SpawnSpec) -> CommandBuilder {
    let mut command = CommandBuilder::new(&spec.command.program);
    command.args(&spec.command.args);
    command.cwd(&spec.cwd);
    command.env_clear();
    for (name, value) in &spec.command.env {
        command.env(name, value);
    }
    command
}

fn wait_loop(shared: &Shared, mut child: Box<dyn Child + Send + Sync>, input: &InputQueue) {
    let exit_code = child.wait().ok().map(|status| status.exit_code() as i32);
    // Release the reader first: closing the console may wait for it to read.
    lock(&shared.state).exit = Some(exit_code);
    shared.state_changed.notify_all();
    input.close();
    let master = lock(&shared.master).take();
    drop(master);
}

fn read_loop(
    shared: &Shared,
    mut reader: Box<dyn Read + Send>,
    output: &Output,
    input: &InputQueue,
) {
    let mut chunk = vec![0; IO_CHUNK];
    let mut query = CursorQuery::default();
    loop {
        let mut state = lock(&shared.state);
        while state.paused && state.exit.is_none() {
            state = shared
                .state_changed
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
        drop(state);
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(len) => {
                let (visible, reply) = query.filter(&chunk[..len]);
                if let Some(reply) = reply {
                    // Fails only if the process has already exited.
                    let _ = input.push(reply);
                }
                if !visible.is_empty() {
                    output.push(&visible);
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            // A broken pipe is how the end of the console shows up.
            Err(_) => break,
        }
    }

    let mut state = lock(&shared.state);
    let exit_code = loop {
        if let Some(exit_code) = state.exit {
            break exit_code;
        }
        state = shared
            .state_changed
            .wait(state)
            .unwrap_or_else(PoisonError::into_inner);
    };
    drop(state);
    output.finish(exit_code);
}

fn write_loop(input: &InputQueue, mut writer: Box<dyn Write + Send>) {
    let mut chunk = vec![0; IO_CHUNK];
    while let Some(len) = input.peek(&mut chunk) {
        match writer.write(&chunk[..len]) {
            Ok(written) => input.consume(written),
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => input.consume(len),
        }
    }
}
