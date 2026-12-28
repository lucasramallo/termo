//! The `docker` program of the person: how it is found and run, and what it
//! tells about the containers of Compose. Knows nothing about projects.
//!
//! Each program that it runs has a process group of its own. Those that only
//! read are ended, and not waited for, when nobody needs them or when another
//! engine takes over. Those that change something are left to finish: the next
//! engine only takes care of what is left of them, see [`Docker::adopt`].

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{OsStr, OsString};
use std::io::{self, ErrorKind};
use std::os::unix::ffi::OsStringExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rustix::io::Errno;
use rustix::process::{
    Pid, Resource, Rlimit, Signal, WaitId, WaitIdOptions, getrlimit, kill_process_group, setrlimit,
    waitid,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, ChildStderr, ChildStdout, Command};
use tokio::sync::{Notify, RwLock, RwLockReadGuard, RwLockWriteGuard, watch};
use tokio_util::sync::CancellationToken;

use crate::protocol::{Container, ContainerState, Health};
use crate::registry::Counter;
use crate::session::{CommandSpec, Env, service_shell, session_env};
use crate::text::{Text, say};
use crate::{descriptors, lock, now_ms, signals};

/// For what only reads.
const READ_LIMIT: Duration = Duration::from_secs(10);

/// For the shell of the person to be ready.
const SHELL_LIMIT: Duration = Duration::from_secs(10);

/// For what changes a container, which may have a long time to end.
const ACTION_LIMIT: Duration = Duration::from_secs(180);

/// For what a program wrote before it ended. Something that it left running may
/// keep its output open.
const REST_LIMIT: Duration = Duration::from_millis(200);

/// For a container to be created, which may need images of many gigabytes.
const UP_LIMIT: Duration = Duration::from_secs(60 * 60);

/// Until the shell is asked again about a program that was not there.
const ENV_AGE: Duration = Duration::from_secs(10 * 60);

/// Between two looks at a program that another engine started.
const ADOPTED_CHECK: Duration = Duration::from_millis(200);

/// Several KiB for each container.
const OUTPUT_CAP: usize = 16 * 1024 * 1024;

const ERROR_CAP: usize = 16 * 1024;

/// Characters of a message of Docker.
const MAX_MESSAGE: usize = 400;

const LOG_LINES: &str = "1000";

const PROJECT: &str = "com.docker.compose.project";

/// Not the whole answer: the environment of a container may have passwords.
const FORMAT: &str = "{\"id\":{{json .Id}},\"created\":{{json .Created}},\
     \"state\":{{json .State}},\"labels\":{{json .Config.Labels}},\
     \"ports\":{{json .NetworkSettings.Ports}}}";

/// Around the environment, since the startup files may print anything.
const MARK: &str = "termo-environment\n";

/// The same in every shell.
const PRINT_ENV: &str = "echo termo-environment; /usr/bin/env -0; echo termo-environment";

/// Where Compose finds a service.
pub struct Source<'a> {
    /// The name of its project. Compose has one for each folder.
    pub project: Option<&'a str>,
    pub folder: &'a str,
    /// The default ones if there are none.
    pub files: &'a [String],
}

impl<'a> Source<'a> {
    fn args(&self) -> Vec<&'a str> {
        let mut args = vec!["compose"];
        if let Some(project) = self.project {
            args.extend(["-p", project]);
        }
        for file in self.files {
            args.extend(["-f", file]);
        }
        args.extend(["--project-directory", self.folder]);
        args
    }
}

#[derive(Debug)]
pub enum Failure {
    /// There is no such program.
    Missing,
    TimedOut,
    /// It answered something that makes no sense.
    Garbage,
    /// What it said.
    Failed(String),
    Io(io::Error),
    /// Nobody needs it anymore.
    Cancelled,
    /// Another engine is about to take over.
    Held,
}

impl Failure {
    pub fn text(&self) -> Text {
        match self {
            Self::Missing => say(
                "O Docker não foi encontrado neste computador.",
                "Docker was not found in this computer.",
            ),
            Self::TimedOut => say(
                "O Docker não respondeu a tempo.",
                "Docker did not answer in time.",
            ),
            Self::Garbage => say(
                "O Docker deu uma resposta inesperada.",
                "Docker gave an unexpected answer.",
            ),
            Self::Failed(message) if message.is_empty() => say(
                "O Docker falhou sem dizer o motivo.",
                "Docker failed without a reason.",
            ),
            Self::Failed(message) => message.clone().into(),
            Self::Io(error) => say(
                format!("Não foi possível executar o Docker: {error}"),
                format!("Docker could not run: {error}"),
            ),
            Self::Cancelled | Self::Held => say("O motor está encerrando.", "Termo is ending."),
        }
    }

    /// For the person.
    pub fn message(&self) -> String {
        self.text().pt
    }

    /// Whether it says that nothing can be known about the containers. One that
    /// is only slow may still have them.
    pub fn is_loss(&self) -> bool {
        !matches!(self, Self::Cancelled | Self::Held | Self::TimedOut)
    }
}

type Result<T, E = Failure> = std::result::Result<T, E>;

/// A container as Docker knows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Found {
    /// Without a project.
    pub container: Container,
    /// The id that Docker gave it. Changes when it is created again.
    pub docker: String,
    /// Its main process, or 0.
    pub pid: u32,
    /// The real path of its folder.
    pub place: String,
    /// And those of its files.
    #[serde(default)]
    pub sources: Vec<String>,
    created: String,
}

/// The share of the CPU and the memory of each container, by the id that Docker
/// gave it.
pub type Measures = BTreeMap<String, (f64, u64)>;

struct Program {
    path: PathBuf,
    env: Arc<Env>,
}

/// What the shell of the person told.
struct Environment {
    env: Arc<Env>,
    read_at: Instant,
    program: Option<Arc<Program>>,
}

pub struct Docker {
    environment: tokio::sync::Mutex<Option<Environment>>,
    /// Programs that are running, for the engine to wait for.
    processes: Counter,
    /// Held for reading while there is a program to end, or while one starts.
    busy: RwLock<()>,
    held: watch::Sender<bool>,
    /// Programs that change something.
    acting: Mutex<BTreeSet<i32>>,
    /// How many of them another engine started.
    adopted: watch::Sender<usize>,
    closed: CancellationToken,
    read_limit: Duration,
}

/// While it exists, what only reads is ended.
pub struct Hold<'a>(&'a watch::Sender<bool>);

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        self.0.send_replace(false);
    }
}

impl Docker {
    pub fn new(processes: Counter) -> Self {
        Self {
            environment: tokio::sync::Mutex::default(),
            processes,
            busy: RwLock::default(),
            held: watch::Sender::new(false),
            acting: Mutex::default(),
            adopted: watch::Sender::new(0),
            closed: CancellationToken::new(),
            read_limit: env_ms("TERMO_DOCKER_LIMIT_MS").unwrap_or(READ_LIMIT),
        }
    }

    /// Something that ends what it is given to, and is ended by the engine.
    pub fn token(&self) -> CancellationToken {
        self.closed.child_token()
    }

    /// Ends all that only reads, for good.
    pub fn close(&self) {
        self.closed.cancel();
    }

    /// Ends all that only reads, until the result is dropped. Then it begins
    /// again.
    pub async fn hold(&self) -> (Hold<'_>, RwLockWriteGuard<'_, ()>) {
        self.held.send_replace(true);
        // From here on, so that it is undone even if nobody waits for the rest.
        // Dropped before the other: whoever starts must not see it.
        let hold = Hold(&self.held);
        (hold, self.busy.write().await)
    }

    /// Asks the shell again the next time, as something may have changed.
    pub async fn forget(&self) {
        *self.environment.lock().await = None;
    }

    /// The containers of Compose, but for those of a single command.
    pub async fn list(&self, stop: &CancellationToken) -> Result<Vec<Found>> {
        let filter = format!("label={PROJECT}");
        let args = ["ps", "-a", "--no-trunc", "-q", "--filter", &filter];
        let ids = self.read(&args, stop).await?.success()?;
        let ids = std::str::from_utf8(&ids).map_err(|_| Failure::Garbage)?;
        let ids: Vec<&str> = ids.lines().collect();
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        // They are about to be arguments.
        if !ids.iter().all(|id| is_id(id)) {
            return Err(Failure::Garbage);
        }
        let args = ["inspect", "--type", "container", "--format", FORMAT];
        let args: Vec<&str> = args.into_iter().chain(ids).collect();
        let told = self.read(&args, stop).await?;
        // Some may be gone since. It tells about the others.
        let told = if told.only_missing() {
            told.stdout
        } else {
            told.success()?
        };
        // The folders may be in a slow disk.
        tokio::task::spawn_blocking(move || parse_containers(&told))
            .await
            .unwrap_or(Err(Failure::Garbage))
    }

    /// Tells `changed` when a container may not be as it was. Only returns if
    /// that is over. Begins with what happened just before. `seen` gets each
    /// action and the id that Docker gave the container.
    pub async fn listen(
        &self,
        changed: &Notify,
        seen: &(dyn Fn(&str, &str) + Sync),
        stop: &CancellationToken,
    ) -> Failure {
        match self.try_listen(changed, seen, stop).await {
            Ok(never) => match never {},
            Err(failure) => failure,
        }
    }

    async fn try_listen(
        &self,
        changed: &Notify,
        seen: &(dyn Fn(&str, &str) + Sync),
        stop: &CancellationToken,
    ) -> Result<std::convert::Infallible> {
        let program = self.program(stop).await?;
        let filter = format!("label={PROJECT}");
        let since = (now_ms() / 1000).saturating_sub(1).to_string();
        let args = ["events", "--since", &since, "--filter", "type=container"];
        let args = args.into_iter().chain(["--filter", &filter]);
        // As JSON, since the command of a health check may have many lines.
        let format = "{{json .Action}} {{json .Actor.ID}}";
        let args: Vec<&str> = args.chain(["--format", format]).collect();
        let _process = self.processes.enter();
        let _busy = self.enter(stop).await?;
        let mut running = Running::start(&program.path, &args, &program.env, true)?;
        let failure = tokio::select! {
            biased;
            () = stop.cancelled() => Failure::Cancelled,
            () = self.until_held() => Failure::Held,
            failure = running.tell_changes(changed, seen) => failure,
        };
        running.end().await;
        Err(failure)
    }

    /// Takes over a second.
    pub async fn stats(&self, ids: &[String], stop: &CancellationToken) -> Result<Measures> {
        let args = [
            "stats",
            "--no-stream",
            "--no-trunc",
            "--format",
            "{{json .}}",
        ];
        let ids = ids.iter().map(String::as_str);
        let args: Vec<&str> = args.into_iter().chain(ids).collect();
        let told = self.read(&args, stop).await?.success()?;
        Ok(parse_stats(&String::from_utf8_lossy(&told)))
    }

    /// Runs something that changes a container. It goes on even if the engine
    /// ends.
    pub async fn act(&self, args: &[&str]) -> Result<()> {
        let program = self.program(&self.closed).await?;
        let (mut running, pid) = {
            let _busy = self.enter(&self.closed).await?;
            let running = Running::start(&program.path, args, &program.env, false)?;
            let pid = running.group.0.map(|pid| pid.as_raw_nonzero().get());
            lock(&self.acting).extend(pid);
            (running, pid)
        };
        let result = tokio::time::timeout(ACTION_LIMIT, running.output(&|_| {})).await;
        running.end().await;
        if let Some(pid) = pid {
            lock(&self.acting).remove(&pid);
        }
        result.unwrap_or(Err(Failure::TimedOut))?.success()?;
        Ok(())
    }

    /// Creates the container of a service of Compose, and starts it. The others
    /// stay as they are. It can be interrupted at any time and done again, since
    /// it does nothing to one that exists. `said` gets the lines that it says.
    pub async fn up(
        &self,
        source: &Source<'_>,
        service: &str,
        stop: &CancellationToken,
        said: &(dyn Fn(&str) + Sync),
    ) -> Result<()> {
        let args = up_args(source, service);
        let program = self.program(stop).await?;
        let told = self
            .run(&program.path, &args, &program.env, UP_LIMIT, stop, said)
            .await?;
        told.success()?;
        Ok(())
    }

    /// What [`up`](Self::up) would stop, remove or make again: with a file that
    /// changed, some versions of Compose do that to what others use. `None` if
    /// this one is too old to tell.
    pub async fn harm_of_up(
        &self,
        source: &Source<'_>,
        service: &str,
        stop: &CancellationToken,
    ) -> Result<Option<BTreeSet<String>>> {
        let mut args = up_args(source, service);
        // Whatever COMPOSE_PROGRESS says.
        args.splice(1..1, ["--progress", "plain", "--dry-run"]);
        let told = self.read(&args, stop).await?;
        if !told.status.success() && told.stderr.contains("unknown flag") {
            return Ok(None);
        }
        let harm = harm_in(&told.stderr);
        told.success()?;
        Ok(Some(harm))
    }

    /// The services of a Compose file that others wait to be over, and not only
    /// to run.
    pub async fn one_shots(
        &self,
        source: &Source<'_>,
        stop: &CancellationToken,
    ) -> Result<BTreeSet<String>> {
        let mut args = source.args();
        args.extend(["config", "--format", "json"]);
        let told = self.read(&args, stop).await?.success()?;
        let config: Value = serde_json::from_slice(&told).map_err(|_| Failure::Garbage)?;
        let services = config["services"].as_object().into_iter().flatten();
        let needs = services.filter_map(|(_, service)| service["depends_on"].as_object());
        let awaited = needs
            .flatten()
            .filter(|(_, need)| need["condition"] == "service_completed_successfully");
        Ok(awaited.map(|(name, _)| name.clone()).collect())
    }

    /// The last that a container printed, each line with its time.
    pub async fn recent_logs(
        &self,
        docker: &str,
        lines: &str,
        stop: &CancellationToken,
    ) -> Result<String> {
        let args = ["logs", "--timestamps", "--tail", lines, docker];
        let told = self.read(&args, stop).await?;
        let errors = told.stderr.clone();
        let printed = told.success()?;
        Ok(format!("{}\n{errors}", String::from_utf8_lossy(&printed)))
    }

    /// Shows what a container printed, and what it prints.
    pub async fn logs(&self, docker: &str) -> Result<CommandSpec> {
        let program = self.program(&self.closed).await?;
        Ok(CommandSpec {
            program: program.path.clone().into(),
            args: ["logs", "-f", "--tail", LOG_LINES, docker]
                .map(Into::into)
                .into(),
            env: (*program.env).clone(),
        })
    }

    /// The programs that change something, for the next engine.
    pub fn acting(&self) -> Vec<i32> {
        lock(&self.acting).iter().copied().collect()
    }

    /// Takes care of a program that another engine started, since nobody else
    /// can. What it said is lost.
    pub fn adopt(self: &Arc<Self>, pids: Vec<i32>) {
        for raw in pids {
            if let Some(pid) = Pid::from_raw(raw).filter(|_| raw > 1) {
                lock(&self.acting).insert(raw);
                self.adopted.send_modify(|count| *count += 1);
                tokio::spawn(self.clone().reap(pid));
            }
        }
    }

    /// Waits until nothing that another engine began is left.
    pub async fn settled(&self) {
        // Fails only without a sender, and `self` keeps it.
        let _ = self.adopted.subscribe().wait_for(|count| *count == 0).await;
    }

    async fn reap(self: Arc<Self>, pid: Pid) {
        let start = Instant::now();
        let mut ended = false;
        // Any error means that it is not ours.
        while let Ok(None) | Err(Errno::INTR) = waitid(
            WaitId::Pid(pid),
            WaitIdOptions::EXITED | WaitIdOptions::NOHANG,
        ) {
            if start.elapsed() > ACTION_LIMIT && !std::mem::replace(&mut ended, true) {
                let _ = kill_process_group(pid, Signal::KILL);
            }
            tokio::time::sleep(ADOPTED_CHECK).await;
        }
        lock(&self.acting).remove(&pid.as_raw_nonzero().get());
        self.adopted.send_modify(|count| *count -= 1);
    }

    async fn read(&self, args: &[&str], stop: &CancellationToken) -> Result<Told> {
        let program = self.program(stop).await?;
        let told = self
            .run(
                &program.path,
                args,
                &program.env,
                self.read_limit,
                stop,
                &|_| {},
            )
            .await;
        if matches!(told, Err(Failure::Missing)) {
            self.forget().await;
        }
        told
    }

    /// Runs something that may be interrupted, and then again if it was not its
    /// fault.
    async fn run<A: AsRef<OsStr>>(
        &self,
        program: &Path,
        args: &[A],
        env: &Env,
        limit: Duration,
        stop: &CancellationToken,
        said: &(dyn Fn(&str) + Sync),
    ) -> Result<Told> {
        let _process = self.processes.enter();
        loop {
            let _busy = self.enter(stop).await?;
            let mut running = Running::start(program, args, env, true)?;
            let told = tokio::select! {
                biased;
                () = stop.cancelled() => Err(Failure::Cancelled),
                () = self.until_held() => Err(Failure::Held),
                told = tokio::time::timeout(limit, running.output(said)) => {
                    told.unwrap_or(Err(Failure::TimedOut))
                }
            };
            running.end().await;
            if !matches!(told, Err(Failure::Held)) {
                return told;
            }
        }
    }

    async fn enter(&self, stop: &CancellationToken) -> Result<RwLockReadGuard<'_, ()>> {
        tokio::select! {
            biased;
            () = stop.cancelled() => Err(Failure::Cancelled),
            guard = self.busy.read() => Ok(guard),
        }
    }

    async fn until_held(&self) {
        // Fails only without a sender, and `self` keeps it.
        let _ = self.held.subscribe().wait_for(|held| *held).await;
    }

    async fn program(&self, stop: &CancellationToken) -> Result<Arc<Program>> {
        let mut environment = tokio::select! {
            biased;
            () = stop.cancelled() => return Err(Failure::Cancelled),
            environment = self.environment.lock() => environment,
        };
        let old = environment
            .as_ref()
            .is_none_or(|known| known.program.is_none() && known.read_at.elapsed() > ENV_AGE);
        if old {
            *environment = Some(Environment {
                env: Arc::new(self.person_env(stop).await?),
                read_at: Instant::now(),
                program: None,
            });
        }
        let known = environment.as_mut().ok_or(Failure::Missing)?;
        if known.program.is_none() {
            let path = known.env.get(OsStr::new("PATH")).and_then(find_docker);
            let env = known.env.clone();
            known.program = path.map(|path| Arc::new(Program { path, env }));
        }
        known.program.clone().ok_or(Failure::Missing)
    }

    /// The environment that a service gets: the startup files of the shell say
    /// where the programs are, and which Docker to use.
    async fn person_env(&self, stop: &CancellationToken) -> Result<Env> {
        let own: Env = std::env::vars_os().collect();
        let (shell, mut args) = service_shell(&own);
        args.push(PRINT_ENV.into());
        let env = session_env(&own);
        let told = self
            .run(Path::new(&shell), &args, &env, SHELL_LIMIT, stop, &|_| {})
            .await;
        match told {
            Err(Failure::Cancelled) => Err(Failure::Cancelled),
            // Better than nothing.
            told => {
                let told = told.ok().and_then(|told| parse_env(&told.stdout));
                Ok(told.map_or(env, |told| session_env(&told)))
            }
        }
    }
}

/// The environment of the person, or the `.env` of the project, may ask for the
/// containers of other files to be removed.
fn up_args<'a>(source: &Source<'a>, service: &'a str) -> Vec<&'a str> {
    let mut args = source.args();
    args.extend(["up", "-d", "--no-deps", "--no-recreate"]);
    args.extend(["--remove-orphans=false", service]);
    args
}

/// What a rehearsal of Compose says that it does to things that exist.
fn harm_in(said: &str) -> BTreeSet<String> {
    let harms = |verb: &str| {
        let verbs = ["Stop", "Kill", "Remov", "Recreat", "Restart"];
        verbs.iter().any(|start| verb.starts_with(start))
    };
    let lines = said.lines().filter_map(|line| {
        let mut words = line.split_whitespace();
        words.find(|word| matches!(*word, "Container" | "Network" | "Volume"))?;
        let name = words.next()?;
        words.any(harms).then(|| name.trim_matches('"').to_owned())
    });
    lines.collect()
}

/// A time that the tests make shorter.
pub fn env_ms(name: &str) -> Option<Duration> {
    let ms = std::env::var(name).ok()?.parse().ok()?;
    Some(Duration::from_millis(ms))
}

fn find_docker(path: &OsString) -> Option<PathBuf> {
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("docker"))
        .find(|file| {
            file.metadata()
                .is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
        })
}

fn parse_env(output: &[u8]) -> Option<Env> {
    let start = memchr::memmem::find(output, MARK.as_bytes())? + MARK.len();
    let output = &output[start..];
    let end = memchr::memmem::rfind(output, MARK.as_bytes())?;
    let vars = output[..end].split(|byte| *byte == 0);
    let vars = vars.filter_map(|var| {
        let at = memchr::memchr(b'=', var).filter(|at| *at > 0)?;
        let text = |bytes: &[u8]| OsString::from_vec(bytes.to_vec());
        Some((text(&var[..at]), text(&var[at + 1..])))
    });
    let env: Env = vars.collect();
    env.contains_key(OsStr::new("PATH")).then_some(env)
}

/// What a program that ended said.
struct Told {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: String,
}

impl Told {
    fn success(self) -> Result<Vec<u8>> {
        if self.status.success() {
            Ok(self.stdout)
        } else {
            Err(Failure::Failed(one_line(&self.stderr)))
        }
    }

    /// Whether it only failed for containers that do not exist.
    fn only_missing(&self) -> bool {
        let mut lines = self.stderr.lines().filter(|line| !line.trim().is_empty());
        !self.status.success()
            && !self.stderr.trim().is_empty()
            && lines.all(|line| line.to_lowercase().contains("no such"))
    }
}

/// The line of a message that says what went wrong. Compose tells first what it
/// was doing, and only the last error is why it gave up.
fn one_line(message: &str) -> String {
    let lines = || {
        message
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
    };
    let has = |line: &str, words: &[&str]| {
        let line = line.to_lowercase();
        words.iter().any(|word| line.contains(word))
    };
    let useful = || {
        let warns = |line: &str| {
            let line = line.to_lowercase();
            line.starts_with("warn") || (line.starts_with("time=") && !line.contains("level=error"))
        };
        lines().filter(move |line| !warns(line))
    };
    let line = lines()
        .rfind(|line| has(line, &["error response from daemon"]))
        .or_else(|| useful().find(|line| line.to_lowercase().starts_with("error")))
        .or_else(|| useful().rfind(|line| has(line, &["error", "failed", "cannot", "no such"])))
        .or_else(|| useful().next())
        .or_else(|| lines().next());
    let clean = line.unwrap_or_default().chars();
    let clean = clean.map(|c| if c.is_control() { ' ' } else { c });
    clean.take(MAX_MESSAGE).collect()
}

/// Ended along with all that it started, unless it ended by itself.
struct Running {
    group: Group,
    child: Child,
    stdout: ChildStdout,
    stderr: ChildStderr,
}

/// `None` once its leader was reaped: the number may be of another one.
struct Group(Option<Pid>);

impl Group {
    fn kill(&self) {
        if let Some(pid) = self.0 {
            let _ = kill_process_group(pid, Signal::KILL);
        }
    }
}

impl Running {
    /// `ends` along with the engine.
    fn start<A: AsRef<OsStr>>(program: &Path, args: &[A], env: &Env, ends: bool) -> Result<Self> {
        let mut command = Command::new(program);
        command
            .args(args)
            // Always there, and nothing is read from it.
            .current_dir("/")
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(ends);
        // Only the engine needs more.
        let limit = descriptors::original().map(|original| Rlimit {
            current: Some(original),
            ..getrlimit(Resource::Nofile)
        });
        let prepare = move || {
            signals::restore();
            // A shell must not find the terminal that the engine came from.
            rustix::process::setsid()?;
            if let Some(limit) = &limit {
                let _ = setrlimit(Resource::Nofile, *limit);
            }
            Ok(())
        };
        // SAFETY: it only makes system calls.
        unsafe { command.pre_exec(prepare) };
        let mut child = command.spawn().map_err(|error| match error.kind() {
            ErrorKind::NotFound => Failure::Missing,
            _ => Failure::Io(error),
        })?;
        let pid = child.id().and_then(|pid| Pid::from_raw(pid as i32));
        let no_pipe = || Failure::Io(ErrorKind::BrokenPipe.into());
        Ok(Self {
            group: Group(pid),
            stdout: child.stdout.take().ok_or_else(no_pipe)?,
            stderr: child.stderr.take().ok_or_else(no_pipe)?,
            child,
        })
    }

    async fn wait(child: &mut Child, group: &mut Group) -> Result<ExitStatus> {
        let status = child.wait().await.map_err(Failure::Io);
        group.0 = None;
        status
    }

    /// All that it says until it ends, but only the end of its errors. `said`
    /// gets each line of those as it comes.
    async fn output(&mut self, said: &(dyn Fn(&str) + Sync)) -> Result<Told> {
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        let mut fits = true;
        let status = {
            let reading = async {
                tokio::join!(
                    async { fits = read_up_to(&mut self.stdout, &mut stdout, OUTPUT_CAP).await },
                    read_end(&mut self.stderr, &mut stderr, said),
                );
            };
            tokio::pin!(reading);
            let waiting = Self::wait(&mut self.child, &mut self.group);
            tokio::pin!(waiting);
            tokio::select! {
                () = &mut reading => waiting.await?,
                status = &mut waiting => {
                    let _ = tokio::time::timeout(REST_LIMIT, reading).await;
                    status?
                }
            }
        };
        if !fits {
            return Err(Failure::Garbage);
        }
        Ok(Told {
            status,
            stdout,
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
        })
    }

    /// Reads one event per line until there are no more.
    async fn tell_changes(
        &mut self,
        changed: &Notify,
        seen: &(dyn Fn(&str, &str) + Sync),
    ) -> Failure {
        let mut errors = Vec::new();
        let events = async {
            let mut line = Vec::new();
            let mut chunk = [0; 4096];
            while let Ok(len @ 1..) = self.stdout.read(&mut chunk).await {
                for byte in &chunk[..len] {
                    if *byte == b'\n' {
                        if let Some((action, id)) = parse_event(&line) {
                            seen(&action, &id);
                            if matters(&action) {
                                changed.notify_one();
                            }
                        }
                        line.clear();
                    } else if line.len() < ERROR_CAP {
                        line.push(*byte);
                    }
                }
            }
        };
        tokio::join!(events, read_end(&mut self.stderr, &mut errors, &|_| {}));
        Failure::Failed(one_line(&String::from_utf8_lossy(&errors)))
    }

    /// Ends it, if it did not end.
    async fn end(&mut self) {
        if self.group.0.is_some() {
            self.group.kill();
            let _ = Self::wait(&mut self.child, &mut self.group).await;
        }
    }
}

/// Reads until the end, but keeps only this much. Returns whether it was all.
async fn read_up_to(stream: &mut (impl AsyncRead + Unpin), kept: &mut Vec<u8>, cap: usize) -> bool {
    let mut chunk = vec![0; 16 * 1024];
    let mut fits = true;
    while let Ok(len @ 1..) = stream.read(&mut chunk).await {
        let room = len.min(cap - kept.len());
        kept.extend_from_slice(&chunk[..room]);
        fits &= room == len;
    }
    fits
}

/// Reads until the end, and keeps only the last of it, from the start of a line.
async fn read_end(
    stream: &mut (impl AsyncRead + Unpin),
    kept: &mut Vec<u8>,
    said: &(dyn Fn(&str) + Sync),
) {
    let mut chunk = vec![0; 4096];
    let mut told = 0;
    while let Ok(len @ 1..) = stream.read(&mut chunk).await {
        kept.extend_from_slice(&chunk[..len]);
        while let Some(end) = memchr::memchr(b'\n', &kept[told..]) {
            said(&String::from_utf8_lossy(&kept[told..told + end]));
            told += end + 1;
        }
        if kept.len() > 2 * ERROR_CAP {
            // Without the end of a line, it is a single one that never ends.
            let cut = kept.len() - ERROR_CAP;
            let line = memchr::memchr(b'\n', &kept[cut..]).map_or(cut, |end| cut + end + 1);
            kept.drain(..line);
            told = told.saturating_sub(line);
        }
    }
}

/// The action, and the container if it was told.
fn parse_event(event: &[u8]) -> Option<(String, String)> {
    let mut parts = serde_json::Deserializer::from_slice(event).into_iter::<String>();
    let action = parts.next()?.ok()?;
    Some((
        action,
        parts.next().and_then(Result::ok).unwrap_or_default(),
    ))
}

/// Whether an event may change what is known of a container. The checks of its
/// health run commands in it all the time.
fn matters(action: &str) -> bool {
    let action = action.split(':').next().unwrap_or_default();
    [
        "create",
        "start",
        "restart",
        "die",
        "stop",
        "destroy",
        "pause",
        "unpause",
        "health_status",
        "rename",
        "update",
    ]
    .contains(&action)
}

fn is_id(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Deserialize)]
struct Inspected {
    id: String,
    created: String,
    state: InspectedState,
    labels: Option<BTreeMap<String, String>>,
    ports: Option<BTreeMap<String, Option<Vec<Binding>>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct InspectedState {
    status: String,
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    exit_code: i32,
    health: Option<InspectedHealth>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct InspectedHealth {
    status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Binding {
    #[serde(default)]
    host_port: String,
}

/// One per line. A single one that makes no sense is left out.
fn parse_containers(output: &[u8]) -> Result<Vec<Found>> {
    let lines = output.split(|byte| *byte == b'\n');
    let lines = lines.filter(|line| !line.trim_ascii().is_empty());
    let read: Vec<Option<Inspected>> = lines
        .map(|line| serde_json::from_slice(line).ok())
        .collect();
    if !read.is_empty() && read.iter().all(Option::is_none) {
        return Err(Failure::Garbage);
    }
    let mut found: BTreeMap<(String, String, u32), Found> = BTreeMap::new();
    for (key, container) in read.into_iter().flatten().filter_map(understand) {
        // While one is created again there are two of them.
        let rank = |found: &Found| (found.container.state.is_active(), found.created.clone());
        let better = found
            .get(&key)
            .is_none_or(|other| rank(other) < rank(&container));
        if better {
            found.insert(key, container);
        }
    }
    Ok(found.into_values().collect())
}

fn understand(inspected: Inspected) -> Option<((String, String, u32), Found)> {
    let Inspected {
        id: docker,
        created,
        state,
        labels,
        ports,
    } = inspected;
    if !is_id(&docker) {
        return None;
    }
    let mut labels = labels?;
    let mut label = |name: &str| labels.remove(&format!("com.docker.compose.{name}"));
    if label("oneoff").is_some_and(|once| once.eq_ignore_ascii_case("true")) {
        return None;
    }
    let project = label("project").filter(|name| !name.is_empty())?;
    let service = label("service").filter(|name| !name.is_empty())?;
    let number = label("container-number").and_then(|number| number.parse().ok());
    let number: u32 = number.unwrap_or(1);
    let folder = label("project.working_dir").unwrap_or_default();
    let files = label("project.config_files").unwrap_or_default();
    let place = real_path(Path::new(&folder));
    let files: Vec<String> = files
        .split(',')
        .filter(|file| !file.is_empty())
        .map(Into::into)
        .collect();
    let sources = files
        .iter()
        .map(|file| real_path(&Path::new(&folder).join(file)));
    let sources = sources.collect();

    let status = match &*state.status {
        "running" => ContainerState::Running,
        "paused" => ContainerState::Paused,
        "restarting" => ContainerState::Restarting,
        _ => ContainerState::Exited,
    };
    let active = status.is_active();
    let health = state.health.filter(|_| active);
    let health = health.and_then(|health| match &*health.status {
        "starting" => Some(Health::Starting),
        "healthy" => Some(Health::Healthy),
        "unhealthy" => Some(Health::Unhealthy),
        _ => None,
    });
    let bindings = ports.into_iter().flat_map(BTreeMap::into_values);
    let ports = bindings.flatten().flatten();
    let ports = ports.filter_map(|binding| binding.host_port.parse::<u16>().ok());
    let ports: BTreeSet<u16> = ports.filter(|port| *port > 0).collect();
    let container = Container {
        id: format!("{project}/{service}/{number}"),
        project_id: None,
        compose_project: project.clone(),
        service: service.clone(),
        folder,
        files,
        state: status,
        health,
        // One that was only created has none.
        exit_code: matches!(&*state.status, "exited" | "dead").then_some(state.exit_code),
        ports: ports.into_iter().collect(),
    };
    let found = Found {
        container,
        docker,
        pid: if active { state.pid } else { 0 },
        place,
        sources,
        created,
    };
    Some(((project, service, number), found))
}

/// The one path of something, or the same one if it cannot be told. A file that
/// is gone still has a folder.
pub fn real_path(path: &Path) -> String {
    let in_folder = || {
        let folder = path.parent()?.canonicalize().ok()?;
        Some(folder.join(path.file_name()?))
    };
    let real = path.canonicalize().ok().or_else(in_folder);
    let real = real.as_deref().unwrap_or(path);
    real.to_string_lossy().into_owned()
}

fn parse_stats(output: &str) -> Measures {
    let lines = output.lines().filter_map(|line| {
        let stats: Value = serde_json::from_str(line).ok()?;
        let text = |name: &str| stats[name].as_str();
        let cpu = text("CPUPerc")?.strip_suffix('%')?.parse().ok()?;
        let memory = text("MemUsage")?.split('/').next()?;
        Some((text("Container")?.to_owned(), (cpu, parse_size(memory)?)))
    });
    lines.collect()
}

fn parse_size(size: &str) -> Option<u64> {
    let size = size.trim();
    let unit = size.find(|c: char| c.is_ascii_alphabetic())?;
    let (number, unit) = size.split_at(unit);
    let bytes: f64 = match unit {
        "B" => 1.0,
        "kB" | "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "TB" => 1e12,
        "KiB" => 1024.0,
        "MiB" => 1024.0 * 1024.0,
        "GiB" => 1024.0 * 1024.0 * 1024.0,
        "TiB" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some((number.trim().parse::<f64>().ok()? * bytes) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_environment_is_found_among_what_a_shell_prints() {
        let printed = b"hi\ntermo-environment\nA=1=2\0PATH=/a\nb\0=x\0bad\0termo-environment\nbye";
        let env = parse_env(printed).unwrap();
        assert_eq!(env.len(), 2);
        assert_eq!(env[OsStr::new("A")], "1=2");
        assert_eq!(env[OsStr::new("PATH")], "/a\nb");
        for printed in [
            &b""[..],
            b"termo-environment\nPATH=/a\0",
            b"termo-environment\nA=1\0termo-environment\n",
        ] {
            assert_eq!(parse_env(printed), None);
        }
    }

    #[test]
    fn a_rehearsal_tells_what_would_be_touched() {
        // As Compose 5.8.1 says it.
        let said = "time=\"now\" level=warning msg=\"network \\\"shop_default\\\" config has \
             changed: not recreated. Run the command on the whole project\"\n \
             Container shop-api-1 Creating \n Container shop-api-1 Created \n \
             Container shop-api-1 Starting \n Container shop-api-1 Started \n";
        assert_eq!(harm_in(said), BTreeSet::new());
        let said = " Container shop-db-1 Stopping \n Container shop-db-1 Stopped \n \
             Network shop_default Removing \n DRY-RUN MODE -  Container old Recreate \n";
        let harm: Vec<_> = harm_in(said).into_iter().collect();
        assert_eq!(harm, ["old", "shop-db-1", "shop_default"]);
    }

    #[test]
    fn messages_become_one_line() {
        let long = "x".repeat(1000);
        for (message, expected) in [
            ("", ""),
            (" \n a\tb \nc", "a b"),
            (
                "WARNING: old\nError response: no\nError: more",
                "Error response: no",
            ),
            (&long, &long[..MAX_MESSAGE]),
            (
                " Network x_default Creating\n Network x_default Error\n\
                 failed to create network x_default: Error response from daemon: all \
                 predefined address pools have been fully subnetted\n",
                "failed to create network x_default: Error response from daemon: all \
                 predefined address pools have been fully subnetted",
            ),
            (
                "Error response from daemon: port is taken\nError: failed to start: a",
                "Error response from daemon: port is taken",
            ),
            (
                "time=\"now\" level=warning msg=\"no error, only old\"\n\
                 no configuration file provided: not found\n",
                "no configuration file provided: not found",
            ),
            ("no such service: a", "no such service: a"),
            ("a failed\nb\nc failed\nd", "c failed"),
        ] {
            assert_eq!(one_line(message), expected);
        }
    }

    #[tokio::test]
    async fn only_the_end_of_the_errors_is_kept() {
        let mut said = Mutex::new(Vec::new());
        let long = format!("{}\n", "x".repeat(99)).repeat(2000);
        let text = format!("first\n{long}last\nrest");
        let mut kept = Vec::new();
        let hear = |line: &str| lock(&said).push(line.len());
        read_end(&mut text.as_bytes(), &mut kept, &hear).await;
        assert!(kept.len() <= 2 * ERROR_CAP);
        let kept = String::from_utf8(kept).unwrap();
        assert!(kept.starts_with("xx") && kept.ends_with("\nlast\nrest"));
        let said = said.get_mut().unwrap();
        assert_eq!((said.len(), said[0], said[2001]), (2002, 5, 4));
    }

    #[test]
    fn events_that_only_look_are_ignored() {
        for event in [r#""start""#, r#""health_status: healthy""#, r#""die""#] {
            let (action, _) = parse_event(event.as_bytes()).unwrap();
            assert!(matters(&action), "{event}");
        }
        for event in [
            r#""exec_start: sh -c 'start'""#,
            r#""exec_die""#,
            r#""top""#,
            "start",
            "",
        ] {
            let event = parse_event(event.as_bytes());
            assert!(!event.is_some_and(|(action, _)| matters(&action)));
        }
        let event = parse_event(br#""kill" "abc""#).unwrap();
        assert_eq!(event, ("kill".into(), "abc".into()));
    }

    #[test]
    fn stats_are_understood() {
        let line = |id: &str, cpu: &str, memory: &str| {
            serde_json::json!({"Container": id, "CPUPerc": cpu, "MemUsage": memory}).to_string()
        };
        let output = [
            line("a", "150.25%", "1.5GiB / 15GiB"),
            line("b", "0.00%", "912kB / 1GB"),
            line("gone", "--", "-- / --"),
            line("odd", "1%", "3 apples / 4"),
            "nothing".into(),
        ];
        let expected = [
            ("a".to_owned(), (150.25, 3 << 29)),
            ("b".to_owned(), (0.0, 912_000)),
        ];
        assert_eq!(parse_stats(&output.join("\n")), BTreeMap::from(expected));
    }
}
