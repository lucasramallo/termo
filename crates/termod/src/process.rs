//! Questions to the system about processes that are not ours.

use std::sync::Mutex;

use sysinfo::{Pid, Process, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};

use crate::{lock, log};

/// Between a hook and its agent there are only a few shells.
const MAX_DEPTH: usize = 32;

/// A process, which a later one with the same pid is not equal to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Identity {
    pub pid: u32,
    /// In seconds since the Unix epoch.
    started: u64,
}

/// Keeps one `System`: the start times that two of them report can differ if
/// the clock was adjusted in between.
/// Without one, nothing seems to be running.
pub struct Processes(Mutex<Option<System>>);

impl Processes {
    pub fn new() -> Self {
        let system = System::new()
            .inspect_err(|error| log::write(format_args!("agents will have no status: {error}")));
        Self(Mutex::new(system.ok()))
    }

    /// `None` if it is not running.
    pub fn identify(&self, pid: u32) -> Option<Identity> {
        look_up(lock(&self.0).as_mut()?, pid, |process| Identity {
            pid,
            started: process.start_time(),
        })
    }

    pub fn is_running(&self, process: Identity) -> bool {
        self.identify(process.pid) == Some(process)
    }
}

fn look_up<T>(system: &mut System, pid: u32, read: impl FnOnce(&Process) -> T) -> Option<T> {
    let pid = Pid::from_u32(pid);
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing(),
    );
    let process = system.process(pid)?;
    let dead = matches!(
        process.status(),
        ProcessStatus::Zombie | ProcessStatus::Dead
    );
    (!dead).then(|| read(process))
}

/// The closest process above this one that is not a shell: agents run their
/// hooks through one or more of them.
pub fn agent_above() -> Option<u32> {
    let mut system = System::new().ok()?;
    let mut pid = std::os::unix::process::parent_id();
    for _ in 0..MAX_DEPTH {
        let (name, parent) = look_up(&mut system, pid, |process| {
            let name = process.name().to_string_lossy().into_owned();
            (name, process.parent())
        })?;
        if !is_shell(&name) {
            return Some(pid);
        }
        pid = parent?.as_u32();
    }
    None
}

pub fn is_shell(name: &str) -> bool {
    // A login shell may have a dash before its name.
    matches!(
        name.trim_start_matches('-'),
        "sh" | "bash"
            | "dash"
            | "ash"
            | "busybox"
            | "zsh"
            | "fish"
            | "ksh"
            | "mksh"
            | "csh"
            | "tcsh"
            | "nu"
            | "pwsh"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_only_running_processes() {
        let processes = Processes::new();
        let mut child = std::process::Command::new("sleep")
            .arg("1000")
            .spawn()
            .unwrap();
        let identity = processes.identify(child.id()).unwrap();
        assert!(processes.is_running(identity));
        // As if the pid had been reused.
        let other = Identity {
            started: identity.started + 1,
            ..identity
        };
        assert!(!processes.is_running(other));
        child.kill().unwrap();
        // Dead and not reaped yet.
        while processes.is_running(identity) {
            std::thread::yield_now();
        }
        child.wait().unwrap();
        assert!(!processes.is_running(identity));
        assert_eq!(processes.identify(0), None);
        assert_eq!(processes.identify(u32::MAX), None);
    }

    #[test]
    fn shells_are_told_from_agents() {
        for name in ["sh", "-bash", "zsh", "fish"] {
            assert!(is_shell(name));
        }
        for name in ["claude", "codex", "node", "2.1.358"] {
            assert!(!is_shell(name));
        }
    }
}
