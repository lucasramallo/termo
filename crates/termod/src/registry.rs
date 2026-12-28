//! Projects, sessions and greeted clients: the state behind the protocol.
//!
//! Every change, its events and its reply are queued under one lock. Clients
//! therefore see them in the order they happened, and the reply to `state` is
//! never older than an event that came before it. Nothing under that lock
//! waits for a disk, a process or a client. The system may be asked whether one
//! process still runs, which is quick.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
#[cfg(unix)]
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::watch;

#[cfg(unix)]
use crate::agent::{Activity, AgentEvent};
use crate::client::{Client, ClientId, Terminal, encode};
#[cfg(unix)]
use crate::process::{Identity, Processes};
use crate::protocol::{
    Agent, AgentName, AgentStatus, Project, Session, SessionKind, SessionStatus, Settings,
};
use crate::session::{PtySession, SessionError, SpawnSpec, WriteError, command_for};
use crate::store::{SettingsStore, Store};
use crate::{lock, log, now_ms, paths};

const PROTOCOL: u32 = 1;

const MAX_TITLE: usize = 80;

const MAX_AREA: usize = 40;

/// The Windows console measures its size in signed 16-bit numbers.
const MAX_SIDE: u16 = i16::MAX as u16;

/// Between two looks at whether the agent of a session is still running.
#[cfg(unix)]
const OWNER_CHECK: Duration = Duration::from_secs(2);

/// Ways of ending that are not a failure: success, SIGHUP, Ctrl+C and SIGTERM.
const CLEAN_EXITS: [i32; 4] = [0, 129, 130, 143];

const COLORS: [&str; 7] = [
    "#4f9dff", "#9a78ff", "#35cfae", "#ff78b4", "#cbd65c", "#dfe3ea", "#7f96bd",
];

/// Shown to the person as is, hence the language of the messages.
#[derive(Debug)]
pub struct RpcError {
    pub code: &'static str,
    pub message: String,
}

fn error(code: &'static str, message: impl Into<String>) -> RpcError {
    RpcError {
        code,
        message: message.into(),
    }
}

fn invalid(message: impl Into<String>) -> RpcError {
    error("invalid_params", message)
}

fn no_session() -> RpcError {
    error("not_found", "A sessão não existe mais.")
}

fn no_project() -> RpcError {
    error("not_found", "O projeto não existe mais.")
}

type Result<T, E = RpcError> = std::result::Result<T, E>;

fn parse<T: DeserializeOwned>(params: Value) -> Result<T> {
    serde_json::from_value(params)
        .map_err(|error| invalid(format!("Parâmetros inválidos: {error}")))
}

/// Counts things that are alive.
#[derive(Default)]
pub struct Counter(watch::Sender<usize>);

pub struct CounterGuard(watch::Sender<usize>);

impl Counter {
    pub fn enter(&self) -> CounterGuard {
        self.0.send_modify(|count| *count += 1);
        CounterGuard(self.0.clone())
    }

    pub fn subscribe(&self) -> watch::Receiver<usize> {
        self.0.subscribe()
    }
}

impl Drop for CounterGuard {
    fn drop(&mut self) {
        self.0.send_modify(|count| *count -= 1);
    }
}

pub struct Registry {
    state: Mutex<State>,
    store: Store,
    settings_store: SettingsStore,
    /// This program, for the hooks of the agents to run. Found at the start,
    /// because an update may move it later.
    hook: Option<PathBuf>,
    #[cfg(unix)]
    running: Processes,
    /// Held while the projects or the settings are being saved and replaced.
    saving: tokio::sync::Mutex<()>,
    /// Session processes that are running, starting or being killed.
    pub processes: Counter,
}

struct State {
    projects: Vec<Project>,
    settings: Settings,
    sessions: BTreeMap<u32, Entry>,
    /// Only those that said `hello`.
    clients: BTreeMap<ClientId, Arc<Client>>,
    next_session: u32,
    /// Projects of the sessions being started.
    starting: Vec<String>,
    /// The project being removed: it takes no new sessions.
    removing: Option<String>,
    shutting_down: bool,
}

struct Entry {
    info: Session,
    terminal: Arc<Terminal>,
    /// Known only to the processes of the session.
    #[cfg(unix)]
    key: String,
    /// The first agent that reported, until its process ends. Another one that
    /// it runs has the same key and is ignored.
    #[cfg(unix)]
    owner: Option<Owner>,
}

#[cfg(unix)]
struct Owner {
    process: Identity,
    activity: Activity,
}

/// What an agent shows, without the time.
type Shown = Option<(AgentName, AgentStatus, Option<String>)>;

impl Entry {
    /// `asked` tells that there is something new to answer, even if the status
    /// is the same. Returns whether anything changed and the status that calls
    /// for attention, if it does.
    fn show_agent(&mut self, shown: Shown, asked: bool) -> (bool, Option<AgentStatus>) {
        let before = self.info.agent.take();
        let was_unread = self.info.unread;
        let same = shown.as_ref().is_some_and(|(name, status, _)| {
            let before = before.as_ref();
            before.is_some_and(|before| (before.name, before.status) == (*name, *status))
        });
        self.info.agent = shown.map(|(name, status, detail)| Agent {
            name,
            status,
            since: match &before {
                Some(before) if same => before.since,
                _ => now_ms(),
            },
            detail,
        });
        let status = self.info.agent.as_ref().map(|agent| agent.status);
        let attention = status.filter(|status| {
            (asked || !same)
                && matches!(
                    status,
                    AgentStatus::Needs | AgentStatus::Done | AgentStatus::Failed
                )
        });
        self.info.unread |= attention.is_some();
        let changed = self.info.agent != before || self.info.unread != was_unread;
        (changed, attention)
    }
}

impl State {
    fn broadcast(&self, event: &str, data: impl serde::Serialize) {
        match encode(json!({"event": event, "data": data})) {
            Ok(message) => {
                for client in self.clients.values() {
                    client.send_event(message.clone());
                }
            }
            Err(error) => log::write(format_args!("event {event}: {error}")),
        }
    }

    fn entry(&mut self, id: u32) -> Result<&mut Entry> {
        self.sessions.get_mut(&id).ok_or_else(no_session)
    }

    /// Works out what the agent of a session shows and announces any change.
    #[cfg(unix)]
    fn refresh_agent(&mut self, id: u32, asked: bool) {
        let Some(entry) = self.sessions.get_mut(&id) else {
            return;
        };
        let shown = entry.owner.as_ref();
        let shown = shown.and_then(|owner| owner.activity.current());
        let (changed, attention) = entry.show_agent(shown, asked);
        if changed {
            let info = entry.info.clone();
            self.broadcast("session.updated", info);
        }
        self.call_attention(id, attention);
    }

    /// Something short was typed to the agent, which may answer it.
    fn answer_agent(&mut self, id: u32, input: &[u8]) {
        #[cfg(unix)]
        if let Some(entry) = self.sessions.get_mut(&id) {
            if let Some(owner) = &mut entry.owner {
                owner.activity.answer(input);
            } else if input != b"\r" {
                // A command in the terminal that a failed agent left behind means
                // that the failure was seen.
                return;
            }
            self.refresh_agent(id, false);
        }
        #[cfg(windows)]
        let _ = (id, input);
    }

    fn call_attention(&self, id: u32, status: Option<AgentStatus>) {
        if let Some(status) = status {
            self.broadcast("session.attention", json!({"id": id, "status": status}));
        }
    }

    /// Removes the session and ends its process.
    fn close_session(&mut self, id: u32) -> Result<()> {
        let entry = self.sessions.remove(&id).ok_or_else(no_session)?;
        for client in self.clients.values() {
            client.detach(id);
        }
        entry.terminal.pty.kill();
        self.broadcast("session.closed", json!({"id": id}));
        Ok(())
    }
}

#[derive(Deserialize)]
struct Hello {
    protocol: u32,
}

#[derive(Deserialize)]
struct AddProject {
    path: PathBuf,
    /// Only for a project that is not there yet.
    area: Option<String>,
}

#[derive(Deserialize)]
struct SetArea {
    name: String,
    /// The name it had, to rename it.
    previous: Option<String>,
    /// All the projects of the area. Without any, there is no area.
    projects: Vec<String>,
}

#[derive(Deserialize)]
struct ProjectId {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateSession {
    project_id: String,
    kind: SessionKind,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
struct SessionId {
    id: u32,
}

#[derive(Deserialize)]
struct RenameSession {
    id: u32,
    title: String,
}

#[derive(Deserialize)]
struct ResizeSession {
    id: u32,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
struct AckSession {
    id: u32,
    offset: u64,
}

#[cfg(unix)]
#[derive(Deserialize)]
struct Report {
    session: u32,
    key: String,
    agent: AgentName,
    pid: u32,
    event: AgentEvent,
}

#[cfg(unix)]
#[derive(Deserialize)]
struct Ended {
    session: u32,
    key: String,
    agent: AgentName,
    pid: u32,
    code: i32,
}

/// Where the result of a request goes.
struct Reply<'a> {
    client: &'a Arc<Client>,
    id: Value,
}

impl Reply<'_> {
    fn ok(&self, result: impl serde::Serialize) {
        self.client
            .send_reply(json!({"id": self.id, "result": result}));
    }
}

impl Registry {
    pub fn new(store: Store, settings_store: SettingsStore) -> std::io::Result<Self> {
        let hook = std::env::current_exe();
        if let Err(error) = &hook {
            log::write(format_args!("agents will have no status: {error}"));
        }
        Ok(Self {
            state: Mutex::new(State {
                projects: store.load()?,
                settings: settings_store.load(),
                sessions: BTreeMap::new(),
                clients: BTreeMap::new(),
                next_session: 1,
                starting: Vec::new(),
                removing: None,
                shutting_down: false,
            }),
            store,
            settings_store,
            hook: hook.ok(),
            #[cfg(unix)]
            running: Processes::new(),
            saving: tokio::sync::Mutex::default(),
            processes: Counter::default(),
        })
    }

    /// Carries out a request and queues its reply. Must run to the end.
    pub async fn handle(
        self: &Arc<Self>,
        client: &Arc<Client>,
        id: Value,
        method: &str,
        params: Value,
    ) {
        let reply = Reply { client, id };
        let result = match method {
            "hello" => self.hello(&reply, params),
            // From `termod hook`, which has the key of the session instead.
            "agent.report" => self.report(&reply, params),
            #[cfg(unix)]
            "agent.ended" => self.agent_ended(&reply, params),
            _ if !lock(&self.state).clients.contains_key(&client.id) => {
                Err(error("hello_required", "Envie hello antes."))
            }
            "state" => {
                self.snapshot(&reply);
                Ok(())
            }
            "project.add" => self.add_project(&reply, params).await,
            "area.set" => self.set_area(&reply, params).await,
            "project.remove" => self.remove_project(&reply, params).await,
            "session.create" => self.create_session(&reply, params).await,
            "session.rename" => self.rename_session(&reply, params),
            "session.close" => self.close_session(&reply, params),
            "session.resize" => self.resize_session(&reply, params),
            "session.attach" => self.attach_session(&reply, params),
            "session.detach" => self.detach_session(&reply, params),
            "session.seen" => self.see_session(&reply, params),
            "settings.set" => self.set_settings(&reply, params).await,
            "session.ack" => self.ack_session(&reply, params),
            _ => Err(error("unknown_method", "Método desconhecido.")),
        };
        if let Err(RpcError { code, message }) = result {
            client.send_reply(json!({"id": reply.id, "error": {"code": code, "message": message}}));
        }
    }

    /// Input has no reply, so what happened to it is returned.
    pub fn input(
        &self,
        client: &Client,
        session: u32,
        data: bytes::Bytes,
    ) -> Result<(), InputError> {
        let pty = {
            let mut state = lock(&self.state);
            if !state.clients.contains_key(&client.id) {
                return Err(InputError::HelloRequired);
            }
            let entry = state.sessions.get(&session);
            let pty = entry.ok_or(InputError::NotFound)?.terminal.pty.clone();
            // An answer is a single key.
            if data.len() == 1 {
                // Before the agent can react to it, and report that.
                pty.write(data.clone())?;
                state.answer_agent(session, &data);
                return Ok(());
            }
            pty
        };
        Ok(pty.write(data)?)
    }

    /// Forgets a client whose connection ended.
    pub fn disconnect(&self, client: &Client) {
        let mut state = lock(&self.state);
        state.clients.remove(&client.id);
        // Not through `input`: it is no answer of the person.
        for terminal in client.detach_all() {
            terminal.pty.blur();
        }
    }

    /// Ends every session and refuses new ones. `processes` reaches zero when
    /// all of them are gone.
    pub fn shut_down(&self) {
        let mut state = lock(&self.state);
        state.shutting_down = true;
        for entry in state.sessions.values() {
            entry.terminal.pty.kill();
        }
    }

    fn hello(&self, reply: &Reply, params: Value) -> Result<()> {
        let Hello { protocol } = parse(params)?;
        if protocol != PROTOCOL {
            return Err(error(
                "protocol_mismatch",
                format!("O motor usa a versão {PROTOCOL} do protocolo."),
            ));
        }
        let mut state = lock(&self.state);
        reply.ok(json!({
            "protocol": PROTOCOL,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
        }));
        state.clients.insert(reply.client.id, reply.client.clone());
        Ok(())
    }

    fn snapshot(&self, reply: &Reply) {
        let state = lock(&self.state);
        let sessions: Vec<&Session> = state.sessions.values().map(|entry| &entry.info).collect();
        reply.ok(json!({
            "projects": state.projects,
            "sessions": sessions,
            "settings": state.settings,
        }));
    }

    async fn add_project(&self, reply: &Reply<'_>, params: Value) -> Result<()> {
        let AddProject { path, area } = parse(params)?;
        let area = area.as_deref().map(area_name).transpose()?;
        if !path.is_absolute() {
            return Err(invalid("O caminho da pasta precisa ser absoluto."));
        }
        let path = blocking(move || resolve_dir(&path))
            .await?
            .ok_or_else(|| error("not_a_directory", "A pasta não existe ou não é uma pasta."))?;

        let _saving = self.saving.lock().await;
        let (project, projects) = {
            let state = lock(&self.state);
            if let Some(existing) = state.projects.iter().find(|project| project.path == path) {
                reply.ok(existing);
                return Ok(());
            }
            let project = new_project(&state.projects, path, area);
            let mut projects = state.projects.clone();
            projects.push(project.clone());
            (project, projects)
        };
        self.save(projects).await?;

        let mut state = lock(&self.state);
        state.broadcast("project.added", &project);
        reply.ok(&project);
        state.projects.push(project);
        Ok(())
    }

    async fn set_area(&self, reply: &Reply<'_>, params: Value) -> Result<()> {
        let SetArea {
            name,
            previous,
            projects: members,
        } = parse(params)?;
        let name = area_name(&name)?;

        let _saving = self.saving.lock().await;
        let projects = {
            let state = lock(&self.state);
            let projects = with_area(&state.projects, &name, previous.as_deref(), &members)?;
            if projects == state.projects {
                reply.ok(json!({"projects": projects}));
                return Ok(());
            }
            projects
        };
        self.save(projects.clone()).await?;

        let mut state = lock(&self.state);
        // Nothing else changes them while `saving` is held.
        state.projects = projects;
        let result = json!({"projects": state.projects});
        state.broadcast("projects.updated", &result);
        reply.ok(result);
        Ok(())
    }

    async fn remove_project(&self, reply: &Reply<'_>, params: Value) -> Result<()> {
        let ProjectId { id } = parse(params)?;
        let _saving = self.saving.lock().await;
        let projects = {
            let mut state = lock(&self.state);
            if !state.projects.iter().any(|project| project.id == id) {
                return Err(no_project());
            }
            let running = state.sessions.values().any(|entry| {
                entry.info.project_id == id && entry.info.status == SessionStatus::Running
            });
            if running || state.starting.contains(&id) {
                return Err(error(
                    "project_has_sessions",
                    "Encerre as sessões do projeto antes de removê-lo.",
                ));
            }
            state.removing = Some(id.clone());
            let mut projects = state.projects.clone();
            projects.retain(|project| project.id != id);
            projects
        };
        let saved = self.save(projects).await;

        let mut state = lock(&self.state);
        state.removing = None;
        saved?;
        let ended: Vec<u32> = state
            .sessions
            .values()
            .filter(|entry| entry.info.project_id == id)
            .map(|entry| entry.info.id)
            .collect();
        for session in ended {
            state.close_session(session)?;
        }
        state.projects.retain(|project| project.id != id);
        state.broadcast("project.removed", json!({"id": id}));
        reply.ok(json!({}));
        Ok(())
    }

    /// The caller holds `saving`.
    async fn save(&self, projects: Vec<Project>) -> Result<()> {
        let store = self.store.clone();
        blocking(move || store.save(projects))
            .await?
            .map_err(|failure| {
                log::write(format_args!("projects not saved: {failure}"));
                error(
                    "internal",
                    format!("Não foi possível salvar os projetos: {failure}"),
                )
            })
    }

    async fn create_session(self: &Arc<Self>, reply: &Reply<'_>, params: Value) -> Result<()> {
        let CreateSession {
            project_id,
            kind,
            cols,
            rows,
        } = parse(params)?;
        check_size(cols, rows)?;

        let key = random_key()?;

        let (id, cwd, own_process, process) = {
            let mut state = lock(&self.state);
            if state.shutting_down {
                return Err(error("spawn_failed", "O motor está encerrando."));
            }
            let removing = state.removing.as_ref() == Some(&project_id);
            let project = state
                .projects
                .iter()
                .find(|project| project.id == project_id && !removing)
                .ok_or_else(no_project)?;
            let cwd = project.path.clone();
            state.starting.push(project_id.clone());
            // Now, because the process has to know it.
            let id = state.next_session;
            state.next_session += 1;
            let own_process = state.settings.codex_own_process;
            (id, cwd, own_process, self.processes.enter())
        };
        let mut command = command_for(kind, &std::env::vars_os().collect(), own_process);
        if let Some(hook) = &self.hook {
            let socket = paths::endpoint();
            // The session runs in another directory.
            let socket = std::path::absolute(&socket).unwrap_or(socket);
            command.env.extend([
                ("TERMO_HOOK".into(), hook.into()),
                ("TERMO_SOCKET".into(), socket.into()),
                ("TERMO_SESSION".into(), id.to_string().into()),
                ("TERMO_SESSION_KEY".into(), key.clone().into()),
            ]);
        }
        let spec = SpawnSpec {
            command,
            cwd: PathBuf::from(&cwd),
            cols,
            rows,
        };
        let spawned = blocking(move || PtySession::spawn(spec)).await;

        let mut state = lock(&self.state);
        if let Some(at) = state.starting.iter().position(|id| *id == project_id) {
            state.starting.swap_remove(at);
        }
        let pty = spawned?.map_err(|failure| match failure {
            SessionError::CwdMissing(_) => {
                error("cwd_missing", "A pasta do projeto não existe mais.")
            }
            failure => {
                log::write(format_args!("session not started: {failure}"));
                error(
                    "spawn_failed",
                    format!("Não foi possível iniciar a sessão: {failure}"),
                )
            }
        })?;
        if state.shutting_down {
            // Too late for `shut_down` to have seen it.
            pty.kill();
        }
        let info = Session {
            id,
            project_id,
            kind,
            title: initial_title(kind).into(),
            cwd,
            status: SessionStatus::Running,
            exit_code: None,
            cols,
            rows,
            created_at: now_ms(),
            agent: None,
            unread: false,
        };
        let terminal = Arc::new(Terminal::new(id, pty));
        state.broadcast("session.created", &info);
        reply.ok(&info);
        state.sessions.insert(
            id,
            Entry {
                info,
                terminal: terminal.clone(),
                #[cfg(unix)]
                key,
                #[cfg(unix)]
                owner: None,
            },
        );
        tokio::spawn(self.clone().follow(terminal, process));
        Ok(())
    }

    /// Announces the output and the end of a session. `process` is released
    /// when the process is gone, even if the session was closed long before.
    async fn follow(self: Arc<Self>, terminal: Arc<Terminal>, process: CounterGuard) {
        let mut ticks = terminal.pty.subscribe();
        let tick = loop {
            let tick = *ticks.borrow_and_update();
            terminal.wake();
            if tick.status == SessionStatus::Exited || ticks.changed().await.is_err() {
                break tick;
            }
        };
        {
            let mut state = lock(&self.state);
            let ending = state.shutting_down;
            if let Ok(entry) = state.entry(terminal.id) {
                entry.info.status = SessionStatus::Exited;
                entry.info.exit_code = tick.exit_code;
                #[cfg(unix)]
                {
                    entry.owner = None;
                }
                let code = tick.exit_code.filter(|_| !ending);
                let failed = failure_of(entry.info.kind, code);
                let (_, attention) = entry.show_agent(failed, false);
                let info = entry.info.clone();
                state.broadcast("session.updated", info);
                state.call_attention(terminal.id, attention);
            }
        }
        terminal.pty.gone().await;
        drop(process);
    }

    /// Takes a notice from a hook. Those that say nothing about the session are
    /// dropped without an error: whoever sends them can do nothing about it.
    #[cfg(unix)]
    fn report(self: &Arc<Self>, reply: &Reply, params: Value) -> Result<()> {
        let Report {
            session,
            key,
            agent,
            pid,
            event,
        } = parse(params)?;
        if !event.is_valid() {
            return Err(invalid("O aviso do agent é inválido."));
        }
        let process = self.running.identify(pid);

        let mut state = lock(&self.state);
        let entry = state.entry(session)?;
        if entry.key != key {
            return Err(no_session());
        }
        reply.ok(json!({}));
        // The environment is inherited, so the key may reach a process that has
        // nothing to do with this terminal, like the server that Codex shares
        // between all of them.
        let Some(process) = process.filter(|process| {
            entry.info.status == SessionStatus::Running
                && entry.terminal.pty.has_process(process.pid)
        }) else {
            return Ok(());
        };
        let asked = match &mut entry.owner {
            Some(owner) if owner.process == process => owner.activity.apply(&event),
            Some(owner) if self.running.is_running(owner.process) => return Ok(()),
            owner => {
                *owner = Activity::new(agent, &event).map(|activity| Owner { process, activity });
                match owner {
                    Some(owner) => {
                        tokio::spawn(self.clone().watch_owner(session, process));
                        owner.activity.apply(&event)
                    }
                    None => false,
                }
            }
        };
        state.refresh_agent(session, asked);
        Ok(())
    }

    /// The agent that a session was opened with is gone, and a shell takes its
    /// place: from now on it is a terminal like any other.
    #[cfg(unix)]
    fn agent_ended(&self, reply: &Reply, params: Value) -> Result<()> {
        let Ended {
            session,
            key,
            agent,
            pid,
            code,
        } = parse(params)?;
        let mut state = lock(&self.state);
        let ending = state.shutting_down;
        let entry = state.entry(session)?;
        if entry.key != key {
            return Err(no_session());
        }
        reply.ok(json!({}));
        let kind = entry.info.kind;
        if ending || agent_of(kind) != Some(agent) || !entry.terminal.pty.has_process(pid) {
            return Ok(());
        }
        entry.owner = None;
        entry.info.kind = SessionKind::Shell;
        if entry.info.title == initial_title(kind) {
            entry.info.title = initial_title(SessionKind::Shell).into();
        }
        let (_, attention) = entry.show_agent(failure_of(kind, Some(code)), false);
        let info = entry.info.clone();
        state.broadcast("session.updated", info);
        state.call_attention(session, attention);
        Ok(())
    }

    /// The agent has no terminal to compare with, nor a plugin, on Windows.
    #[cfg(windows)]
    fn report(&self, _: &Reply, _: Value) -> Result<()> {
        Err(error(
            "unsupported",
            "O status dos agents ainda não funciona no Windows.",
        ))
    }

    /// Forgets the agent when its process ends, which it may not report.
    #[cfg(unix)]
    async fn watch_owner(self: Arc<Self>, session: u32, process: Identity) {
        loop {
            tokio::time::sleep(OWNER_CHECK).await;
            let running = self.running.is_running(process);
            let mut state = lock(&self.state);
            let Ok(entry) = state.entry(session) else {
                return;
            };
            if entry.owner.as_ref().map(|owner| owner.process) != Some(process) {
                return;
            }
            if !running {
                entry.owner = None;
                state.refresh_agent(session, false);
                return;
            }
        }
    }

    fn see_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let SessionId { id } = parse(params)?;
        let mut state = lock(&self.state);
        let entry = state.entry(id)?;
        if std::mem::take(&mut entry.info.unread) {
            let info = entry.info.clone();
            state.broadcast("session.updated", info);
        }
        reply.ok(json!({}));
        Ok(())
    }

    async fn set_settings(&self, reply: &Reply<'_>, params: Value) -> Result<()> {
        let settings: Settings = parse(params)?;
        let _saving = self.saving.lock().await;
        let store = self.settings_store.clone();
        blocking(move || store.save(settings))
            .await?
            .map_err(|failure| {
                log::write(format_args!("settings not saved: {failure}"));
                error(
                    "internal",
                    format!("Não foi possível salvar as configurações: {failure}"),
                )
            })?;
        let mut state = lock(&self.state);
        if state.settings != settings {
            state.settings = settings;
            state.broadcast("settings.updated", settings);
        }
        reply.ok(settings);
        Ok(())
    }

    fn rename_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let RenameSession { id, title } = parse(params)?;
        let title = title.trim();
        if !(1..=MAX_TITLE).contains(&title.chars().count()) {
            return Err(invalid(format!(
                "O título precisa ter de 1 a {MAX_TITLE} caracteres."
            )));
        }
        let mut state = lock(&self.state);
        let entry = state.entry(id)?;
        entry.info.title = title.into();
        let info = entry.info.clone();
        state.broadcast("session.updated", &info);
        reply.ok(info);
        Ok(())
    }

    fn close_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let SessionId { id } = parse(params)?;
        let mut state = lock(&self.state);
        state.close_session(id)?;
        reply.ok(json!({}));
        Ok(())
    }

    fn resize_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let ResizeSession { id, cols, rows } = parse(params)?;
        check_size(cols, rows)?;
        let mut state = lock(&self.state);
        let entry = state.entry(id)?;
        let info = &mut entry.info;
        // An exited session keeps the size its output was made for.
        if info.status == SessionStatus::Running && (info.cols, info.rows) != (cols, rows) {
            entry.terminal.pty.resize(cols, rows).map_err(|failure| {
                error(
                    "internal",
                    format!("Não foi possível redimensionar o terminal: {failure}"),
                )
            })?;
            (info.cols, info.rows) = (cols, rows);
            let info = info.clone();
            state.broadcast("session.updated", info);
        }
        reply.ok(json!({}));
        Ok(())
    }

    fn attach_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let SessionId { id } = parse(params)?;
        let mut state = lock(&self.state);
        let entry = state.entry(id)?;
        reply.client.attach(&reply.id, &entry.terminal);
        Ok(())
    }

    fn detach_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let SessionId { id } = parse(params)?;
        let mut state = lock(&self.state);
        state.entry(id)?;
        if let Some(terminal) = reply.client.detach(id) {
            terminal.pty.blur();
        }
        reply.ok(json!({}));
        Ok(())
    }

    fn ack_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let AckSession { id, offset } = parse(params)?;
        let mut state = lock(&self.state);
        state.entry(id)?;
        reply.client.ack(id, offset);
        reply.ok(json!({}));
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, thiserror::Error)]
pub enum InputError {
    #[error("the client did not send hello")]
    HelloRequired,
    #[error("the session does not exist")]
    NotFound,
    #[error(transparent)]
    Write(#[from] WriteError),
}

/// Runs something that may take long, or forever on a broken network drive.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| error("internal", "Erro interno do motor."))
}

/// The one path that stands for a directory, or `None` if it is not one.
fn resolve_dir(path: &Path) -> Option<String> {
    // On Windows that would be a `\\?\` path, which many programs reject.
    #[cfg(unix)]
    let resolved = path.canonicalize().ok()?;
    #[cfg(windows)]
    let resolved = std::path::absolute(path).ok()?;
    if !resolved.is_dir() {
        return None;
    }
    // Fall back to the path given if the real one is not valid text.
    let text = resolved.to_str().or_else(|| path.to_str())?;
    Some(text.into())
}

/// The name of an area as it is kept.
fn area_name(name: &str) -> Result<String> {
    let name = name.trim();
    if !(1..=MAX_AREA).contains(&name.chars().count()) {
        return Err(invalid(format!(
            "O nome da área precisa ter de 1 a {MAX_AREA} caracteres."
        )));
    }
    let breaks_line = |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}');
    if name.contains(breaks_line) {
        return Err(invalid("O nome da área precisa ficar em uma só linha."));
    }
    Ok(name.into())
}

/// An existing area with this name, whatever the case.
fn find_area<'a>(projects: &'a [Project], name: &str) -> Option<&'a str> {
    let name = name.to_lowercase();
    projects
        .iter()
        .filter_map(|project| project.area.as_deref())
        .find(|area| area.to_lowercase() == name)
}

/// The projects after the area `previous`, or else `name`, is called `name` and
/// has exactly these members.
fn with_area(
    projects: &[Project],
    name: &str,
    previous: Option<&str>,
    members: &[String],
) -> Result<Vec<Project>> {
    let exists = |area: &str| projects.iter().any(|p| p.area.as_deref() == Some(area));
    if previous.is_some_and(|previous| !exists(previous)) {
        return Err(error("not_found", "A área não existe mais."));
    }
    let own = previous.unwrap_or(name);
    if find_area(projects, name).is_some_and(|area| area != own) {
        return Err(error("area_exists", "Já existe uma área com esse nome."));
    }
    if !members
        .iter()
        .all(|id| projects.iter().any(|project| project.id == *id))
    {
        return Err(no_project());
    }
    let mut projects = projects.to_vec();
    for project in &mut projects {
        if members.contains(&project.id) {
            project.area = Some(name.into());
        } else if project.area.as_deref() == Some(own) {
            project.area = None;
        }
    }
    Ok(projects)
}

fn new_project(existing: &[Project], path: String, area: Option<String>) -> Project {
    let mut id = now_ms();
    while existing
        .iter()
        .any(|project| project.id == format!("{id:x}"))
    {
        id += 1;
    }
    let color = existing
        .last()
        .and_then(|last| COLORS.iter().position(|color| *color == last.color))
        .map_or(0, |at| (at + 1) % COLORS.len());
    let name = Path::new(&path).file_name().and_then(|name| name.to_str());
    Project {
        id: format!("{id:x}"),
        name: name.unwrap_or(&path).into(),
        color: COLORS[color].into(),
        path,
        // Not a second area that differs only in case.
        area: area.map(|area| find_area(existing, &area).map_or(area.clone(), Into::into)),
    }
}

fn initial_title(kind: SessionKind) -> &'static str {
    match kind {
        SessionKind::Shell => "Terminal",
        SessionKind::Claude => "Claude Code",
        SessionKind::Codex => "Codex",
    }
}

/// What to show of an agent that ended by itself: only a failure.
fn failure_of(kind: SessionKind, code: Option<i32>) -> Shown {
    let code = code.filter(|code| !CLEAN_EXITS.contains(code))?;
    let detail = format!("Encerrado com código {code}");
    Some((agent_of(kind)?, AgentStatus::Failed, Some(detail)))
}

fn agent_of(kind: SessionKind) -> Option<AgentName> {
    match kind {
        SessionKind::Shell => None,
        SessionKind::Claude => Some(AgentName::Claude),
        SessionKind::Codex => Some(AgentName::Codex),
    }
}

/// 128 bits in hexadecimal.
fn random_key() -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes)
        .map_err(|failure| error("internal", format!("Erro interno do motor: {failure}")))?;
    Ok(format!("{:032x}", u128::from_ne_bytes(bytes)))
}

fn check_size(cols: u16, rows: u16) -> Result<()> {
    let valid = 1..=MAX_SIDE;
    if valid.contains(&cols) && valid.contains(&rows) {
        return Ok(());
    }
    Err(invalid("O tamanho do terminal é inválido."))
}
