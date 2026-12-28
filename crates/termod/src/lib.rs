mod agent;
#[cfg(unix)]
mod ask;
pub mod client;
#[cfg(unix)]
mod descriptors;
#[cfg(unix)]
mod detect;
#[cfg(unix)]
mod docker;
#[cfg(unix)]
mod environment;
#[cfg(unix)]
pub mod handoff;
pub mod history;
pub mod hook;
mod limits;
mod listener;
mod log;
#[cfg(unix)]
pub mod members;
mod modes;
#[cfg(unix)]
mod monitor;
pub mod paths;
#[cfg(unix)]
mod plain;
#[cfg(unix)]
mod process;
pub mod program;
pub mod protocol;
pub mod registry;
pub mod server;
#[cfg(unix)]
pub mod service;
pub mod session;
#[cfg(unix)]
mod signals;
pub mod store;
#[cfg(unix)]
mod text;

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

/// Line printed by `termod --version`.
pub const VERSION_LINE: &str = concat!("termod ", env!("CARGO_PKG_VERSION"));

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Milliseconds since the Unix epoch.
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}
