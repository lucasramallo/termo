//! How much the computer and the services use. Every number about a CPU needs two
//! readings, so the first one only prepares the next.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::time::Instant;

use rustix::process::Pid;
use serde::Serialize;

use crate::members::Member;

#[derive(Debug, Clone, Serialize)]
pub struct Sample {
    pub machine: Machine,
    pub sessions: Vec<Usage>,
    pub containers: Vec<ContainerUsage>,
    pub detected: Vec<DetectedUsage>,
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

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DetectedUsage {
    pub id: String,
    /// 100 is one core.
    pub cpu: f64,
    /// In bytes. What processes share counts once for each.
    pub memory: u64,
}

/// A container to measure.
#[derive(Debug, Clone)]
pub struct Contained {
    pub id: String,
    /// The id that Docker gave it.
    pub docker: String,
    /// Says nothing where they run in a virtual machine.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub pid: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ContainerUsage {
    pub id: String,
    /// 100 is one core.
    pub cpu: f64,
    /// In bytes, without what the system only keeps in case it is read again.
    pub memory: u64,
}

impl ContainerUsage {
    pub fn new(id: String, cpu: f64, memory: u64) -> Self {
        let cpu = round(cpu);
        Self { id, cpu, memory }
    }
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
    /// When each container was read, by the id that Docker gave it, and the
    /// microseconds of CPU that it had used.
    containers: HashMap<String, (Instant, u64)>,
}

impl Meter {
    /// Also returns those that the system does not tell about. One that was not
    /// read before is in neither.
    pub fn read_containers(
        &mut self,
        containers: Vec<Contained>,
    ) -> (Vec<ContainerUsage>, Vec<Contained>) {
        let mut read = HashMap::new();
        let mut usage = Vec::new();
        let mut unknown = Vec::new();
        for container in containers {
            let Some((cpu, memory)) = system::container(Path::new("/"), &container) else {
                unknown.push(container);
                continue;
            };
            let at = Instant::now();
            if let Some((before, used)) = self.containers.get(&container.docker) {
                let elapsed = (at - *before).as_micros().max(1) as f64;
                // It starts over along with the container.
                let used = cpu.checked_sub(*used).unwrap_or(cpu) as f64;
                let share = used / elapsed * 100.0;
                usage.push(ContainerUsage::new(container.id, share, memory));
            }
            read.insert(container.docker, (at, cpu));
        }
        self.containers = read;
        (usage, unknown)
    }

    /// `sessions` are the id of each one and its processes, and `detected` the
    /// same of what runs outside of them. Takes a while, and
    /// must not run twice at a time. `None` if there is nothing to compare with,
    /// or if the system does not tell.
    pub fn read(
        &mut self,
        sessions: &[(u32, Vec<Member>)],
        detected: &[(String, Vec<Member>)],
    ) -> Option<Sample> {
        let machine = self.system.machine();
        let at = Instant::now();
        let groups = sessions.iter().map(|(_, members)| members);
        let groups = groups.chain(detected.iter().map(|(_, members)| members));
        let read = groups.map(|members| {
            let processes = members.iter().filter_map(|(pid, started)| {
                let process = self.system.process(*pid)?;
                (process.key.1 == *started).then_some(process)
            });
            let pids: Vec<Pid> = members.iter().map(|(pid, _)| *pid).collect();
            (processes.collect::<Vec<_>>(), pids)
        });
        let read: Vec<_> = read.collect();
        let processes = read.iter().flat_map(|(processes, _)| processes);
        let cpu = processes
            .map(|process| (process.key, process.cpu))
            .collect();
        let last = self.last.replace(Reading { at, cpu })?;
        let machine = machine?;
        let elapsed = (at - last.at).as_secs_f64();
        if elapsed <= 0.0 {
            return None;
        }

        let (of_sessions, of_detected) = read.split_at(sessions.len());
        let members: Vec<_> = of_sessions.iter().map(|(_, pids)| &pids[..]).collect();
        let ports = system::ports(&members);
        let measure = |processes: &[Process]| {
            let used = processes.iter().map(|process| {
                // One that was not there started since, and all of it counts.
                let before = last.cpu.get(&process.key).copied().unwrap_or(0.0);
                (process.cpu - before).max(0.0)
            });
            let cpu = round(used.sum::<f64>() / elapsed * 100.0);
            (cpu, processes.iter().map(|process| process.memory).sum())
        };
        let usage = sessions.iter().zip(of_sessions).zip(ports);
        let usage = usage.map(|(((id, _), (processes, _)), ports)| {
            let (cpu, memory) = measure(processes);
            Usage {
                id: *id,
                cpu,
                memory,
                ports,
            }
        });
        let detected = detected.iter().zip(of_detected);
        let detected = detected.map(|((id, _), (processes, _))| {
            let (cpu, memory) = measure(processes);
            DetectedUsage {
                id: id.clone(),
                cpu,
                memory,
            }
        });
        Some(Sample {
            machine: Machine {
                cpu: round(machine.cpu),
                ..machine
            },
            sessions: usage.collect(),
            containers: Vec::new(),
            detected: detected.collect(),
        })
    }
}

/// Whether any of these processes takes connections in this port. They are only
/// looked for if somebody does.
pub fn opens(port: u16, members: impl FnOnce() -> Option<Vec<Member>>) -> bool {
    if !system::may_be_open(port) {
        return false;
    }
    let pids: Vec<Pid> = members()
        .into_iter()
        .flatten()
        .map(|(pid, _)| pid)
        .collect();
    let ports = system::ports(&[&pids]);
    ports.iter().any(|ports| ports.contains(&port))
}

/// The ports of each of these processes.
pub fn ports_of(pids: &[i32]) -> BTreeMap<i32, BTreeSet<u16>> {
    let pids: Vec<Pid> = pids.iter().filter_map(|pid| Pid::from_raw(*pid)).collect();
    let groups: Vec<&[Pid]> = pids.iter().map(std::slice::from_ref).collect();
    let ports = system::ports(&groups).into_iter();
    let pids = pids.iter().map(|pid| pid.as_raw_nonzero().get());
    pids.zip(ports).collect()
}

/// Who takes the connections of a port of this computer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Holder {
    /// None of another user can be found.
    pub pids: Vec<i32>,
    pub name: Option<String>,
    /// Docker does it for a container.
    pub is_docker: bool,
}

/// `None` if the port is free.
pub fn holder(port: u16) -> Option<Holder> {
    system::holder(port)
}

/// One decimal place. More would only be noise.
fn round(percent: f64) -> f64 {
    (percent * 10.0).round() / 10.0
}

#[cfg(target_os = "linux")]
mod system {
    use std::collections::{BTreeSet, HashMap};
    use std::fs;
    use std::path::Path;

    use rustix::process::Pid;

    use super::{Contained, Holder, Machine, Process};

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

    /// The microseconds of CPU and the memory of a container, from the second
    /// version of cgroups. `root` is where the file systems are.
    pub fn container(root: &Path, container: &Contained) -> Option<(u64, u64)> {
        let Contained { docker, pid, .. } = container;
        let groups = fs::read_to_string(root.join(format!("proc/{pid}/cgroup"))).ok()?;
        let group = container_group(&groups, docker)?;
        let group = root.join("sys/fs/cgroup").join(group);
        let read = |name: &str| fs::read_to_string(group.join(name)).ok();
        let field = |text: &str, name: &str| {
            let mut lines = text.lines();
            lines.find_map(|line| line.strip_prefix(name)?.strip_prefix(' ')?.parse().ok())
        };
        let cpu: u64 = field(&read("cpu.stat")?, "usage_usec")?;
        let memory: u64 = read("memory.current")?.trim().parse().ok()?;
        // As Docker does.
        let cache = read("memory.stat").and_then(|stat| field(&stat, "inactive_file"));
        Some((cpu, memory.saturating_sub(cache.unwrap_or(0))))
    }

    /// The group of the whole container, which may have others inside. The pid
    /// may be of something else here if Docker runs in another machine, and then
    /// there is none.
    fn container_group<'a>(groups: &'a str, docker: &str) -> Option<&'a str> {
        let path = groups.lines().find_map(|line| line.strip_prefix("0::/"))?;
        let at = path.find(docker).filter(|_| !docker.is_empty())?;
        let end = path[at..].find('/').map_or(path.len(), |end| at + end);
        Some(&path[..end])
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

    /// Without IPv6 there is no second file.
    const TABLES: [&str; 2] = ["/proc/net/tcp", "/proc/net/tcp6"];

    pub fn may_be_open(port: u16) -> bool {
        let mut tables = TABLES
            .iter()
            .filter_map(|file| fs::read_to_string(file).ok());
        tables.any(|table| listening_sockets(&table).values().any(|open| *open == port))
    }

    pub fn holder(port: u16) -> Option<Holder> {
        let tables = TABLES
            .iter()
            .filter_map(|file| fs::read_to_string(file).ok());
        let sockets: BTreeSet<u64> = tables
            .flat_map(|table| local_sockets(&table, port))
            .collect();
        if sockets.is_empty() {
            return None;
        }
        let mut holder = Holder::default();
        let port = port.to_string();
        for entry in fs::read_dir("/proc").into_iter().flatten().flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|pid| pid.parse().ok()) else {
                continue;
            };
            let dir = entry.path();
            if open_sockets(&dir).any(|socket| sockets.contains(&socket)) {
                holder.pids.push(pid);
                // The system only knows the name of a thread, which may be any.
                let thread = || {
                    let name = fs::read_to_string(dir.join("comm")).ok()?;
                    Some(name.trim().to_owned())
                };
                let name = || crate::detect::program_name(pid).or_else(thread);
                holder.name = holder.name.or_else(name);
            }
            // It belongs to the system, which tells only this about it.
            let args = fs::read(dir.join("cmdline")).unwrap_or_default();
            holder.is_docker |= is_proxy_of(&args, &port);
        }
        Some(holder)
    }

    pub(super) fn is_proxy_of(args: &[u8], port: &str) -> bool {
        let args: Vec<&[u8]> = args.split(|byte| *byte == 0).collect();
        args[0].ends_with(b"docker-proxy")
            && args
                .windows(2)
                .any(|pair| pair[0] == b"-host-port" && pair[1] == port.as_bytes())
    }

    fn open_sockets(process: &Path) -> impl Iterator<Item = u64> {
        let files = fs::read_dir(process.join("fd"))
            .into_iter()
            .flatten()
            .flatten();
        files.filter_map(|file| {
            let target = fs::read_link(file.path()).ok()?;
            let socket = target.to_str()?.strip_prefix("socket:[")?;
            socket.strip_suffix(']')?.parse().ok()
        })
    }

    /// The numbers of the sockets that would not let a program of this computer
    /// take the port. One of a single address of the network, as those of the
    /// bridges of Docker, does not matter to most.
    pub(super) fn local_sockets(table: &str, port: u16) -> Vec<u64> {
        let sockets = table.lines().skip(1).filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            let [_, local, _, "0A", _, _, _, _, _, inode, ..] = fields[..] else {
                return None;
            };
            let (address, open) = local.rsplit_once(':')?;
            let same = u16::from_str_radix(open, 16) == Ok(port);
            (same && is_local(address)).then_some(inode.parse().ok()?)
        });
        sockets.collect()
    }

    /// Any address, or one of this computer only. Written in groups of 4 bytes,
    /// each one from the last to the first.
    fn is_local(address: &str) -> bool {
        const IPV4: &str = "0000000000000000FFFF0000";
        let address = address.strip_prefix(IPV4).unwrap_or(address);
        address.bytes().all(|digit| digit == b'0')
            || address == "00000000000000000000000001000000"
            || (address.len() == 8 && address.ends_with("7F"))
    }

    /// The ports of each group of processes.
    pub fn ports(groups: &[&[Pid]]) -> Vec<BTreeSet<u16>> {
        let mut listening = HashMap::new();
        if groups.iter().any(|group| !group.is_empty()) {
            for file in TABLES {
                listening.extend(listening_sockets(
                    &fs::read_to_string(file).unwrap_or_default(),
                ));
            }
        }
        let ports_of = |pid: &Pid| {
            let dir = format!("/proc/{}", pid.as_raw_nonzero());
            let sockets = open_sockets(Path::new(&dir));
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
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use rustix::process::Pid;

    use super::{Contained, Holder, Machine, Process};
    use crate::members::info;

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
            // SAFETY: the types are the ones of the flavors, and have only numbers.
            let (task, process): (libc::proc_taskinfo, libc::proc_bsdinfo) = unsafe {
                (
                    info(pid, libc::PROC_PIDTASKINFO)?,
                    info(pid, libc::PROC_PIDTBSDINFO)?,
                )
            };
            let started = process.pbi_start_tvsec * 1_000_000 + process.pbi_start_tvusec;
            let ticks = task.pti_total_user + task.pti_total_system;
            Some(Process {
                key: (pid, started),
                cpu: ticks as f64 * seconds_per_tick()?,
                memory: task.pti_resident_size,
            })
        }
    }

    /// They run in a virtual machine.
    pub fn container(_: &Path, _: &Contained) -> Option<(u64, u64)> {
        None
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

    /// Only `ports` can tell.
    pub fn may_be_open(_: u16) -> bool {
        true
    }

    pub fn holder(port: u16) -> Option<Holder> {
        let port = format!("-iTCP:{port}");
        let told = lsof(&["-nP", "-a", &port, "-sTCP:LISTEN", "-Fpc"])?;
        let field = |name: char| told.lines().filter_map(move |line| line.strip_prefix(name));
        let holder = Holder {
            pids: field('p').filter_map(|pid| pid.parse().ok()).collect(),
            name: field('c').next().map(Into::into),
            is_docker: field('c').any(|name| name.starts_with("com.docke")),
        };
        (!holder.pids.is_empty()).then_some(holder)
    }

    fn listening(groups: &[&[Pid]]) -> Option<HashMap<i32, Vec<u16>>> {
        let pids = groups.iter().flat_map(|group| group.iter());
        let pids: Vec<String> = pids.map(|pid| pid.as_raw_nonzero().to_string()).collect();
        if pids.is_empty() {
            return None;
        }
        // A list of lines `p<pid>`, each followed by its `n<address>:<port>`.
        let pids = pids.join(",");
        let told = lsof(&["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-Fpn", "-p", &pids])?;
        let mut ports: HashMap<i32, Vec<u16>> = HashMap::new();
        let mut pid = 0;
        for line in told.lines() {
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

    fn lsof(args: &[&str]) -> Option<String> {
        let mut child = Command::new("/usr/sbin/lsof")
            .args(args)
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
        Some(String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn the_group_of_a_container_is_measured() {
        let root = tempfile::tempdir().unwrap();
        let docker = "ab".repeat(32);
        let group = format!("system.slice/docker-{docker}.scope");
        let dir = root.path().join("sys/fs/cgroup").join(&group);
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(root.path().join("proc/7")).unwrap();
        let write = |name: &str, text: &str| fs::write(dir.join(name), text).unwrap();
        write("cpu.stat", "usage_usec 1500\nuser_usec 1000\n");
        write("memory.current", "5000\n");
        let container = Contained {
            id: "c".into(),
            docker,
            pid: 7,
        };
        let read = |groups: &str| {
            fs::write(root.path().join("proc/7/cgroup"), groups).unwrap();
            system::container(root.path(), &container)
        };
        assert_eq!(read(&format!("0::/{group}\n")), Some((1500, 5000)));
        write(
            "memory.stat",
            "anon 9\ninactive_file_x 1\ninactive_file 1200\n",
        );
        for groups in [
            format!("0::/{group}\n"),
            format!("1:name=systemd:/x\n0::/{group}/init.scope\n"),
        ] {
            assert_eq!(read(&groups), Some((1500, 3800)), "{groups}");
        }
        // Of something else, or of the first version.
        for groups in [
            "0::/user.slice\n".into(),
            format!("4:memory:/docker/{group}\n"),
        ] {
            assert_eq!(read(&groups), None, "{groups}");
        }
    }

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

    #[test]
    fn only_some_addresses_take_a_port_from_the_others() {
        let zeros = "0".repeat(32);
        for (address, taken) in [
            ("00000000", true),
            ("0100007F", true),
            ("0101007F", true),
            // 172.17.0.1, and 127 in another place.
            ("010011AC", false),
            ("7F000001", false),
            (&*zeros, true),
            ("00000000000000000000000001000000", true),
            ("0000000000000000FFFF00000100007F", true),
            ("0000000000000000FFFF0000010011AC", false),
            ("000080FE00000000FF005450B6AD1DFE", false),
        ] {
            let table = format!("head\n 0: {address}:1F90 0:0 0A 0:0 0:0 0 1000 0 42 1\n");
            let expected: &[u64] = if taken { &[42] } else { &[] };
            assert_eq!(system::local_sockets(&table, 8080), expected, "{address}");
            assert!(system::local_sockets(&table, 8081).is_empty());
        }
        let proxy =
            |port: &str| format!("/usr/bin/docker-proxy\0-proto\0tcp\0-host-port\0{port}\0");
        assert!(system::is_proxy_of(proxy("5432").as_bytes(), "5432"));
        assert!(!system::is_proxy_of(proxy("543").as_bytes(), "5432"));
        assert!(!system::is_proxy_of(b"", "5432"));
    }
}
