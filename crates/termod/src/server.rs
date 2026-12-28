//! The engine process: one per runtime directory, from the lock to the exit.

use std::fs::{File, TryLockError};
use std::future::Future;
use std::io::{self, Write};
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use anyhow::Context;
use bytes::BytesMut;
use serde::Deserialize;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{mpsc, watch};
use tokio_util::codec::Decoder;

use crate::client::{Client, ClientId};
#[cfg(unix)]
use crate::descriptors;
#[cfg(unix)]
use crate::handoff::{self, Snapshot};
use crate::listener::{Listener, Stream};
use crate::program::Program;
use crate::protocol::{Frame, FrameCodec};
#[cfg(unix)]
use crate::registry::Saved;
use crate::registry::{Contents, Counter, Registry, Replacement, Stores};
#[cfg(unix)]
use crate::session::{self, Adopted};
#[cfg(unix)]
use crate::store::EnvironmentStore;
use crate::store::{ServiceStore, SettingsStore, Store};
use crate::{log, paths};

const IDLE: Duration = Duration::from_secs(60);

/// Sessions are killed after two seconds. Past this they cannot be helped.
const SHUTDOWN_LIMIT: Duration = Duration::from_secs(5);

const READ_CHUNK: usize = 64 * 1024;

/// For the system to have what a returning engine needs for every session. After
/// that it goes on with those that it can.
#[cfg(unix)]
const RETURN_LIMIT: Duration = Duration::from_secs(3);

/// And after this one it gives up, along with all the sessions.
#[cfg(unix)]
const LAST_LIMIT: Duration = Duration::from_secs(30);

#[cfg(unix)]
const RETURN_RETRY: Duration = Duration::from_millis(100);

/// For a signal that has just arrived to be noticed before a replacement.
#[cfg(unix)]
const SIGNAL_LIMIT: Duration = Duration::from_millis(5);

/// For the notices of hooks that have already connected to be handled.
#[cfg(unix)]
const NOTICE_LIMIT: Duration = Duration::from_millis(100);

/// Runs the engine until it is idle or told to stop. Returns at once if there
/// is another one.
pub fn run() -> anyhow::Result<()> {
    let runtime_dir = paths::runtime_dir();
    paths::create_runtime_dir()
        .with_context(|| format!("cannot use the directory {}", runtime_dir.display()))?;
    // Released by the system however this process ends.
    let Some(lock) = take_lock(&paths::lock_file()).context("cannot lock the engine")? else {
        return Ok(());
    };

    #[cfg(unix)]
    descriptors::remember(descriptors::raise());
    open_log()?;
    let stores = stores()?;
    let contents = stores.load();
    let contents = contents.context("cannot read the projects or the services")?;
    let hook = std::env::current_exe()
        .inspect_err(|error| log::write(format_args!("agents will have no status: {error}")));
    let engine = Engine::new(lock, hook.ok(), stores, contents, |endpoint| {
        Listener::bind(endpoint).with_context(|| format!("cannot listen on {}", endpoint.display()))
    })?;
    engine.run()
}

/// Goes on from the state that another engine left. If that is not possible, runs
/// `program`, which is that engine, unless this is already it (`returned`). It
/// has nobody else to leave the sessions to, and does with less.
#[cfg(unix)]
pub fn resume(state: RawFd, program: RawFd, returned: bool) -> anyhow::Result<()> {
    // Run through a descriptor, it would be called by the number.
    #[cfg(target_os = "linux")]
    let _ = std::fs::write("/proc/self/comm", "termod");
    let found = descriptors::raise();
    // Without a log it works the same.
    if open_log().is_err() {
        log_panics();
    }
    let prepare = |tolerant| {
        let prepared = std::panic::catch_unwind(|| prepare(state, returned, found, tolerant));
        let prepared = prepared.unwrap_or_else(|_| Err(anyhow::anyhow!("it panicked")));
        prepared.inspect_err(|error| log::write(format_args!("cannot go on: {error:#}")))
    };
    let mut prepared = prepare(false);
    if prepared.is_err() && !returned {
        let error = handoff::go_back(state, program);
        log::write(format_args!("cannot go back: {error}"));
    }
    let start = Instant::now();
    while prepared.is_err() && start.elapsed() < LAST_LIMIT {
        std::thread::sleep(RETURN_RETRY);
        prepared = prepare(start.elapsed() > RETURN_LIMIT);
    }
    let Prepared {
        engine,
        left,
        sessions,
        lost,
    } = prepared?;

    // From here on there is no way back, and nothing left that can fail.
    for descriptor in [state, program, left.lock, left.listener] {
        // SAFETY: received from the other engine, and only copies are in use.
        drop(unsafe { OwnedFd::from_raw_fd(descriptor) });
    }
    for session in lost {
        session.give_up();
    }
    {
        let _context = engine.runtime.enter();
        engine.registry.resume(sessions);
    }
    let how = if returned { "back after" } else { "replaced" };
    log::write(format_args!("{how} version {}", left.version));
    engine.run()
}

#[cfg(unix)]
struct Prepared {
    engine: Engine,
    left: handoff::Left,
    sessions: Saved<Adopted>,
    /// Those that cannot go on. Only if `tolerant`.
    lost: Vec<session::Saved>,
}

/// Takes nothing that the other engine left, so that it can still have all of it
/// if this fails. `found` is the limit of open files that this one began with.
#[cfg(unix)]
fn prepare(
    state: RawFd,
    returned: bool,
    found: Option<u64>,
    tolerant: bool,
) -> anyhow::Result<Prepared> {
    let (state, snapshot) = Snapshot::read(&handoff::copy(state)?.into())?;
    let handoff::State {
        left,
        hook,
        binary,
        mut registry,
        open_files,
    } = state;
    // Older engines did not change it.
    descriptors::remember(open_files.or(found));
    let lock = handoff::copy(left.lock)?.into();
    let listener = handoff::copy(left.listener)?;
    // Not what the system says, since an update may already have moved it.
    let hook = if returned { hook } else { Some(binary) };
    let stores = stores()?;
    let contents = match registry.contents.take() {
        Some(mut contents) => {
            // The check found that they can be read. They are kept as they are
            // if not, and nothing else needs them.
            match stores.complete(&mut contents) {
                Err(error) if tolerant => {
                    log::write(format_args!("environments lost: {error}"));
                }
                completed => completed.context("cannot read the environments")?,
            }
            contents
        }
        // Likewise.
        None => match stores.load() {
            Ok(contents) => contents,
            Err(error) if tolerant => {
                log::write(format_args!("projects and services lost: {error}"));
                Contents::default()
            }
            Err(error) => return Err(error).context("cannot read the projects or the services"),
        },
    };
    let engine = Engine::new(lock, hook, stores, contents, |endpoint| {
        Ok(Listener::adopt(listener, endpoint)?)
    })?;
    let mut lost = Vec::new();
    let sessions = registry.try_map(|pty| {
        let adopted = pty.restore(&snapshot).and_then(|restored| restored.adopt());
        match adopted {
            Ok(adopted) => Ok(Some(adopted)),
            Err(error) if tolerant => {
                log::write(format_args!("session lost: {error:#}"));
                lost.push(pty);
                Ok(None)
            }
            Err(error) => Err(error),
        }
    })?;
    Ok(Prepared {
        engine,
        left,
        sessions,
        lost,
    })
}

fn stores() -> anyhow::Result<Stores> {
    Ok(Stores {
        projects: Store::new(paths::projects_file()?),
        services: ServiceStore::new(paths::services_file()?),
        settings: SettingsStore::new(paths::data_dir()?.join("settings.json")),
        #[cfg(unix)]
        environments: EnvironmentStore::new(paths::environments_file()?),
    })
}

fn open_log() -> anyhow::Result<()> {
    let data_dir = paths::data_dir()?;
    paths::create_private_dir(&data_dir)
        .with_context(|| format!("cannot create the directory {}", data_dir.display()))?;
    log::open(&data_dir.join("termod.log")).context("cannot open the log")?;
    log_panics();
    Ok(())
}

struct Engine {
    runtime: tokio::runtime::Runtime,
    registry: Arc<Registry>,
    listener: Listener,
    lock: File,
    stop: StopSignal,
    replacements: mpsc::Receiver<Replacement>,
}

type StopSignal = Pin<Box<dyn Future<Output = ()>>>;

impl Engine {
    fn new(
        lock: File,
        hook: Option<PathBuf>,
        stores: Stores,
        contents: Contents,
        listen: impl FnOnce(&Path) -> anyhow::Result<Listener>,
    ) -> anyhow::Result<Self> {
        // Before any thread starts: only this one takes them, once it can. While
        // it does not, they wait, and none is lost in a replacement.
        #[cfg(unix)]
        handoff::hold_stop_signals(true);
        let program = Program::open().context("cannot open this program")?;
        program.prepare();
        let (sender, replacements) = mpsc::channel(1);
        let registry = Registry::new(stores, contents, program, hook, sender);
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()?;
        let (listener, stop) = {
            let _context = runtime.enter();
            (listen(&paths::endpoint())?, Box::pin(stop_signal()?))
        };
        Ok(Self {
            runtime,
            registry: Arc::new(registry),
            listener,
            lock,
            stop,
            replacements,
        })
    }

    fn run(self) -> anyhow::Result<()> {
        let serving = serve(
            self.registry,
            self.listener,
            &self.lock,
            self.stop,
            self.replacements,
        );
        let result = self.runtime.block_on(serving);
        match &result {
            Ok(()) => log::write("stopped"),
            Err(error) => log::write(format_args!("stopped: {error:#}")),
        }
        // Do not wait for work stuck in a broken file system.
        self.runtime.shutdown_background();
        result
    }
}

/// `None` if another process has it.
fn take_lock(path: &Path) -> io::Result<Option<File>> {
    // Never removed: two processes could then lock two different files.
    let file = File::options()
        .create(true)
        .write(true)
        .truncate(false)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

/// The standard error of the engine usually goes nowhere.
fn log_panics() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::write(info);
        default(info);
    }));
}

async fn serve(
    registry: Arc<Registry>,
    mut listener: Listener,
    lock: &File,
    mut stop: StopSignal,
    mut replacements: mpsc::Receiver<Replacement>,
) -> anyhow::Result<()> {
    #[cfg(unix)]
    handoff::hold_stop_signals(false);
    let mut clients = Clients {
        registry: registry.clone(),
        connected: Counter::default(),
        next: 0,
    };
    let idle_time = idle_time();
    log::write(format_args!(
        "started: version {}, pid {}",
        env!("CARGO_PKG_VERSION"),
        std::process::id()
    ));
    // Whoever started the engine may not be listening.
    let _ = writeln!(io::stdout(), "ready");

    let mut accept_failed = false;
    loop {
        let idle = idle(
            clients.connected.subscribe(),
            registry.processes.subscribe(),
            idle_time,
        );
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(stream) => {
                    accept_failed = false;
                    clients.serve(stream);
                }
                Err(error) => {
                    // Once in a row, or it could fill the disk.
                    if !accept_failed {
                        log::write(format_args!("accept: {error}"));
                    }
                    accept_failed = true;
                    // It may be out of descriptors, and would fail right away.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
            () = idle => {
                let retired = listener.retire().await.context("cannot stop listening")?;
                let Some((next, waiting)) = retired else {
                    log::write("idle");
                    return Ok(());
                };
                listener = next;
                for stream in waiting {
                    clients.serve(stream);
                }
            }
            // Nobody is accepted meanwhile, but they can connect and wait.
            Some(replacement) = replacements.recv() => {
                if hand_over(&clients, &listener, lock, replacement, stop.as_mut()).await {
                    break;
                }
            }
            () = &mut stop => break,
        }
    }

    // New clients should not find an engine that is leaving.
    listener.close();
    registry.shut_down();
    let mut processes = registry.processes.subscribe();
    let gone = processes.wait_for(|count| *count == 0);
    if tokio::time::timeout(SHUTDOWN_LIMIT, gone).await.is_err() {
        log::write("some session processes did not end");
    }
    Ok(())
}

/// Only returns if the engine was not replaced. Then tells whether it was asked
/// to stop.
#[cfg(unix)]
async fn hand_over(
    clients: &Clients,
    listener: &Listener,
    lock: &File,
    Replacement { binary, failed }: Replacement,
    stop: Pin<&mut dyn Future<Output = ()>>,
) -> bool {
    // From here on they wait for this engine or for the next one.
    handoff::hold_stop_signals(true);
    let stopping = tokio::time::timeout(SIGNAL_LIMIT, stop).await.is_ok();
    // A hook does not say hello and leaves once it is answered.
    if !stopping {
        let mut connected = clients.connected.subscribe();
        let answered = connected.wait_for(|count| *count <= clients.registry.greeted());
        let _ = tokio::time::timeout(NOTICE_LIMIT, answered).await;
        let (lock, listener) = (lock.as_raw_fd(), listener.as_fd().as_raw_fd());
        let failure = clients.registry.hand_over(&binary, lock, listener).await;
        // Whoever asked may be gone.
        let _ = failed.send(failure);
    }
    handoff::hold_stop_signals(false);
    stopping
}

/// Nobody can ask for it there.
#[cfg(windows)]
async fn hand_over(
    _: &Clients,
    _: &Listener,
    _: &File,
    Replacement { binary, failed }: Replacement,
    _: Pin<&mut dyn Future<Output = ()>>,
) -> bool {
    drop((binary, failed));
    false
}

fn idle_time() -> Duration {
    std::env::var("TERMO_IDLE_MS")
        .ok()
        .and_then(|ms| ms.parse().ok())
        .map_or(IDLE, Duration::from_millis)
}

/// Completes after `time` with neither clients nor session processes.
async fn idle(
    mut clients: watch::Receiver<usize>,
    mut processes: watch::Receiver<usize>,
    time: Duration,
) {
    loop {
        // The senders outlive this future, so waiting cannot fail.
        let _ = processes.wait_for(|count| *count == 0).await;
        let _ = clients.wait_for(|count| *count == 0).await;
        // Without clients no process can start: one that did, did it before.
        if *processes.borrow() != 0 {
            continue;
        }
        if tokio::time::timeout(time, clients.wait_for(|count| *count != 0))
            .await
            .is_err()
        {
            return;
        }
    }
}

#[cfg(unix)]
fn stop_signal() -> io::Result<impl Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};
    // Ending abruptly would leave sessions that ignore SIGHUP behind.
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut hang_up = signal(SignalKind::hangup())?;
    Ok(async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
            _ = hang_up.recv() => {}
        }
    })
}

#[cfg(windows)]
fn stop_signal() -> io::Result<impl Future<Output = ()>> {
    let mut interrupt = tokio::signal::windows::ctrl_c()?;
    Ok(async move {
        interrupt.recv().await;
    })
}

struct Clients {
    registry: Arc<Registry>,
    connected: Counter,
    next: ClientId,
}

impl Clients {
    fn serve(&mut self, stream: Stream) {
        self.next += 1;
        let client = Arc::new(Client::new(self.next));
        let registry = self.registry.clone();
        let connected = self.connected.enter();
        let (reader, writer) = tokio::io::split(stream);
        let sending = client.clone();
        tokio::spawn(async move { sending.write_to(writer).await });
        tokio::spawn(async move {
            if let Err(error) = read_from(&registry, &client, reader).await {
                log::write(format_args!("client {}: {error:#}", client.id));
            }
            client.close();
            registry.disconnect(&client);
            drop(connected);
        });
    }
}

#[derive(Deserialize)]
struct Request {
    id: serde_json::Number,
    method: String,
    #[serde(default)]
    params: Value,
}

/// Handles the frames of a client, in order, until the connection ends.
async fn read_from(
    registry: &Arc<Registry>,
    client: &Arc<Client>,
    mut stream: impl AsyncRead + Unpin,
) -> anyhow::Result<()> {
    let mut received = BytesMut::new();
    let mut input_refused = false;
    loop {
        // Only waiting is interrupted, never a request that has begun.
        let next = async {
            let frame = next_frame(&mut stream, &mut received).await?;
            client.ready_for_request().await;
            anyhow::Ok(frame)
        };
        let frame = tokio::select! {
            biased;
            () = client.closed() => return Ok(()),
            frame = next => frame?,
        };
        match frame {
            None => return Ok(()),
            Some(Frame::Json(message)) => {
                // The detail of the error could quote the message.
                let request = Request::deserialize(message)
                    .map_err(|_| anyhow::anyhow!("malformed request"))?;
                registry
                    .handle(client, request.id.into(), &request.method, request.params)
                    .await;
            }
            Some(Frame::Input { session, data }) => {
                let len = data.len();
                let result = registry.input(client, session, data);
                if let Err(error) = result
                    && !input_refused
                {
                    // Once in a row, or it could fill the disk.
                    log::write(format_args!(
                        "client {}: {len} bytes of input for session {session} dropped: {error}",
                        client.id
                    ));
                }
                input_refused = result.is_err();
            }
            Some(Frame::Output { .. }) => anyhow::bail!("unexpected output frame"),
        }
    }
}

/// `None` at the end of the stream.
async fn next_frame(
    stream: &mut (impl AsyncRead + Unpin),
    received: &mut BytesMut,
) -> anyhow::Result<Option<Frame>> {
    loop {
        if let Some(frame) = FrameCodec.decode(received)? {
            return Ok(Some(frame));
        }
        received.reserve(READ_CHUNK);
        if stream.read_buf(received).await? == 0 {
            return Ok(None);
        }
    }
}
