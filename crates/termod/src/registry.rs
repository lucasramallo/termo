//! Projects, sessions and greeted clients: the state behind the protocol.
//!
//! Every change, its events and its reply are queued under one lock. Clients
//! therefore see them in the order they happened, and the reply to `state` is
//! never older than an event that came before it. Nothing under that lock
//! waits for a disk, a process or a client.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::client::{Client, ClientId, Terminal, encode};
use crate::protocol::{Project, Session, SessionKind, SessionStatus};
use crate::session::{PtySession, SessionError, SpawnSpec, WriteError, command_for};
use crate::store::Store;
use crate::{lock, log, now_ms};

const PROTOCOL: u32 = 1;

const MAX_TITLE: usize = 80;

/// The Windows console measures its size in signed 16-bit numbers.
const MAX_SIDE: u16 = i16::MAX as u16;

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
    /// Held while the list of projects is being saved and replaced.
    saving: tokio::sync::Mutex<()>,
    /// Session processes that are running, starting or being killed.
    pub processes: Counter,
}

struct State {
    projects: Vec<Project>,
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
    pub fn new(store: Store) -> std::io::Result<Self> {
        Ok(Self {
            state: Mutex::new(State {
                projects: store.load()?,
                sessions: BTreeMap::new(),
                clients: BTreeMap::new(),
                next_session: 1,
                starting: Vec::new(),
                removing: None,
                shutting_down: false,
            }),
            store,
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
            _ if !lock(&self.state).clients.contains_key(&client.id) => {
                Err(error("hello_required", "Envie hello antes."))
            }
            "state" => {
                self.snapshot(&reply);
                Ok(())
            }
            "project.add" => self.add_project(&reply, params).await,
            "project.remove" => self.remove_project(&reply, params).await,
            "session.create" => self.create_session(&reply, params).await,
            "session.rename" => self.rename_session(&reply, params),
            "session.close" => self.close_session(&reply, params),
            "session.resize" => self.resize_session(&reply, params),
            "session.attach" => self.attach_session(&reply, params),
            "session.detach" => self.detach_session(&reply, params),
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
            let state = lock(&self.state);
            if !state.clients.contains_key(&client.id) {
                return Err(InputError::HelloRequired);
            }
            let entry = state.sessions.get(&session);
            entry.ok_or(InputError::NotFound)?.terminal.pty.clone()
        };
        Ok(pty.write(data)?)
    }

    /// Forgets a client whose connection ended.
    pub fn disconnect(&self, client: &Client) {
        let mut state = lock(&self.state);
        state.clients.remove(&client.id);
        client.detach_all();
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
        reply.ok(json!({"projects": state.projects, "sessions": sessions}));
    }

    async fn add_project(&self, reply: &Reply<'_>, params: Value) -> Result<()> {
        let AddProject { path } = parse(params)?;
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
            let project = new_project(&state.projects, path);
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

        let (cwd, process) = {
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
            (cwd, self.processes.enter())
        };
        let spec = SpawnSpec {
            command: command_for(kind, &std::env::vars_os().collect()),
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
        let id = state.next_session;
        state.next_session += 1;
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
        };
        let terminal = Arc::new(Terminal::new(id, pty));
        state.broadcast("session.created", &info);
        reply.ok(&info);
        state.sessions.insert(
            id,
            Entry {
                info,
                terminal: terminal.clone(),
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
            if let Ok(entry) = state.entry(terminal.id) {
                entry.info.status = SessionStatus::Exited;
                entry.info.exit_code = tick.exit_code;
                let info = entry.info.clone();
                state.broadcast("session.updated", info);
            }
        }
        terminal.pty.gone().await;
        drop(process);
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
        reply.client.detach(id);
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

fn new_project(existing: &[Project], path: String) -> Project {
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
    }
}

fn initial_title(kind: SessionKind) -> &'static str {
    match kind {
        SessionKind::Shell => "Terminal",
        SessionKind::Claude => "Claude Code",
        SessionKind::Codex => "Codex",
    }
}

fn check_size(cols: u16, rows: u16) -> Result<()> {
    let valid = 1..=MAX_SIDE;
    if valid.contains(&cols) && valid.contains(&rows) {
        return Ok(());
    }
    Err(invalid("O tamanho do terminal é inválido."))
}
