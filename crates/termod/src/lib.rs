pub mod client;
pub mod history;
mod listener;
mod log;
mod modes;
pub mod paths;
pub mod protocol;
pub mod registry;
pub mod server;
pub mod session;
pub mod store;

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
