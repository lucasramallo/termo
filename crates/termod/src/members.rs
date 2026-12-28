//! The processes of a terminal session, whatever their group.
//!
//! portable-pty makes the program of a session its leader, so the pid of that
//! program is the id of the session. It is not given to anything else while the
//! program was not reaped. All that it starts is in the session, except for
//! what leaves it on purpose, as daemons do.

use rustix::io::Errno;
use rustix::process::{Pid, Signal};

/// Those still running, from the smallest pid.
pub fn of(session: Pid) -> Vec<Pid> {
    let mut members: Vec<Pid> = system::all()
        .into_iter()
        .filter(|pid| is_member(*pid, session) && system::is_alive(*pid))
        .collect();
    members.sort_unstable_by_key(|pid| pid.as_raw_nonzero());
    members
}

pub fn is_member(pid: Pid, session: Pid) -> bool {
    // Not the one of rustix, which panics with the threads of the kernel: the id
    // of their session is zero.
    // SAFETY: it only asks for a number.
    unsafe { libc::getsid(pid.as_raw_nonzero().get()) == session.as_raw_nonzero().get() }
}

/// Does nothing if `pid` is not in the session anymore.
pub fn signal(pid: Pid, session: Pid, signal: Signal) -> Result<(), Errno> {
    #[cfg(target_os = "linux")]
    {
        use rustix::process::{PidfdFlags, pidfd_open, pidfd_send_signal};
        match pidfd_open(pid, PidfdFlags::empty()) {
            // From here on another process with the same pid is safe.
            Ok(process) if is_member(pid, session) => {
                return pidfd_send_signal(process, signal);
            }
            Ok(_) => return Err(Errno::SRCH),
            // Linux before 5.3.
            Err(Errno::NOSYS) => {}
            Err(error) => return Err(error),
        }
    }
    if !is_member(pid, session) {
        return Err(Errno::SRCH);
    }
    rustix::process::kill_process(pid, signal)
}

/// Whether it ignores SIGTERM, as interactive shells do. `false` if unknown.
pub fn ignores_term(pid: Pid) -> bool {
    system::ignores_term(pid)
}

#[cfg(target_os = "linux")]
mod system {
    use std::fs;

    use rustix::process::Pid;

    pub fn all() -> Vec<Pid> {
        let entries = fs::read_dir("/proc").into_iter().flatten();
        let pids = entries.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok());
        pids.filter_map(Pid::from_raw).collect()
    }

    /// One that ended stays until its parent looks, and cannot be signalled.
    pub fn is_alive(pid: Pid) -> bool {
        let stat = fs::read(format!("/proc/{}/stat", pid.as_raw_nonzero()));
        stat.is_ok_and(|stat| {
            // The name before it can have anything in it.
            let end = stat.iter().rposition(|byte| *byte == b')');
            let state = end.and_then(|end| stat.get(end + 2));
            state.is_some_and(|state| !matches!(state, b'Z' | b'X' | b'x'))
        })
    }

    pub fn ignores_term(pid: Pid) -> bool {
        let status = fs::read_to_string(format!("/proc/{}/status", pid.as_raw_nonzero()));
        status.is_ok_and(|status| {
            let ignored = status.lines().find_map(|line| line.strip_prefix("SigIgn:"));
            let ignored = ignored.and_then(|mask| u64::from_str_radix(mask.trim(), 16).ok());
            ignored.is_some_and(|mask| mask & (1 << (libc::SIGTERM - 1)) != 0)
        })
    }
}

/// macOS. Its `getsid` does not find processes that already ended.
#[cfg(not(target_os = "linux"))]
mod system {
    use rustix::process::Pid;

    pub fn all() -> Vec<Pid> {
        // SAFETY: without a buffer it only tells how many there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        // Others may start in between.
        let mut pids = vec![0_i32; usize::try_from(count).unwrap_or(0) + 256];
        let size = i32::try_from(size_of_val(&pids[..])).unwrap_or(0);
        // SAFETY: `size` is the length in bytes of the buffer.
        let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
        pids.truncate(usize::try_from(count).unwrap_or(0));
        let pids = pids.into_iter().filter(|pid| *pid > 0);
        pids.filter_map(Pid::from_raw).collect()
    }

    pub fn is_alive(_: Pid) -> bool {
        true
    }

    pub fn ignores_term(_: Pid) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_processes_of_the_session_are_found() {
        let own = rustix::process::getsid(None).unwrap();
        let me = rustix::process::getpid();
        assert!(of(own).contains(&me));
        assert!(is_member(me, own));
        // The process that starts the computer, and a thread of the kernel.
        for other in [1, 2] {
            let other = Pid::from_raw(other).unwrap();
            assert!(!is_member(other, own));
            assert!(!of(own).contains(&other));
            assert!(signal(other, own, Signal::TERM).is_err());
        }
    }
}
