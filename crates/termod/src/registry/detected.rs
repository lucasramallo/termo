//! Servers that the agents left running by themselves, see [`crate::detect`].

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use rustix::process::{Pid, Signal};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::containers::project_of;
use super::environments::SIZE;
use super::requests::agent_in;
use super::{
    Registry, Reply, Result, RpcError, State, blocking, error, invalid, new_id, parse,
    service_name, service_port, service_text,
};
use crate::detect::{Origin, Scanner, Server, Tasks, family};
use crate::members::{Member, signal};
use crate::protocol::{AgentName, Detected, Service, SessionKind};
use crate::{lock, monitor, now_ms};

/// Between two looks at the system.
const INTERVAL: Duration = Duration::from_secs(2);

/// Until the second look, which has to agree before an agent is done.
const CONFIRM: Duration = Duration::from_millis(300);

/// For a server to end by itself.
const GRACE: Duration = Duration::from_secs(10);

/// For it to be gone after it was killed.
const KILL_LIMIT: Duration = Duration::from_secs(5);

/// For its port to be free after it ended.
const PORT_LIMIT: Duration = Duration::from_secs(5);

const TICK: Duration = Duration::from_millis(50);

#[derive(Default)]
pub(super) struct Detection {
    pub all: Vec<Known>,
    /// What the clients were told.
    pub listed: Vec<Detected>,
    /// Closed sessions that left something running.
    closed: BTreeMap<u32, Closed>,
    /// By the id of what they end.
    stops: BTreeMap<String, Stop>,
    /// There is a task that looks.
    looking: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Known {
    info: Detected,
    session: u32,
    /// The pid and when each one started.
    members: Vec<(i32, u64)>,
    top: (i32, u64),
}

impl Known {
    pub fn members(&self) -> Vec<Member> {
        let members = self.members.iter();
        let members = members.filter_map(|(pid, started)| Some((Pid::from_raw(*pid)?, *started)));
        members.collect()
    }

    pub fn id(&self) -> &str {
        &self.info.id
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Closed {
    key: String,
    leader: i32,
    agent: Option<AgentName>,
    project: String,
}

/// The end of a server, which goes on in the next engine.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Stop {
    /// Those to end, and when each one started.
    left: BTreeMap<i32, u64>,
    /// Those that were asked to.
    asked: BTreeSet<i32>,
    /// When, in milliseconds.
    since: u64,
    /// What to have in its place.
    service: Option<NewService>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct NewService {
    project: String,
    name: String,
    command: String,
    folder: String,
    port: Option<u16>,
    /// To be free before it starts.
    ports: BTreeSet<u16>,
}

/// For the next engine.
#[derive(Default, Serialize, Deserialize)]
pub(super) struct SavedDetection {
    all: Vec<Known>,
    closed: BTreeMap<u32, Closed>,
    stops: BTreeMap<String, Stop>,
}

#[derive(Deserialize)]
struct DetectedId {
    id: String,
}

#[derive(Deserialize)]
struct Adopt {
    id: String,
    name: String,
    command: String,
    folder: String,
    port: Option<u16>,
}

fn not_detected() -> RpcError {
    error("not_found", "O programa não está mais rodando.")
}

/// Another process with the same pid gets another one.
fn id_of((pid, started): (i32, u64)) -> String {
    format!("{pid:x}-{started:x}")
}

fn numbers((pid, started): Member) -> (i32, u64) {
    (pid.as_raw_nonzero().get(), started)
}

impl State {
    fn is_detecting(&self) -> bool {
        self.settings.auto_services && !self.clients.is_empty() && !self.shutting_down
    }

    /// Remembers a session that is being closed, as it may have left something.
    pub(super) fn leave_session(&mut self, entry: &super::Entry) {
        if matches!(entry.info.kind, SessionKind::Service | SessionKind::Logs)
            || !self.settings.auto_services
        {
            return;
        }
        let closed = Closed {
            key: entry.key.clone(),
            leader: entry.terminal.pty.leader().as_raw_nonzero().get(),
            agent: agent_in(entry),
            project: entry.info.project_id.clone(),
        };
        self.detection.closed.insert(entry.info.id, closed);
    }

    fn origins(&self) -> Vec<Origin> {
        let entries = self
            .sessions
            .values()
            .filter(|entry| !matches!(entry.info.kind, SessionKind::Service | SessionKind::Logs));
        let open = entries.map(|entry| Origin {
            session: entry.info.id,
            key: entry.key.clone(),
            leader: entry.terminal.pty.leader().as_raw_nonzero().get(),
            agent: entry
                .owner
                .as_ref()
                .and_then(|owner| i32::try_from(owner.process.pid).ok()),
        });
        let closed = self
            .detection
            .closed
            .iter()
            .map(|(session, closed)| Origin {
                session: *session,
                key: closed.key.clone(),
                leader: closed.leader,
                agent: None,
            });
        open.chain(closed).collect()
    }

    fn know_servers(&mut self, servers: Vec<Server>) {
        let known = servers.into_iter().filter_map(|server| {
            let session = self.sessions.get(&server.session);
            let closed = self.detection.closed.get(&server.session);
            let (agent, project) = match (session, closed) {
                (Some(entry), _) => (agent_in(entry), &entry.info.project_id),
                (None, Some(closed)) => (closed.agent, &closed.project),
                (None, None) => return None,
            };
            let project = project_of(&self.projects, &server.folder).unwrap_or(project.clone());
            let top = numbers(server.top);
            let id = id_of(top);
            // It may be only the shell in its place by now.
            let before = self.detection.all.iter().find(|known| known.info.id == id);
            Some(Known {
                info: Detected {
                    session_id: session.map(|entry| entry.info.id),
                    agent: before.map_or(agent, |known| known.info.agent),
                    project_id: project,
                    name: server.name,
                    command: server.command,
                    title: server.title,
                    folder: server.folder,
                    ports: server.ports,
                    stopping: false,
                    id,
                },
                session: server.session,
                members: server.members.into_iter().map(numbers).collect(),
                top,
            })
        });
        self.detection.all = known.collect();
    }

    /// Tells about any change in what is detected.
    pub(super) fn show_detected(&mut self) {
        let projects = &self.projects;
        let shown = self.detection.all.iter();
        let shown = shown.filter(|known| {
            let mut projects = projects.iter();
            projects.any(|project| project.id == known.info.project_id)
        });
        let shown = shown.map(|known| Detected {
            session_id: Some(known.session).filter(|id| self.sessions.contains_key(id)),
            stopping: self.detection.stops.contains_key(&known.info.id),
            ..known.info.clone()
        });
        let shown: Vec<Detected> = shown.collect();
        if shown != self.detection.listed {
            self.detection.listed = shown;
            let data = json!({"detected": self.detection.listed});
            self.broadcast("detected.updated", data);
        }
    }

    /// An agent that only left servers is done.
    fn know_tasks(&mut self, tasks: &BTreeMap<u32, Tasks>) {
        let mut changed = Vec::new();
        for (id, entry) in &mut self.sessions {
            let Some(owner) = &mut entry.owner else {
                continue;
            };
            let left = owner.activity.left() as usize;
            let tasks = tasks.get(id);
            // If there are less than it told, some are not known here.
            let only = tasks.is_some_and(|tasks| tasks.only_servers && tasks.count >= left);
            let before = owner.activity.current();
            owner.activity.set_only_servers(only);
            if owner.activity.current() != before {
                changed.push(*id);
            }
        }
        for id in changed {
            self.refresh_agent(id, false);
        }
    }

    pub(super) fn save_detection(&self) -> SavedDetection {
        SavedDetection {
            all: self.detection.all.clone(),
            closed: self.detection.closed.clone(),
            stops: self.detection.stops.clone(),
        }
    }

    /// Those to measure.
    pub(super) fn detected_members(&self) -> Vec<(String, Vec<Member>)> {
        let all = self.detection.all.iter();
        all.map(|known| (known.id().into(), known.members()))
            .collect()
    }
}

impl Registry {
    /// Looks for as long as somebody may see it. To be called when that changes.
    pub(super) fn follow_detected(self: &Arc<Self>, state: &mut State) {
        if !state.settings.auto_services {
            state.detection.all.clear();
            state.detection.closed.clear();
            state.know_tasks(&BTreeMap::new());
            state.show_detected();
        }
        if state.is_detecting() && !std::mem::replace(&mut state.detection.looking, true) {
            tokio::spawn(self.clone().detect());
        }
    }

    async fn detect(self: Arc<Self>) {
        let mut scanner = Scanner::default();
        // What the last look told, to be confirmed.
        let mut before: BTreeMap<u32, Tasks> = BTreeMap::new();
        loop {
            let (origins, services) = {
                let mut state = lock(&self.state);
                if !state.is_detecting() {
                    state.detection.looking = false;
                    return;
                }
                let services = state.sessions.values();
                let services = services.filter(|entry| entry.is_live_service());
                let services = services
                    .map(|entry| entry.terminal.pty.leader().as_raw_nonzero().get())
                    .collect::<Vec<_>>();
                (state.origins(), services)
            };
            let looked: BTreeSet<u32> = origins.iter().map(|origin| origin.session).collect();
            let look = blocking(move || {
                let found = scanner.look(&origins, &services);
                (scanner, found)
            });
            let found = match look.await {
                Ok((used, found)) => {
                    scanner = used;
                    found
                }
                // It panicked, which is in the log.
                Err(_) => {
                    scanner = Scanner::default();
                    crate::detect::Found::default()
                }
            };
            let sure = {
                let mut state = lock(&self.state);
                if !state.is_detecting() {
                    continue;
                }
                let detection = &mut state.detection;
                detection
                    .closed
                    .retain(|id, _| !looked.contains(id) || found.alive.contains(id));
                state.know_servers(found.servers);
                state.show_detected();
                let agreed = found.tasks.iter().filter(|(id, tasks)| {
                    let only = |tasks: &Tasks| tasks.only_servers;
                    !only(tasks) || before.get(id).is_some_and(|before| before == *tasks)
                });
                let agreed: BTreeMap<u32, Tasks> =
                    agreed.map(|(id, tasks)| (*id, *tasks)).collect();
                state.know_tasks(&agreed);
                agreed.len() == found.tasks.len()
            };
            before = found.tasks;
            let wait = if sure { INTERVAL } else { CONFIRM };
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = self.look_asked.notified() => {}
            }
        }
    }

    pub(super) fn stop_detected(self: &Arc<Self>, reply: &Reply, params: Value) -> Result<()> {
        let DetectedId { id } = parse(params)?;
        self.begin_stop(reply, id, None)
    }

    /// The original has to end first, and nothing is registered if it does not.
    pub(super) fn adopt_detected(self: &Arc<Self>, reply: &Reply, params: Value) -> Result<()> {
        let Adopt {
            id,
            name,
            command,
            folder,
            port,
        } = parse(params)?;
        let (name, command) = (service_name(&name)?, service_text(&command)?);
        let port = service_port(port)?;
        let new = {
            let state = lock(&self.state);
            let known = state.detection.all.iter().find(|known| known.info.id == id);
            let known = known.ok_or_else(not_detected)?;
            let project = project_of(&state.projects, &folder);
            let mut projects = state.projects.iter();
            let project = projects.find(|each| Some(&each.id) == project.as_ref());
            let project =
                project.ok_or_else(|| invalid("A pasta precisa ficar em um projeto do Termo."))?;
            let inside = std::path::Path::new(&folder).strip_prefix(&project.path);
            let inside = inside.ok().and_then(std::path::Path::to_str);
            let mut ports = known.info.ports.clone();
            ports.extend(port);
            NewService {
                project: project.id.clone(),
                name,
                command,
                folder: super::service_folder(inside.unwrap_or_default())?,
                port,
                ports,
            }
        };
        self.begin_stop(reply, id, Some(new))
    }

    fn begin_stop(
        self: &Arc<Self>,
        reply: &Reply,
        id: String,
        service: Option<NewService>,
    ) -> Result<()> {
        let mut state = lock(&self.state);
        let known = state.detection.all.iter().find(|known| known.info.id == id);
        let known = known.ok_or_else(not_detected)?;
        let stop = Stop {
            left: known.members.iter().copied().chain([known.top]).collect(),
            asked: BTreeSet::new(),
            since: now_ms(),
            service,
        };
        if state.detection.stops.contains_key(&id) {
            return Err(error("busy", "O programa já está sendo parado."));
        }
        state.detection.stops.insert(id.clone(), stop);
        state.show_detected();
        let (client, request) = reply.keep();
        let registry = self.clone();
        // Not idle meanwhile, even without a window.
        let process = self.processes.enter();
        tokio::spawn(async move {
            let _process = process;
            let result = registry.finish_stop(&id).await;
            let client = &client;
            let id = request;
            Reply { client, id }.finish(result);
        });
        Ok(())
    }

    /// Ends a server, and then puts a service in its place if that was asked. What
    /// is to be done is kept until all of it is, for another engine to go on.
    async fn finish_stop(self: &Arc<Self>, id: &str) -> Result<Value> {
        let ended = self.end_server(id).await;
        let service = {
            let mut state = lock(&self.state);
            if ended.is_ok() {
                state.detection.all.retain(|known| known.info.id != id);
            }
            let stop = state.detection.stops.get(id);
            let service = stop.and_then(|stop| stop.service.clone());
            if ended.is_err() || service.is_none() {
                state.detection.stops.remove(id);
            }
            state.show_detected();
            service
        };
        self.look_asked.notify_one();
        ended?;
        let Some(service) = service else {
            return Ok(json!({}));
        };
        let replaced = self.replace_with(id, service).await;
        lock(&self.state).detection.stops.remove(id);
        Ok(json!(replaced?))
    }

    async fn end_server(&self, id: &str) -> Result<()> {
        loop {
            let stop = lock(&self.state).detection.stops.get(id).cloned();
            let Some(stop) = stop else {
                return Ok(());
            };
            let elapsed = Duration::from_millis(now_ms().saturating_sub(stop.since));
            let kills = elapsed > GRACE;
            let stop = blocking(move || {
                let mut stop = stop;
                stop.left = family(&stop.left);
                for (pid, started) in &stop.left {
                    let Some(member) = Pid::from_raw(*pid) else {
                        continue;
                    };
                    if kills {
                        let _ = signal((member, *started), Signal::KILL);
                    } else if stop.asked.insert(*pid) {
                        let _ = signal((member, *started), Signal::TERM);
                    }
                }
                stop
            });
            let stop = stop.await?;
            if stop.left.is_empty() {
                return Ok(());
            }
            if elapsed > GRACE + KILL_LIMIT {
                return Err(error("stop_failed", "O programa não encerrou."));
            }
            if let Some(kept) = lock(&self.state).detection.stops.get_mut(id) {
                *kept = stop;
            }
            tokio::time::sleep(TICK).await;
        }
    }

    async fn replace_with(self: &Arc<Self>, id: &str, new: NewService) -> Result<Service> {
        let start = Instant::now();
        loop {
            let ports = new.ports.clone();
            let taken = blocking(move || {
                let mut ports = ports.into_iter();
                ports.find(|port| monitor::holder(*port).is_some())
            });
            let Some(port) = taken.await? else {
                break;
            };
            if start.elapsed() > PORT_LIMIT {
                return Err(error(
                    "port_in_use",
                    format!("O programa foi parado, mas a porta {port} continua em uso."),
                ));
            }
            tokio::time::sleep(TICK).await;
        }

        let _saving = self.saving.lock().await;
        let (service, services) = {
            let state = lock(&self.state);
            if !state.projects.iter().any(|each| each.id == new.project) {
                return Err(super::no_project());
            }
            let ids = state.services.iter().map(|service| &*service.id);
            let service = Service {
                id: new_id(ids),
                project_id: new.project,
                name: new.name,
                command: new.command,
                folder: new.folder,
                port: new.port,
                color: None,
            };
            let mut services = state.services.clone();
            services.push(service.clone());
            (service, services)
        };
        self.save_services(services.clone()).await?;

        let mut state = lock(&self.state);
        state.services = services;
        state.detection.stops.remove(id);
        state.broadcast_services();
        let started = self.request_start(&mut state, &service.id, SIZE, false, None);
        self.mind_environments(&mut state);
        state.mind_requests();
        started.map_err(|failure| {
            error(
                "registered_not_started",
                format!(
                    "O serviço foi registrado, mas não iniciou: {}",
                    failure.message
                ),
            )
        })?;
        Ok(service)
    }

    /// Goes on with what another engine was doing.
    pub(super) fn resume_detection(self: &Arc<Self>, state: &mut State, saved: SavedDetection) {
        let ids: Vec<String> = saved.stops.keys().cloned().collect();
        state.detection.all = saved.all;
        for known in &mut state.detection.all {
            // Of an engine that took a title for a command.
            if known.info.title.is_empty() {
                known.info.command = None;
                known.info.title.clone_from(&known.info.name);
            }
        }
        state.detection.closed = saved.closed;
        state.detection.stops = saved.stops;
        state.show_detected();
        for id in ids {
            let registry = self.clone();
            let process = self.processes.enter();
            tokio::spawn(async move {
                let _process = process;
                if let Err(failure) = registry.finish_stop(&id).await {
                    crate::log::write(format_args!("detected {id}: {}", failure.message));
                }
            });
        }
    }
}
