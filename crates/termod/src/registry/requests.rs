//! What agents ask through `termod service`.
//!
//! Nothing that an agent sends runs as a service before the person accepted that
//! very command, folder and port. What was asked is kept here, and accepting only
//! names it: [`State::build`] works out both what the person is shown and what is
//! registered, from the same text.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::containers::{Found, Verb, project_of};
use super::environments::{Look, Real, SIZE, find_places, in_english, stays};
use super::{
    Entry, Registry, Reply, Result, RpcError, State, agent_of, blocking, ending, error, invalid,
    new_id, new_project, parse, random_key,
};
use crate::ask::{self, Wanted, WantedItem, What};
use crate::docker::env_ms;
use crate::protocol::{
    AgentName, Change, Container, ContainerState, Environment, EnvironmentItem, ItemKind,
    ItemState, ItemTarget, PreviousItem, Project, RequestedItem, Service, ServiceRequest,
    SessionKind, SessionStatus,
};
use crate::text::{Text, say};
use crate::{environment, plain};

/// Finished requests of a session that can still be asked about.
const KEPT: usize = 10;

const LOG_LINES: usize = 200;

/// Bytes that `logs` gives at most.
const MAX_LOG: usize = 32 * 1024;

/// Of the output of a terminal, which has much more than text.
const LOG_OUTPUT: usize = 512 * 1024;

/// Between two looks at whether what somebody waits for happened.
const TICK: Duration = Duration::from_millis(50);

/// The longest that a single request of `termod service` is kept waiting. It asks
/// again.
const MAX_WAIT: Duration = Duration::from_secs(20);

/// For Docker to do something, before the agent is told that it is still at it.
const ACT_LIMIT: Duration = Duration::from_secs(20);

const ASKING: &str = "Autorizar serviços";

#[derive(Default)]
pub(super) struct Requests {
    /// From the oldest to the newest.
    pub tickets: Vec<Ticket>,
    /// What the clients were told.
    pub listed: Vec<ServiceRequest>,
    pub vetted: Vetted,
}

/// Something that an agent asked to run.
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Ticket {
    id: String,
    /// Made by whoever sent it, to find it if the answer was lost.
    token: String,
    session: u32,
    agent: Option<AgentName>,
    /// The process of the agent, if it is known.
    owner: Option<u32>,
    wanted: Wanted,
    phase: Phase,
}

#[derive(Clone, Serialize, Deserialize)]
enum Phase {
    /// Waits for the person.
    Asking,
    /// The person accepted, and it is being saved.
    Accepting,
    /// There was nothing to ask, or the person accepted.
    Starting {
        environment: Option<String>,
        /// The environment is starting. Before that, how it is says nothing.
        begun: bool,
        targets: Vec<(String, ItemTarget)>,
        /// Services that could not start.
        failed: BTreeMap<String, Text>,
    },
    /// With the answer to the agent.
    Ended(Value),
}

/// What a session asked to run, wherever that is.
#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Applied {
    services: BTreeSet<String>,
    environments: BTreeSet<String>,
}

/// Folders that the person saw when accepting, which have no links. If one gets a
/// link since, what is in it does not start. Forgotten once the person changes the
/// service or the environment.
#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Vetted {
    /// By service.
    pub services: BTreeMap<String, String>,
    /// And the files.
    containers: BTreeSet<(String, Vec<String>)>,
}

/// What Termo would have after a request.
struct Built {
    projects: Vec<Project>,
    added: Vec<Project>,
    services: Vec<Service>,
    environments: Vec<Environment>,
    /// The id and what happens to it.
    environment: Option<(String, Change)>,
    items: Vec<RequestedItem>,
    /// The rest of the environment.
    others: Vec<RequestedItem>,
    /// Services that have something else to run.
    replaced: BTreeSet<String>,
    /// As the agent finds them later.
    targets: Vec<(String, ItemTarget)>,
}

impl Built {
    fn has_news(&self) -> bool {
        let environment = self.environment.as_ref();
        !self.added.is_empty()
            || environment.is_some_and(|(_, change)| *change != Change::Same)
            || self.items.iter().any(|item| item.change != Change::Same)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Asked {
    session: u32,
    key: String,
    verb: String,
    name: Option<String>,
    id: Option<String>,
    request: Option<Value>,
    token: Option<String>,
    limit_ms: Option<u64>,
}

#[derive(Deserialize)]
struct AnswerRequest {
    id: String,
    accept: bool,
    /// Needed to accept.
    revision: Option<String>,
}

/// For the agent.
fn refuse(message: impl Into<String>) -> RpcError {
    error("refused", message)
}

fn no_request() -> RpcError {
    error("not_found", "O pedido não existe mais.")
}

/// Something that a session may name.
enum Named {
    Service(String),
    Container(Box<Found>),
    Environment(String),
}

struct Choice {
    name: String,
    id: String,
    kind: &'static str,
    place: String,
    named: Named,
}

fn participates(state: &State, environment: &Environment, project: &str) -> bool {
    environment.items.iter().any(|item| match &item.target {
        ItemTarget::Service { service_id } => state
            .service(service_id)
            .is_ok_and(|service| service.project_id == project),
        ItemTarget::Container { folder, .. } => {
            project_of(&state.projects, &state.real_place(folder)).as_deref() == Some(project)
        }
    })
}

/// How the items with these keys are told to the person. A key says more than a
/// name that two of them have.
fn names_of(services: &[Service], items: &[EnvironmentItem], keys: &[String]) -> Vec<String> {
    let name = |item: &EnvironmentItem| match &item.target {
        ItemTarget::Service { service_id } => {
            let mut services = services.iter();
            let service = services.find(|service| service.id == *service_id);
            service.map_or(item.key.clone(), |service| service.name.clone())
        }
        ItemTarget::Container { service, .. } => service.clone(),
    };
    let keys = keys.iter().map(|key| {
        let found = items.iter().find(|item| item.key == *key).map(name);
        let is_only =
            |found: &String| items.iter().filter(|item| name(item) == *found).count() == 1;
        found.filter(is_only).unwrap_or_else(|| key.clone())
    });
    keys.collect()
}

fn full_folder(projects: &[Project], service: &Service) -> String {
    let project = projects.iter().find(|each| each.id == service.project_id);
    let root = project.map_or("", |project| &*project.path);
    if service.folder.is_empty() {
        return root.into();
    }
    let folder = Path::new(root).join(&service.folder);
    folder.to_string_lossy().into_owned()
}

pub(super) fn agent_in(entry: &Entry) -> Option<AgentName> {
    let owner = entry.owner.as_ref();
    let name = owner.map(|owner| owner.activity.name());
    name.or_else(|| agent_of(entry.info.kind))
}

impl State {
    /// Whether the person has something to answer in a session.
    pub(super) fn is_asking(&self, session: u32) -> bool {
        let mut listed = self.requests.listed.iter();
        listed.any(|request| request.session_id == session)
    }

    /// What to show of an agent that waits for the person here, and not in its
    /// terminal.
    pub(super) fn asking_detail(&self, session: u32) -> Option<String> {
        self.is_asking(session).then(|| ASKING.into())
    }

    pub(super) fn is_vetted(&self, folder: &str, files: &[String]) -> bool {
        let key = (folder.to_owned(), files.to_vec());
        self.requests.vetted.containers.contains(&key)
    }

    /// Without what is gone.
    pub(super) fn saved_vetted(&self) -> Vetted {
        let mut vetted = self.requests.vetted.clone();
        vetted.services.retain(|id, _| self.service(id).is_ok());
        vetted
    }

    /// The person decided about these since.
    pub(super) fn forget_vetted(&mut self, environment: &Environment) {
        for item in &environment.items {
            if let ItemTarget::Container { folder, files, .. } = &item.target {
                let key = (folder.clone(), files.clone());
                self.requests.vetted.containers.remove(&key);
            }
        }
    }

    /// Works out what the request leads to, as things are now.
    fn build(&self, wanted: &Wanted) -> std::result::Result<Built, Text> {
        let mut projects = self.projects.clone();
        let mut added = Vec::new();
        for item in &wanted.items {
            if project_of(&projects, &item.folder).is_none() {
                let project = new_project(&projects, item.root.clone(), None);
                projects.push(project.clone());
                added.push(project);
            }
        }
        let mut built = Built {
            projects,
            added,
            services: self.services.clone(),
            environments: self.environments.all.clone(),
            environment: None,
            items: Vec::new(),
            others: Vec::new(),
            replaced: BTreeSet::new(),
            targets: Vec::new(),
        };
        for item in &wanted.items {
            match &item.what {
                What::Service { command, port } => {
                    self.build_service(&mut built, item, command, *port)?;
                }
                What::Container { files } => {
                    built.items.push(RequestedItem {
                        kind: ItemKind::Container,
                        name: item.name.clone(),
                        folder: item.folder.clone(),
                        command: None,
                        port: None,
                        files: files.clone(),
                        needs: Vec::new(),
                        change: Change::New,
                        previous: None,
                        restarts: false,
                    });
                    let target = ItemTarget::Container {
                        folder: item.folder.clone(),
                        files: files.clone(),
                        service: item.name.clone(),
                    };
                    built.targets.push((item.name.clone(), target));
                }
            }
        }
        if let Some(name) = &wanted.environment {
            self.build_environment(&mut built, name, wanted)?;
        }
        Ok(built)
    }

    fn build_service(
        &self,
        built: &mut Built,
        item: &WantedItem,
        command: &str,
        port: Option<u16>,
    ) -> std::result::Result<(), Text> {
        let lost = || {
            say(
                "A pasta não está em um projeto.",
                "The folder is in no project.",
            )
        };
        let project = project_of(&built.projects, &item.folder).ok_or_else(lost)?;
        let mut all = built.projects.iter();
        let root = all.find(|each| each.id == project).ok_or_else(lost)?;
        let folder = Path::new(&item.folder).strip_prefix(&root.path);
        let folder = folder
            .ok()
            .and_then(Path::to_str)
            .ok_or_else(lost)?
            .to_owned();

        let ours = || {
            let services = built.services.iter().enumerate();
            services.filter(|(_, service)| service.project_id == project)
        };
        // Without a port it is the one that is known.
        let same = |service: &Service| {
            (&*service.command, &*service.folder) == (command, &*folder)
                && (port.is_none() || service.port == port)
        };
        let named: Vec<_> = ours().filter(|(_, each)| each.name == item.name).collect();
        let found = named.iter().find(|(_, each)| same(each)).copied();
        let found = match (found, &named[..]) {
            (Some(found), _) => Some(found),
            (None, [one]) => Some(*one),
            (None, []) => ours().find(|(_, service)| same(service)),
            (None, _) => {
                let name = &item.name;
                return Err(say(
                    format!("O projeto tem mais de um serviço chamado {name}."),
                    format!(
                        "The project has more than one service named {name}. Use another name."
                    ),
                ));
            }
        };
        let (service, change, previous) = match found {
            Some((_, old)) if same(old) => (old.clone(), Change::Same, None),
            Some((at, old)) => {
                let previous = PreviousItem {
                    command: Some(old.command.clone()),
                    folder: full_folder(&built.projects, old),
                    port: old.port,
                    files: Vec::new(),
                    needs: Vec::new(),
                };
                built.replaced.insert(old.id.clone());
                let service = Service {
                    command: command.into(),
                    folder,
                    port,
                    ..old.clone()
                };
                built.services[at] = service.clone();
                (service, Change::Changed, Some(previous))
            }
            None => {
                let ids = built.services.iter().map(|service| &*service.id);
                let service = Service {
                    id: new_id(ids),
                    project_id: project,
                    name: item.name.clone(),
                    command: command.into(),
                    folder,
                    port,
                    color: None,
                };
                built.services.push(service.clone());
                (service, Change::New, None)
            }
        };
        let target = ItemTarget::Service {
            service_id: service.id.clone(),
        };
        if built.targets.iter().any(|(_, other)| *other == target) {
            let name = &service.name;
            return Err(say(
                format!("O pedido tem o serviço {name} duas vezes."),
                format!("Two items of the request are the same service, {name}."),
            ));
        }
        built.items.push(RequestedItem {
            kind: ItemKind::Service,
            name: service.name.clone(),
            folder: item.folder.clone(),
            command: Some(service.command.clone()),
            port: service.port,
            files: Vec::new(),
            needs: Vec::new(),
            change,
            previous,
            restarts: change == Change::Changed && self.runs(&service.id),
        });
        built.targets.push((service.name, target));
        Ok(())
    }

    /// Adds to the environment, if it exists. What else it has stays: an agent
    /// cannot take anything out.
    fn build_environment(
        &self,
        built: &mut Built,
        name: &str,
        wanted: &Wanted,
    ) -> std::result::Result<(), Text> {
        let mut same = built.environments.iter().enumerate();
        let at = same.find(|(_, each)| each.name == name).map(|(at, _)| at);
        if same.any(|(_, each)| each.name == name) {
            return Err(say(
                format!("Há mais de um ambiente chamado {name}."),
                format!("There is more than one environment named {name}. Use another name."),
            ));
        }
        let old = at.map(|at| built.environments[at].clone());
        let mut new = old.clone().unwrap_or_else(|| {
            let ids = built.environments.iter().map(|each| &*each.id);
            Environment {
                id: new_id(ids),
                name: name.into(),
                items: Vec::new(),
            }
        });
        // By the name in the request.
        let mut keys: BTreeMap<&str, String> = BTreeMap::new();
        for ((item, (_, target)), shown) in wanted
            .items
            .iter()
            .zip(&built.targets)
            .zip(&mut built.items)
        {
            let mut items = new.items.iter();
            if let Some(known) = items.find(|known| self.is_same(&known.target, target)) {
                keys.insert(&item.name, known.key.clone());
                if shown.kind == ItemKind::Container {
                    shown.change = Change::Same;
                }
                continue;
            }
            let mut items = new.items.iter_mut();
            let wrong = items.find(|known| {
                let mut targets = built.targets.iter();
                self.is_corrected_by(&known.target, target)
                    && !targets.any(|(_, other)| self.is_same(&known.target, other))
            });
            if let Some(known) = wrong {
                if let ItemTarget::Container { folder, files, .. } = &known.target {
                    shown.change = Change::Changed;
                    shown.previous = Some(PreviousItem {
                        command: None,
                        folder: folder.clone(),
                        port: None,
                        files: files.clone(),
                        needs: Vec::new(),
                    });
                }
                known.target = target.clone();
                keys.insert(&item.name, known.key.clone());
                continue;
            }
            let is_used = |key: &str| new.items.iter().any(|item| item.key == key);
            let mut key = item.name.clone();
            let mut number = 2;
            while is_used(&key) {
                key = format!("{}-{number}", item.name);
                number += 1;
            }
            keys.insert(&item.name, key.clone());
            new.items.push(EnvironmentItem {
                key,
                needs: Vec::new(),
                target: target.clone(),
            });
        }
        let known: BTreeSet<String> = new.items.iter().map(|item| item.key.clone()).collect();
        for item in &wanted.items {
            let Some(needs) = &item.needs else {
                continue;
            };
            let mut found = Vec::new();
            for need in needs {
                let key = keys.get(&**need).or_else(|| known.get(need));
                let key = key.ok_or_else(|| {
                    say(
                        format!("{} depende de {need}, que não está no pedido.", item.name),
                        format!("{} needs {need}, which is not in the request.", item.name),
                    )
                })?;
                if !found.contains(key) {
                    found.push(key.clone());
                }
            }
            let mut items = new.items.iter_mut();
            if let Some(known) = items.find(|known| known.key == keys[&*item.name]) {
                // In another order it is the same.
                let sorted = |all: &[String]| all.iter().cloned().collect::<BTreeSet<_>>();
                if sorted(&known.needs) != sorted(&found) {
                    known.needs = found;
                }
            }
        }
        environment::check(&new.items)?;
        for (item, shown) in wanted.items.iter().zip(&mut built.items) {
            let mut items = new.items.iter();
            let Some(known) = items.find(|known| known.key == keys[&*item.name]) else {
                continue;
            };
            shown.needs = names_of(&built.services, &new.items, &known.needs);
            let before = old.iter().flat_map(|old| &old.items);
            let before = before.clone().find(|before| before.key == known.key);
            let before = before.map_or(&[][..], |before| &before.needs);
            // They are only written again if there is another one.
            if shown.change == Change::Same && before != known.needs {
                shown.change = Change::Changed;
                shown.previous = Some(PreviousItem {
                    command: shown.command.clone(),
                    folder: shown.folder.clone(),
                    port: shown.port,
                    files: shown.files.clone(),
                    needs: Vec::new(),
                });
            }
            if let Some(previous) = &mut shown.previous {
                let items = old.as_ref().map_or(&[][..], |old| &old.items);
                previous.needs = names_of(&self.services, items, before);
            }
        }
        for known in &new.items {
            let mut targets = built.targets.iter();
            if targets.any(|(_, target)| self.is_same(&known.target, target)) {
                continue;
            }
            let needs = names_of(&built.services, &new.items, &known.needs);
            let other = match &known.target {
                ItemTarget::Service { service_id } => {
                    let mut services = built.services.iter();
                    let Some(service) = services.find(|service| service.id == *service_id) else {
                        continue;
                    };
                    RequestedItem {
                        kind: ItemKind::Service,
                        name: service.name.clone(),
                        folder: full_folder(&built.projects, service),
                        command: Some(service.command.clone()),
                        port: service.port,
                        files: Vec::new(),
                        needs,
                        change: Change::Same,
                        previous: None,
                        restarts: false,
                    }
                }
                ItemTarget::Container {
                    folder,
                    files,
                    service,
                } => RequestedItem {
                    kind: ItemKind::Container,
                    name: service.clone(),
                    folder: folder.clone(),
                    command: None,
                    port: None,
                    files: files.clone(),
                    needs,
                    change: Change::Same,
                    previous: None,
                    restarts: false,
                },
            };
            built.others.push(other);
        }
        let change = match &old {
            None => Change::New,
            Some(old) if *old == new => Change::Same,
            Some(_) => Change::Changed,
        };
        built.environment = Some((new.id.clone(), change));
        match at {
            Some(at) => built.environments[at] = new,
            None => built.environments.push(new),
        }
        Ok(())
    }

    fn runs(&self, service: &str) -> bool {
        self.starts.contains_key(service)
            || self
                .service_entry(service)
                .is_some_and(|entry| entry.info.status == SessionStatus::Running)
    }

    /// Why nobody is to answer it anymore.
    fn withdrawn(&self, ticket: &Ticket) -> Option<&'static str> {
        if !self.settings.auto_services {
            return Some("Automatic services were turned off.");
        }
        let entry = self.sessions.get(&ticket.session);
        let entry = entry.filter(|entry| entry.info.status == SessionStatus::Running);
        let Some(entry) = entry else {
            return Some("The session ended.");
        };
        let owner = entry.owner.as_ref().map(|owner| owner.process.pid);
        let same = ticket.agent.is_none()
            || (agent_in(entry) == ticket.agent
                && (ticket.owner.is_none() || ticket.owner == owner));
        (!same).then_some("The agent that asked for it ended.")
    }

    /// Takes out the requests that are over, and tells about any change. To be
    /// called after anything that may matter to them.
    pub(super) fn mind_requests(&mut self) {
        if self.requests.tickets.is_empty() && self.requests.listed.is_empty() {
            return;
        }
        let mut listed = Vec::new();
        let mut tickets = std::mem::take(&mut self.requests.tickets);
        tickets.retain(|ticket| {
            // Only its session could ask about it.
            self.sessions.contains_key(&ticket.session) || matches!(ticket.phase, Phase::Accepting)
        });
        for ticket in &mut tickets {
            if !matches!(ticket.phase, Phase::Asking) {
                continue;
            }
            if let Some(reason) = self.withdrawn(ticket) {
                ticket.phase = Phase::Ended(json!({"cancelled": reason}));
                continue;
            }
            match self.build(&ticket.wanted) {
                Ok(built) => {
                    let mut before = self.requests.listed.iter();
                    let before = before.find(|request| request.id == ticket.id);
                    let revision = before.map(|request| request.revision.clone());
                    let mut request = show(ticket, &built, revision.unwrap_or_default());
                    if before != Some(&request) {
                        // Not made from the content, which the agent chooses. Without
                        // one it cannot be accepted.
                        request.revision = random_key().unwrap_or_default();
                    }
                    listed.push(request);
                }
                Err(reason) => ticket.phase = Phase::Ended(json!({"cancelled": reason.en})),
            }
        }
        self.requests.tickets = tickets;
        if listed == self.requests.listed {
            return;
        }
        let before = std::mem::replace(&mut self.requests.listed, listed);
        self.broadcast(
            "requests.updated",
            json!({"requests": self.requests.listed}),
        );
        let is_in = |all: &[ServiceRequest], id: &str| all.iter().any(|each| each.id == id);
        let new = self.requests.listed.iter();
        let new = new.filter(|request| !is_in(&before, &request.id));
        let new: BTreeSet<u32> = new.map(|request| request.session_id).collect();
        let gone = before.iter().map(|request| request.session_id);
        let sessions: BTreeSet<u32> = gone.chain(new.iter().copied()).collect();
        for session in sessions {
            self.refresh_agent(session, new.contains(&session));
        }
    }

    /// The person sees why in the environment. The agent only has the request.
    pub(super) fn request_failed(&mut self, service: &str, failure: &RpcError) {
        for ticket in &mut self.requests.tickets {
            if let Phase::Starting {
                targets, failed, ..
            } = &mut ticket.phase
            {
                let is_it = |target: &ItemTarget| matches!(target, ItemTarget::Service { service_id } if service_id == service);
                if targets.iter().any(|(_, target)| is_it(target)) {
                    failed.insert(service.into(), in_english(failure));
                }
            }
        }
    }

    /// Services to look at until they are ready, so that an agent knows.
    pub(super) fn services_to_look_at(&self) -> BTreeSet<String> {
        let tickets = self.requests.tickets.iter();
        let targets = tickets.filter_map(|ticket| match &ticket.phase {
            Phase::Starting { targets, .. } => Some(targets),
            _ => None,
        });
        let services = targets.flatten().filter_map(|(_, target)| match target {
            ItemTarget::Service { service_id } => Some(service_id.clone()),
            ItemTarget::Container { .. } => None,
        });
        services.collect()
    }

    /// The answer to a request, once there is one. With `now` it does not wait for
    /// what is still starting.
    fn outcome(&self, ticket: &Ticket, now: bool) -> Option<Value> {
        let (environment, begun, targets, failed) = match &ticket.phase {
            Phase::Asking | Phase::Accepting => return None,
            Phase::Ended(answer) => return Some(answer.clone()),
            Phase::Starting {
                environment,
                begun,
                targets,
                failed,
            } => (environment, begun, targets, failed),
        };
        let all = self.environments();
        let environment = environment.as_ref();
        let environment = environment.and_then(|id| all.iter().find(|each| each.id == *id));
        let mut starting = !begun;
        let items = targets.iter().map(|(name, target)| {
            let (state, detail) = match environment {
                Some(environment) => self.state_in(environment, target),
                None => match target {
                    ItemTarget::Service { service_id } => match failed.get(service_id) {
                        Some(detail) if !self.runs(service_id) => ("failed", Some(detail.clone())),
                        _ => self.state_of(service_id),
                    },
                    ItemTarget::Container { .. } => ("stopped", None),
                },
            };
            starting |= matches!(state, "starting" | "waiting");
            with_detail(json!({"name": name, "state": state}), detail)
        });
        let items: Vec<Value> = items.collect();
        if starting && !now {
            return None;
        }
        let mut answer = json!({"items": items});
        if let Some(environment) = environment {
            answer["environment"] = environment.name.clone().into();
        }
        Some(answer)
    }

    fn state_in(
        &self,
        environment: &Environment,
        target: &ItemTarget,
    ) -> (&'static str, Option<Text>) {
        let mut items = environment.items.iter();
        let item = items.find(|item| self.is_same(&item.target, target));
        item.map_or(("stopped", None), |item| self.agent_view(environment, item))
    }

    /// How an item of an environment is, for an agent.
    fn agent_view(
        &self,
        environment: &Environment,
        item: &EnvironmentItem,
    ) -> (&'static str, Option<Text>) {
        let (state, detail) = self.state_of_item(environment, item);
        let state = match state {
            ItemState::Stopped => "stopped",
            ItemState::Waiting => "waiting",
            ItemState::Starting => "starting",
            ItemState::Ready => "ready",
            ItemState::Failed => "failed",
            ItemState::Blocked => "blocked",
        };
        (state, detail)
    }

    /// How a service is, for an agent.
    fn state_of(&self, service: &str) -> (&'static str, Option<Text>) {
        let entry = self.service_entry(service);
        let look = entry.map(|entry| entry.look);
        match self.real_service(service) {
            Real::Down => ("stopped", None),
            // Nobody looks at whether it is ready.
            Real::Coming if !self.starts.contains_key(service) && look == Some(Look::Unknown) => {
                ("running", None)
            }
            Real::Coming => ("starting", None),
            Real::Up => ("ready", None),
            Real::Unwell => {
                let port = self.service(service).ok().and_then(|service| service.port);
                let detail = port.map(|port| {
                    say(
                        format!("Não abriu a porta {port}."),
                        format!("It runs, but did not open the port {port}."),
                    )
                });
                ("running", detail)
            }
            // To start again.
            Real::Ending
                if self
                    .starts
                    .get(service)
                    .is_some_and(|start| !start.cancelled) =>
            {
                ("starting", None)
            }
            Real::Ending => ("stopping", None),
            Real::Broken(detail) => ("failed", Some(detail)),
        }
    }

    /// Everything that a session may name.
    fn options(&self, session: u32) -> Vec<Choice> {
        let Some(entry) = self.sessions.get(&session) else {
            return Vec::new();
        };
        let (project, applied) = (&entry.info.project_id, &entry.applied);
        let mut environments = self.environments();
        environments.retain(|environment| {
            applied.environments.contains(&environment.id)
                || participates(self, environment, project)
        });
        let items = || environments.iter().flat_map(|each| &each.items);
        let services = self.services().into_iter().filter(|service| {
            let target = ItemTarget::Service {
                service_id: service.id.clone(),
            };
            service.project_id == *project
                || applied.services.contains(&service.id)
                || items().any(|item| item.target == target)
        });
        let services = services.map(|service| Choice {
            name: service.name.clone(),
            id: service.id.clone(),
            kind: "service",
            place: full_folder(&self.projects, service),
            named: Named::Service(service.id.clone()),
        });
        let containers = self.known_containers().iter().filter(|found| {
            self.is_shown(found)
                && project_of(&self.projects, &found.place).as_ref() == Some(project)
                || items().any(|item| self.is_target(&item.target, found))
        });
        let containers = containers.map(|found| Choice {
            name: found.container.service.clone(),
            id: found.container.id.clone(),
            kind: "container",
            place: found.container.folder.clone(),
            named: Named::Container(Box::new(found.clone())),
        });
        let mut options: Vec<Choice> = services.chain(containers).collect();
        options.extend(environments.iter().map(|environment| Choice {
            name: environment.name.clone(),
            id: environment.id.clone(),
            kind: "environment",
            place: String::new(),
            named: Named::Environment(environment.id.clone()),
        }));
        options
    }

    /// The only one with this name, or with this id.
    fn find_named(
        &self,
        session: u32,
        name: Option<&str>,
        fits: fn(&Named) -> bool,
    ) -> Result<(String, Named)> {
        let name = name.ok_or_else(|| refuse("Give a name."))?;
        let mut options = self.options(session);
        options.retain(|option| fits(&option.named));
        let names: BTreeSet<&str> = options.iter().map(|option| &*option.name).collect();
        let names = names.into_iter().collect::<Vec<_>>().join(", ");
        let mut found: Vec<Choice> = options
            .into_iter()
            .filter(|each| each.name == name || each.id == name)
            .collect();
        match found.len() {
            1 => {
                let found = found.remove(0);
                Ok((found.name, found.named))
            }
            0 if names.is_empty() => Err(refuse(format!(
                "There is nothing named {name} in this project."
            ))),
            0 => Err(refuse(format!(
                "There is nothing named {name} in this project. There is: {names}."
            ))),
            _ => {
                let lines = found
                    .iter()
                    .map(|option| format!("\n  {}  {} {}", option.id, option.kind, option.place));
                let lines: String = lines.collect();
                Err(refuse(format!(
                    "More than one is named {name}. Use the id of one of them:{lines}"
                )))
            }
        }
    }

    fn list_for(&self, session: u32) -> Value {
        let (mut services, mut containers, mut environments) = (vec![], vec![], vec![]);
        for option in self.options(session) {
            match &option.named {
                Named::Service(id) => {
                    let Ok(service) = self.service(id) else {
                        continue;
                    };
                    let (state, detail) = self.state_of(id);
                    let service = json!({
                        "id": id, "name": option.name, "state": state, "folder": option.place,
                        "command": service.command, "port": service.port,
                    });
                    services.push(with_detail(service, detail));
                }
                Named::Container(found) => {
                    let Container {
                        id,
                        service,
                        folder,
                        state,
                        health,
                        exit_code,
                        ports,
                        ..
                    } = &found.container;
                    containers.push(json!({
                        "id": id, "name": service, "state": state, "health": health,
                        "exitCode": exit_code, "folder": folder, "ports": ports,
                    }));
                }
                Named::Environment(id) => {
                    let all = self.environments();
                    let Some(environment) = all.iter().find(|each| each.id == *id) else {
                        continue;
                    };
                    let items = environment.items.iter().map(|item| {
                        let (state, detail) = self.agent_view(environment, item);
                        let item = json!({"name": self.item_name(item), "state": state});
                        with_detail(item, detail)
                    });
                    let items: Vec<Value> = items.collect();
                    environments.push(json!({"id": id, "name": option.name, "items": items}));
                }
            }
        }
        let mut list = json!({
            "services": services, "containers": containers, "environments": environments,
        });
        let mut tickets = self.requests.tickets.iter();
        let asking = tickets
            .find(|ticket| ticket.session == session && matches!(ticket.phase, Phase::Asking));
        if let Some(ticket) = asking {
            list["pending"] = ticket.id.clone().into();
        }
        list
    }

    /// The session, if it is the one that the key is of.
    fn check_session(&self, session: u32, key: &str) -> Result<()> {
        let entry = self.sessions.get(&session);
        let entry = entry.filter(|entry| {
            let kind = entry.info.kind;
            entry.key == key && !matches!(kind, SessionKind::Service | SessionKind::Logs)
        });
        let is_open = entry.map(|_| ());
        is_open.ok_or_else(|| refuse("This is not a session of Termo that is open."))
    }
}

fn with_detail(mut item: Value, detail: Option<Text>) -> Value {
    if let Some(detail) = detail {
        item["detail"] = detail.en.into();
    }
    item
}

fn show(ticket: &Ticket, built: &Built, revision: String) -> ServiceRequest {
    let environment = ticket.wanted.environment.clone();
    ServiceRequest {
        id: ticket.id.clone(),
        session_id: ticket.session,
        agent: ticket.agent,
        environment,
        environment_change: built.environment.as_ref().map(|(_, change)| *change),
        items: built.items.clone(),
        others: built.others.clone(),
        new_projects: built
            .added
            .iter()
            .map(|project| project.path.clone())
            .collect(),
        revision,
    }
}

/// How long `apply` and `wait` take before they tell that there is no answer yet.
pub fn wait_limit() -> Duration {
    env_ms("TERMO_SERVICE_WAIT_MS").unwrap_or(Duration::from_secs(100))
}

impl Registry {
    /// Comes from `termod service`, which has the key of a session and never says
    /// hello. The errors are for the agent.
    pub(super) async fn serve_agent(
        self: &std::sync::Arc<Self>,
        reply: &Reply<'_>,
        params: Value,
    ) -> Result<()> {
        let asked: Asked = parse(params).map_err(|_| refuse("The request is not valid."))?;
        let session = asked.session;
        {
            let state = lock(self);
            state.check_session(session, &asked.key)?;
            if !state.settings.auto_services {
                reply.ok(json!({"off": true}));
                return Ok(());
            }
        }
        // Without a window nobody follows the containers.
        let is_blind = {
            let state = lock(self);
            state.may_show_containers() && !state.sees_containers() && state.clients.is_empty()
        };
        if is_blind && !matches!(&*asked.verb, "apply" | "wait") {
            // Without an answer, what is known is all that there is.
            let _ = self.look_at_containers(&self.docker.token()).await;
        }
        let name = asked.name.as_deref();
        let answer = match &*asked.verb {
            "list" => lock(self).list_for(session),
            "logs" => json!({"text": self.read_logs(session, name).await?}),
            "apply" => {
                let (Some(request), Some(token)) = (asked.request, asked.token) else {
                    return Err(refuse("The request is not valid."));
                };
                json!({"id": self.apply(session, &asked.key, request, token).await?})
            }
            "wait" => {
                let id = asked
                    .id
                    .ok_or_else(|| refuse("Give the id of a request."))?;
                let limit = Duration::from_millis(asked.limit_ms.unwrap_or(0));
                self.wait_for(session, &id, limit).await?
            }
            "start" => self.start_named(session, name, false).await?,
            "restart" => self.start_named(session, name, true).await?,
            "stop" => self.stop_named(session, name).await?,
            _ => return Err(refuse("The command does not exist.")),
        };
        reply.ok(answer);
        Ok(())
    }

    /// Returns the id of the request. It may not need an answer of the person.
    async fn apply(
        self: &std::sync::Arc<Self>,
        session: u32,
        key: &str,
        request: Value,
        token: String,
    ) -> Result<String> {
        let wanted = blocking(move || ask::read(request)).await?;
        let wanted = wanted.map_err(refuse)?;
        let id = random_key()?[..12].to_owned();

        let _saving = self.saving.lock().await;
        let mut state = lock(self);
        // It may have ended meanwhile.
        state.check_session(session, key)?;
        let mut tickets = state.requests.tickets.iter();
        let known = tickets.find(|each| each.session == session && each.token == token);
        if let Some(known) = known {
            return Ok(known.id.clone());
        }
        let built = state.build(&wanted).map_err(|failure| refuse(failure.en))?;
        let entry = state.entry(session)?;
        let mut ticket = Ticket {
            id: id.clone(),
            token,
            session,
            agent: agent_in(entry),
            owner: entry.owner.as_ref().map(|owner| owner.process.pid),
            wanted,
            phase: Phase::Asking,
        };
        if let Some(reason) = state.withdrawn(&ticket) {
            return Err(refuse(reason));
        }
        if built.has_news() {
            for old in &mut state.requests.tickets {
                if old.session == session && matches!(old.phase, Phase::Asking) {
                    let reason = "Another request of this session took its place.";
                    old.phase = Phase::Ended(json!({"cancelled": reason}));
                }
            }
            state.requests.tickets.push(ticket);
        } else {
            ticket.phase = begin(&built);
            state.requests.tickets.push(ticket);
            self.start_built(&mut state, &id, &built);
        }
        // The oldest ones that are over.
        let is_over = |ticket: &Ticket| {
            ticket.session == session && !matches!(ticket.phase, Phase::Asking | Phase::Accepting)
        };
        let over = state.requests.tickets.iter().filter(|each| is_over(each));
        let mut extra = over.count().saturating_sub(KEPT);
        state.requests.tickets.retain(|ticket| {
            let drop = extra > 0 && is_over(ticket);
            extra -= usize::from(drop);
            !drop
        });
        self.mind_environments(&mut state);
        Ok(id)
    }

    /// Starts what the ticket `id` is about, all of which is registered.
    fn start_built(self: &std::sync::Arc<Self>, state: &mut State, id: &str, built: &Built) {
        let session = state.requests.tickets.iter().find(|each| each.id == id);
        let session = session.map(|ticket| ticket.session);
        let vetted = &mut state.requests.vetted;
        for (item, (_, target)) in built.items.iter().zip(&built.targets) {
            match target {
                ItemTarget::Service { service_id } => {
                    let (id, folder) = (service_id.clone(), item.folder.clone());
                    vetted.services.insert(id, folder);
                }
                ItemTarget::Container { folder, files, .. } => {
                    vetted.containers.insert((folder.clone(), files.clone()));
                }
            }
        }
        let services = built.targets.iter();
        let services: Vec<_> = services
            .filter_map(|(_, target)| match target {
                // Somebody may have started it since it was shown.
                ItemTarget::Service { service_id } => {
                    let changes = built.replaced.contains(service_id);
                    Some((service_id, changes && state.runs(service_id)))
                }
                ItemTarget::Container { .. } => None,
            })
            .collect();
        let environment = built.environment.as_ref().map(|(id, _)| id.clone());
        for (service, restarts) in services {
            // The environment starts the others in their order.
            if environment.is_none() || restarts {
                self.start_for_agent(state, service, restarts);
            }
            if let Some(entry) = session.and_then(|id| state.sessions.get_mut(&id)) {
                entry.applied.services.insert(service.clone());
            }
        }
        if let Some(environment) = environment {
            if let Some(entry) = session.and_then(|id| state.sessions.get_mut(&id)) {
                entry.applied.environments.insert(environment.clone());
            }
            self.begin_for(id.into(), environment);
        }
    }

    fn start_for_agent(
        self: &std::sync::Arc<Self>,
        state: &mut State,
        service: &str,
        restart: bool,
    ) {
        if let Some(entry) = state.session_of(service)
            && entry.look == Look::Late
        {
            entry.look = Look::Unknown;
        }
        let last = state.service_entry(service);
        let size = last.map_or(SIZE, |entry| (entry.info.cols, entry.info.rows));
        if let Err(failure) = self.request_start(state, service, size, restart, None) {
            state.request_failed(service, &failure);
        }
    }

    /// Starts an environment, and lets the request know.
    fn begin_for(self: &std::sync::Arc<Self>, ticket: String, environment: String) {
        let registry = self.clone();
        tokio::spawn(async move {
            let id = ticket.clone();
            let told = |state: &mut State| {
                let mut tickets = state.requests.tickets.iter_mut();
                let ticket = tickets.find(|ticket| ticket.id == id);
                if let Some(Phase::Starting { begun, .. }) = ticket.map(|each| &mut each.phase) {
                    *begun = true;
                }
            };
            if let Err(failure) = registry.begin_environment(&environment, told).await {
                let mut state = lock(&registry);
                let mut tickets = state.requests.tickets.iter_mut();
                if let Some(found) = tickets.find(|each| each.id == ticket) {
                    let failure = in_english(&failure).en;
                    found.phase = Phase::Ended(json!({"failed": failure}));
                }
            }
        });
    }

    async fn wait_for(&self, session: u32, id: &str, limit: Duration) -> Result<Value> {
        let start = Instant::now();
        // The last look tells how things are, whatever it is.
        let last = limit <= MAX_WAIT;
        loop {
            let over = start.elapsed() >= limit.min(MAX_WAIT);
            {
                let state = lock(self);
                if state.shutting_down {
                    return Err(refuse("Termo is ending."));
                }
                if !state.settings.auto_services {
                    return Ok(json!({"off": true}));
                }
                let mut tickets = state.requests.tickets.iter();
                let ticket = tickets.find(|ticket| ticket.session == session && ticket.id == id);
                let ticket = ticket
                    .ok_or_else(|| refuse(format!("There is no request {id} in this session.")))?;
                if let Some(answer) = state.outcome(ticket, over && last) {
                    return Ok(json!({"answer": answer}));
                }
            }
            if over {
                return Ok(json!({"pending": id}));
            }
            tokio::time::sleep(TICK).await;
        }
    }

    async fn start_named(
        self: &std::sync::Arc<Self>,
        session: u32,
        name: Option<&str>,
        restart: bool,
    ) -> Result<Value> {
        let (name, found) = lock(self).find_named(session, name, |_| true)?;
        match found {
            Named::Service(id) => {
                let mut state = lock(self);
                let last = state.service_entry(&id);
                let size = last.map_or(SIZE, |entry| (entry.info.cols, entry.info.rows));
                self.request_start(&mut state, &id, size, restart, None)
                    .map_err(|failure| refuse(in_english(&failure).en))?;
                self.mind_environments(&mut state);
                Ok(json!({"name": name, "state": state.state_of(&id).0}))
            }
            Named::Environment(_) if restart => Err(refuse(
                "An environment cannot be restarted at once. Restart its items, or stop and start it.",
            )),
            Named::Environment(id) => {
                let started = self.begin_environment(&id, |_| {}).await;
                started.map_err(|failure| refuse(in_english(&failure).en))?;
                Ok(json!({"name": name, "state": "starting"}))
            }
            Named::Container(found) => {
                if !lock(self).is_in_environment(&found) {
                    return Err(refuse(format!(
                        "{name} is in no environment. Send it with `apply`, for the person to \
                         authorize it."
                    )));
                }
                let verb = if restart { Verb::Restart } else { Verb::Start };
                self.act_for_agent(name, *found, verb).await
            }
        }
    }

    async fn stop_named(
        self: &std::sync::Arc<Self>,
        session: u32,
        name: Option<&str>,
    ) -> Result<Value> {
        let (name, found) = lock(self).find_named(session, name, |_| true)?;
        match found {
            Named::Service(id) => {
                let mut state = lock(self);
                state.stop_service(&id);
                self.mind_environments(&mut state);
                Ok(json!({"name": name, "state": state.state_of(&id).0}))
            }
            Named::Environment(id) => {
                let mut state = lock(self);
                self.end_environment(&mut state, &id)
                    .map_err(|failure| refuse(in_english(&failure).en))?;
                Ok(json!({"name": name, "state": "stopping"}))
            }
            Named::Container(found) => self.act_for_agent(name, *found, Verb::Stop).await,
        }
    }

    async fn act_for_agent(
        self: &std::sync::Arc<Self>,
        name: String,
        found: Found,
        verb: Verb,
    ) -> Result<Value> {
        let id = found.container.id.clone();
        if matches!(verb, Verb::Start) && found.container.state == ContainerState::Running {
            return Ok(json!({"name": name, "state": "running"}));
        }
        let registry = self.clone();
        let acting =
            tokio::spawn(async move { registry.change_container(&id, &found.docker, verb).await });
        let (before, after) = match verb {
            Verb::Stop => ("stopping", "stopped"),
            _ => ("starting", "running"),
        };
        match tokio::time::timeout(ACT_LIMIT, acting).await {
            Err(_) => Ok(json!({"name": name, "state": before})),
            Ok(Ok(Ok(()))) => Ok(json!({"name": name, "state": after})),
            Ok(Ok(Err(failure))) => Err(refuse(failure.text().en)),
            Ok(Err(_)) => Err(refuse("Termo failed.")),
        }
    }

    async fn read_logs(&self, session: u32, name: Option<&str>) -> Result<String> {
        let fits = |named: &Named| !matches!(named, Named::Environment(_));
        let (name, found) = lock(self).find_named(session, name, fits)?;
        match found {
            Named::Service(id) => {
                let terminal = {
                    let state = lock(self);
                    let entry = state.service_entry(&id);
                    entry.map(|entry| entry.terminal.clone())
                };
                let terminal = terminal.ok_or_else(|| {
                    refuse(format!(
                        "{name} has no logs: it did not run since Termo started."
                    ))
                })?;
                let read =
                    move || plain::tail(&terminal.pty.recent(LOG_OUTPUT), LOG_LINES, MAX_LOG);
                blocking(read).await
            }
            Named::Container(found) => {
                let stop = self.docker.token();
                let lines = LOG_LINES.to_string();
                let told = self.docker.recent_logs(&found.docker, &lines, &stop).await;
                let told = told.map_err(|failure| refuse(failure.text().en))?;
                // Each line begins with its time, and there are two streams.
                let mut lines: Vec<&str> = told.lines().filter(|line| !line.is_empty()).collect();
                lines.sort_by_key(|line| line.split(' ').next());
                let lines = lines
                    .iter()
                    .map(|line| line.split_once(' ').map_or("", |line| line.1));
                let text = lines.collect::<Vec<_>>().join("\n");
                Ok(plain::tail(text.as_bytes(), LOG_LINES, MAX_LOG))
            }
            Named::Environment(_) => Err(refuse("An environment has no logs.")),
        }
    }

    /// The answer of the person, which only a window can give.
    pub(super) async fn answer_request(
        self: &std::sync::Arc<Self>,
        reply: &Reply<'_>,
        params: Value,
    ) -> Result<()> {
        let AnswerRequest {
            id,
            accept,
            revision,
        } = parse(params)?;
        let _saving = self.saving.lock().await;
        if accept {
            self.check_folders(&id).await?;
        }
        let (built, old) = {
            let mut state = lock(self);
            if state.shutting_down {
                return Err(ending());
            }
            let mut tickets = state.requests.tickets.iter();
            let at = tickets
                .position(|each| each.id == id && matches!(each.phase, Phase::Asking))
                .ok_or_else(no_request)?;
            if let Some(reason) = state.withdrawn(&state.requests.tickets[at]) {
                state.requests.tickets[at].phase = Phase::Ended(json!({"cancelled": reason}));
                state.mind_requests();
                return Err(no_request());
            }
            if !accept {
                let reason = "The person refused it. Do not start it in another way.";
                state.requests.tickets[at].phase = Phase::Ended(json!({"refused": reason}));
                state.mind_requests();
                reply.ok(json!({}));
                return Ok(());
            }
            let built = state.build(&state.requests.tickets[at].wanted);
            let built = built.map_err(|failure| invalid(failure.pt))?;
            // Never something else than what the person was looking at.
            let ticket = &state.requests.tickets[at];
            let revision = revision.filter(|revision| !revision.is_empty());
            let is_shown = revision.is_some_and(|revision| {
                let request = show(ticket, &built, revision);
                state.requests.listed.contains(&request)
            });
            if !is_shown {
                state.mind_requests();
                return Err(error(
                    "request_changed",
                    "Algo mudou desde o pedido. Confira de novo antes de autorizar.",
                ));
            }
            if let Some((environment, Change::Changed)) = &built.environment {
                state.check_idle(environment)?;
            }
            state.requests.tickets[at].phase = Phase::Accepting;
            let old = (
                state.projects.clone(),
                state.services.clone(),
                state.environments.all.clone(),
            );
            (built, old)
        };
        let items = built
            .environments
            .iter()
            .flat_map(|each| each.items.clone());
        let items: Vec<EnvironmentItem> = items.collect();
        let places = blocking(move || find_places(items.iter())).await;
        let saved = match places {
            Ok(places) => self.save_built(&built, old).await.map(|()| places),
            Err(failure) => Err(failure),
        };

        let mut state = lock(self);
        let phase = match &saved {
            Ok(_) => begin(&built),
            Err(_) => Phase::Asking,
        };
        let mut tickets = state.requests.tickets.iter_mut();
        if let Some(ticket) = tickets.find(|ticket| ticket.id == id) {
            ticket.phase = phase;
        }
        let places = match saved {
            Ok(places) => places,
            Err(failure) => {
                state.mind_requests();
                return Err(failure);
            }
        };
        // Nothing else changes them while `saving` is held.
        for project in &built.added {
            state.broadcast("project.added", project);
        }
        state.projects.clone_from(&built.projects);
        if state.services != built.services {
            state.services.clone_from(&built.services);
            state.broadcast_services();
        }
        state.change_environments(built.environments.clone(), places);
        self.start_built(&mut state, &id, &built);
        self.mind_environments(&mut state);
        state.refresh_containers();
        reply.ok(json!({}));
        Ok(())
    }

    /// The person was shown the real paths, which may have links by now. The
    /// request is then over: it is about something else.
    async fn check_folders(&self, id: &str) -> Result<()> {
        let items = {
            let state = lock(self);
            let mut tickets = state.requests.tickets.iter();
            let ticket = tickets.find(|each| each.id == id && matches!(each.phase, Phase::Asking));
            ticket.ok_or_else(no_request)?.wanted.items.clone()
        };
        for item in items {
            let files = match &item.what {
                What::Container { files } => &files[..],
                What::Service { .. } => &[],
            };
            if stays(&item.folder, files).await {
                continue;
            }
            let mut state = lock(self);
            let name = &item.name;
            let reason = format!("The folder of {name} leads elsewhere now. Send it again.");
            let mut tickets = state.requests.tickets.iter_mut();
            if let Some(ticket) = tickets.find(|each| each.id == id) {
                ticket.phase = Phase::Ended(json!({"cancelled": reason}));
            }
            state.mind_requests();
            return Err(error(
                "request_changed",
                format!("A pasta de {name} agora leva a outro lugar. O pedido foi cancelado."),
            ));
        }
        Ok(())
    }

    /// All of it or nothing. The caller holds `saving`.
    async fn save_built(
        &self,
        built: &Built,
        (projects, services, environments): (Vec<Project>, Vec<Service>, Vec<Environment>),
    ) -> Result<()> {
        if built.projects != projects {
            self.save(built.projects.clone()).await?;
        }
        let mut saved = Ok(());
        if built.services != services {
            saved = self.save_services(built.services.clone()).await;
        }
        if saved.is_ok() && built.environments != environments {
            saved = self.save_environments(built.environments.clone()).await;
            if saved.is_err() && built.services != services {
                // As it was. What fails here is in the log.
                let _ = self.save_services(services).await;
            }
        }
        if saved.is_err() && built.projects != projects {
            let _ = self.save(projects).await;
        }
        saved
    }

    /// Goes on with the requests of another engine. The ones that wait for them
    /// connect again.
    pub(super) fn resume_requests(
        self: &std::sync::Arc<Self>,
        state: &mut State,
        tickets: Vec<Ticket>,
    ) {
        for ticket in &tickets {
            if let Phase::Starting {
                environment: Some(environment),
                begun: false,
                ..
            } = &ticket.phase
            {
                self.begin_for(ticket.id.clone(), environment.clone());
            }
        }
        state.requests.tickets = tickets;
        state.mind_requests();
    }
}

fn begin(built: &Built) -> Phase {
    let environment = built.environment.as_ref().map(|(id, _)| id.clone());
    Phase::Starting {
        begun: environment.is_none(),
        environment,
        targets: built.targets.clone(),
        failed: BTreeMap::new(),
    }
}

fn lock(registry: &Registry) -> std::sync::MutexGuard<'_, State> {
    crate::lock(&registry.state)
}
