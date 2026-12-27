//! The engine process: one per runtime directory, from the lock to the exit.

use std::fs::{File, TryLockError};
use std::future::Future;
use std::io::{self, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use bytes::BytesMut;
use serde::Deserialize;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::watch;
use tokio_util::codec::Decoder;

use crate::client::{Client, ClientId};
use crate::listener::{Listener, Stream};
use crate::protocol::{Frame, FrameCodec};
use crate::registry::{Counter, Registry};
use crate::store::{SettingsStore, Store};
use crate::{log, paths};

const IDLE: Duration = Duration::from_secs(60);

/// Sessions are killed after two seconds. Past this they cannot be helped.
const SHUTDOWN_LIMIT: Duration = Duration::from_secs(5);

const READ_CHUNK: usize = 64 * 1024;

/// Runs the engine until it is idle or told to stop. Returns at once if there
/// is another one.
pub fn run() -> anyhow::Result<()> {
    let runtime_dir = paths::runtime_dir();
    paths::create_runtime_dir()
        .with_context(|| format!("cannot use the directory {}", runtime_dir.display()))?;
    // Released by the system however this process ends.
    let Some(_lock) = take_lock(&paths::lock_file()).context("cannot lock the engine")? else {
        return Ok(());
    };

    let data_dir = paths::data_dir()?;
    paths::create_private_dir(&data_dir)
        .with_context(|| format!("cannot create the directory {}", data_dir.display()))?;
    log::open(&data_dir.join("termod.log")).context("cannot open the log")?;
    log_panics();
    let projects = Store::new(data_dir.join("projects.json"));
    let settings = SettingsStore::new(data_dir.join("settings.json"));
    let registry = Registry::new(projects, settings).context("cannot read the projects")?;

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()?;
    let result = runtime.block_on(serve(Arc::new(registry)));
    match &result {
        Ok(()) => log::write("stopped"),
        Err(error) => log::write(format_args!("stopped: {error:#}")),
    }
    // Do not wait for work stuck in a broken file system.
    runtime.shutdown_background();
    result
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

async fn serve(registry: Arc<Registry>) -> anyhow::Result<()> {
    let endpoint = paths::endpoint();
    let stop = stop_signal()?;
    tokio::pin!(stop);
    let mut listener = Listener::bind(&endpoint)
        .with_context(|| format!("cannot listen on {}", endpoint.display()))?;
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
