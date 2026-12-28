//! How much the computer and the services use. Every number about a CPU needs two
//! readings, so the first one only prepares the next.

use std::collections::{BTreeSet, HashMap};
use std::time::Instant;

use rustix::process::Pid;
use serde::Serialize;

use crate::members;

#[derive(Debug, Clone, Serialize)]
pub struct Sample {
    pub machine: Machine,
    pub sessions: Vec<Usage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    /// Percentage of all of it.
    pub cpu: f64,
    /// In bytes.
    pub memory_used: u64,
    pub memory_total: u64,
}

/// Of all the processes of a session.
#[derive(Debug, Clone, Serialize)]
pub struct Usage {
    pub id: u32,
    /// 100 is one core.
    pub cpu: f64,
    /// In bytes. What processes share counts once for each.
    pub memory: u64,
    /// TCP ports where it takes connections.
    pub ports: BTreeSet<u16>,
}

/// A process: another one with the same pid started at another time.
type Key = (i32, u64);

struct Process {
    key: Key,
    /// Seconds of CPU since it started.
    cpu: f64,
    memory: u64,
}

struct Reading {
    at: Instant,
    cpu: HashMap<Key, f64>,
}

#[derive(Default)]
pub struct Meter {
    system: system::System,
    last: Option<Reading>,
}

impl Meter {
    /// `sessions` are the id of each one and the process that leads it. Takes a
    /// while, and must not run twice at a time. `None` if there is nothing to
    /// compare with, or if the system does not tell.
    pub fn read(&mut self, sessions: &[(u32, Pid)]) -> Option<Sample> {
        let machine = self.system.machine();
        let at = Instant::now();
        let read = sessions.iter().map(|(id, leader)| {
            let members = members::of(*leader);
            let processes = members.iter().filter_map(|pid| self.system.process(*pid));
            (*id, processes.collect::<Vec<_>>(), members)
        });
        let read: Vec<_> = read.collect();
        let processes = read.iter().flat_map(|(_, processes, _)| processes);
        let cpu = processes
            .map(|process| (process.key, process.cpu))
            .collect();
        let last = self.last.replace(Reading { at, cpu })?;
        let machine = machine?;
        let elapsed = (at - last.at).as_secs_f64();
        if elapsed <= 0.0 {
            return None;
        }

        let members: Vec<_> = read.iter().map(|(_, _, members)| &members[..]).collect();
        let ports = system::ports(&members);
        let sessions = read.iter().zip(ports).map(|((id, processes, _), ports)| {
            let used = processes.iter().map(|process| {
                // One that was not there started since, and all of it counts.
                let before = last.cpu.get(&process.key).copied().unwrap_or(0.0);
                (process.cpu - before).max(0.0)
            });
            Usage {
                id: *id,
                cpu: round(used.sum::<f64>() / elapsed * 100.0),
                memory: processes.iter().map(|process| process.memory).sum(),
                ports,
            }
        });
        Some(Sample {
            machine: Machine {
                cpu: round(machine.cpu),
                ..machine
            },
            sessions: sessions.collect(),
        })
    }
}

/// One decimal place. More would only be noise.
fn round(percent: f64) -> f64 {
    (percent * 10.0).round() / 10.0
}

#[cfg(target_os = "linux")]
mod system {
    use std::collections::{BTreeSet, HashMap};
    use std::fs;

    use rustix::process::Pid;

    use super::{Machine, Process};

    /// Remembers the time that all the cores were busy, and in total.
    #[derive(Default)]
    pub struct System(Option<(u64, u64)>);

    impl System {
        pub fn machine(&mut self) -> Option<Machine> {
            let now = cpu_times(&fs::read_to_string("/proc/stat").ok()?)?;
            let last = self.0.replace(now)?;
            let busy = now.0.saturating_sub(last.0);
            let total = now.1.checked_sub(last.1).filter(|total| *total > 0)?;
            let memory = fs::read_to_string("/proc/meminfo").ok()?;
            let memory_total = memory_field(&memory, "MemTotal:")?;
            let available = memory_field(&memory, "MemAvailable:")?;
            Some(Machine {
                cpu: (busy as f64 / total as f64 * 100.0).min(100.0),
                memory_used: memory_total.saturating_sub(available),
                memory_total,
            })
        }

        pub fn process(&self, pid: Pid) -> Option<Process> {
            let pid = pid.as_raw_nonzero().get();
            let stat = fs::read(format!("/proc/{pid}/stat")).ok()?;
            let (ticks, started, pages) = process_stat(&stat)?;
            Some(Process {
                key: (pid, started),
                cpu: ticks as f64 / rustix::param::clock_ticks_per_second() as f64,
                memory: pages * rustix::param::page_size() as u64,
            })
        }
    }

    pub(super) fn cpu_times(stat: &str) -> Option<(u64, u64)> {
        let times = stat.lines().next()?.strip_prefix("cpu ")?;
        // The time of virtual machines, after these, is already in the first.
        let times = times.split_whitespace().take(8).map(str::parse);
        let times: Vec<u64> = times.collect::<Result<_, _>>().ok()?;
        let total: u64 = times.iter().sum();
        // Idle, and waiting for a disk.
        let idle = times.get(3)? + times.get(4)?;
        Some((total.saturating_sub(idle), total))
    }

    fn memory_field(meminfo: &str, name: &str) -> Option<u64> {
        let value = meminfo.lines().find_map(|line| line.strip_prefix(name))?;
        let kib: u64 = value.trim().strip_suffix("kB")?.trim().parse().ok()?;
        Some(kib * 1024)
    }

    /// The CPU time, the start and the pages in memory.
    pub(super) fn process_stat(stat: &[u8]) -> Option<(u64, u64, u64)> {
        // The name before it can have anything in it.
        let end = stat.iter().rposition(|byte| *byte == b')')?;
        let fields = std::str::from_utf8(stat.get(end + 1..)?).ok()?;
        let fields: Vec<&str> = fields.split_whitespace().collect();
        // The first of these is the third of the file.
        let field = |number: usize| fields.get(number - 3)?.parse::<u64>().ok();
        Some((field(14)? + field(15)?, field(22)?, field(24)?))
    }

    /// The ports of each group of processes.
    pub fn ports(groups: &[&[Pid]]) -> Vec<BTreeSet<u16>> {
        let mut listening = HashMap::new();
        if groups.iter().any(|group| !group.is_empty()) {
            // Without IPv6 there is no second file.
            for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
                listening.extend(listening_sockets(
                    &fs::read_to_string(file).unwrap_or_default(),
                ));
            }
        }
        let ports_of = |pid: &Pid| {
            let dir = format!("/proc/{}/fd", pid.as_raw_nonzero());
            let files = fs::read_dir(dir).into_iter().flatten().flatten();
            let sockets = files.filter_map(|file| {
                let target = fs::read_link(file.path()).ok()?;
                let socket = target.to_str()?.strip_prefix("socket:[")?;
                socket.strip_suffix(']')?.parse::<u64>().ok()
            });
            let ports = sockets.filter_map(|socket| listening.get(&socket).copied());
            ports.collect::<Vec<u16>>()
        };
        let groups = groups.iter();
        groups
            .map(|group| {
                if listening.is_empty() {
                    return BTreeSet::new();
                }
                group.iter().flat_map(ports_of).collect()
            })
            .collect()
    }

    /// The number and the port of each socket that takes connections.
    pub(super) fn listening_sockets(table: &str) -> HashMap<u64, u16> {
        let sockets = table.lines().skip(1).filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            let [_, local, _, "0A", _, _, _, _, _, inode, ..] = fields[..] else {
                return None;
            };
            let (_, port) = local.rsplit_once(':')?;
            Some((inode.parse().ok()?, u16::from_str_radix(port, 16).ok()?))
        });
        sockets.collect()
    }
}

/// macOS. Not even compiled where this was written.
#[cfg(not(target_os = "linux"))]
mod system {
    use std::collections::{BTreeSet, HashMap};
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use rustix::process::Pid;

    use super::{Machine, Process};

    /// `lsof` normally takes much less.
    const LSOF_LIMIT: Duration = Duration::from_secs(5);

    #[derive(Default)]
    pub struct System {
        system: Option<sysinfo::System>,
        /// The CPU was read before.
        ready: bool,
    }

    impl System {
        pub fn machine(&mut self) -> Option<Machine> {
            if self.system.is_none() {
                self.system = sysinfo::System::new().ok();
            }
            let system = self.system.as_mut()?;
            system.refresh_cpu_usage();
            system.refresh_memory();
            if !std::mem::replace(&mut self.ready, true) {
                return None;
            }
            Some(Machine {
                cpu: f64::from(system.global_cpu_usage()).clamp(0.0, 100.0),
                memory_used: system.used_memory(),
                memory_total: system.total_memory(),
            })
        }

        pub fn process(&self, pid: Pid) -> Option<Process> {
            let pid = pid.as_raw_nonzero().get();
            let task: libc::proc_taskinfo = info(pid, libc::PROC_PIDTASKINFO)?;
            let process: libc::proc_bsdinfo = info(pid, libc::PROC_PIDTBSDINFO)?;
            let started = process.pbi_start_tvsec * 1_000_000 + process.pbi_start_tvusec;
            let ticks = task.pti_total_user + task.pti_total_system;
            Some(Process {
                key: (pid, started),
                cpu: ticks as f64 * seconds_per_tick()?,
                memory: task.pti_resident_size,
            })
        }
    }

    /// `T` has to be what `flavor` fills in: numbers only, so that zeros are
    /// valid too.
    fn info<T>(pid: i32, flavor: libc::c_int) -> Option<T> {
        // SAFETY: as above, and the size given is that of the value.
        unsafe {
            let mut value: T = std::mem::zeroed();
            let size = size_of::<T>() as libc::c_int;
            let read = libc::proc_pidinfo(pid, flavor, 0, (&raw mut value).cast(), size);
            (read == size).then_some(value)
        }
    }

    // The crate that it is said to be replaced by is not a dependency.
    #[allow(deprecated)]
    fn seconds_per_tick() -> Option<f64> {
        let mut base = libc::mach_timebase_info { numer: 0, denom: 0 };
        // SAFETY: it only fills in the value.
        let result = unsafe { libc::mach_timebase_info(&mut base) };
        (result == 0 && base.denom != 0)
            .then(|| f64::from(base.numer) / f64::from(base.denom) / 1e9)
    }

    /// The ports of each group of processes.
    pub fn ports(groups: &[&[Pid]]) -> Vec<BTreeSet<u16>> {
        let ports = listening(groups).unwrap_or_default();
        let ports_of = |pid: &Pid| {
            let ports = ports.get(&pid.as_raw_nonzero().get());
            ports.into_iter().flatten().copied()
        };
        let groups = groups.iter();
        groups
            .map(|group| group.iter().flat_map(ports_of).collect())
            .collect()
    }

    fn listening(groups: &[&[Pid]]) -> Option<HashMap<i32, Vec<u16>>> {
        let pids = groups.iter().flat_map(|group| group.iter());
        let pids: Vec<String> = pids.map(|pid| pid.as_raw_nonzero().to_string()).collect();
        if pids.is_empty() {
            return None;
        }
        // A list of lines `p<pid>`, each followed by its `n<address>:<port>`.
        let mut child = Command::new("/usr/sbin/lsof")
            .args(["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-Fpn", "-p"])
            .arg(pids.join(","))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let start = Instant::now();
        while matches!(child.try_wait(), Ok(None)) {
            if start.elapsed() > LSOF_LIMIT {
                let _ = child.kill();
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        // It also fails if only some of them have a port.
        let output = child.wait_with_output().ok()?;
        let mut ports: HashMap<i32, Vec<u16>> = HashMap::new();
        let mut pid = 0;
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            if let Some(number) = line.strip_prefix('p') {
                pid = number.parse().unwrap_or(0);
            } else if let Some(address) = line.strip_prefix('n')
                && let Some((_, port)) = address.rsplit_once(':')
                && let Ok(port) = port.parse()
            {
                ports.entry(pid).or_default().push(port);
            }
        }
        Some(ports)
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn the_files_of_linux_are_understood() {
        let stat = "cpu  10 1 5 100 20 2 3 4 9 9\ncpu0 1 1 1 1 1 1 1 1 1 1\n";
        assert_eq!(system::cpu_times(stat), Some((25, 145)));
        assert_eq!(system::cpu_times("intr 1\n"), None);

        let stat = b"7 (a) b) S 1 7 7 34816 7 4194560 1 2 3 4 11 22 33 44 20 0 1 0 555 999 77 1";
        assert_eq!(system::process_stat(stat), Some((33, 555, 77)));
        assert_eq!(system::process_stat(b"7 (a) S 1"), None);
        assert_eq!(system::process_stat(b""), None);

        let table = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0 100 0 0 10 0
   1: 0100007F:1F91 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 4243 1 0 100 0 0 10 0
   2: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4244 1 0
   3: broken";
        let sockets = system::listening_sockets(table);
        assert_eq!(sockets, HashMap::from([(4242, 8080), (4244, 80)]));
    }
}
