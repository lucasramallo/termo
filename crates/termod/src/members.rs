//! All that the program of a service started, whatever became of it.
//!
//! Most of it is in the terminal session of the program, whose id is the pid of
//! the program and is not given to anything else before that is reaped. What
//! leaves the session is known by its parent instead, but only while the parent
//! runs: the system then forgets it. So a [`Family`] has to be looked at from
//! time to time. What starts and loses its parent between two looks, outside of
//! any session of the family, is missed.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use rustix::io::Errno;
use rustix::process::{Pid, Signal};

/// A process: another one with the same pid started at another time.
pub type Member = (Pid, u64);

/// What the system tells about a process that is running.
#[derive(Debug, Clone, Copy)]
pub struct Process {
    pub parent: i32,
    pub session: i32,
    /// Has a terminal, which somebody may be looking at.
    pub has_terminal: bool,
    /// In the unit of the system.
    pub started: u64,
}

/// The system did not tell, which says nothing about the process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Unknown;

/// `None` if it ended, even if its parent did not look yet.
type Look = Result<Option<Process>, Unknown>;

/// The processes of the computer, each one read only if somebody asks.
pub struct Table {
    listed: BTreeSet<i32>,
    read: HashMap<i32, Look>,
}

impl Table {
    pub fn read() -> Self {
        Self {
            listed: system::all(),
            read: HashMap::new(),
        }
    }

    pub fn pids(&self) -> BTreeSet<i32> {
        self.listed.clone()
    }

    /// `None` also if the system does not tell.
    pub fn look(&mut self, pid: i32) -> Option<Process> {
        self.get(pid).ok().flatten()
    }

    fn get(&mut self, pid: i32) -> Look {
        *self.read.entry(pid).or_insert_with(|| system::look(pid))
    }
}

/// A program and what descends from it.
pub struct Family {
    leader: i32,
    /// Those that were running at the last look, and when each one started.
    known: BTreeMap<i32, u64>,
    /// All the processes of the computer at the last look. Nobody joins a family
    /// later, so those need no other.
    seen: BTreeSet<i32>,
}

impl Family {
    /// `known` are the ones that another engine knew.
    pub fn new(leader: Pid, known: BTreeMap<i32, u64>) -> Self {
        Self {
            leader: leader.as_raw_nonzero().get(),
            known,
            seen: BTreeSet::new(),
        }
    }

    pub fn known(&self) -> &BTreeMap<i32, u64> {
        &self.known
    }

    /// Those running, from the smallest pid.
    pub fn members(&self) -> impl Iterator<Item = Member> {
        let known = self.known.iter();
        known.filter_map(|(pid, started)| Some((Pid::from_raw(*pid)?, *started)))
    }

    /// Those that have any of the others under them now.
    pub fn parents(&self) -> BTreeSet<i32> {
        let looks = self.known.keys().filter_map(|pid| system::look(*pid).ok()?);
        looks.map(|process| process.parent).collect()
    }

    /// Finds who is new, and costs little if nobody started in the computer. Only
    /// before the leader is reaped.
    pub fn track(&mut self, table: &mut Table) {
        if table.listed.is_subset(&self.seen) {
            self.seen.clone_from(&table.listed);
        } else {
            self.look(table);
        }
    }

    /// Finds who is new and forgets who ended. Only before the leader is reaped.
    pub fn look(&mut self, table: &mut Table) {
        self.known.retain(|pid, started| {
            let process = table.get(*pid);
            process.map_or(true, |process| is_from(process, *started))
        });
        // The id of a session is not used again while somebody is in it.
        let sessions = self.known.keys().filter_map(|pid| table.get(*pid).ok()?);
        let mut sessions: BTreeSet<i32> = sessions.map(|process| process.session).collect();
        // Never the one of the engine, which none of them can be in.
        // SAFETY: it only asks for a number.
        sessions.remove(&unsafe { libc::getsid(0) });
        sessions.insert(self.leader);

        let own = std::process::id() as i32;
        let new = table.listed.difference(&self.seen).copied();
        let new: Vec<i32> = new.filter(|pid| *pid > 1 && *pid != own).collect();
        let new = new.into_iter().filter(|pid| !self.known.contains_key(pid));
        self.seen.clone_from(&table.listed);
        let mut found = Vec::new();
        for pid in new {
            match table.get(pid) {
                Ok(Some(process)) => found.push((pid, process)),
                Ok(None) => {}
                // To be looked at again.
                Err(Unknown) => {
                    self.seen.remove(&pid);
                }
            }
        }
        // A child may come before its parent.
        loop {
            let left = found.len();
            found.retain(|(pid, process)| {
                let ours =
                    sessions.contains(&process.session) || self.known.contains_key(&process.parent);
                if ours {
                    self.known.insert(*pid, process.started);
                    sessions.insert(process.session);
                }
                !ours
            });
            if found.len() == left {
                break;
            }
        }
    }
}

fn is_from(process: Option<Process>, started: u64) -> bool {
    process.is_some_and(|process| process.started == started)
}

/// Does nothing if the process ended.
pub fn signal((pid, started): Member, signal: Signal) -> Result<(), Errno> {
    let is_same = || {
        let process = system::look(pid.as_raw_nonzero().get());
        process.is_ok_and(|process| is_from(process, started))
    };
    #[cfg(target_os = "linux")]
    {
        use rustix::process::{PidfdFlags, pidfd_open, pidfd_send_signal};
        match pidfd_open(pid, PidfdFlags::empty()) {
            // From here on another process with the same pid is safe.
            Ok(process) if is_same() => return pidfd_send_signal(process, signal),
            Ok(_) => return Err(Errno::SRCH),
            // Linux before 5.3, or too many files open.
            Err(Errno::NOSYS | Errno::MFILE | Errno::NFILE) => {}
            Err(error) => return Err(error),
        }
    }
    if !is_same() {
        return Err(Errno::SRCH);
    }
    rustix::process::kill_process(pid, signal)
}

/// Whether the process is in the terminal session that `leader` leads.
pub fn is_in_session(pid: Pid, leader: Pid) -> bool {
    // Not the one of rustix, which panics with the threads of the kernel: the id
    // of their session is zero.
    // SAFETY: it only asks for a number.
    unsafe { libc::getsid(pid.as_raw_nonzero().get()) == leader.as_raw_nonzero().get() }
}

/// What a process does with SIGTERM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Term {
    /// Or it is not known.
    Takes,
    /// It waits. An interactive shell does that while it starts another process,
    /// and may ignore it, along with what waited, right after.
    Blocks,
    /// As interactive shells do.
    Ignores,
}

pub fn term(pid: Pid) -> Term {
    system::term(pid)
}

/// Whether it still runs the same command line as the one that made it, as before
/// it becomes another program. `false` if unknown.
pub fn is_copy(pid: Pid, of: Pid) -> bool {
    system::is_copy(pid, of)
}

#[cfg(target_os = "linux")]
mod system {
    use std::collections::BTreeSet;
    use std::fs;

    use rustix::process::Pid;

    use super::{Look, Process, Term, Unknown};

    pub fn all() -> BTreeSet<i32> {
        let entries = fs::read_dir("/proc").into_iter().flatten();
        let pids = entries.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok());
        pids.collect()
    }

    pub fn look(pid: i32) -> Look {
        match fs::read(format!("/proc/{pid}/stat")) {
            Ok(stat) if stat.is_empty() => Ok(None),
            Ok(stat) => parse(&stat).ok_or(Unknown),
            Err(error) => match error.raw_os_error() {
                Some(libc::ENOENT | libc::ESRCH) => Ok(None),
                _ => Err(Unknown),
            },
        }
    }

    /// The outer `None` is for a text that is something else.
    pub(super) fn parse(stat: &[u8]) -> Option<Option<Process>> {
        // The name before it can have anything in it.
        let end = stat.iter().rposition(|byte| *byte == b')')?;
        let fields = std::str::from_utf8(stat.get(end + 1..)?).ok()?;
        // The first of these is the third of the file.
        let mut fields = fields.split_ascii_whitespace();
        if matches!(fields.next()?, "Z" | "X" | "x") {
            return Some(None);
        }
        Some(Some(Process {
            parent: fields.next()?.parse().ok()?,
            session: fields.nth(1)?.parse().ok()?,
            has_terminal: fields.next()? != "0",
            started: fields.nth(14)?.parse().ok()?,
        }))
    }

    pub fn term(pid: Pid) -> Term {
        let status = fs::read_to_string(format!("/proc/{}/status", pid.as_raw_nonzero()));
        let status = status.unwrap_or_default();
        let has = |name: &str| {
            let mask = status.lines().find_map(|line| line.strip_prefix(name));
            let mask = mask.and_then(|mask| u64::from_str_radix(mask.trim(), 16).ok());
            mask.is_some_and(|mask| mask & (1 << (libc::SIGTERM - 1)) != 0)
        };
        if has("SigIgn:") {
            Term::Ignores
        } else if has("SigBlk:") {
            Term::Blocks
        } else {
            Term::Takes
        }
    }

    pub fn is_copy(pid: Pid, of: Pid) -> bool {
        let line = |pid: Pid| fs::read(format!("/proc/{}/cmdline", pid.as_raw_nonzero())).ok();
        line(pid).is_some_and(|own| !own.is_empty() && Some(own) == line(of))
    }
}

/// macOS. Not even compiled where this was written.
#[cfg(not(target_os = "linux"))]
mod system {
    use std::collections::BTreeSet;

    use rustix::process::Pid;

    use super::{Look, Process, Term, Unknown};

    /// `PROC_FLAG_CONTROLT` of `sys/proc_info.h`, which `libc` does not have.
    const CONTROLT: u32 = 0x80;

    pub fn all() -> BTreeSet<i32> {
        // SAFETY: without a buffer it only tells how many there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        // Others may start in between.
        let mut pids = vec![0_i32; usize::try_from(count).unwrap_or(0) + 256];
        let size = i32::try_from(size_of_val(&pids[..])).unwrap_or(0);
        // SAFETY: `size` is the length in bytes of the buffer.
        let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
        pids.truncate(usize::try_from(count).unwrap_or(0));
        pids.into_iter().filter(|pid| *pid > 0).collect()
    }

    pub fn look(pid: i32) -> Look {
        // SAFETY: the type is the one of the flavor, and has only numbers.
        let process = unsafe { super::info::<libc::proc_bsdinfo>(pid, libc::PROC_PIDTBSDINFO) };
        let Some(process) = process else {
            let error = std::io::Error::last_os_error().raw_os_error();
            return if error == Some(libc::ESRCH) {
                Ok(None)
            } else {
                Err(Unknown)
            };
        };
        // SAFETY: it only asks for a number.
        let session = unsafe { libc::getsid(pid) };
        Ok((process.pbi_status != libc::SZOMB).then_some(Process {
            parent: i32::try_from(process.pbi_ppid).map_err(|_| Unknown)?,
            session,
            has_terminal: process.pbi_flags & CONTROLT != 0,
            started: process.pbi_start_tvsec * 1_000_000 + process.pbi_start_tvusec,
        }))
    }

    pub fn term(_: Pid) -> Term {
        Term::Takes
    }

    pub fn is_copy(_: Pid, _: Pid) -> bool {
        false
    }
}

/// What macOS tells about a process.
///
/// # Safety
///
/// `T` has to be what `flavor` fills in, and valid if it is all zeros.
#[cfg(not(target_os = "linux"))]
pub unsafe fn info<T>(pid: i32, flavor: libc::c_int) -> Option<T> {
    // SAFETY: as above, and the size given is that of the value.
    unsafe {
        let mut value: T = std::mem::zeroed();
        let size = size_of::<T>() as libc::c_int;
        let read = libc::proc_pidinfo(pid, flavor, 0, (&raw mut value).cast(), size);
        (read == size).then_some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(parent: i32, session: i32, started: u64) -> Look {
        Ok(Some(Process {
            parent,
            session,
            has_terminal: false,
            started,
        }))
    }

    fn table(processes: &[(i32, Look)]) -> Table {
        Table {
            listed: processes.iter().map(|(pid, _)| *pid).collect(),
            read: processes.iter().copied().collect(),
        }
    }

    fn family() -> Family {
        Family::new(Pid::from_raw(100).unwrap(), BTreeMap::new())
    }

    fn pids(family: &Family) -> Vec<i32> {
        family.known.keys().copied().collect()
    }

    #[test]
    fn descendants_are_known_after_their_parents_ended() {
        let mut family = family();
        let engine = std::process::id() as i32;
        family.look(&mut table(&[
            (engine, process(1, 50, 1)),
            (50, process(1, 50, 1)),
            // The engine started both of these.
            (100, process(engine, 100, 2)),
            (200, process(engine, 200, 2)),
            (201, process(200, 200, 3)),
            (101, process(100, 100, 3)),
            // Left the session, and has a child listed before it.
            (105, process(101, 105, 4)),
            (104, process(105, 105, 5)),
        ]));
        assert_eq!(pids(&family), [100, 101, 104, 105]);

        family.look(&mut table(&[
            (engine, process(1, 50, 1)),
            (50, process(1, 50, 1)),
            // Waits to be reaped.
            (100, Ok(None)),
            (104, process(1, 105, 5)),
            // Found by the session that a known one made.
            (106, process(1, 105, 6)),
            // The number of one that ended, now of somebody else.
            (101, process(1, 101, 7)),
            (107, process(101, 101, 8)),
        ]));
        assert_eq!(pids(&family), [104, 106]);

        // Nobody is left in that session, so its number may be used again.
        family.look(&mut table(&[(100, Ok(None)), (105, process(1, 105, 9))]));
        family.look(&mut table(&[
            (100, Ok(None)),
            (105, process(1, 105, 9)),
            (108, process(105, 105, 9)),
        ]));
        assert_eq!(pids(&family), [0; 0]);
    }

    #[test]
    fn those_known_by_another_engine_are_checked() {
        let known = BTreeMap::from([(101, 3), (102, 3)]);
        let mut family = Family::new(Pid::from_raw(100).unwrap(), known);
        family.look(&mut table(&[
            (101, process(1, 101, 3)),
            (102, process(1, 102, 4)),
            (103, process(101, 103, 5)),
            (104, process(102, 104, 5)),
        ]));
        assert_eq!(pids(&family), [101, 103]);

        // Those that cannot be read are neither forgotten nor given up.
        family.look(&mut table(&[
            (101, Err(Unknown)),
            (105, Err(Unknown)),
            (103, process(101, 103, 5)),
        ]));
        assert_eq!(pids(&family), [101, 103]);
        family.look(&mut table(&[
            (101, Ok(None)),
            (105, process(103, 105, 6)),
            (103, process(1, 103, 5)),
        ]));
        assert_eq!(pids(&family), [103, 105]);
    }

    #[test]
    fn real_processes_are_found_and_signalled_only_if_the_same() {
        let mut child = std::process::Command::new("sleep")
            .arg("1000")
            .spawn()
            .unwrap();
        let pid = child.id() as i32;
        let mut family = Family::new(Pid::from_raw(pid).unwrap(), BTreeMap::new());
        // Not the leader of a session, but known by its number.
        let started = Table::read().get(pid).unwrap().unwrap().started;
        family.known.insert(pid, started);
        family.look(&mut Table::read());
        let member = family.members().next().unwrap();
        assert_eq!(family.members().count(), 1);
        assert!(signal((member.0, started + 1), Signal::KILL).is_err());
        assert!(child.try_wait().unwrap().is_none());
        signal(member, Signal::KILL).unwrap();
        while Table::read().get(pid).unwrap().is_some() {
            std::thread::yield_now();
        }
        family.look(&mut Table::read());
        assert_eq!(family.members().count(), 0);
        child.wait().unwrap();
        // A thread of the kernel.
        assert!(!is_in_session(Pid::from_raw(2).unwrap(), member.0));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_file_of_linux_is_understood() {
        let stat = b"7 (a) Z b) S 1 7 9 34816 7 4194560 1 2 3 4 11 22 33 44 20 0 1 0 555 999 77";
        let process = system::parse(stat).unwrap().unwrap();
        assert_eq!(
            (process.parent, process.session, process.started),
            (1, 9, 555)
        );
        assert!(
            system::parse(b"7 (a) Z 1 7 9 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 5 1")
                .unwrap()
                .is_none()
        );
        assert!(system::parse(b"7 (a) S 1").is_none());
        assert!(system::parse(b"").is_none());
    }
}
