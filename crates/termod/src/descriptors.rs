//! How many files and terminals this process may have open.
//!
//! The usual limit is low because of programs from long ago, and each session
//! needs a few. The engine takes more, and its sessions start with the limit
//! that it found.

use std::sync::OnceLock;

use rustix::process::{Resource, Rlimit, getrlimit, setrlimit};

/// Far more than it needs. The highest limit can be a huge number.
const WANTED: u64 = 64 * 1024;

/// macOS accepts no more than this, even without a limit.
const WANTED_LESS: u64 = 10 * 1024;

/// What an engine opens for each session while it takes the place of another.
/// Those of the first version that could do it needed all of these.
const EACH_SESSION: u64 = 8;

/// And for all the rest, with a margin.
const REST: u64 = 64;

static ORIGINAL: OnceLock<Option<u64>> = OnceLock::new();

/// Returns the limit that it found, for [`remember`].
pub fn raise() -> Option<u64> {
    let limit = getrlimit(Resource::Nofile);
    for wanted in [WANTED, WANTED_LESS] {
        let wanted = limit.maximum.map_or(wanted, |most| most.min(wanted));
        // One that does not exist needs nothing.
        if limit.current.is_none_or(|current| current >= wanted) {
            break;
        }
        let raised = Rlimit {
            current: Some(wanted),
            ..limit
        };
        if setrlimit(Resource::Nofile, raised).is_ok() {
            break;
        }
    }
    limit.current
}

/// `original` is what the first engine found.
pub fn remember(original: Option<u64>) {
    let _ = ORIGINAL.set(original);
}

/// For the programs that the engine runs, and for the next engine. `None` if it
/// has no limit, or if nothing was changed.
pub fn original() -> Option<u64> {
    ORIGINAL.get().copied().flatten()
}

/// Whether another engine can take over this many sessions, and still work.
pub fn are_enough_for(sessions: usize) -> bool {
    let needed = sessions as u64 * EACH_SESSION + REST;
    let limit = getrlimit(Resource::Nofile).current;
    limit.is_none_or(|limit| needed <= limit)
}
