//! Finds the servers that the agents left running outside of their terminals.
//!
//! What an agent runs in the background has a session of the system of its own,
//! while its tools, such as MCP servers, stay in the one of the terminal. On Linux
//! each process carries the number and the key of the session of Termo that it
//! came from, whatever became of its parents. Elsewhere only those that still
//! descend from the terminal are found.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;

use rustix::process::Pid;

use crate::agent::is_hidden;
use crate::members::{Member, Process, Table};
use crate::monitor;

/// Characters of a command, as many as a service may have.
const MAX_COMMAND: usize = 1000;

const MAX_NAME: usize = 40;

/// Those that are not from a session are read again after this many looks, as
/// another one could have the same pid by then.
const FORGET: u32 = 30;

/// A session of Termo, which may be over.
#[derive(Debug, Clone)]
pub struct Origin {
    pub session: u32,
    pub key: String,
    /// The process that leads the terminal.
    pub leader: i32,
    pub agent: Option<i32>,
}

/// A server, along with what started it and what it started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Server {
    pub session: u32,
    /// The topmost one, below the shell that the agent ran it with.
    pub top: Member,
    pub members: Vec<Member>,
    pub ports: BTreeSet<u16>,
    pub name: String,
    pub command: String,
    pub folder: String,
}

/// What an agent has running outside of its terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tasks {
    pub count: usize,
    /// Each one has a server, and nothing else.
    pub only_servers: bool,
}

#[derive(Debug, Default)]
pub struct Found {
    pub servers: Vec<Server>,
    /// By session.
    pub tasks: BTreeMap<u32, Tasks>,
    /// Sessions that still have something running outside of their terminal.
    pub alive: BTreeSet<u32>,
}

struct Mark {
    started: u64,
    session: u32,
    key: String,
}

#[derive(Default)]
pub struct Scanner {
    marked: HashMap<i32, Mark>,
    /// Not from any session.
    others: HashSet<i32>,
    looks: u32,
    /// Neither the command nor the folder of one is looked at twice.
    known: HashMap<Member, (String, String, String)>,
}

impl Scanner {
    /// Reads the system. `services` are the processes that lead those of Termo.
    pub fn look(&mut self, origins: &[Origin], services: &[i32]) -> Found {
        let mut table = Table::read();
        self.mark(&mut table, origins);
        let mut outside: BTreeMap<i32, (u32, Process)> = BTreeMap::new();
        let own = std::process::id() as i32;
        self.marked.retain(|pid, mark| {
            let process = match table.look(*pid) {
                Some(process) if process.started == mark.started => process,
                _ => return false,
            };
            let mut origins = origins.iter();
            let origin = origins.find(|origin| origin.session == mark.session);
            if let Some(origin) = origin.filter(|origin| origin.key == mark.key)
                && process.session != origin.leader
                && !services.contains(&process.session)
                && *pid != own
            {
                outside.insert(*pid, (mark.session, process));
            }
            true
        });
        let mut found = Found {
            alive: outside.values().map(|(session, _)| *session).collect(),
            ..Found::default()
        };
        if outside.is_empty() {
            self.known.clear();
            return found;
        }
        let pids: Vec<i32> = outside.keys().copied().collect();
        let mut ports = monitor::ports_of(&pids);
        ports.retain(|_, ports| !ports.is_empty());
        if !ports.is_empty() {
            self.group(&outside, &ports, &mut found);
        }
        for origin in origins {
            if let Some(agent) = origin.agent {
                let tasks = tasks_of(agent, &outside, &found.servers);
                found.tasks.insert(origin.session, tasks);
            }
        }
        found
    }

    fn mark(&mut self, table: &mut Table, origins: &[Origin]) {
        self.looks += 1;
        if self.looks.is_multiple_of(FORGET) {
            self.others.clear();
        }
        let listed = table.pids();
        self.others.retain(|pid| listed.contains(pid));
        self.marked.retain(|pid, _| listed.contains(pid));
        let new = listed.iter().filter(|pid| {
            !self.others.contains(pid) && !self.marked.contains_key(pid) && **pid > 1
        });
        let new: Vec<i32> = new.copied().collect();
        for pid in new {
            match system::origin(pid, table, origins) {
                system::Look::From(session, key) => {
                    if let Some(process) = table.look(pid) {
                        let started = process.started;
                        let mark = Mark {
                            started,
                            session,
                            key,
                        };
                        self.marked.insert(pid, mark);
                    }
                }
                system::Look::Other => {
                    self.others.insert(pid);
                }
                system::Look::Unknown => {}
            }
        }
    }

    fn group(
        &mut self,
        outside: &BTreeMap<i32, (u32, Process)>,
        ports: &BTreeMap<i32, BTreeSet<u16>>,
        found: &mut Found,
    ) {
        let mut tops: BTreeMap<i32, BTreeSet<u16>> = BTreeMap::new();
        for (pid, ports) in ports {
            let top = top_of(*pid, outside, |pid| is_wrapper(&system::args(pid)));
            tops.entry(top).or_default().extend(ports);
        }
        let mut known = HashMap::new();
        for (top, ports) in tops {
            let (session, process) = outside[&top];
            let members = descendants(top, outside.iter().map(|(pid, (_, p))| (*pid, p.parent)));
            let members = members.iter().filter_map(|pid| {
                let (_, process) = outside.get(pid)?;
                Some((Pid::from_raw(*pid)?, process.started))
            });
            let Some(pid) = Pid::from_raw(top) else {
                continue;
            };
            let key = (pid, process.started);
            let told = self.known.remove(&key).or_else(|| {
                let folder = system::folder(top)?;
                let (name, command) = describe(&system::args(top), &folder)?;
                Some((name, command, folder))
            });
            // It ended since.
            let Some((name, command, folder)) = told else {
                continue;
            };
            known.insert(key, (name.clone(), command.clone(), folder.clone()));
            found.servers.push(Server {
                session,
                top: key,
                members: members.collect(),
                ports,
                name,
                command,
                folder,
            });
        }
        self.known = known;
    }
}

/// `parents` are pairs of a process and its parent. Includes `top`.
fn descendants(top: i32, parents: impl Iterator<Item = (i32, i32)>) -> BTreeSet<i32> {
    let mut left: Vec<(i32, i32)> = parents.collect();
    let mut found = BTreeSet::from([top]);
    loop {
        let before = left.len();
        left.retain(|(pid, parent)| {
            let ours = found.contains(parent);
            if ours {
                found.insert(*pid);
            }
            !ours
        });
        if left.len() == before {
            return found;
        }
    }
}

/// The first of those above a process, or itself, that is not only the shell that
/// the agent, or another program, ran a command with.
fn top_of(
    pid: i32,
    outside: &BTreeMap<i32, (u32, Process)>,
    is_wrapper: impl Fn(i32) -> bool,
) -> i32 {
    let mut path = vec![pid];
    while let Some((session, process)) = outside.get(&path[path.len() - 1])
        && let Some((above, _)) = outside.get(&process.parent)
        && above == session
        && !path.contains(&process.parent)
    {
        path.push(process.parent);
    }
    while path.len() > 1 && is_wrapper(path[path.len() - 1]) {
        path.pop();
    }
    path[path.len() - 1]
}

fn tasks_of(agent: i32, outside: &BTreeMap<i32, (u32, Process)>, servers: &[Server]) -> Tasks {
    let serving: BTreeSet<i32> = servers
        .iter()
        .flat_map(|server| &server.members)
        .map(|(pid, _)| pid.as_raw_nonzero().get())
        .collect();
    let tasks = outside.iter().filter(|(_, (_, p))| p.parent == agent);
    let tasks: Vec<i32> = tasks.map(|(pid, _)| *pid).collect();
    let only_servers = tasks.iter().all(|task| {
        let parents = || outside.iter().map(|(pid, (_, p))| (*pid, p.parent));
        let all = descendants(*task, parents());
        all.iter().any(|pid| serving.contains(pid))
            && all.iter().all(|pid| {
                // A shell is only waiting if all that it does is that.
                let waits = || parents().any(|(_, parent)| parent == *pid);
                serving.contains(pid) || (waits() && is_wrapper(&system::args(*pid)))
            })
    });
    Tasks {
        count: tasks.len(),
        only_servers: only_servers && !tasks.is_empty(),
    }
}

/// Whether it is a shell that was given a command as text.
fn is_wrapper(args: &[String]) -> bool {
    let [shell, rest @ ..] = args else {
        return false;
    };
    let mut options = rest.iter().take_while(|arg| arg.starts_with('-'));
    crate::process::is_shell(base(shell))
        && options.any(|arg| !arg.starts_with("--") && arg.contains('c'))
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The program of a process, or the script that an interpreter runs, from its
/// command line.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn program_name(pid: i32) -> Option<String> {
    program_of(&system::args(pid))
}

fn program_of(args: &[String]) -> Option<String> {
    let (words, _) = words_of(args)?;
    let first = base(words.first()?).trim_end_matches(':');
    let name = if is_interpreter(first) {
        name_of(&words).unwrap_or(first)
    } else {
        first
    };
    Some(visible(name, MAX_NAME)).filter(|name| !name.is_empty())
}

/// The command line without what runs a tool, and whether it is only a title: some
/// programs replace their arguments with one.
fn words_of(args: &[String]) -> Option<(Vec<&str>, bool)> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let (first, rest) = args.split_first()?;
    let is_title = rest.is_empty() && first.contains(' ') && !Path::new(first).exists();
    let words = if is_title {
        first.split(' ').filter(|word| !word.is_empty()).collect()
    } else {
        unwrap(&args)
    };
    Some((words, is_title))
}

fn visible(text: &str, max: usize) -> String {
    let shown = text.chars().map(|c| if is_hidden(c) { ' ' } else { c });
    let shown: String = shown.collect();
    let shown = shown.trim();
    if shown.chars().count() <= max {
        return shown.into();
    }
    shown.chars().take(max - 1).chain(['…']).collect()
}

/// The name and the command that a person would give it. The command only has what
/// can be seen, but may be cut: the person looks at it before it runs again.
fn describe(args: &[String], folder: &str) -> Option<(String, String)> {
    let (words, is_title) = words_of(args)?;
    let command: Vec<String> = words
        .iter()
        .map(|word| {
            if is_title {
                (*word).into()
            } else {
                quote(word)
            }
        })
        .collect();
    let name = name_of(&words).filter(|name| !name.is_empty());
    let name = name.unwrap_or(base(folder)).trim_end_matches(':');
    let command = visible(&command.join(" "), MAX_COMMAND);
    (!command.is_empty()).then(|| (visible(name, MAX_NAME), command))
}

/// Whether what it runs says more than its own name. `python3.13` is one.
fn is_interpreter(program: &str) -> bool {
    let program = program.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
    matches!(
        program,
        "python" | "node" | "nodejs" | "ruby" | "php" | "deno" | "bun" | "perl" | "bash" | "sh"
    )
}

/// `node /usr/bin/npm run dev` is `npm run dev`.
fn unwrap<'a>(args: &[&'a str]) -> Vec<&'a str> {
    if let [node, script, rest @ ..] = args
        && base(node) == "node"
    {
        let tool = match base(script) {
            "npm" | "npm-cli.js" => Some("npm"),
            "npx" | "npx-cli.js" => Some("npx"),
            "yarn" | "yarn.js" => Some("yarn"),
            "pnpm" | "pnpm.cjs" => Some("pnpm"),
            _ => None,
        };
        if let Some(tool) = tool {
            return std::iter::once(tool).chain(rest.iter().copied()).collect();
        }
    }
    args.to_vec()
}

fn quote(word: &str) -> String {
    let plain = |c: char| c.is_alphanumeric() || "-_./:=@%+,".contains(c);
    if !word.is_empty() && word.chars().all(plain) {
        word.into()
    } else {
        format!("'{}'", word.replace('\'', r"'\''"))
    }
}

fn name_of<'a>(words: &[&'a str]) -> Option<&'a str> {
    let (program, rest) = words.split_first()?;
    let program = base(program);
    let mut plain = rest.iter().copied().filter(|word| !word.starts_with('-'));
    match program {
        "npm" | "yarn" | "pnpm" | "bun" => match plain.next() {
            Some("run") => plain.next(),
            Some("start") | None => None,
            script => script.map(base),
        },
        "npx" | "make" | "just" | "task" => plain.next().map(base),
        _ if is_interpreter(program) => {
            let module = rest.iter().position(|word| *word == "-m");
            module
                .and_then(|at| rest.get(at + 1).copied())
                .or_else(|| plain.next().map(base))
                .or(Some(program))
        }
        _ => Some(program),
    }
}

/// Everything that descends from these now, and they themselves if they still run.
pub fn family(known: &BTreeMap<i32, u64>) -> BTreeMap<i32, u64> {
    let mut table = Table::read();
    let all: BTreeMap<i32, Process> = table
        .pids()
        .into_iter()
        .filter_map(|pid| Some((pid, table.look(pid)?)))
        .collect();
    let running = known.iter().filter(|(pid, started)| {
        all.get(pid)
            .is_some_and(|process| process.started == **started)
    });
    let mut found = BTreeSet::new();
    for (pid, _) in running {
        if !found.contains(pid) {
            found.extend(descendants(
                *pid,
                all.iter().map(|(pid, p)| (*pid, p.parent)),
            ));
        }
    }
    // Never this very program.
    found.remove(&(std::process::id() as i32));
    found.iter().map(|pid| (*pid, all[pid].started)).collect()
}

#[cfg(target_os = "linux")]
mod system {
    use std::fs;

    use super::Origin;
    use crate::members::Table;

    pub enum Look {
        /// The session and the key that it carries.
        From(u32, String),
        Other,
        /// Not yet.
        Unknown,
    }

    pub fn origin(pid: i32, table: &mut Table, _: &[Origin]) -> Look {
        let Ok(environment) = fs::read(format!("/proc/{pid}/environ")) else {
            // Of somebody else, or gone.
            return Look::Other;
        };
        if environment.is_empty() {
            // It is starting, unless it is a thread of the kernel.
            let kernel = pid == 2 || table.look(pid).is_some_and(|process| process.parent == 2);
            return if kernel { Look::Other } else { Look::Unknown };
        }
        let value = |name: &[u8]| {
            let mut all = environment.split(|byte| *byte == 0);
            let value = all.find_map(|entry| entry.strip_prefix(name))?;
            std::str::from_utf8(value).ok()
        };
        let session = value(b"TERMO_SESSION=").and_then(|session| session.parse().ok());
        match (session, value(b"TERMO_SESSION_KEY=")) {
            (Some(session), Some(key)) => Look::From(session, key.into()),
            _ => Look::Other,
        }
    }

    pub fn args(pid: i32) -> Vec<String> {
        let args = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
        // A title may leave more of them behind it.
        let end = args
            .iter()
            .rposition(|byte| *byte != 0)
            .map_or(0, |at| at + 1);
        let args = args[..end].split(|byte| *byte == 0);
        let args = args.map(|arg| String::from_utf8_lossy(arg).into_owned());
        args.collect()
    }

    pub fn folder(pid: i32) -> Option<String> {
        let folder = fs::read_link(format!("/proc/{pid}/cwd")).ok()?;
        folder.to_str().map(str::to_owned)
    }
}

/// macOS does not show the environment of a process. Not even compiled where this
/// was written.
#[cfg(not(target_os = "linux"))]
mod system {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    use super::Origin;
    use crate::members::Table;

    pub enum Look {
        From(u32, String),
        Other,
        #[allow(dead_code)]
        Unknown,
    }

    pub fn origin(pid: i32, table: &mut Table, origins: &[Origin]) -> Look {
        let mut above = pid;
        for _ in 0..32 {
            let mut origins = origins.iter();
            if let Some(origin) = origins.find(|origin| origin.leader == above) {
                return Look::From(origin.session, origin.key.clone());
            }
            match table.look(above) {
                Some(process) if process.parent > 1 => above = process.parent,
                _ => break,
            }
        }
        Look::Other
    }

    fn read<T>(pid: i32, read: impl FnOnce(&sysinfo::Process) -> T) -> Option<T> {
        let pid = Pid::from_u32(u32::try_from(pid).ok()?);
        let mut system = System::new().ok()?;
        let what = ProcessRefreshKind::nothing()
            .with_cmd(UpdateKind::Always)
            .with_cwd(UpdateKind::Always);
        system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, what);
        system.process(pid).map(read)
    }

    pub fn args(pid: i32) -> Vec<String> {
        let args = read(pid, |process| {
            let args = process.cmd().iter();
            args.map(|arg| arg.to_string_lossy().into_owned()).collect()
        });
        args.unwrap_or_default()
    }

    pub fn folder(pid: i32) -> Option<String> {
        read(pid, |process| Some(process.cwd()?.to_str()?.to_owned())).flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(args: &[&str]) -> (String, String) {
        let args: Vec<String> = args.iter().map(|arg| (*arg).into()).collect();
        describe(&args, "/home/ana/shop").unwrap()
    }

    #[test]
    fn commands_are_as_a_person_types_them() {
        for (args, name, command) in [
            (&["npm run dev"][..], "dev", "npm run dev"),
            (
                &["node", "/usr/bin/npm", "run", "dev"],
                "dev",
                "npm run dev",
            ),
            (&["npm", "start"], "shop", "npm start"),
            (
                &["node", "src/server.js"],
                "server.js",
                "node src/server.js",
            ),
            (
                &["python3", "-m", "http.server", "80"],
                "http.server",
                "python3 -m http.server 80",
            ),
            (&["make", "api"], "api", "make api"),
            (
                &["/opt/bin/api", "a b", "it's"],
                "api",
                r"/opt/bin/api 'a b' 'it'\''s'",
            ),
            (&["uvicorn", "app:main"], "uvicorn", "uvicorn app:main"),
        ] {
            assert_eq!(told(args), (name.into(), command.into()), "{args:?}");
        }
        let (_, command) = told(&["x", "a\nb\u{202e}c"]);
        assert_eq!(command, "x 'a b c'");
        let (_, command) = told(&["x", &"a".repeat(5000)]);
        assert_eq!(command.chars().count(), MAX_COMMAND);
        assert!(command.ends_with('…'));
        assert_eq!(describe(&[], "/"), None);
    }

    #[test]
    fn a_program_is_named_by_its_command_line() {
        for (args, name) in [
            (&["node", "/a/server.js", "x"][..], "server.js"),
            (&["/usr/bin/node"], "node"),
            (&["node", "/usr/bin/npm", "run", "dev"], "npm"),
            (&["python3.13", "-m", "http.server"], "http.server"),
            (&["next-server (v15.1.0)"], "next-server"),
            (&["nginx: master process nginx"], "nginx"),
            (&["/usr/sbin/redis-server", "*:6379"], "redis-server"),
        ] {
            let args: Vec<String> = args.iter().map(|arg| (*arg).into()).collect();
            assert_eq!(program_of(&args).as_deref(), Some(name), "{args:?}");
        }
        // As the threads of the kernel.
        assert_eq!(program_of(&[]), None);
        assert_eq!(program_of(&[String::new()]), None);
    }

    #[test]
    fn a_wrapper_is_a_shell_with_a_command() {
        let is = |args: &[&str]| {
            let args: Vec<String> = args.iter().map(|arg| (*arg).into()).collect();
            is_wrapper(&args)
        };
        assert!(is(&["/bin/bash", "-c", "x"]));
        assert!(is(&["zsh", "-l", "-c", "x"]));
        assert!(is(&["sh", "-lc", "x"]));
        assert!(!is(&["bash", "dev.sh", "-c"]));
        assert!(!is(&["bash", "--rcfile", "x"]));
        assert!(!is(&["node", "-c"]));
        assert!(!is(&[]));
    }
}
