//! Projects, services, sessions and greeted clients: the state behind the
//! protocol.
//!
//! Every change, its events and its reply are queued under one lock. Clients
//! therefore see them in the order they happened, and the reply to `state` is
//! never older than an event that came before it. Nothing under that lock
//! waits for a disk, a process or a client. The system may be asked whether one
//! process still runs, or which ones a service has, which is quick.
//!
//! A service that runs is a session, and there is never more than one of it: the
//! next one waits in `starts` until the last one ended.

use std::collections::{BTreeMap, BTreeSet};
#[cfg(unix)]
use std::os::fd::RawFd;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
#[cfg(unix)]
use std::time::{Duration, Instant};

#[cfg(unix)]
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

use crate::agent::is_invisible;
#[cfg(unix)]
use crate::agent::{Activity, AgentEvent};
use crate::client::{Client, ClientId, Terminal, encode};
#[cfg(unix)]
use crate::docker::Docker;
#[cfg(unix)]
use crate::handoff::{self, Writer};
#[cfg(unix)]
use crate::process::{Identity, Processes};
use crate::program::{CAN_REPLACE, Program};
use crate::protocol::{
    Agent, AgentLimits, AgentName, AgentStatus, Color, Project, Service, Session, SessionKind,
    SessionStatus, Settings,
};
#[cfg(unix)]
use crate::session;
use crate::session::{
    PtySession, SessionError, SpawnSpec, WriteError, command_for, is_conversation, resume_command,
    service_command,
};
use crate::store::{ServiceStore, SettingsStore, Store};
#[cfg(unix)]
use crate::{
    descriptors, limits,
    members::Table,
    monitor::{Meter, Sample},
    protocol::{Environment, LimitWindow},
    store::EnvironmentStore,
};
use crate::{lock, log, now_ms, paths};

#[cfg(unix)]
mod containers;
#[cfg(unix)]
use containers::{Containers, SavedContainers, Stats, Verb};
#[cfg(unix)]
mod detected;
#[cfg(unix)]
mod environments;
#[cfg(unix)]
use detected::{Detection, SavedDetection};
#[cfg(unix)]
mod requests;
#[cfg(unix)]
use environments::{Environments, Look, Place, Run, find_places};
#[cfg(unix)]
pub use requests::wait_limit;
#[cfg(unix)]
use requests::{Applied, Requests, Ticket, Vetted};

const PROTOCOL: u32 = 1;

const MAX_TITLE: usize = 80;

const MAX_AREA: usize = 40;

const MAX_SERVICE_NAME: usize = 40;

const MAX_COMMAND: usize = 1000;

const MAX_FOLDER: usize = 4096;

/// The Windows console measures its size in signed 16-bit numbers.
const MAX_SIDE: u16 = i16::MAX as u16;

/// Between two looks at whether the agent of a session is still running.
#[cfg(unix)]
const OWNER_CHECK: Duration = Duration::from_secs(2);

/// Between two samples of what the services use.
#[cfg(unix)]
const SAMPLE_INTERVAL: Duration = Duration::from_secs(2);

/// The shortest time that says something about the use of the CPU.
#[cfg(unix)]
const SHORTEST_READING: Duration = Duration::from_millis(250);

/// For what was already being done when this engine is to be replaced.
#[cfg(unix)]
const SETTLE_LIMIT: Duration = Duration::from_secs(5);

/// For the system to have threads for all the sessions of another engine.
#[cfg(unix)]
const START_LIMIT: Duration = Duration::from_secs(10);

/// Between two looks at what a service started. What it starts and loses its
/// parent in between is only found if it stayed in the terminal. Most of it comes
/// at the beginning.
#[cfg(unix)]
const TRACK_INTERVAL: Duration = Duration::from_secs(2);

#[cfg(unix)]
const FIRST_TRACK_INTERVAL: Duration = Duration::from_millis(250);

#[cfg(unix)]
const FIRST_TRACK_TIME: Duration = Duration::from_secs(10);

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

fn no_service() -> RpcError {
    error("not_found", "O serviço não existe mais.")
}

/// For whoever waits for a service to start.
fn service_stopped() -> RpcError {
    error("service_stopped", "O serviço foi parado antes de iniciar.")
}

fn ending() -> RpcError {
    error("spawn_failed", "O motor está encerrando.")
}

fn no_folder() -> RpcError {
    error("cwd_missing", "A pasta do projeto não existe mais.")
}

fn not_started(failure: &SessionError) -> RpcError {
    match failure {
        SessionError::CwdMissing(_) => no_folder(),
        failure => {
            log::write(format_args!("session not started: {failure}"));
            error(
                "spawn_failed",
                format!("Não foi possível iniciar a sessão: {failure}"),
            )
        }
    }
}

/// Another program was not able to take the place of this one. All goes on.
pub fn update_failed(message: impl Into<String>) -> RpcError {
    error("update_failed", message)
}

/// Asks the engine to run `binary` instead. There is an answer only if it fails.
pub struct Replacement {
    pub binary: PathBuf,
    pub failed: oneshot::Sender<RpcError>,
}

type Result<T, E = RpcError> = std::result::Result<T, E>;

fn parse<T: DeserializeOwned>(params: Value) -> Result<T> {
    serde_json::from_value(params)
        .map_err(|error| invalid(format!("Parâmetros inválidos: {error}")))
}

/// Counts things that are alive.
#[derive(Clone, Default)]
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
    service_store: ServiceStore,
    settings_store: SettingsStore,
    #[cfg(unix)]
    environment_store: EnvironmentStore,
    /// This program, for the hooks of the agents to run. Found at the start,
    /// because an update may move it later. The sessions keep this path when
    /// another engine takes over: the app is always installed at the same one,
    /// so the hooks are then of the new version too.
    hook: Option<PathBuf>,
    program: Program,
    replacements: mpsc::Sender<Replacement>,
    #[cfg(unix)]
    running: Processes,
    #[cfg(unix)]
    docker: Arc<Docker>,
    /// There is somebody new to send samples to.
    #[cfg(unix)]
    sample_asked: tokio::sync::Notify,
    /// What the agents left running may not be as it was.
    #[cfg(unix)]
    look_asked: tokio::sync::Notify,
    /// Held while the projects, the services, the environments or the settings are
    /// being saved and replaced.
    saving: tokio::sync::Mutex<()>,
    /// Held, along with others, while a session is being started.
    spawning: tokio::sync::RwLock<()>,
    /// Session processes that are running, starting or being killed.
    pub processes: Counter,
}

/// What is also on the disk.
#[derive(Clone, Default)]
#[cfg_attr(unix, derive(Serialize, Deserialize))]
pub struct Contents {
    projects: Vec<Project>,
    services: Vec<Service>,
    settings: Settings,
    /// Older engines leave them out, and then their file is read.
    #[cfg(unix)]
    #[serde(default)]
    environments: Option<Vec<Environment>>,
    /// Where their containers come from.
    #[cfg(unix)]
    #[serde(default)]
    places: Vec<Place>,
}

#[cfg(unix)]
impl Contents {
    pub fn has_environments(&self) -> bool {
        self.environments.is_some()
    }
}

/// Where the engine keeps its [`Contents`].
pub struct Stores {
    pub projects: Store,
    pub services: ServiceStore,
    pub settings: SettingsStore,
    #[cfg(unix)]
    pub environments: EnvironmentStore,
}

impl Stores {
    pub fn load(&self) -> std::io::Result<Contents> {
        #[cfg_attr(windows, allow(unused_mut))]
        let mut contents = Contents {
            projects: self.projects.load()?,
            services: self.services.load()?,
            settings: self.settings.load(),
            #[cfg(unix)]
            environments: None,
            #[cfg(unix)]
            places: Vec::new(),
        };
        #[cfg(unix)]
        self.complete(&mut contents)?;
        Ok(contents)
    }

    /// Reads what an older engine did not know about.
    #[cfg(unix)]
    pub fn complete(&self, contents: &mut Contents) -> std::io::Result<()> {
        if contents.environments.is_none() {
            let environments = self.environments.load()?;
            let items = environments.iter().flat_map(|each| &each.items);
            contents.places = find_places(items);
            contents.environments = Some(environments);
        }
        Ok(())
    }
}

struct State {
    projects: Vec<Project>,
    /// May have some of projects that are gone, if a file was lost. Those are
    /// kept and never shown, see [`State::services`].
    services: Vec<Service>,
    settings: Settings,
    /// One for each agent that told them.
    limits: Vec<AgentLimits>,
    /// Services about to start, by their id.
    starts: BTreeMap<String, Start>,
    sessions: BTreeMap<u32, Entry>,
    /// Closed, but their processes are not gone yet.
    closing: BTreeMap<u32, Arc<Terminal>>,
    /// Only those that said `hello`.
    clients: BTreeMap<ClientId, Arc<Client>>,
    next_session: u32,
    /// Projects of the sessions being started.
    starting: Vec<String>,
    /// The project being removed: it takes no new sessions.
    removing: Option<String>,
    /// The service being removed: it does not start.
    removing_service: Option<String>,
    /// Clients that get the samples.
    #[cfg(unix)]
    watching: BTreeSet<ClientId>,
    /// There is a task to take them.
    #[cfg(unix)]
    sampling: bool,
    #[cfg(unix)]
    containers: Containers,
    #[cfg(unix)]
    environments: Environments,
    #[cfg(unix)]
    requests: Requests,
    #[cfg(unix)]
    detection: Detection,
    shutting_down: bool,
}

/// What starts, the service as it was then, the real path that it is to have if that
/// is known, and the number of the session.
type Prepared = (SpawnSpec, Service, Option<String>, u32, CounterGuard);

/// A service that somebody asked to start.
struct Start {
    cols: u16,
    rows: u16,
    /// Requests to answer with the session.
    waiting: Vec<(Arc<Client>, Value)>,
    /// Has a task that starts it. Before that, the last session has to end.
    launched: bool,
    /// It was asked to stop since.
    cancelled: bool,
    /// It was asked to start again since, as it may have changed.
    again: bool,
}

impl Start {
    fn answer(self, result: &Result<Session>) {
        for (client, id) in self.waiting {
            let reply = Reply {
                client: &client,
                id,
            };
            match result {
                Ok(session) => reply.ok(session),
                Err(failure) => reply.fail(failure),
            }
        }
    }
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
    /// Somebody asked for the end of this service.
    asked_to_stop: bool,
    /// Its session is to be closed once it ends.
    closes: bool,
    #[cfg(unix)]
    look: Look,
    #[cfg(unix)]
    applied: Applied,
    /// Of logs, the clients that asked for them or saw them. Nobody else hears
    /// about them.
    viewers: BTreeSet<ClientId>,
}

#[cfg(unix)]
struct Owner {
    process: Identity,
    activity: Activity,
}

/// All that the next engine needs to know. It reads no file: at that point there
/// is nobody to tell that one cannot be read. The clients connect again. `P`
/// starts as what was written about a terminal, and gets closer to one that
/// works.
#[cfg(unix)]
#[derive(Serialize, Deserialize)]
pub struct Saved<P> {
    next_session: u32,
    sessions: Vec<SavedSession<P>>,
    closing: Vec<(u32, P)>,
    #[serde(default)]
    starts: Vec<SavedStart>,
    #[serde(default)]
    limits: Vec<AgentLimits>,
    #[serde(default)]
    containers: SavedContainers,
    /// The environments that somebody started or stopped.
    #[serde(default)]
    runs: BTreeMap<String, Run>,
    #[serde(default)]
    one_shots: BTreeSet<(String, String)>,
    #[serde(default)]
    requests: Vec<Ticket>,
    #[serde(default)]
    vetted: Vetted,
    #[serde(default)]
    detection: SavedDetection,
    /// Older engines leave it out, and then the files are read.
    #[serde(default)]
    pub contents: Option<Contents>,
}

/// Those who wait for it lose the connection, but it still happens.
#[cfg(unix)]
#[derive(Serialize, Deserialize)]
struct SavedStart {
    service: String,
    cols: u16,
    rows: u16,
}

#[cfg(unix)]
#[derive(Serialize, Deserialize)]
struct SavedSession<P> {
    info: Session,
    key: String,
    /// The process of the agent, and what it is doing.
    owner: Option<(u32, Activity)>,
    /// Clients were attached.
    watched: bool,
    #[serde(default)]
    asked_to_stop: bool,
    #[serde(default)]
    closes: bool,
    #[serde(default)]
    ready: bool,
    #[serde(default)]
    applied: Applied,
    pty: P,
}

#[cfg(unix)]
impl<P> Default for Saved<P> {
    fn default() -> Self {
        Self {
            next_session: 1,
            sessions: Vec::new(),
            closing: Vec::new(),
            starts: Vec::new(),
            limits: Vec::new(),
            containers: SavedContainers::default(),
            runs: BTreeMap::new(),
            one_shots: BTreeSet::new(),
            requests: Vec::new(),
            vetted: Vetted::default(),
            detection: SavedDetection::default(),
            contents: Some(Contents::default()),
        }
    }
}

#[cfg(unix)]
impl<P> Saved<P> {
    pub fn has_contents(&self) -> bool {
        self.contents.is_some()
    }

    pub fn terminals(&self) -> impl Iterator<Item = &P> {
        let sessions = self.sessions.iter().map(|session| &session.pty);
        sessions.chain(self.closing.iter().map(|(_, pty)| pty))
    }

    /// Stops at the first terminal that `change` fails for, and leaves out the
    /// sessions of those that it returns `None` for.
    pub fn try_map<Q>(
        self,
        mut change: impl FnMut(P) -> anyhow::Result<Option<Q>>,
    ) -> anyhow::Result<Saved<Q>> {
        let mut changed = Saved {
            next_session: self.next_session,
            starts: self.starts,
            limits: self.limits,
            containers: self.containers,
            runs: self.runs,
            one_shots: self.one_shots,
            requests: self.requests,
            vetted: self.vetted,
            detection: self.detection,
            contents: self.contents,
            ..Saved::default()
        };
        for saved in self.sessions {
            let Some(pty) = change(saved.pty)? else {
                continue;
            };
            changed.sessions.push(SavedSession {
                info: saved.info,
                key: saved.key,
                owner: saved.owner,
                watched: saved.watched,
                asked_to_stop: saved.asked_to_stop,
                closes: saved.closes,
                ready: saved.ready,
                applied: saved.applied,
                pty,
            });
        }
        for (id, pty) in self.closing {
            if let Some(pty) = change(pty)? {
                changed.closing.push((id, pty));
            }
        }
        Ok(changed)
    }
}

fn send<'a>(
    clients: impl Iterator<Item = &'a Arc<Client>>,
    event: &str,
    data: impl serde::Serialize,
) {
    match encode(json!({"event": event, "data": data})) {
        Ok(message) => clients.for_each(|client| client.send_event(message.clone())),
        Err(error) => log::write(format_args!("event {event}: {error}")),
    }
}

/// What an agent shows, without the time.
type Shown = Option<(AgentName, AgentStatus, Option<String>)>;

impl Entry {
    #[cfg(unix)]
    fn is_live_service(&self) -> bool {
        self.info.kind == SessionKind::Service && self.info.status == SessionStatus::Running
    }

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
        send(self.clients.values(), event, data);
    }

    /// Announces something about a session. That there are logs is only told to
    /// their `viewers`.
    fn tell(
        &self,
        kind: SessionKind,
        viewers: &BTreeSet<ClientId>,
        event: &str,
        data: impl serde::Serialize,
    ) {
        if kind == SessionKind::Logs {
            let clients = viewers.iter().filter_map(|id| self.clients.get(id));
            send(clients, event, data);
        } else {
            self.broadcast(event, data);
        }
    }

    /// Announces a change in a session.
    fn update_session(&self, info: &Session) {
        if let Some(entry) = self.sessions.get(&info.id) {
            self.tell(info.kind, &entry.viewers, "session.updated", info);
        }
    }

    fn entry(&mut self, id: u32) -> Result<&mut Entry> {
        self.sessions.get_mut(&id).ok_or_else(no_session)
    }

    /// Those of the projects that exist.
    fn services(&self) -> Vec<&Service> {
        let services = self.services.iter();
        services
            .filter(|service| {
                let mut projects = self.projects.iter();
                projects.any(|project| project.id == service.project_id)
            })
            .collect()
    }

    fn service(&self, id: &str) -> Result<&Service> {
        let mut services = self.services().into_iter();
        let service = services.find(|service| service.id == id);
        service.ok_or_else(no_service)
    }

    /// The session of a service, which may have ended.
    fn session_of(&mut self, service: &str) -> Option<&mut Entry> {
        let mut entries = self.sessions.values_mut();
        entries.find(|entry| entry.info.service_id.as_deref() == Some(service))
    }

    /// Whether the service runs or is about to.
    fn is_active(&mut self, service: &str) -> bool {
        self.starts.contains_key(service)
            || self
                .session_of(service)
                .is_some_and(|entry| entry.info.status == SessionStatus::Running)
    }

    fn broadcast_services(&self) {
        self.broadcast("services.updated", json!({"services": self.services()}));
    }

    /// Ends the process of a service, if it runs. The rest happens when it did.
    fn end_service(&mut self, service: &str) {
        let Some(entry) = self.session_of(service) else {
            return;
        };
        if entry.info.status != SessionStatus::Running || entry.asked_to_stop {
            return;
        }
        entry.asked_to_stop = true;
        let news = !std::mem::replace(&mut entry.info.stopping, true);
        entry.terminal.pty.stop();
        let info = entry.info.clone();
        if news {
            self.update_session(&info);
        }
    }

    /// Ends a service, or prevents it from starting.
    fn stop_service(&mut self, service: &str) {
        if let Some(mut start) = self.starts.remove(service) {
            let waiting = std::mem::take(&mut start.waiting);
            if start.launched {
                // Its task will notice.
                start.cancelled = true;
                self.starts.insert(service.into(), start);
            }
            for (client, id) in waiting {
                let client = &client;
                Reply { client, id }.fail(&service_stopped());
            }
        }
        self.end_service(service);
    }

    /// Works out what the agent of a session shows and announces any change.
    #[cfg(unix)]
    fn refresh_agent(&mut self, id: u32, asked: bool) {
        let asking = self.asking_detail(id);
        let Some(entry) = self.sessions.get_mut(&id) else {
            return;
        };
        let shown = entry.owner.as_ref();
        let mut shown = shown.and_then(|owner| owner.activity.current());
        // What the agent asks in its own terminal comes first.
        if let Some((_, status, detail)) = &mut shown
            && *status != AgentStatus::Needs
            && let Some(asking) = asking
        {
            (*status, *detail) = (AgentStatus::Needs, Some(asking));
        }
        let conversation = match &entry.owner {
            Some(owner) => owner.activity.conversation().map(Into::into),
            // Without the plugin, all that is known is what it was opened with.
            None if entry.info.kind == SessionKind::Claude => entry.info.conversation.clone(),
            None => None,
        };
        let moved = entry.info.conversation != conversation;
        entry.info.conversation = conversation;
        let (changed, attention) = entry.show_agent(shown, asked);
        if changed || moved {
            let info = entry.info.clone();
            self.update_session(&info);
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

    /// Nobody is attached to it anymore.
    fn leave_terminal(&mut self, terminal: &Terminal) {
        let entry = self.sessions.get(&terminal.id);
        if entry.is_some_and(|entry| entry.info.kind == SessionKind::Logs) {
            let _ = self.close_session(terminal.id);
        } else {
            terminal.pty.blur();
        }
    }

    /// Removes the session and ends its process.
    fn close_session(&mut self, id: u32) -> Result<()> {
        let entry = self.sessions.remove(&id).ok_or_else(no_session)?;
        #[cfg(unix)]
        self.leave_session(&entry);
        for client in self.clients.values() {
            client.detach(id);
        }
        entry.terminal.pty.kill();
        // Otherwise there is nobody left to take it out.
        if !entry.terminal.pty.is_gone() {
            self.closing.insert(id, entry.terminal.clone());
        }
        self.tell(
            entry.info.kind,
            &entry.viewers,
            "session.closed",
            json!({"id": id}),
        );
        #[cfg(unix)]
        self.show_detected();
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
#[serde(rename_all = "camelCase")]
struct AddService {
    project_id: String,
    name: String,
    command: String,
    #[serde(default)]
    folder: String,
    port: Option<u16>,
}

/// What is left out stays as it is, as an older window does not know it.
#[derive(Deserialize)]
struct UpdateService {
    id: String,
    name: String,
    command: String,
    folder: Option<String>,
    #[serde(default, deserialize_with = "given")]
    port: Option<Option<u16>>,
}

/// Tells `null` from nothing.
fn given<'a, T: Deserialize<'a>, D: Deserializer<'a>>(from: D) -> Result<Option<T>, D::Error> {
    T::deserialize(from).map(Some)
}

#[derive(Deserialize)]
struct ServiceId {
    id: String,
}

#[derive(Deserialize)]
struct StartService {
    id: String,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetSettings {
    codex_own_process: bool,
    /// Stays as it is if left out, as by an older window.
    auto_services: Option<bool>,
}

#[cfg(unix)]
#[derive(Deserialize)]
struct WatchMonitor {
    on: bool,
}

#[cfg(unix)]
#[derive(Deserialize)]
struct ReportLimits {
    session: u32,
    key: String,
    windows: Vec<LimitWindow>,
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
    /// A conversation of Claude Code to go on with.
    resume: Option<String>,
    /// Without it, the one of the kind.
    title: Option<String>,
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
struct ColorSession {
    id: u32,
    /// `null` takes it away. It has to be said.
    #[serde(deserialize_with = "Option::deserialize")]
    color: Option<Color>,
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

#[derive(Deserialize)]
struct ReplaceEngine {
    binary: PathBuf,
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

    fn fail(&self, RpcError { code, message }: &RpcError) {
        let error = json!({"code": code, "message": message});
        self.client
            .send_reply(json!({"id": self.id, "error": error}));
    }

    #[cfg(unix)]
    fn finish(&self, result: Result<impl serde::Serialize>) {
        match result {
            Ok(result) => self.ok(result),
            Err(failure) => self.fail(&failure),
        }
    }

    /// To answer later, while other requests of the client are handled.
    fn keep(&self) -> (Arc<Client>, Value) {
        (self.client.clone(), self.id.clone())
    }
}

impl Registry {
    /// `hook` is the path of this program, if known. The replacements asked for
    /// go to `replacements`.
    pub fn new(
        stores: Stores,
        contents: Contents,
        program: Program,
        hook: Option<PathBuf>,
        replacements: mpsc::Sender<Replacement>,
    ) -> Self {
        let processes = Counter::default();
        Self {
            state: Mutex::new(State {
                projects: contents.projects,
                services: contents.services,
                settings: contents.settings,
                limits: Vec::new(),
                starts: BTreeMap::new(),
                sessions: BTreeMap::new(),
                closing: BTreeMap::new(),
                clients: BTreeMap::new(),
                next_session: 1,
                starting: Vec::new(),
                removing: None,
                removing_service: None,
                #[cfg(unix)]
                watching: BTreeSet::new(),
                #[cfg(unix)]
                sampling: false,
                #[cfg(unix)]
                containers: Containers::default(),
                #[cfg(unix)]
                environments: Environments::new(
                    contents.environments.unwrap_or_default(),
                    contents.places,
                ),
                #[cfg(unix)]
                requests: Requests::default(),
                #[cfg(unix)]
                detection: Detection::default(),
                shutting_down: false,
            }),
            store: stores.projects,
            service_store: stores.services,
            settings_store: stores.settings,
            #[cfg(unix)]
            environment_store: stores.environments,
            hook,
            program,
            replacements,
            #[cfg(unix)]
            running: Processes::new(),
            #[cfg(unix)]
            docker: Arc::new(Docker::new(processes.clone())),
            #[cfg(unix)]
            sample_asked: tokio::sync::Notify::new(),
            #[cfg(unix)]
            look_asked: tokio::sync::Notify::new(),
            saving: tokio::sync::Mutex::default(),
            spawning: tokio::sync::RwLock::default(),
            processes,
        }
    }

    /// Carries out a request and queues its reply, except for the start of a
    /// service, which is answered once that happens. Must run to the end.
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
            // From `termod limits`, likewise.
            #[cfg(unix)]
            "limits.report" => self.report_limits(&reply, params),
            // From `termod service`, likewise.
            #[cfg(unix)]
            "agent.service" => self.serve_agent(&reply, params).await,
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
            "session.color" => self.color_session(&reply, params).await,
            "session.close" => self.close_session(&reply, params),
            "session.resize" => self.resize_session(&reply, params),
            "session.attach" => self.attach_session(&reply, params),
            "session.detach" => self.detach_session(&reply, params),
            "session.seen" => self.see_session(&reply, params),
            "settings.set" => self.set_settings(&reply, params).await,
            "service.add" => self.add_service(&reply, params).await,
            "service.update" => self.update_service(&reply, params).await,
            "service.remove" => self.remove_service(&reply, params).await,
            "service.start" => self.start_service(&reply, params, false),
            "service.restart" => self.start_service(&reply, params, true),
            "service.stop" => self.stop_service(&reply, params),
            #[cfg(unix)]
            "container.list" => {
                self.list_containers(&reply);
                Ok(())
            }
            #[cfg(unix)]
            "container.start" => self.act_on_container(&reply, params, Verb::Start),
            #[cfg(unix)]
            "container.stop" => self.act_on_container(&reply, params, Verb::Stop),
            #[cfg(unix)]
            "container.restart" => self.act_on_container(&reply, params, Verb::Restart),
            #[cfg(unix)]
            "container.logs" => self.open_logs(&reply, params),
            #[cfg(windows)]
            "container.list" | "container.start" | "container.stop" | "container.restart"
            | "container.logs" => Err(error(
                "unsupported",
                "Os contêineres ainda não funcionam no Windows.",
            )),
            #[cfg(unix)]
            "environment.set" => self.set_environment(&reply, params).await,
            #[cfg(unix)]
            "environment.remove" => self.remove_environment(&reply, params).await,
            #[cfg(unix)]
            "environment.start" => self.start_environment(&reply, params).await,
            #[cfg(unix)]
            "environment.stop" => self.stop_environment(&reply, params),
            #[cfg(windows)]
            "environment.set" | "environment.remove" | "environment.start" | "environment.stop" => {
                Err(error(
                    "unsupported",
                    "Os ambientes ainda não funcionam no Windows.",
                ))
            }
            #[cfg(unix)]
            "request.answer" => self.answer_request(&reply, params).await,
            #[cfg(unix)]
            "detected.stop" => self.stop_detected(&reply, params),
            #[cfg(unix)]
            "detected.adopt" => self.adopt_detected(&reply, params),
            #[cfg(windows)]
            "request.answer" | "detected.stop" | "detected.adopt" => Err(error(
                "unsupported",
                "Os serviços automáticos ainda não funcionam no Windows.",
            )),
            "monitor.watch" => self.watch_monitor(&reply, params),
            "session.ack" => self.ack_session(&reply, params),
            "engine.replace" => self.replace_engine(params).await,
            _ => Err(error("unknown_method", "Método desconhecido.")),
        };
        if let Err(failure) = result {
            reply.fail(&failure);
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
            let entry = entry.ok_or(InputError::NotFound)?;
            if entry.info.kind == SessionKind::Logs {
                return Err(InputError::ReadOnly);
            }
            let pty = entry.terminal.pty.clone();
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
        #[cfg(unix)]
        state.watching.remove(&client.id);
        // Not through `input`: it is no answer of the person.
        for terminal in client.detach_all() {
            state.leave_terminal(&terminal);
        }
        #[cfg(unix)]
        state.leave_containers();
    }

    /// Ends every session and refuses new ones. `processes` reaches zero when
    /// all of them are gone.
    pub fn shut_down(&self) {
        let mut state = lock(&self.state);
        state.shutting_down = true;
        for entry in state.sessions.values() {
            entry.terminal.pty.kill();
        }
        #[cfg(unix)]
        {
            state.leave_containers();
            self.docker.close();
        }
    }

    fn hello(self: &Arc<Self>, reply: &Reply, params: Value) -> Result<()> {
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
            "build": self.program.build(),
            "canReplace": CAN_REPLACE,
        }));
        state.clients.insert(reply.client.id, reply.client.clone());
        #[cfg(unix)]
        {
            self.follow_containers(&mut state);
            self.follow_detected(&mut state);
        }
        Ok(())
    }

    fn snapshot(&self, reply: &Reply) {
        let state = lock(&self.state);
        let sessions = state.sessions.values().map(|entry| &entry.info);
        let sessions: Vec<_> = sessions
            .filter(|info| info.kind != SessionKind::Logs)
            .collect();
        #[cfg(unix)]
        let containers = &state.containers.shown;
        #[cfg(windows)]
        let containers = json!([]);
        #[cfg(unix)]
        let (environments, progress) = (state.environments(), state.progress());
        #[cfg(windows)]
        let (environments, progress) = (json!([]), json!([]));
        #[cfg(unix)]
        let (requests, detected) = (&state.requests.listed, &state.detection.listed);
        #[cfg(windows)]
        let (requests, detected) = (json!([]), json!([]));
        reply.ok(json!({
            "projects": state.projects,
            "services": state.services(),
            "sessions": sessions,
            "settings": state.settings,
            "limits": state.limits,
            "containers": containers,
            "environments": environments,
            "environmentProgress": progress,
            "requests": requests,
            "detected": detected,
            // Tells the window that `session.create` takes a conversation.
            "canResume": true,
        }));
    }

    async fn add_project(self: &Arc<Self>, reply: &Reply<'_>, params: Value) -> Result<()> {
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
        self.mind_environments(&mut state);
        #[cfg(unix)]
        state.refresh_containers();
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

    async fn remove_project(self: &Arc<Self>, reply: &Reply<'_>, params: Value) -> Result<()> {
        let ProjectId { id } = parse(params)?;
        let _saving = self.saving.lock().await;
        let (projects, services) = {
            let mut state = lock(&self.state);
            if !state.projects.iter().any(|project| project.id == id) {
                return Err(no_project());
            }
            let services = state.services.iter();
            let services = services.filter(|service| service.project_id == id);
            let services: Vec<String> = services.map(|service| service.id.clone()).collect();
            if services.iter().any(|service| state.is_active(service)) {
                return Err(error(
                    "project_has_sessions",
                    "Pare os serviços do projeto antes de removê-lo.",
                ));
            }
            let running = state.sessions.values().any(|entry| {
                let Session {
                    project_id,
                    kind,
                    status,
                    ..
                } = &entry.info;
                *project_id == id && *kind != SessionKind::Logs && *status == SessionStatus::Running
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
            (projects, services)
        };
        let saved = self.save(projects).await;
        if saved.is_ok() && !services.is_empty() {
            // The project is gone either way, and they do not show without it.
            let mut left = lock(&self.state).services.clone();
            left.retain(|service| service.project_id != id);
            let _ = self.save_services(left).await;
            #[cfg(unix)]
            self.forget_services(&services).await;
        }

        let mut state = lock(&self.state);
        state.removing = None;
        saved?;
        // All of them ended, but for logs.
        let left: Vec<u32> = state
            .sessions
            .values()
            .filter(|entry| entry.info.project_id == id)
            .map(|entry| entry.info.id)
            .collect();
        for session in left {
            state.close_session(session)?;
        }
        state.projects.retain(|project| project.id != id);
        state.services.retain(|service| service.project_id != id);
        if !services.is_empty() {
            state.broadcast_services();
        }
        self.mind_environments(&mut state);
        state.broadcast("project.removed", json!({"id": id}));
        #[cfg(unix)]
        state.refresh_containers();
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

    /// The caller holds `saving`.
    async fn save_services(&self, services: Vec<Service>) -> Result<()> {
        let store = self.service_store.clone();
        blocking(move || store.save(services))
            .await?
            .map_err(|failure| {
                log::write(format_args!("services not saved: {failure}"));
                error(
                    "internal",
                    format!("Não foi possível salvar os serviços: {failure}"),
                )
            })
    }

    async fn add_service(&self, reply: &Reply<'_>, params: Value) -> Result<()> {
        let AddService {
            project_id,
            name,
            command,
            folder,
            port,
        } = parse(params)?;
        let (name, command) = (service_name(&name)?, service_text(&command)?);
        let (folder, port) = (service_folder(&folder)?, service_port(port)?);

        let _saving = self.saving.lock().await;
        let (service, services) = {
            let state = lock(&self.state);
            if !state.projects.iter().any(|p| p.id == project_id) {
                return Err(no_project());
            }
            let ids = state.services.iter().map(|service| &*service.id);
            let service = Service {
                id: new_id(ids),
                project_id,
                name,
                command,
                folder,
                port,
                color: None,
            };
            let mut services = state.services.clone();
            services.push(service.clone());
            (service, services)
        };
        self.save_services(services.clone()).await?;

        let mut state = lock(&self.state);
        // Nothing else changes them while `saving` is held.
        state.services = services;
        state.broadcast_services();
        #[cfg(unix)]
        state.mind_requests();
        reply.ok(service);
        Ok(())
    }

    /// One that is running goes on with the command that it had.
    async fn update_service(self: &Arc<Self>, reply: &Reply<'_>, params: Value) -> Result<()> {
        let UpdateService {
            id,
            name,
            command,
            folder,
            port,
        } = parse(params)?;
        let (name, command) = (service_name(&name)?, service_text(&command)?);
        let folder = folder.as_deref().map(service_folder).transpose()?;
        let port = port.map(service_port).transpose()?;

        let _saving = self.saving.lock().await;
        let (service, services) = {
            #[cfg_attr(windows, allow(unused_mut))]
            let mut state = lock(&self.state);
            let old = state.service(&id)?.clone();
            let service = Service {
                name,
                command,
                folder: folder.unwrap_or(old.folder),
                port: port.unwrap_or(old.port),
                ..old
            };
            if state.services.contains(&service) {
                // The person saw where it is.
                #[cfg(unix)]
                state.requests.vetted.services.remove(&id);
                reply.ok(service);
                return Ok(());
            }
            let mut services = state.services.clone();
            for each in &mut services {
                if each.id == id {
                    *each = service.clone();
                }
            }
            (service, services)
        };
        self.save_services(services.clone()).await?;

        let mut state = lock(&self.state);
        #[cfg(unix)]
        state.requests.vetted.services.remove(&id);
        state.services = services;
        state.broadcast_services();
        if let Some(entry) = state.session_of(&id)
            && entry.info.title != service.name
        {
            entry.info.title = service.name.clone();
            let info = entry.info.clone();
            state.update_session(&info);
        }
        self.mind_environments(&mut state);
        reply.ok(service);
        Ok(())
    }

    async fn remove_service(self: &Arc<Self>, reply: &Reply<'_>, params: Value) -> Result<()> {
        let ServiceId { id } = parse(params)?;
        let _saving = self.saving.lock().await;
        let services = {
            let mut state = lock(&self.state);
            state.service(&id)?;
            if state.is_active(&id) {
                return Err(error(
                    "service_running",
                    "Pare o serviço antes de excluí-lo.",
                ));
            }
            state.removing_service = Some(id.clone());
            let mut services = state.services.clone();
            services.retain(|service| service.id != id);
            services
        };
        let saved = self.save_services(services.clone()).await;
        #[cfg(unix)]
        if saved.is_ok() {
            self.forget_services(std::slice::from_ref(&id)).await;
        }

        let mut state = lock(&self.state);
        state.removing_service = None;
        saved?;
        if let Some(session) = state.session_of(&id).map(|entry| entry.info.id) {
            state.close_session(session)?;
        }
        state.services = services;
        state.broadcast_services();
        self.mind_environments(&mut state);
        reply.ok(json!({}));
        Ok(())
    }

    /// Nothing here waits for the last session to end, or the other requests of
    /// the client would have to wait too.
    fn start_service(self: &Arc<Self>, reply: &Reply, params: Value, restart: bool) -> Result<()> {
        let StartService { id, cols, rows } = parse(params)?;
        check_size(cols, rows)?;
        let mut state = lock(&self.state);
        let waiting = Some(reply.keep());
        if let Some(info) = self.request_start(&mut state, &id, (cols, rows), restart, waiting)? {
            reply.ok(info);
        }
        self.mind_environments(&mut state);
        Ok(())
    }

    /// Returns the session if the service runs already. Otherwise `waiting` gets
    /// it later.
    fn request_start(
        self: &Arc<Self>,
        state: &mut State,
        id: &str,
        (cols, rows): (u16, u16),
        restart: bool,
        waiting: Option<(Arc<Client>, Value)>,
    ) -> Result<Option<Session>> {
        if state.shutting_down {
            return Err(ending());
        }
        let project = &state.service(id)?.project_id;
        if state.removing.as_ref() == Some(project) {
            return Err(no_project());
        }
        if state.removing_service.as_deref() == Some(id) {
            return Err(no_service());
        }
        if let Some(start) = state.starts.get_mut(id) {
            // One start is enough for all that ask for it.
            (start.cols, start.rows) = (cols, rows);
            start.cancelled = false;
            start.again |= restart;
            start.waiting.extend(waiting);
            return Ok(None);
        }
        let current = state.session_of(id).map(|entry| &entry.info);
        let current = current.filter(|info| info.status == SessionStatus::Running);
        if let Some(info) = current
            && !restart
            && !info.stopping
        {
            return Ok(Some(info.clone()));
        }
        let runs = current.is_some();
        let start = Start {
            cols,
            rows,
            waiting: waiting.into_iter().collect(),
            launched: false,
            cancelled: false,
            again: false,
        };
        state.starts.insert(id.into(), start);
        if runs {
            state.end_service(id);
        } else {
            self.launch_service(state, id);
        }
        Ok(None)
    }

    /// Starts a service that waits for it, now that nothing of it runs.
    fn launch_service(self: &Arc<Self>, state: &mut State, id: &str) {
        if let Some(start) = state.starts.get_mut(id)
            && !std::mem::replace(&mut start.launched, true)
        {
            tokio::spawn(self.clone().run_service(id.into()));
        }
    }

    /// Takes the start out and answers those who wait for it. Services are not
    /// told how to report an agent, so nobody else knows the key.
    async fn run_service(self: Arc<Self>, id: String) {
        // Until here another engine may still take the start over.
        let _spawning = self.spawning.read().await;
        let prepared = random_key().and_then(|key| Ok((key, self.prepare_service(&id)?)));
        let (key, (mut spec, used, vetted, session, process)) = match prepared {
            Ok((key, Some(prepared))) => (key, prepared),
            Ok((_, None)) => return,
            Err(failure) => {
                let mut state = lock(&self.state);
                if let Some(start) = state.starts.remove(&id) {
                    self.fail_start(&mut state, &id, start, failure);
                }
                return;
            }
        };
        let (cols, rows) = (spec.cols, spec.rows);
        let folder = used.folder.clone();
        let spawned = blocking(move || {
            // Now, since a link in it may lead somewhere else by then.
            spec.cwd = find_folder(&spec.cwd, &folder)?;
            if vetted.is_some_and(|seen| resolve_dir(&spec.cwd).as_ref() != Some(&seen)) {
                return Err(error(
                    "folder_moved",
                    "A pasta do serviço agora leva a outro lugar. Confira e salve o serviço para \
                     usar a nova.",
                ));
            }
            let cwd = spec.cwd.clone();
            let pty = PtySession::spawn_service(spec).map_err(|error| not_started(&error))?;
            Ok((pty, cwd))
        });
        let spawned = spawned.await.and_then(|spawned| spawned);

        let mut state = lock(&self.state);
        let Some(start) = state.starts.remove(&id) else {
            return;
        };
        // It cannot be removed while it is about to start.
        let service = state.service(&id).cloned();
        let is_old = start.again
            && !start.cancelled
            && service.as_ref().is_ok_and(|service| {
                (&service.command, &service.folder) != (&used.command, &used.folder)
            });
        if is_old && spawned.is_err() {
            let start = Start {
                launched: false,
                again: false,
                ..start
            };
            state.starts.insert(id.clone(), start);
            return self.launch_service(&mut state, &id);
        }
        let started = spawned.and_then(|(pty, cwd)| Ok((pty, cwd, service?)));
        let (pty, cwd, service) = match started {
            Ok(started) => started,
            Err(failure) => return self.fail_start(&mut state, &id, start, failure),
        };
        let last = state.session_of(&id).map(|entry| entry.info.id);
        if let Some(last) = last {
            let _ = state.close_session(last);
        }
        let info = Session {
            id: session,
            project_id: service.project_id,
            kind: SessionKind::Service,
            title: service.name,
            cwd: cwd.to_string_lossy().into_owned(),
            status: SessionStatus::Running,
            exit_code: None,
            cols,
            rows,
            created_at: now_ms(),
            agent: None,
            unread: false,
            service_id: Some(id.clone()),
            stopping: false,
            stopped: false,
            color: service.color,
            conversation: None,
        };
        self.insert_session(&mut state, info.clone(), pty, key, process);
        if is_old {
            // Ends, and then the new one starts, which is what they wait for.
            let start = Start {
                launched: false,
                again: false,
                ..start
            };
            state.starts.insert(id.clone(), start);
            state.end_service(&id);
        } else {
            let cancelled = start.cancelled;
            start.answer(&Ok(info));
            if cancelled {
                state.end_service(&id);
            }
        }
        self.mind_environments(&mut state);
    }

    fn fail_start(
        self: &Arc<Self>,
        state: &mut State,
        #[cfg_attr(windows, allow(unused_variables))] service: &str,
        start: Start,
        failure: RpcError,
    ) {
        #[cfg(unix)]
        {
            state.service_failed(service, &failure);
            state.request_failed(service, &failure);
        }
        start.answer(&Err(failure));
        self.mind_environments(state);
    }

    #[cfg(windows)]
    fn mind_environments(self: &Arc<Self>, _: &mut State) {}

    /// Where it starts from is only the project, and the folder comes apart.
    /// `None` if it is not to start anymore.
    fn prepare_service(&self, id: &str) -> Result<Option<Prepared>> {
        let mut state = lock(&self.state);
        if state.shutting_down {
            return Err(ending());
        }
        let Some(start) = state.starts.get(id) else {
            return Ok(None);
        };
        if start.cancelled {
            state.starts.remove(id);
            return Ok(None);
        }
        let (cols, rows) = (start.cols, start.rows);
        let service = state.service(id)?.clone();
        let mut projects = state.projects.iter();
        let project = projects.find(|project| project.id == service.project_id);
        let cwd = PathBuf::from(&project.ok_or_else(no_project)?.path);
        let spec = SpawnSpec {
            command: service_command(&service.command, &std::env::vars_os().collect()),
            cwd,
            cols,
            rows,
        };
        #[cfg(unix)]
        let vetted = state.requests.vetted.services.get(id).cloned();
        #[cfg(windows)]
        let vetted = None;
        let session = state.next_session;
        state.next_session += 1;
        Ok(Some((
            spec,
            service,
            vetted,
            session,
            self.processes.enter(),
        )))
    }

    /// Answers at once: the end is told like any other.
    fn stop_service(self: &Arc<Self>, reply: &Reply, params: Value) -> Result<()> {
        let ServiceId { id } = parse(params)?;
        let mut state = lock(&self.state);
        state.service(&id)?;
        state.stop_service(&id);
        self.mind_environments(&mut state);
        reply.ok(json!({}));
        Ok(())
    }

    #[cfg(windows)]
    fn watch_monitor(&self, _: &Reply, _: Value) -> Result<()> {
        Err(error(
            "unsupported",
            "As medidas ainda não funcionam no Windows.",
        ))
    }

    #[cfg(unix)]
    fn watch_monitor(self: &Arc<Self>, reply: &Reply, params: Value) -> Result<()> {
        let WatchMonitor { on } = parse(params)?;
        let mut state = lock(&self.state);
        if !on {
            state.watching.remove(&reply.client.id);
        } else if state.watching.insert(reply.client.id) {
            if std::mem::replace(&mut state.sampling, true) {
                self.sample_asked.notify_one();
            } else {
                tokio::spawn(self.clone().sample());
            }
        }
        reply.ok(json!({}));
        Ok(())
    }

    /// Measures for as long as somebody watches.
    #[cfg(unix)]
    async fn sample(self: Arc<Self>) {
        let mut meter = Meter::default();
        // What this returns is of no use, but the next one compares with it.
        let mut wait = SHORTEST_READING;
        let stats = Arc::new(Mutex::new(Stats::default()));
        loop {
            let (services, containers, detected): (Vec<_>, _, _) = {
                let mut state = lock(&self.state);
                if state.watching.is_empty() {
                    state.sampling = false;
                    return;
                }
                let entries = state
                    .sessions
                    .values()
                    .filter(|entry| entry.is_live_service());
                let services = entries.map(|entry| entry.terminal.clone()).collect();
                (
                    services,
                    state.running_containers(),
                    state.detected_members(),
                )
            };
            let read = blocking(move || {
                let mut table = Table::read();
                let services = services.iter().filter_map(|terminal: &Arc<Terminal>| {
                    Some((terminal.id, terminal.pty.members(&mut table)?))
                });
                let services: Vec<_> = services.collect();
                let sample = meter.read(&services, &detected);
                let containers = meter.read_containers(containers);
                (meter, sample, containers)
            });
            let sample = match read.await {
                Ok((used, sample, (mut containers, unknown))) => {
                    meter = used;
                    containers.extend(self.ask_stats(&stats, unknown));
                    sample.map(|sample| Sample {
                        containers,
                        ..sample
                    })
                }
                // It panicked, which is in the log.
                Err(_) => {
                    meter = Meter::default();
                    None
                }
            };
            if let Some(mut sample) = sample {
                let state = lock(&self.state);
                let live = |id| {
                    let entry = state.sessions.get(&id);
                    entry.is_some_and(Entry::is_live_service)
                };
                sample.sessions.retain(|usage| live(usage.id));
                let known = &state.detection.all;
                let runs = |id: &str| known.iter().any(|known| known.id() == id);
                sample.detected.retain(|usage| runs(&usage.id));
                let running = state.running_containers();
                let runs = |id: &str| running.iter().any(|container| container.id == id);
                sample.containers.retain(|usage| runs(&usage.id));
                let event = json!({"event": "monitor.sample", "data": sample});
                match encode(event) {
                    Ok(message) => {
                        let watching = state.watching.iter();
                        let clients = watching.filter_map(|id| state.clients.get(id));
                        clients.for_each(|client| client.send_event(message.clone()));
                    }
                    Err(error) => log::write(format_args!("sample: {error}")),
                }
            }
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = self.sample_asked.notified() => {
                    tokio::time::sleep(SHORTEST_READING).await;
                }
            }
            wait = SAMPLE_INTERVAL;
        }
    }

    /// Like [`report`](Self::report). The limits are of the account, so it does
    /// not matter which process of the session tells them.
    #[cfg(unix)]
    fn report_limits(&self, reply: &Reply, params: Value) -> Result<()> {
        let ReportLimits {
            session,
            key,
            windows,
        } = parse(params)?;
        let now = now_ms();
        if !limits::is_valid(&windows, now) {
            return Err(invalid("Os limites do agent são inválidos."));
        }
        let mut state = lock(&self.state);
        if state.entry(session)?.key != key {
            return Err(no_session());
        }
        reply.ok(json!({}));
        if limits::merge(&mut state.limits, AgentName::Claude, windows, now) {
            state.broadcast("limits.updated", json!({"limits": state.limits}));
        }
        Ok(())
    }

    async fn create_session(self: &Arc<Self>, reply: &Reply<'_>, params: Value) -> Result<()> {
        let CreateSession {
            project_id,
            kind,
            cols,
            rows,
            resume,
            title,
        } = parse(params)?;
        check_size(cols, rows)?;
        let title = title.as_deref().map(session_title).transpose()?;
        if let Some(conversation) = &resume
            && (kind != SessionKind::Claude || !is_conversation(conversation))
        {
            return Err(invalid("Essa conversa não pode ser retomada."));
        }
        if kind == SessionKind::Service {
            return Err(invalid("Um serviço é iniciado pelo cadastro dele."));
        }
        if kind == SessionKind::Logs {
            return Err(invalid("Os logs são abertos pelo contêiner."));
        }

        let key = random_key()?;
        let _spawning = self.spawning.read().await;

        let (id, cwd, own_process, process) = {
            let mut state = lock(&self.state);
            if state.shutting_down {
                return Err(ending());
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
        let env = std::env::vars_os().collect();
        let mut command = match &resume {
            Some(conversation) => resume_command(conversation, &env),
            None => command_for(kind, &env, own_process),
        };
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
        let pty = spawned?.map_err(|failure| not_started(&failure))?;
        let info = Session {
            id,
            project_id,
            kind,
            title: title.unwrap_or_else(|| initial_title(kind).into()),
            cwd,
            status: SessionStatus::Running,
            exit_code: None,
            cols,
            rows,
            created_at: now_ms(),
            agent: None,
            unread: false,
            service_id: None,
            stopping: false,
            stopped: false,
            color: None,
            conversation: resume,
        };
        self.insert_session(&mut state, info.clone(), pty, key, process);
        reply.ok(info);
        Ok(())
    }

    /// Announces a session that was just started. `key` is what its processes
    /// know, and `process` counts it.
    #[cfg_attr(windows, allow(unused_variables))]
    fn insert_session(
        self: &Arc<Self>,
        state: &mut State,
        info: Session,
        pty: Arc<PtySession>,
        key: String,
        process: CounterGuard,
    ) {
        if state.shutting_down {
            // Too late for `shut_down` to have seen it.
            pty.kill();
        }
        let id = info.id;
        let terminal = Arc::new(Terminal::new(id, pty));
        if info.kind != SessionKind::Logs {
            state.broadcast("session.created", &info);
        }
        state.sessions.insert(
            id,
            Entry {
                info,
                terminal: terminal.clone(),
                #[cfg(unix)]
                key,
                #[cfg(unix)]
                owner: None,
                asked_to_stop: false,
                closes: false,
                #[cfg(unix)]
                look: Look::Unknown,
                #[cfg(unix)]
                applied: Applied::default(),
                viewers: BTreeSet::new(),
            },
        );
        tokio::spawn(self.clone().follow(terminal, process));
    }

    /// Announces the output and the end of a session. `process` is released
    /// when the process is gone, even if the session was closed long before.
    async fn follow(self: Arc<Self>, terminal: Arc<Terminal>, process: CounterGuard) {
        #[cfg(unix)]
        tokio::spawn(keep_track(terminal.clone()));
        let mut ticks = terminal.pty.subscribe();
        let tick = loop {
            let tick = *ticks.borrow_and_update();
            terminal.wake();
            if tick.ending && tick.status == SessionStatus::Running {
                let mut state = lock(&self.state);
                if let Ok(entry) = state.entry(terminal.id)
                    && !std::mem::replace(&mut entry.info.stopping, true)
                {
                    let info = entry.info.clone();
                    state.update_session(&info);
                    self.mind_environments(&mut state);
                }
            }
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
                let service = entry.info.service_id.clone();
                if service.is_some() {
                    entry.info.stopping = false;
                    entry.info.stopped =
                        entry.asked_to_stop || code.is_none_or(|code| CLEAN_EXITS.contains(&code));
                }
                let closes = entry.closes;
                let failed = failure_of(entry.info.kind, code);
                let (_, attention) = entry.show_agent(failed, false);
                let info = entry.info.clone();
                state.update_session(&info);
                state.call_attention(terminal.id, attention);
                if closes {
                    let _ = state.close_session(terminal.id);
                }
                if let Some(service) = service {
                    self.launch_service(&mut state, &service);
                }
                self.mind_environments(&mut state);
            }
        }
        terminal.pty.gone().await;
        lock(&self.state).closing.remove(&terminal.id);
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
        let stopped = event.name == "Stop";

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
        state.mind_requests();
        if stopped {
            self.look_asked.notify_one();
        }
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
        entry.info.conversation = None;
        entry.info.kind = SessionKind::Shell;
        if entry.info.title == initial_title(kind) {
            entry.info.title = initial_title(SessionKind::Shell).into();
        }
        let (_, attention) = entry.show_agent(failure_of(kind, Some(code)), false);
        let info = entry.info.clone();
        state.update_session(&info);
        state.call_attention(session, attention);
        state.mind_requests();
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
                state.mind_requests();
                return;
            }
        }
    }

    /// Only returns if it failed: the connection ends along with this engine.
    async fn replace_engine(&self, params: Value) -> Result<()> {
        let ReplaceEngine { binary } = parse(params)?;
        if !binary.is_absolute() {
            return Err(invalid("O caminho do programa precisa ser absoluto."));
        }
        if !CAN_REPLACE {
            return Err(update_failed(
                "O motor ainda não pode ser trocado neste sistema.",
            ));
        }
        // Finds nearly all that can be wrong while everything still works.
        #[cfg(unix)]
        {
            let binary = binary.clone();
            blocking(move || try_empty_state(&binary))
                .await?
                .map_err(|failure| refused(&failure))?;
        }
        let (failed, failure) = oneshot::channel();
        let replacement = Replacement { binary, failed };
        // Without the other end the engine is ending.
        let _ = self.replacements.send(replacement).await;
        Err(failure
            .await
            .unwrap_or_else(|_| update_failed("O motor está encerrando.")))
    }

    /// Clients that said `hello`.
    pub fn greeted(&self) -> usize {
        lock(&self.state).clients.len()
    }

    /// Runs `binary` in the place of this program, with the sessions as they
    /// are. Returns only if that failed, and then nothing has changed.
    #[cfg(unix)]
    pub async fn hand_over(&self, binary: &Path, lock_file: RawFd, listener: RawFd) -> RpcError {
        // What is being saved or started has to finish, and nothing new begins.
        let settled = tokio::time::timeout(SETTLE_LIMIT, async {
            (
                self.saving.lock().await,
                self.spawning.write().await,
                self.docker.hold().await,
            )
        });
        let Ok(_settled) = settled.await else {
            return update_failed("O motor está ocupado. Tente de novo.");
        };
        let state = lock(&self.state);
        if !descriptors::are_enough_for(state.sessions.len() + state.closing.len()) {
            log::write("replacement refused: too many sessions for the limit of open files");
            return update_failed(
                "Há terminais demais abertos para o limite de arquivos do sistema. \
                 Feche alguns e tente de novo. O motor atual continua funcionando.",
            );
        }
        let _frozen = session::freeze();
        self.replace_program(&state, binary, lock_file, listener)
            .unwrap_or_else(|failure| refused(&failure))
    }

    #[cfg(unix)]
    fn replace_program(
        &self,
        state: &State,
        binary: &Path,
        lock_file: RawFd,
        listener: RawFd,
    ) -> anyhow::Result<RpcError> {
        let mut writer = Writer::new()?;
        let registry = self.save_sessions(state, &mut writer)?;
        let file = writer.finish(&handoff::State {
            left: handoff::Left {
                version: env!("CARGO_PKG_VERSION").into(),
                lock: lock_file,
                listener,
            },
            hook: self.hook.clone(),
            binary: binary.into(),
            registry,
            open_files: descriptors::original(),
        })?;
        handoff::try_program(binary, &file)?;

        let terminals = state.sessions.values().map(|entry| &entry.terminal);
        let terminals = terminals.chain(state.closing.values());
        let mut descriptors = vec![lock_file, listener];
        descriptors.extend(terminals.filter_map(|terminal| terminal.pty.descriptor()));
        let failure = handoff::replace(binary, &file, self.program.file(), descriptors);
        log::write(format_args!("not replaced: {failure}"));
        Ok(update_failed(
            "Não foi possível trocar o motor. O atual continua funcionando.",
        ))
    }

    #[cfg(unix)]
    fn save_sessions(
        &self,
        state: &State,
        writer: &mut Writer,
    ) -> std::io::Result<Saved<session::Saved>> {
        let sessions = state.sessions.values().map(|entry| {
            let owner = entry.owner.as_ref();
            Ok(SavedSession {
                info: entry.info.clone(),
                key: entry.key.clone(),
                owner: owner.map(|owner| (owner.process.pid, owner.activity.clone())),
                watched: entry.terminal.is_watched(),
                asked_to_stop: entry.asked_to_stop,
                closes: entry.closes,
                ready: entry.look == Look::Ready,
                applied: entry.applied.clone(),
                pty: entry.terminal.pty.save(writer)?,
            })
        });
        let sessions = sessions.collect::<std::io::Result<_>>()?;
        let closing = state.closing.iter();
        let closing = closing.map(|(id, terminal)| Ok((*id, terminal.pty.save(writer)?)));
        // Those that have a task are still waiting for `spawning`.
        let starts = state.starts.iter().filter(|(_, start)| !start.cancelled);
        let starts = starts.map(|(service, start)| SavedStart {
            service: service.clone(),
            cols: start.cols,
            rows: start.rows,
        });
        Ok(Saved {
            next_session: state.next_session,
            sessions,
            closing: closing.collect::<std::io::Result<_>>()?,
            starts: starts.collect(),
            limits: state.limits.clone(),
            containers: state.save_containers(self.docker.acting()),
            runs: state.environments.runs.clone(),
            one_shots: state.environments.one_shots.clone(),
            requests: state.requests.tickets.clone(),
            vetted: state.saved_vetted(),
            detection: state.save_detection(),
            contents: Some(Contents {
                projects: state.projects.clone(),
                services: state.services.clone(),
                settings: state.settings,
                environments: Some(state.environments.all.clone()),
                places: state.environments.places.clone(),
            }),
        })
    }

    /// Goes on with the sessions of the engine that this one replaced.
    #[cfg(unix)]
    pub fn resume(self: &Arc<Self>, saved: Saved<session::Adopted>) {
        let patience = Instant::now() + START_LIMIT;
        let mut state = lock(&self.state);
        state.next_session = saved.next_session;
        state.limits = saved.limits;
        for (id, pty) in saved.closing {
            let terminal = Arc::new(Terminal::new(id, pty.start(patience)));
            state.closing.insert(id, terminal.clone());
            tokio::spawn(self.clone().follow(terminal, self.processes.enter()));
        }
        for saved in saved.sessions {
            let id = saved.info.id;
            let terminal = Arc::new(Terminal::new(id, saved.pty.start(patience)));
            if saved.info.kind == SessionKind::Logs {
                self.expect_viewer(id);
            } else if saved.watched {
                // The clients that showed it are gone, as in `disconnect`.
                terminal.pty.blur();
            }
            let had_owner = saved.owner.is_some();
            let owner = saved.owner.and_then(|(pid, activity)| {
                let process = self.running.identify(pid)?;
                let ours = terminal.pty.has_process(pid);
                ours.then_some(Owner { process, activity })
            });
            if let Some(owner) = &owner {
                tokio::spawn(self.clone().watch_owner(id, owner.process));
            }
            let lost_owner = had_owner && owner.is_none();
            let entry = Entry {
                info: saved.info,
                terminal: terminal.clone(),
                key: saved.key,
                owner,
                asked_to_stop: saved.asked_to_stop,
                closes: saved.closes,
                look: if saved.ready {
                    Look::Ready
                } else {
                    Look::Unknown
                },
                applied: saved.applied,
                viewers: BTreeSet::new(),
            };
            state.sessions.insert(id, entry);
            if lost_owner {
                state.refresh_agent(id, false);
            }
            // Ends at once if there is nothing left to wait for.
            tokio::spawn(self.clone().follow(terminal, self.processes.enter()));
        }
        self.resume_containers(&mut state, saved.containers);
        state.requests.vetted = saved.vetted;
        for SavedStart {
            service,
            cols,
            rows,
        } in saved.starts
        {
            let start = Start {
                cols,
                rows,
                waiting: Vec::new(),
                launched: false,
                cancelled: false,
                again: false,
            };
            let current = state.session_of(&service);
            let runs = current.is_some_and(|entry| entry.info.status == SessionStatus::Running);
            state.starts.insert(service.clone(), start);
            if !runs {
                self.launch_service(&mut state, &service);
            }
        }
        self.resume_environments(&mut state, saved.runs, saved.one_shots);
        self.resume_detection(&mut state, saved.detection);
        self.resume_requests(&mut state, saved.requests);
    }

    fn see_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let SessionId { id } = parse(params)?;
        let mut state = lock(&self.state);
        let entry = state.entry(id)?;
        if std::mem::take(&mut entry.info.unread) {
            let info = entry.info.clone();
            state.update_session(&info);
        }
        reply.ok(json!({}));
        Ok(())
    }

    async fn set_settings(self: &Arc<Self>, reply: &Reply<'_>, params: Value) -> Result<()> {
        let SetSettings {
            codex_own_process,
            auto_services,
        } = parse(params)?;
        let _saving = self.saving.lock().await;
        let settings = Settings {
            codex_own_process,
            auto_services: auto_services.unwrap_or(lock(&self.state).settings.auto_services),
        };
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
            #[cfg(unix)]
            {
                self.follow_containers(&mut state);
                state.refresh_containers();
                self.follow_detected(&mut state);
                state.mind_requests();
            }
        }
        reply.ok(settings);
        Ok(())
    }

    fn rename_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let RenameSession { id, title } = parse(params)?;
        let title = session_title(&title)?;
        let mut state = lock(&self.state);
        let entry = state.entry(id)?;
        if entry.info.kind == SessionKind::Service {
            return Err(invalid("O título é o nome do serviço."));
        }
        if entry.info.kind == SessionKind::Logs {
            return Err(invalid("O título é o nome do contêiner."));
        }
        entry.info.title = title;
        let info = entry.info.clone();
        state.update_session(&info);
        reply.ok(info);
        Ok(())
    }

    /// The color of the session of a service is the one of the service, so that
    /// the next one has it too.
    async fn color_session(self: &Arc<Self>, reply: &Reply<'_>, params: Value) -> Result<()> {
        let ColorSession { id, color } = parse(params)?;
        let _saving = self.saving.lock().await;
        let services = {
            let mut state = lock(&self.state);
            let info = &state.entry(id)?.info;
            if info.kind == SessionKind::Logs {
                return Err(invalid("Os logs de um contêiner não têm cor."));
            }
            info.service_id.clone().map(|service| {
                let mut services = state.services.clone();
                for each in services.iter_mut().filter(|each| each.id == service) {
                    each.color = color;
                }
                services
            })
        };
        if let Some(services) = &services {
            self.save_services(services.clone()).await?;
        }

        let mut state = lock(&self.state);
        if let Some(services) = services {
            state.services = services;
            state.broadcast_services();
        }
        // It may have been closed while the services were saved.
        let entry = state.entry(id)?;
        entry.info.color = color;
        let info = entry.info.clone();
        state.update_session(&info);
        reply.ok(info);
        Ok(())
    }

    fn close_session(self: &Arc<Self>, reply: &Reply, params: Value) -> Result<()> {
        let SessionId { id } = parse(params)?;
        let mut state = lock(&self.state);
        let entry = state.entry(id)?;
        let service = entry.info.service_id.clone();
        if let Some(service) = service.filter(|_| entry.info.status == SessionStatus::Running) {
            // All in its time: it still has to end like any other stop.
            entry.closes = true;
            state.stop_service(&service);
        } else {
            state.close_session(id)?;
        }
        self.mind_environments(&mut state);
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
            state.update_session(&info);
        }
        reply.ok(json!({}));
        Ok(())
    }

    fn attach_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let SessionId { id } = parse(params)?;
        let mut state = lock(&self.state);
        let entry = state.entry(id)?;
        reply.client.attach(&reply.id, &entry.terminal);
        if entry.info.kind == SessionKind::Logs && entry.viewers.insert(reply.client.id) {
            // Another engine may have opened it, so it cannot know how it is.
            let viewer = std::iter::once(reply.client);
            send(viewer, "session.updated", &entry.info);
        }
        Ok(())
    }

    fn detach_session(&self, reply: &Reply, params: Value) -> Result<()> {
        let SessionId { id } = parse(params)?;
        let mut state = lock(&self.state);
        state.entry(id)?;
        if let Some(terminal) = reply.client.detach(id) {
            state.leave_terminal(&terminal);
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
    #[error("the session is only to be read")]
    ReadOnly,
    #[error(transparent)]
    Write(#[from] WriteError),
}

/// Remembers what a service starts, while it runs. Returns at once for others.
#[cfg(unix)]
async fn keep_track(terminal: Arc<Terminal>) {
    let start = Instant::now();
    loop {
        let looked = terminal.clone();
        let look = move || looked.pty.track(&mut Table::read());
        if !blocking(look).await.unwrap_or(true) {
            return;
        }
        let first = start.elapsed() < FIRST_TRACK_TIME;
        tokio::time::sleep(if first {
            FIRST_TRACK_INTERVAL
        } else {
            TRACK_INTERVAL
        })
        .await;
    }
}

#[cfg(unix)]
fn try_empty_state(binary: &Path) -> anyhow::Result<()> {
    let state = Writer::new()?.finish(&handoff::State {
        left: handoff::Left {
            version: env!("CARGO_PKG_VERSION").into(),
            lock: -1,
            listener: -1,
        },
        hook: None,
        binary: binary.into(),
        registry: Saved::default(),
        open_files: None,
    })?;
    handoff::try_program(binary, &state)
}

#[cfg(unix)]
fn refused(failure: &anyhow::Error) -> RpcError {
    log::write(format_args!("replacement refused: {failure:#}"));
    update_failed("A versão nova não passou no teste. O motor atual continua funcionando.")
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

/// The name of something as it is kept. `what` is that name, for the person.
fn label(name: &str, what: &str, max: usize) -> Result<String> {
    let name = name.trim();
    if !(1..=max).contains(&name.chars().count()) {
        return Err(invalid(format!(
            "{what} precisa ter de 1 a {max} caracteres."
        )));
    }
    if name.contains(breaks_line) {
        return Err(invalid(format!("{what} precisa ficar em uma só linha.")));
    }
    if name.contains(is_invisible) {
        return Err(invalid(format!("{what} tem caracteres invisíveis.")));
    }
    Ok(name.into())
}

fn area_name(name: &str) -> Result<String> {
    label(name, "O nome da área", MAX_AREA)
}

fn service_name(name: &str) -> Result<String> {
    label(name, "O nome do serviço", MAX_SERVICE_NAME)
}

/// The folder of a service as it is kept: from the one of the project, without
/// anything that could lead out of it but for links.
fn service_folder(folder: &str) -> Result<String> {
    let folder = folder.trim();
    if folder.chars().count() > MAX_FOLDER || folder.contains(breaks_line) {
        return Err(invalid("A pasta do serviço é inválida."));
    }
    let mut names = Vec::new();
    for part in Path::new(folder).components() {
        match part {
            Component::CurDir => {}
            Component::Normal(name) => names.extend(name.to_str()),
            _ => return Err(outside()),
        }
    }
    Ok(names.join("/"))
}

fn outside() -> RpcError {
    invalid("A pasta do serviço precisa ficar dentro do projeto.")
}

fn service_port(port: Option<u16>) -> Result<Option<u16>> {
    if port == Some(0) {
        return Err(invalid("A porta precisa ser de 1 a 65535."));
    }
    Ok(port)
}

/// Where a service runs, now.
fn find_folder(project: &Path, folder: &str) -> Result<PathBuf> {
    if folder.is_empty() {
        return Ok(project.into());
    }
    let root = resolve_dir(project).ok_or_else(no_folder)?;
    let found = resolve_dir(&project.join(folder)).ok_or_else(|| {
        error(
            "cwd_missing",
            format!("A pasta {folder} não existe no projeto."),
        )
    })?;
    if !Path::new(&found).starts_with(root) {
        return Err(outside());
    }
    Ok(found.into())
}

/// The command of a service as it is kept.
fn service_text(command: &str) -> Result<String> {
    let command = command.trim();
    if !(1..=MAX_COMMAND).contains(&command.chars().count()) {
        return Err(invalid(format!(
            "O comando precisa ter de 1 a {MAX_COMMAND} caracteres."
        )));
    }
    if command.contains(|c| c != '\t' && breaks_line(c)) {
        return Err(invalid("O comando precisa ficar em uma só linha."));
    }
    Ok(command.into())
}

fn breaks_line(c: char) -> bool {
    c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')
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

fn new_id<'a>(existing: impl Iterator<Item = &'a str> + Clone) -> String {
    let mut id = now_ms();
    while existing.clone().any(|other| other == format!("{id:x}")) {
        id += 1;
    }
    format!("{id:x}")
}

fn new_project(existing: &[Project], path: String, area: Option<String>) -> Project {
    let color = existing
        .last()
        .and_then(|last| COLORS.iter().position(|color| *color == last.color))
        .map_or(0, |at| (at + 1) % COLORS.len());
    let name = Path::new(&path).file_name().and_then(|name| name.to_str());
    Project {
        id: new_id(existing.iter().map(|project| &*project.id)),
        name: name.unwrap_or(&path).into(),
        color: COLORS[color].into(),
        path,
        // Not a second area that differs only in case.
        area: area.map(|area| find_area(existing, &area).map_or(area.clone(), Into::into)),
    }
}

fn session_title(title: &str) -> Result<String> {
    let title = title.trim();
    if !(1..=MAX_TITLE).contains(&title.chars().count()) {
        return Err(invalid(format!(
            "O título precisa ter de 1 a {MAX_TITLE} caracteres."
        )));
    }
    Ok(title.into())
}

fn initial_title(kind: SessionKind) -> &'static str {
    match kind {
        SessionKind::Shell => "Terminal",
        SessionKind::Claude => "Claude Code",
        SessionKind::Codex => "Codex",
        SessionKind::Service => "Serviço",
        SessionKind::Logs => "Logs",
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
        SessionKind::Shell | SessionKind::Service | SessionKind::Logs => None,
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
