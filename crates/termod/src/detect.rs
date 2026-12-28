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

use crate::ask;
use crate::members::{Member, Process, Table};
use crate::monitor;

/// Characters of a command, as many as a service may have.
const MAX_COMMAND: usize = 1000;

const MAX_NAME: usize = 40;

const MAX_TITLE: usize = 80;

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
    /// See [`crate::protocol::Detected`].
    pub command: Option<String>,
    pub title: String,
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
    known: HashMap<Member, (Described, String)>,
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
            let programs = |pid: &i32| Some((*pid, program_name(*pid)?.to_lowercase()));
            let programs: BTreeMap<_, _> = pids.iter().filter_map(programs).collect();
            let agents = origins.iter().filter_map(|origin| origin.agent);
            let limits: BTreeSet<i32> = programs
                .iter()
                .filter(|(pid, program)| has_others(program) || is_agent(&system::args(**pid)))
                .map(|(pid, _)| *pid)
                .chain(agents)
                .collect();
            ports.retain(|pid, _| is_left(*pid, &outside, &limits));
            self.group(&outside, &ports, &limits, &mut found);
        }
        for origin in origins {
            if let Some(agent) = origin.agent {
                let tasks = tasks_of(agent, &outside, &ports, |pid, children| {
                    let args = system::args(pid);
                    let is_next_server =
                        |pid: &i32| program_name(*pid).as_deref() == Some("next-server");
                    let may = may_only_wait(&args)
                        || is_next(&args) && children.iter().all(is_next_server);
                    may && system::is_waiting(pid, children)
                });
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
        limits: &BTreeSet<i32>,
        found: &mut Found,
    ) {
        let above = above(limits, outside);
        let mut tops: BTreeMap<i32, BTreeSet<u16>> = BTreeMap::new();
        for (pid, ports) in ports {
            let top = top_of(*pid, outside, &above, runs_text);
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
                let args = system::args(top);
                let is_real = args.first().is_some_and(|name| system::runs_as(top, name));
                Some((describe(&args, is_real, &folder)?, folder))
            });
            // It ended since.
            let Some((described, folder)) = told else {
                continue;
            };
            known.insert(key, (described.clone(), folder.clone()));
            let Described {
                name,
                command,
                title,
            } = described;
            found.servers.push(Server {
                session,
                top: key,
                members: members.collect(),
                ports,
                name,
                command,
                title,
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

type Outside = BTreeMap<i32, (u32, Process)>;

/// A process and those above it in the same session of the system, from the closest.
/// What an agent runs is in one of its own, and so is what another agent below it
/// runs, or each window of a terminal multiplexer.
fn path_of(pid: i32, outside: &Outside) -> Vec<i32> {
    let mut path = vec![pid];
    while let Some((session, process)) = outside.get(&path[path.len() - 1])
        && let Some((above, parent)) = outside.get(&process.parent)
        && above == session
        && parent.session == process.session
        && !path.contains(&process.parent)
    {
        path.push(process.parent);
    }
    path
}

/// These and all that is above them.
fn above(pids: &BTreeSet<i32>, outside: &Outside) -> BTreeSet<i32> {
    let mut found = BTreeSet::new();
    for pid in pids {
        let mut pid = *pid;
        while found.insert(pid)
            && let Some((_, process)) = outside.get(&pid)
        {
            pid = process.parent;
        }
    }
    found
}

/// Whether a server is on its own, and not in a terminal nor a tool of an agent, or
/// of something else that holds others.
fn is_left(pid: i32, outside: &Outside, limits: &BTreeSet<i32>) -> bool {
    let is_shown = outside
        .get(&pid)
        .is_none_or(|(_, process)| process.has_terminal);
    !is_shown && !path_of(pid, outside).iter().any(|pid| limits.contains(pid))
}

/// The first of those above a process, or itself, that is not only the shell that
/// the agent, or another program, ran a command with. Never one of `avoid`.
fn top_of(
    pid: i32,
    outside: &Outside,
    avoid: &BTreeSet<i32>,
    is_wrapper: impl Fn(i32) -> bool,
) -> i32 {
    let mut path = path_of(pid, outside);
    let end = path[1..].iter().position(|pid| avoid.contains(pid));
    path.truncate(end.map_or(path.len(), |end| end + 1));
    while path.len() > 1 && is_wrapper(path[path.len() - 1]) {
        path.pop();
    }
    path[path.len() - 1]
}

/// Whether nothing goes on in a process but servers: it is one, whatever is below
/// it, or it only waits for some.
fn only_serves(
    pid: i32,
    children: &BTreeMap<i32, Vec<i32>>,
    is_server: &impl Fn(i32) -> bool,
    only_waits: &impl Fn(i32, &[i32]) -> bool,
) -> bool {
    is_server(pid)
        || children.get(&pid).is_some_and(|below| {
            let mut each = below.iter();
            each.all(|pid| only_serves(*pid, children, is_server, only_waits))
                && only_waits(pid, below)
        })
}

fn tasks_of(
    agent: i32,
    outside: &Outside,
    ports: &BTreeMap<i32, BTreeSet<u16>>,
    only_waits: impl Fn(i32, &[i32]) -> bool,
) -> Tasks {
    let mut children: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
    for (pid, (_, process)) in outside {
        children.entry(process.parent).or_default().push(*pid);
    }
    let tasks = children.get(&agent).map_or(&[][..], Vec::as_slice);
    let is_server = |pid| ports.contains_key(&pid);
    let mut each = tasks.iter();
    let only_servers = each.all(|task| only_serves(*task, &children, &is_server, &only_waits));
    Tasks {
        count: tasks.len(),
        only_servers: only_servers && !tasks.is_empty(),
    }
}

/// Programs that hold what has nothing to do with each other.
fn has_others(program: &str) -> bool {
    matches!(
        program,
        "tmux" | "tmate" | "screen" | "zellij" | "dtach" | "abduco" | "termod"
    )
}

fn is_agent(args: &[String]) -> bool {
    let program = program_of(args);
    let is_known = matches!(
        program.as_deref(),
        Some("claude" | "codex" | "gemini" | "opencode" | "aider" | "cursor-agent" | "copilot")
    );
    let mut paths = args.iter().take(2);
    is_known
        || paths.any(|path| {
            let places = [
                "/@anthropic-ai/claude-code/",
                "/claude/versions/",
                "/@openai/codex",
            ];
            places.iter().any(|place| path.contains(place))
        })
}

/// Shells, and what runs a script of the project and has nothing else to do until it
/// ends.
fn may_only_wait(args: &[String]) -> bool {
    let is_shell = args
        .first()
        .is_some_and(|shell| crate::process::is_shell(base(shell)));
    is_shell
        || words_of(args).is_some_and(|(words, _)| {
            let runners = ["npm", "npx", "yarn", "pnpm", "make"];
            words
                .first()
                .is_some_and(|word| runners.contains(&base(word)))
        })
}

/// The program that runs the server of Next, which has a title of its own, and does
/// nothing else. Other programs that start servers may be doing more.
fn is_next(args: &[String]) -> bool {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let args = match &args[..] {
        [node, rest @ ..] if base(node) == "node" => rest,
        all => all,
    };
    matches!(args, [next, "dev" | "start", ..] if base(next) == "next")
}

/// See [`is_wrapper`].
pub fn runs_text(pid: i32) -> bool {
    is_wrapper(&system::args(pid))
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
    let shown = text.chars().map(|c| {
        let shows = ask::shows_as_it_is(c.encode_utf8(&mut [0; 4]));
        if shows { c } else { ' ' }
    });
    let shown: String = shown.collect();
    let shown = shown.trim();
    if shown.chars().count() <= max {
        return shown.into();
    }
    shown.chars().take(max - 1).chain(['…']).collect()
}

/// How a server is told to the person.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Described {
    name: String,
    command: Option<String>,
    title: String,
}

/// `is_real` tells that the first argument is the program that runs.
fn describe(args: &[String], is_real: bool, folder: &str) -> Option<Described> {
    let (words, is_title) = words_of(args)?;
    let title = visible(&words.join(" "), MAX_TITLE);
    let name = name_of(&words).filter(|name| !name.is_empty());
    let name = name.unwrap_or(base(folder)).trim_end_matches(':');
    (!title.is_empty()).then(|| Described {
        name: visible(name, MAX_NAME),
        command: command_of(args).filter(|_| is_real && !is_title),
        title,
    })
}

/// All of the arguments, for a shell to give the same ones to the same program.
/// The person looks at it before it runs again, so it has to be whole and to show
/// as it is.
fn command_of(args: &[String]) -> Option<String> {
    let words = args.iter().enumerate();
    let words = words.map(|(at, word)| {
        // It would set a variable, or be a word of the shell itself.
        if at == 0 && (word.contains('=') || WORDS.contains(&&**word)) {
            format!("'{}'", word.replace('\'', r"'\''"))
        } else {
            quote(word)
        }
    });
    let command = words.collect::<Vec<_>>().join(" ");
    let is_whole = command.chars().count() <= MAX_COMMAND && !command.contains('\u{fffd}');
    (is_whole && !command.is_empty() && ask::shows_as_it_is(&command)).then_some(command)
}

/// Those that shells take in another way in front of a command.
const WORDS: [&str; 24] = [
    "if",
    "then",
    "else",
    "elif",
    "fi",
    "do",
    "done",
    "case",
    "esac",
    "while",
    "until",
    "for",
    "select",
    "function",
    "in",
    "time",
    "coproc",
    "repeat",
    "foreach",
    "end",
    "nocorrect",
    "noglob",
    "and",
    "or",
];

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
    let plain = |c: char| c.is_alphanumeric() || "-_./:=@+,".contains(c);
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
    use std::ffi::OsStr;
    use std::fs;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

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

    /// Whether the first argument of a process names the program that it is. It can
    /// be anything else: who starts one chooses it, and the program may write over
    /// all of them.
    pub fn runs_as(pid: i32, name: &str) -> bool {
        let Ok(program) = fs::read_link(format!("/proc/{pid}/exe")) else {
            return false;
        };
        // It was replaced since, as an update does.
        let shown = program.to_str().unwrap_or_default();
        if super::base(shown.trim_end_matches(" (deleted)")) == super::base(name) {
            return true;
        }
        let is_it = |path: &Path| path.canonicalize().is_ok_and(|path| path == program);
        if name.contains('/') {
            return folder(pid).is_some_and(|folder| is_it(&Path::new(&folder).join(name)));
        }
        let environment = fs::read(format!("/proc/{pid}/environ")).unwrap_or_default();
        let mut all = environment.split(|byte| *byte == 0);
        let path = all.find_map(|entry| entry.strip_prefix(b"PATH="));
        let path = path.map(OsStr::from_bytes).unwrap_or_default();
        std::env::split_paths(path).any(|dir| is_it(&dir.join(name)))
    }

    /// For what it started, or, as a program of Node does, for anything at all. It
    /// is busy if it has other children by now than those that were seen, or if the
    /// system does not tell.
    pub fn is_waiting(pid: i32, children: &[i32]) -> bool {
        let has_only_these = || {
            let now = fs::read_to_string(format!("/proc/{pid}/task/{pid}/children"));
            now.is_ok_and(|now| {
                let mut now = now.split_ascii_whitespace();
                now.all(|child| child.parse().is_ok_and(|child| children.contains(&child)))
            })
        };
        let waits = || {
            let place = fs::read_to_string(format!("/proc/{pid}/wchan")).unwrap_or_default();
            let places = ["wait", "sigsuspend", "ep_poll"];
            places.iter().any(|name| place.contains(name))
        };
        has_only_these() && waits() && has_only_these()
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
            .with_cwd(UpdateKind::Always)
            .with_exe(UpdateKind::Always);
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

    pub fn runs_as(pid: i32, name: &str) -> bool {
        let is_it = read(pid, |process| {
            let program = process.exe()?.file_name()?.to_str()?;
            Some(program == super::base(name))
        });
        is_it.flatten().unwrap_or(false)
    }

    /// Not known.
    pub fn is_waiting(_: i32, _: &[i32]) -> bool {
        false
    }

    pub fn folder(pid: i32) -> Option<String> {
        read(pid, |process| Some(process.cwd()?.to_str()?.to_owned())).flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(args: &[&str]) -> Described {
        let args: Vec<String> = args.iter().map(|arg| (*arg).into()).collect();
        describe(&args, true, "/home/ana/shop").unwrap()
    }

    #[test]
    fn servers_are_named_as_a_person_would() {
        for (args, name, title) in [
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
            (&["uvicorn", "app:main"], "uvicorn", "uvicorn app:main"),
        ] {
            let told = told(args);
            assert_eq!((&*told.name, &*told.title), (name, title), "{args:?}");
        }
        let title = told(&["x", &"a".repeat(5000)]).title;
        assert_eq!(title.chars().count(), MAX_TITLE);
        assert!(title.ends_with('…'));
        assert_eq!(told(&["x", "a\nb\u{202e}c\u{5d0}d"]).title, "x a b c d");
        assert_eq!(describe(&[], true, "/"), None);
    }

    #[test]
    fn a_command_is_only_the_real_arguments_quoted() {
        let long = "a".repeat(MAX_COMMAND);
        for (args, command) in [
            (&["sh", "web.sh"][..], Some("sh web.sh")),
            (
                &["node", "/usr/bin/npm", "run", "dev"],
                Some("node /usr/bin/npm run dev"),
            ),
            (
                &["/opt/bin/api", "a b", "it's", ""],
                Some(r"/opt/bin/api 'a b' 'it'\''s' ''"),
            ),
            (
                &["x", "$(touch a)", "`b`", ";", "&", ">c", "~", "*", "#d"],
                Some("x '$(touch a)' '`b`' ';' '&' '>c' '~' '*' '#d'"),
            ),
            // Not a variable, nor a word of the shell.
            (&["LD_PRELOAD=x", "a=b"], Some("'LD_PRELOAD=x' a=b")),
            (&["then", "then"], Some("'then' then")),
            // Titles.
            (&["true server.js; touch pwned; #"], None),
            (&["next-server (v15.1.0)"], None),
            // Not whole, or not as it is.
            (&["x", &long], None),
            (&["x", "a\nb"], None),
            (&["x", "a\u{202e}b"], None),
            (&["x", "\u{5d0}"], None),
            (&["x", "\u{fffd}"], None),
        ] {
            assert_eq!(told(args).command.as_deref(), command, "{args:?}");
        }
        let args = ["node".to_owned(), "x.js".to_owned()];
        assert_eq!(describe(&args, false, "/").unwrap().command, None);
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

    fn outside(all: &[(i32, i32, i32)]) -> Outside {
        let process = |parent, session| Process {
            parent,
            session,
            has_terminal: false,
            started: 1,
        };
        let all = all.iter();
        all.map(|(pid, parent, session)| (*pid, (1, process(*parent, *session))))
            .collect()
    }

    #[test]
    fn a_server_goes_up_to_what_started_only_it() {
        // An agent (10) runs 20, a shell with `npm` (21), its shell (22), and the server
        // (23), and also 30, a script with a server (31) and another agent (32), which
        // has a tool (33) and runs a server (41) with a shell (40).
        let outside = outside(&[
            (20, 10, 20),
            (21, 20, 20),
            (22, 21, 20),
            (23, 22, 20),
            (30, 10, 30),
            (31, 30, 30),
            (32, 30, 30),
            (33, 32, 30),
            (40, 32, 40),
            (41, 40, 40),
        ]);
        let limits = BTreeSet::from([10, 32]);
        let avoid = above(&limits, &outside);
        assert_eq!(avoid, BTreeSet::from([10, 30, 32]));
        let top = |pid| top_of(pid, &outside, &avoid, |pid| [20, 22, 40].contains(&pid));
        assert_eq!([23, 31, 41].map(top), [21, 31, 41]);
        let left = |pid| is_left(pid, &outside, &limits);
        assert_eq!(
            [23, 31, 32, 33, 41].map(left),
            [true, true, false, false, true]
        );
    }

    #[test]
    fn a_task_only_serves_if_nothing_is_beside_the_server() {
        let ports = BTreeMap::from([(23, BTreeSet::from([80]))]);
        let only = |all: &[(i32, i32, i32)], waits: &[i32]| {
            tasks_of(10, &outside(all), &ports, |pid, _| waits.contains(&pid)).only_servers
        };
        let alone = [(20, 10, 20), (21, 20, 20), (23, 21, 20), (24, 23, 20)];
        assert!(only(&alone, &[20, 21]));
        // One of them is doing something.
        assert!(!only(&alone, &[20]));
        let beside = [(20, 10, 20), (23, 20, 20), (25, 20, 20)];
        assert!(!only(&beside, &[20, 25]));
        assert!(!only(&[(20, 10, 20)], &[20]));
        assert!(!only(&[], &[]));
    }

    #[test]
    fn agents_and_what_may_only_wait_are_known() {
        let is = |check: fn(&[String]) -> bool, line: &str| {
            let args: Vec<String> = line.split(' ').map(Into::into).collect();
            check(&args)
        };
        for line in [
            "claude -p x",
            "/home/ana/.local/share/claude/versions/2.1.0 -p x",
            "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js",
            "node /usr/bin/codex exec",
        ] {
            assert!(is(is_agent, line), "{line}");
        }
        for line in ["node server.js claude", "node /srv/claude-code/server.js"] {
            assert!(!is(is_agent, line), "{line}");
        }
        for line in [
            "bash -c x",
            "sh run",
            "node /usr/bin/npm run dev",
            "make dev",
        ] {
            assert!(is(may_only_wait, line), "{line}");
        }
        for line in ["node e2e.js", "npx-like", "python3 run.py"] {
            assert!(!is(may_only_wait, line), "{line}");
        }
        for line in [
            "node /a/node_modules/.bin/next dev --turbo",
            "node /a/node_modules/next/dist/bin/next start",
            "next dev",
        ] {
            assert!(is(is_next, line), "{line}");
        }
        for line in [
            "node next build",
            "node turbo dev",
            "node playwright test next dev",
            "next",
            "node",
            "nodemon next dev",
        ] {
            assert!(!is(is_next, line), "{line}");
        }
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
