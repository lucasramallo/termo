//! Services and containers that start and stop together.
//!
//! An environment only says what it is for. Whether an item runs is always asked
//! to the service or to the container itself, see [`State::real`], since anybody
//! may start or stop it by other means. What an environment adds is the [`Step`]
//! of each item while it starts or stops, and why one did not.
//!
//! The steps only advance in [`State::step_environments`], under the lock. What
//! takes long is a [`Task`], of which an item has one at a time. It tells its end
//! to [`Registry::finish_task`], and counts only if nothing else was asked since.
//!
//! An environment is in use from the moment that somebody starts it until it is
//! asked to stop, for as long as anything in it runs. What one in use has, another
//! one does not stop.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::client::Terminal;
use crate::docker::{Failure, Found, Source, env_ms, real_path};
use crate::members::Table;
use crate::protocol::{
    ContainerState, Environment, EnvironmentItem, Health, ItemProgress, ItemState, ItemTarget,
    Phase, Progress, SessionStatus,
};
use crate::text::{Text, say};
use crate::{environment, lock, log, monitor};

use super::{
    CLEAN_EXITS, Entry, Registry, Reply, Result, RpcError, State, blocking, ending, error, invalid,
    label, new_id, parse,
};

/// For an item to be ready once it runs.
const READY_LIMIT: Duration = Duration::from_secs(60);

/// One that has nothing to tell that it is ready has to last this long.
const SETTLE: Duration = Duration::from_secs(1);

/// For the shell of a service to get to its command.
const PREPARE_LIMIT: Duration = Duration::from_secs(10);

/// Between two looks at what is under way.
const TICK: Duration = Duration::from_millis(100);

/// Between two looks at the port of a service, which most open soon.
const PORT_CHECK: Duration = Duration::from_millis(200);

const LATE_PORT_CHECK: Duration = Duration::from_secs(1);

const SOON: Duration = Duration::from_secs(10);

const MAX_NAME: usize = 40;

/// Of a service that nobody has seen yet.
pub(super) const SIZE: (u16, u16) = (120, 30);

/// What Compose reads by itself.
const DEFAULT_FILES: [&str; 8] = [
    "compose.yaml",
    "compose.yml",
    "docker-compose.yml",
    "docker-compose.yaml",
    "compose.override.yml",
    "compose.override.yaml",
    "docker-compose.override.yml",
    "docker-compose.override.yaml",
];

/// Where the folder and the files of an item really are. Worked out apart, since
/// it takes a disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Place {
    folder: String,
    files: Vec<String>,
    place: String,
    sources: Vec<String>,
}

impl Place {
    fn new(folder: &str, files: &[String], find: impl Fn(&Path) -> String) -> Self {
        let root = Path::new(folder);
        Self {
            folder: folder.into(),
            files: files.to_vec(),
            place: find(root),
            sources: files.iter().map(|file| find(&root.join(file))).collect(),
        }
    }

    /// Whether the container comes from this folder and these files.
    fn has(&self, found: &Found) -> bool {
        if found.place != self.place {
            return false;
        }
        if !self.sources.is_empty() {
            return found.sources == self.sources;
        }
        let is_default = |file: &String| {
            let file = Path::new(file);
            let name = file.file_name().and_then(|name| name.to_str());
            file.parent() == Some(Path::new(&self.place))
                && name.is_some_and(|name| DEFAULT_FILES.contains(&name))
        };
        !found.sources.is_empty() && found.sources.iter().all(is_default)
    }
}

/// Those of all the containers in these environments.
pub(super) fn find_places<'a>(items: impl Iterator<Item = &'a EnvironmentItem>) -> Vec<Place> {
    let mut places = Vec::new();
    for item in items {
        if let ItemTarget::Container { folder, files, .. } = &item.target {
            let place = Place::new(folder, files, real_path);
            if !places.contains(&place) {
                places.push(place);
            }
        }
    }
    places
}

#[derive(Default)]
pub(super) struct Environments {
    /// As in the file. May have services that are gone along with the file of the
    /// projects, see [`State::environments`].
    pub all: Vec<Environment>,
    pub places: Vec<Place>,
    /// Those that somebody started or stopped.
    pub runs: BTreeMap<String, Run>,
    /// What the clients were told.
    pub listed: Vec<Environment>,
    pub progress: Vec<Progress>,
    /// Containers that end by themselves, and others wait for that.
    pub one_shots: BTreeSet<(String, String)>,
    /// The last [`Run::turn`].
    turn: u64,
    /// One for each container and each folder, so that Compose never makes the
    /// same thing twice.
    locks: BTreeMap<String, Arc<tokio::sync::Mutex<()>>>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Run {
    phase: Phase,
    /// It was started, and not stopped since.
    on: bool,
    /// Those that are not here are [`Step::Done`].
    steps: BTreeMap<String, Step>,
    /// Items that this start launched, and did not find running.
    #[serde(default)]
    launched: BTreeSet<String>,
    /// Items with a task, even one that does not count anymore.
    #[serde(skip)]
    busy: BTreeSet<String>,
    /// Changes with each start and stop.
    #[serde(skip)]
    turn: u64,
    /// Interrupts the tasks of a start.
    #[serde(skip)]
    cancel: CancellationToken,
}

/// Where an item is on its way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
enum Step {
    /// To start, once what it needs is ready.
    Waiting,
    /// Has a task that starts it.
    Launching {
        note: Option<Text>,
    },
    /// Runs, and is not ready yet.
    Started {
        #[serde(with = "elapsed")]
        at: Instant,
        /// It did not run before.
        fresh: bool,
    },
    /// There is nothing to add to how it really is.
    Done,
    Failed {
        detail: Text,
        code: Option<String>,
        /// It may still run.
        runs: bool,
        /// It was to stop. If it does not run either, nobody could look at it.
        #[serde(default)]
        stops: bool,
    },
    Blocked {
        detail: Text,
    },
    /// It ran to its end without a failure, as it was meant to.
    Finished,
    /// To stop, once those that need it did.
    Leaving,
    /// Was asked to stop. A container has a task.
    Stopping,
    /// Not stopped, because of another environment.
    Kept {
        detail: Text,
    },
}

impl Step {
    fn failed(detail: Text) -> Self {
        Self::Failed {
            detail,
            code: None,
            runs: false,
            stops: false,
        }
    }
}

/// A moment, for another engine.
mod elapsed {
    use std::time::{Duration, Instant};

    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(at: &Instant, to: S) -> Result<S::Ok, S::Error> {
        to.serialize_u64(at.elapsed().as_millis() as u64)
    }

    pub fn deserialize<'a, D: Deserializer<'a>>(from: D) -> Result<Instant, D::Error> {
        let ago = Duration::from_millis(u64::deserialize(from)?);
        let now = Instant::now();
        Ok(now.checked_sub(ago).unwrap_or(now))
    }
}

/// How an item really is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Real {
    Down,
    /// It ended, and should not have.
    Broken(Text),
    Coming,
    Up,
    /// Its check fails.
    Unwell,
    Ending,
}

impl Real {
    fn is_down(&self) -> bool {
        matches!(self, Self::Down | Self::Broken(_))
    }
}

/// What is known about a service that runs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum Look {
    #[default]
    Unknown,
    /// Has a task that finds it out.
    Looking,
    Ready,
    /// It took too long. A start of the environment looks again.
    Late,
}

pub(super) struct Task {
    environment: String,
    key: String,
    turn: u64,
    cancel: CancellationToken,
    what: What,
}

enum What {
    StartService(String),
    StartContainer(ItemTarget),
    StopContainer(ItemTarget),
}

/// Whether what an item needs is ready.
enum Needs {
    Ready,
    Wait,
    /// It will not be.
    Never(Text),
}

#[derive(Deserialize)]
struct SetEnvironment {
    id: Option<String>,
    name: String,
    items: Vec<EnvironmentItem>,
}

#[derive(Deserialize)]
struct EnvironmentId {
    id: String,
}

fn no_environment() -> RpcError {
    error("not_found", "O ambiente não existe mais.")
}

fn is_busy() -> RpcError {
    error(
        "environment_busy",
        "Espere o ambiente terminar de iniciar ou de parar.",
    )
}

fn ready_limit() -> Duration {
    env_ms("TERMO_READY_LIMIT_MS").unwrap_or(READY_LIMIT)
}

impl State {
    /// Only with the services that exist.
    pub(super) fn environments(&self) -> Vec<Environment> {
        let services = self.services();
        let exists = |item: &EnvironmentItem| match &item.target {
            ItemTarget::Service { service_id } => {
                services.iter().any(|service| service.id == *service_id)
            }
            ItemTarget::Container { .. } => true,
        };
        let all = self.environments.all.iter();
        all.map(|environment| with_items(environment, exists))
            .collect()
    }

    /// Those without the services that are being removed, if any has them.
    pub(super) fn environments_without(&self, services: &[String]) -> Option<Vec<Environment>> {
        let stays = |item: &EnvironmentItem| match &item.target {
            ItemTarget::Service { service_id } => !services.contains(service_id),
            ItemTarget::Container { .. } => true,
        };
        let all = &self.environments.all;
        let left: Vec<_> = all.iter().map(|each| with_items(each, stays)).collect();
        (left != *all).then_some(left)
    }

    fn containers_of<'a>(
        environments: impl Iterator<Item = &'a Environment>,
    ) -> impl Iterator<Item = &'a EnvironmentItem> {
        let items = environments.flat_map(|environment| &environment.items);
        items.filter(|item| matches!(item.target, ItemTarget::Container { .. }))
    }

    /// Whether any environment has containers, or only one that is under way.
    pub(super) fn uses_containers(&self, under_way: bool) -> bool {
        let runs = &self.environments.runs;
        let all = self.environments.all.iter().filter(|environment| {
            let run = runs.get(&environment.id);
            !under_way || run.is_some_and(|run| run.phase != Phase::Idle)
        });
        Self::containers_of(all).next().is_some()
    }

    /// Whether an environment has this container.
    pub(super) fn is_in_environment(&self, found: &Found) -> bool {
        Self::containers_of(self.environments.all.iter())
            .any(|item| self.is_target(&item.target, found))
    }

    fn place(&self, folder: &str, files: &[String]) -> Place {
        let mut places = self.environments.places.iter();
        let known = places.find(|place| place.folder == folder && place.files == files);
        known.cloned().unwrap_or_else(|| {
            Place::new(folder, files, |path| path.to_string_lossy().into_owned())
        })
    }

    pub(super) fn is_target(&self, target: &ItemTarget, found: &Found) -> bool {
        match target {
            ItemTarget::Container {
                folder,
                files,
                service,
            } => found.container.service == *service && self.place(folder, files).has(found),
            ItemTarget::Service { .. } => false,
        }
    }

    /// The container of an item. There may be more than one of it, and then those
    /// that run come first.
    fn found(&self, target: &ItemTarget) -> Option<&Found> {
        let known = self.known_containers().iter();
        let mut ours: Vec<_> = known
            .filter(|found| self.is_target(target, found))
            .collect();
        ours.sort_by_key(|found| !found.container.state.is_active());
        ours.first().copied()
    }

    /// Whether `new` is the same service of Compose with the right files: nothing
    /// was ever found with those of `old`.
    pub(super) fn is_corrected_by(&self, old: &ItemTarget, new: &ItemTarget) -> bool {
        let real = |target: &ItemTarget| match target {
            ItemTarget::Container {
                folder,
                files,
                service,
            } => Some((self.place(folder, files).place, service.clone())),
            ItemTarget::Service { .. } => None,
        };
        let known = real(old);
        known.is_some() && known == real(new) && self.found(old).is_none()
    }

    pub(super) fn is_same(&self, a: &ItemTarget, b: &ItemTarget) -> bool {
        if a == b {
            return true;
        }
        match (a, b) {
            (
                ItemTarget::Container {
                    folder,
                    files,
                    service,
                },
                ItemTarget::Container {
                    folder: other_folder,
                    files: other_files,
                    service: other,
                },
            ) if service == other => {
                let (place, other) = (
                    self.place(folder, files),
                    self.place(other_folder, other_files),
                );
                let same = (place.place, place.sources) == (other.place, other.sources);
                let docker = |target| self.found(target).map(|found| &found.docker);
                same || docker(a).is_some_and(|id| docker(b) == Some(id))
            }
            _ => false,
        }
    }

    /// How the person calls it.
    pub(super) fn item_name(&self, item: &EnvironmentItem) -> String {
        match &item.target {
            ItemTarget::Service { service_id } => {
                let service = self.service(service_id).ok();
                service.map_or(item.key.clone(), |service| service.name.clone())
            }
            ItemTarget::Container { service, .. } => service.clone(),
        }
    }

    pub(super) fn service_entry(&self, service: &str) -> Option<&Entry> {
        let mut entries = self.sessions.values();
        entries.find(|entry| entry.info.service_id.as_deref() == Some(service))
    }

    /// `on` tells that it was started along with its environment, and then its
    /// end may be a failure. A container that stopped long ago is only stopped.
    fn real(&self, target: &ItemTarget, on: bool) -> Real {
        match target {
            ItemTarget::Service { service_id } => self.real_service(service_id),
            ItemTarget::Container { .. } => self.real_container(target, on),
        }
    }

    pub(super) fn real_service(&self, service: &str) -> Real {
        let entry = self.service_entry(service);
        let start = self.starts.get(service);
        if start.is_some_and(|start| start.cancelled) {
            return Real::Ending;
        }
        match entry {
            Some(entry) if entry.info.status == SessionStatus::Running => {
                if entry.info.stopping {
                    Real::Ending
                } else {
                    match entry.look {
                        Look::Ready => Real::Up,
                        Look::Late => Real::Unwell,
                        Look::Unknown | Look::Looking => Real::Coming,
                    }
                }
            }
            _ if start.is_some() => Real::Coming,
            Some(entry) if !entry.info.stopped => Real::Broken(ended_with(entry.info.exit_code)),
            _ => Real::Down,
        }
    }

    fn real_container(&self, target: &ItemTarget, on: bool) -> Real {
        let Some(found) = self.found(target) else {
            // Nothing is known of it, and it was there.
            let problem = self.docker_problem().filter(|_| on);
            return problem.map_or(Real::Down, |problem| Real::Broken(problem.clone()));
        };
        let container = &found.container;
        if container.state.is_active() && self.is_ending(&container.id) {
            return Real::Ending;
        }
        match (container.state, container.health) {
            (ContainerState::Exited, _) => {
                let clean = container
                    .exit_code
                    .is_none_or(|code| CLEAN_EXITS.contains(&code));
                if clean || !on || self.was_stopped(&container.id) {
                    Real::Down
                } else {
                    Real::Broken(ended_with(container.exit_code))
                }
            }
            (ContainerState::Running, None | Some(Health::Healthy)) => Real::Up,
            (ContainerState::Running, Some(Health::Unhealthy)) => Real::Unwell,
            _ => Real::Coming,
        }
    }

    /// Advances everything that can. The result is to be done without the lock.
    fn step_environments(&mut self) -> Vec<Task> {
        let mut tasks = Vec::new();
        for environment in self.environments() {
            // Out of the state meanwhile, to change both.
            let Some(mut run) = self.environments.runs.remove(&environment.id) else {
                continue;
            };
            match run.phase {
                Phase::Idle => self.step_idle(&environment, &mut run),
                Phase::Starting => while self.step_start(&environment, &mut run, &mut tasks) {},
                Phase::Stopping => while self.step_stop(&environment, &mut run, &mut tasks) {},
            }
            let busy = environment.items.iter().any(|item| {
                run.busy.contains(&item.key)
                    || matches!(
                        run.step(&item.key),
                        Step::Waiting
                            | Step::Launching { .. }
                            | Step::Started { .. }
                            | Step::Leaving
                            | Step::Stopping
                    )
            });
            if !busy {
                run.phase = Phase::Idle;
            }
            self.environments.runs.insert(environment.id, run);
        }
        tasks
    }

    /// Forgets the failures that are in the past.
    fn step_idle(&self, environment: &Environment, run: &mut Run) {
        for item in &environment.items {
            let real = self.real(&item.target, run.on);
            let past = match run.step(&item.key) {
                // Until something else is known about it.
                Step::Failed {
                    stops: true, runs, ..
                } => self.sees_containers() && (!runs || real.is_down()),
                Step::Failed { runs: true, .. } => !matches!(real, Real::Coming | Real::Unwell),
                Step::Failed { .. } | Step::Blocked { .. } => !real.is_down(),
                Step::Kept { .. } => {
                    real.is_down() && self.user_of(&item.target, &environment.id).is_none()
                }
                Step::Finished => real != Real::Down,
                _ => false,
            };
            if past {
                run.steps.remove(&item.key);
            } else if self.has_finished(run, item, &real) {
                run.steps.insert(item.key.clone(), Step::Finished);
            }
        }
    }

    /// Returns whether anything changed, which may matter to the other items.
    fn step_start(&self, environment: &Environment, run: &mut Run, tasks: &mut Vec<Task>) -> bool {
        let mut changed = false;
        for item in &environment.items {
            let real = self.real(&item.target, true);
            let started = |fresh| Step::Started {
                at: Instant::now(),
                fresh,
            };
            let next = match run.step(&item.key) {
                // What it was doing before has to end.
                Step::Waiting if run.busy.contains(&item.key) => continue,
                Step::Waiting => match real {
                    Real::Up => Step::Done,
                    Real::Coming | Real::Unwell => started(false),
                    Real::Ending => continue,
                    Real::Down | Real::Broken(_) => match self.needs(environment, run, item) {
                        Needs::Wait => continue,
                        Needs::Never(detail) => Step::Blocked { detail },
                        Needs::Ready => {
                            let what = match &item.target {
                                ItemTarget::Service { service_id } => {
                                    What::StartService(service_id.clone())
                                }
                                target => What::StartContainer(target.clone()),
                            };
                            tasks.push(run.task(environment, item, what));
                            run.launched.insert(item.key.clone());
                            Step::Launching { note: None }
                        }
                    },
                },
                Step::Started { at, fresh } => match real {
                    // It is still to end.
                    Real::Up | Real::Coming if self.is_one_shot(&item.target) => {
                        if at.elapsed() < ready_limit() {
                            continue;
                        }
                        Step::Failed {
                            detail: self.too_late(item, &real),
                            code: Some("timeout".into()),
                            runs: true,
                            stops: false,
                        }
                    }
                    Real::Up if !fresh || at.elapsed() >= SETTLE || self.tells_health(item) => {
                        Step::Done
                    }
                    Real::Up => continue,
                    Real::Coming | Real::Unwell if at.elapsed() < ready_limit() => continue,
                    Real::Coming | Real::Unwell => Step::Failed {
                        detail: self.too_late(item, &real),
                        code: Some("timeout".into()),
                        runs: true,
                        stops: false,
                    },
                    Real::Ending => continue,
                    Real::Down if self.has_finished(run, item, &real) => Step::Finished,
                    Real::Down | Real::Broken(_) => Step::Done,
                },
                // Before anybody asked whether it was ready, or right after.
                Step::Done if self.has_finished(run, item, &real) => Step::Finished,
                // It was started again.
                Step::Done if matches!(real, Real::Coming | Real::Unwell) => started(false),
                _ => continue,
            };
            run.steps.insert(item.key.clone(), next);
            changed = true;
        }
        changed
    }

    /// Whether it ended by itself, without a failure, after it was launched along
    /// with its environment. A service should not have.
    fn has_finished(&self, run: &Run, item: &EnvironmentItem, real: &Real) -> bool {
        let known = matches!(run.step(&item.key), Step::Done | Step::Started { .. });
        let ours = run.launched.contains(&item.key) || self.is_one_shot(&item.target);
        let ended = known && run.on && ours && *real == Real::Down;
        ended
            && self.found(&item.target).is_some_and(|found| {
                found.container.exit_code == Some(0) && !self.was_stopped(&found.container.id)
            })
    }

    fn is_one_shot(&self, target: &ItemTarget) -> bool {
        let ItemTarget::Container {
            folder,
            files,
            service,
        } = target
        else {
            return false;
        };
        let place = self.place(folder, files).place;
        self.environments
            .one_shots
            .contains(&(place, service.clone()))
    }

    /// Whether nothing else has to be waited for once it is up.
    fn tells_health(&self, item: &EnvironmentItem) -> bool {
        // A service is only up once it was looked at.
        matches!(item.target, ItemTarget::Service { .. })
            || self
                .found(&item.target)
                .is_some_and(|found| found.container.health.is_some())
    }

    fn too_late(&self, item: &EnvironmentItem, real: &Real) -> Text {
        let limit = ready_limit().as_secs();
        let not_ready = || ("Não ficou pronto".to_owned(), "It was not ready".to_owned());
        let (pt, en) = match &item.target {
            ItemTarget::Service { service_id } => {
                let service = self.service(service_id).ok();
                match service.and_then(|service| service.port) {
                    Some(port) => (
                        format!("Não abriu a porta {port}"),
                        format!("It did not open the port {port}"),
                    ),
                    None => not_ready(),
                }
            }
            target if self.is_one_shot(target) => (
                "Não terminou".into(),
                "It is one that has to end, and it did not".into(),
            ),
            ItemTarget::Container { .. } if *real == Real::Unwell || self.tells_health(item) => {
                ("Não ficou saudável".into(), "It was not healthy".into())
            }
            ItemTarget::Container { .. } => not_ready(),
        };
        say(
            format!("{pt} em {limit} segundos."),
            format!("{en} in {limit} seconds."),
        )
    }

    fn needs(&self, environment: &Environment, run: &Run, item: &EnvironmentItem) -> Needs {
        let mut wait = false;
        for key in &item.needs {
            let mut items = environment.items.iter();
            let Some(needed) = items.find(|item| item.key == *key) else {
                continue;
            };
            let real = self.real(&needed.target, true);
            let why = match run.step(key) {
                Step::Failed { .. } | Step::Blocked { .. } if real == Real::Up => continue,
                Step::Failed { .. } => ("falhou", "failed"),
                Step::Blocked { .. } => ("não iniciou", "did not start"),
                Step::Finished => continue,
                Step::Done if real == Real::Up => continue,
                Step::Done => match real {
                    Real::Broken(_) => ("falhou", "failed"),
                    Real::Down => ("parou", "stopped"),
                    _ => {
                        wait = true;
                        continue;
                    }
                },
                _ => {
                    wait = true;
                    continue;
                }
            };
            let name = self.item_name(needed);
            return Needs::Never(say(
                format!("Precisa de {name}, que {}.", why.0),
                format!("It needs {name}, which {}.", why.1),
            ));
        }
        if wait { Needs::Wait } else { Needs::Ready }
    }

    /// Like [`step_start`](Self::step_start), the other way around.
    fn step_stop(
        &mut self,
        environment: &Environment,
        run: &mut Run,
        tasks: &mut Vec<Task>,
    ) -> bool {
        let mut changed = false;
        for item in &environment.items {
            let real = self.real(&item.target, false);
            let next = match run.step(&item.key) {
                Step::Leaving if run.busy.contains(&item.key) => continue,
                // What is known of a container may be old: its task looks first.
                Step::Leaving
                    if real.is_down() && matches!(item.target, ItemTarget::Service { .. }) =>
                {
                    Step::Done
                }
                Step::Leaving => {
                    let mut others = environment.items.iter();
                    let needed = others.any(|other| {
                        other.needs.contains(&item.key)
                            && matches!(run.step(&other.key), Step::Leaving | Step::Stopping)
                    });
                    if needed {
                        continue;
                    }
                    match &item.target {
                        ItemTarget::Service { service_id } => {
                            // Somebody may have begun to use it since.
                            if let Some(detail) = self.kept(environment, run, item) {
                                Step::Kept { detail }
                            } else {
                                self.stop_service(service_id);
                                Step::Stopping
                            }
                        }
                        target => {
                            // It may be long until the other one lets it be looked at.
                            let kept = self.sees_containers();
                            let kept = kept.then(|| self.kept(environment, run, item));
                            if let Some(detail) = kept.flatten() {
                                Step::Kept { detail }
                            } else {
                                let what = What::StopContainer(target.clone());
                                tasks.push(run.task(environment, item, what));
                                Step::Stopping
                            }
                        }
                    }
                }
                // One that runs again was started by somebody.
                Step::Stopping
                    if matches!(item.target, ItemTarget::Service { .. })
                        && real != Real::Ending =>
                {
                    Step::Done
                }
                _ => continue,
            };
            run.steps.insert(item.key.clone(), next);
            changed = true;
        }
        changed
    }

    /// The environment that does not let another one stop this.
    fn user_of(&self, target: &ItemTarget, except: &str) -> Option<String> {
        let users = self.environments().into_iter().filter(|environment| {
            let run = self.environments.runs.get(&environment.id);
            let in_use = run.is_some_and(|run| match run.phase {
                Phase::Starting => true,
                Phase::Stopping => false,
                Phase::Idle => {
                    let runs = |item: &EnvironmentItem| {
                        let is_container = matches!(item.target, ItemTarget::Container { .. });
                        !self.real(&item.target, true).is_down()
                            // It may be, for all that is known.
                            || is_container && !self.sees_containers()
                    };
                    run.on && environment.items.iter().any(runs)
                }
            });
            in_use && environment.id != except
        });
        let mut users = users.filter(|environment| {
            let mut items = environment.items.iter();
            items.any(|item| self.is_same(&item.target, target))
        });
        users.next().map(|environment| environment.name)
    }

    /// Why an item that is about to stop is not to, if there is a reason: another
    /// environment uses it, or something here that needs it and goes on running.
    /// Those that need it were decided before.
    fn kept(&self, environment: &Environment, run: &Run, item: &EnvironmentItem) -> Option<Text> {
        if let Some(user) = self.user_of(&item.target, &environment.id) {
            return Some(say(
                format!("Em uso pelo ambiente {user}."),
                format!("In use by the environment {user}."),
            ));
        }
        let mut others = environment.items.iter();
        let other = others.find(|other| {
            other.needs.contains(&item.key) && matches!(run.step(&other.key), Step::Kept { .. })
        })?;
        let name = self.item_name(other);
        Some(match self.user_behind(environment, other) {
            Some(user) => say(
                format!("{name} precisa dele e está em uso pelo ambiente {user}."),
                format!("{name} needs it, and is in use by the environment {user}."),
            ),
            None => say(
                format!("{name} precisa dele e continua rodando."),
                format!("{name} needs it, and goes on running."),
            ),
        })
    }

    /// Who uses an item, or else something that needs it.
    fn user_behind(&self, environment: &Environment, item: &EnvironmentItem) -> Option<String> {
        self.user_of(&item.target, &environment.id).or_else(|| {
            let others = environment.items.iter();
            let mut others = others.filter(|other| other.needs.contains(&item.key));
            others.find_map(|other| self.user_behind(environment, other))
        })
    }

    /// The steps to stop it, which already leave out what another one uses. It is
    /// looked at again before each one stops.
    fn steps_to_stop(&self, environment: &Environment) -> BTreeMap<String, Step> {
        let mut run = Run::default();
        let steps = environment.items.iter();
        run.steps = steps
            .map(|item| (item.key.clone(), Step::Leaving))
            .collect();
        loop {
            let mut items = environment.items.iter();
            let found = items.find_map(|item| {
                let is_known = match item.target {
                    ItemTarget::Service { .. } => true,
                    ItemTarget::Container { .. } => self.sees_containers(),
                };
                let stays = is_known
                    && run.step(&item.key) == Step::Leaving
                    && !self.real(&item.target, false).is_down();
                let detail = stays.then(|| self.kept(environment, &run, item))??;
                Some((item.key.clone(), Step::Kept { detail }))
            });
            let Some((key, step)) = found else {
                return run.steps;
            };
            run.steps.insert(key, step);
        }
    }

    /// Of all the environments.
    pub(super) fn progress(&self) -> Vec<Progress> {
        let all = self.environments();
        all.iter().map(|each| self.progress_of(each)).collect()
    }

    fn progress_of(&self, environment: &Environment) -> Progress {
        let idle = Run::default();
        let run = self.environments.runs.get(&environment.id).unwrap_or(&idle);
        let items = environment.items.iter().map(|item| {
            let (state, detail, code) = self.item_progress(run, item);
            let is_container = matches!(item.target, ItemTarget::Container { .. });
            let found = || {
                self.found(&item.target)
                    .map(|found| found.container.id.clone())
            };
            ItemProgress {
                key: item.key.clone(),
                state,
                detail: detail.map(|detail| detail.pt),
                code,
                container: is_container.then(found),
            }
        });
        Progress {
            id: environment.id.clone(),
            phase: run.phase,
            items: items.collect(),
        }
    }

    fn item_progress(
        &self,
        run: &Run,
        item: &EnvironmentItem,
    ) -> (ItemState, Option<Text>, Option<String>) {
        let real = self.real(&item.target, run.on);
        let step = run.step(&item.key);
        match step {
            Step::Waiting => return (ItemState::Waiting, None, None),
            Step::Launching { note } => return (ItemState::Starting, note, None),
            Step::Started { .. } => return (ItemState::Starting, None, None),
            Step::Failed { detail, code, .. } => return (ItemState::Failed, Some(detail), code),
            Step::Blocked { detail } => return (ItemState::Blocked, Some(detail), None),
            Step::Finished if real == Real::Down => {
                let detail = say("Terminou.", "It finished.");
                return (ItemState::Stopped, Some(detail), Some("finished".into()));
            }
            _ => {}
        }
        let is_down = real.is_down();
        let (state, detail) = match real {
            Real::Up | Real::Ending if step == Step::Stopping || real == Real::Ending => {
                (ItemState::Ready, Some(say("Parando.", "Stopping.")))
            }
            Real::Up | Real::Ending => (ItemState::Ready, None),
            Real::Coming => (ItemState::Starting, None),
            Real::Unwell => {
                let detail = match item.target {
                    ItemTarget::Service { .. } => self.too_late(item, &real),
                    ItemTarget::Container { .. } => say(
                        "O contêiner não está saudável.",
                        "The container is not healthy.",
                    ),
                };
                (ItemState::Failed, Some(detail))
            }
            Real::Broken(detail) => (ItemState::Failed, Some(detail)),
            Real::Down => {
                let is_container = matches!(item.target, ItemTarget::Container { .. });
                let problem = self.docker_problem().filter(|_| is_container);
                (ItemState::Stopped, problem.cloned())
            }
        };
        let kept = match step {
            Step::Kept { detail } if !is_down => Some(detail),
            _ => None,
        };
        (state, kept.or(detail), None)
    }

    /// Announces what changed.
    pub(super) fn show_environments(&mut self) {
        let list = self.environments();
        if list != self.environments.listed {
            self.broadcast("environments.updated", json!({"environments": list}));
        }
        let progress: Vec<_> = list.iter().map(|each| self.progress_of(each)).collect();
        for each in &progress {
            if !self.environments.progress.contains(each) {
                self.broadcast("environment.progress", each);
            }
        }
        self.environments.listed = list;
        self.environments.progress = progress;
    }

    /// A service that was about to start did not, and has no session to tell it.
    pub(super) fn service_failed(&mut self, service: &str, failure: &RpcError) {
        for environment in self.environments() {
            let ours = |item: &&EnvironmentItem| matches!(&item.target, ItemTarget::Service { service_id } if service_id == service);
            let item = environment.items.iter().find(ours);
            let run = self.environments.runs.get_mut(&environment.id);
            if let (Some(item), Some(run)) = (item, run)
                && matches!(run.step(&item.key), Step::Started { .. })
            {
                let failed = Step::failed(in_english(failure));
                run.steps.insert(item.key.clone(), failed);
            }
        }
    }

    fn lock_of(&mut self, what: String) -> Arc<tokio::sync::Mutex<()>> {
        let locks = &mut self.environments.locks;
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        locks.entry(what).or_default().clone()
    }

    /// Begins a start or a stop, in place of what was under way.
    fn begin(&mut self, id: &str, phase: Phase, steps: BTreeMap<String, Step>) -> u64 {
        let environments = &mut self.environments;
        environments.turn += 1;
        let run = environments.runs.entry(id.into()).or_default();
        run.cancel.cancel();
        run.phase = phase;
        run.on = phase == Phase::Starting;
        run.steps = steps;
        run.launched.clear();
        run.turn = environments.turn;
        run.turn
    }
}

impl Run {
    fn step(&self, key: &str) -> Step {
        self.steps.get(key).cloned().unwrap_or(Step::Done)
    }

    fn task(&mut self, environment: &Environment, item: &EnvironmentItem, what: What) -> Task {
        self.busy.insert(item.key.clone());
        Task {
            environment: environment.id.clone(),
            key: item.key.clone(),
            turn: self.turn,
            cancel: self.cancel.clone(),
            what,
        }
    }
}

/// The messages of a request are only for the person.
pub(super) fn in_english(failure: &RpcError) -> Text {
    let en = match failure.code {
        "cwd_missing" => "The folder does not exist.".to_owned(),
        "invalid_params" => "The folder is outside of the project.".to_owned(),
        "not_found" => "It does not exist anymore.".to_owned(),
        "service_stopped" => "It was stopped before it started.".to_owned(),
        "folder_moved" => "Its folder leads elsewhere now.".to_owned(),
        _ => failure.message.clone(),
    };
    say(&*failure.message, en)
}

fn ended_with(code: Option<i32>) -> Text {
    match code {
        Some(code) => say(
            format!("Encerrado com código {code}."),
            format!("It ended with the code {code}."),
        ),
        None => say("Encerrado.", "It ended."),
    }
}

/// Only with the items that stay, and without the needs of the others.
fn with_items(environment: &Environment, stays: impl Fn(&EnvironmentItem) -> bool) -> Environment {
    let items = environment.items.iter().filter(|item| stays(item));
    let mut items: Vec<_> = items.cloned().collect();
    if items.len() < environment.items.len() {
        let keys: BTreeSet<String> = items.iter().map(|item| item.key.clone()).collect();
        for item in &mut items {
            item.needs.retain(|need| keys.contains(need));
        }
    }
    Environment {
        items,
        ..environment.clone()
    }
}

/// Who has a port that a service expects, for the person. `None` if it is free.
fn who_has(
    port: u16,
    services: &[(String, Arc<Terminal>)],
    containers: &[(String, Vec<u16>)],
) -> Option<Text> {
    let holder = monitor::holder(port)?;
    let mut table = Table::read();
    let mut services = services.iter().filter(|(_, terminal)| {
        let members = terminal.pty.members(&mut table).unwrap_or_default();
        let mut pids = members.iter().map(|(pid, _)| pid.as_raw_nonzero().get());
        pids.any(|pid| holder.pids.contains(&pid))
    });
    let mut containers = containers.iter().filter(|(_, ports)| ports.contains(&port));
    let who = if let Some((name, _)) = services.next() {
        (
            format!(" pelo serviço {name}"),
            format!(" by the service {name}"),
        )
    } else if let Some((name, _)) = containers
        .next()
        .filter(|_| holder.is_docker || holder.pids.is_empty())
    {
        (
            format!(" pelo contêiner {name}"),
            format!(" by the container {name}"),
        )
    } else if holder.is_docker {
        (
            " por um contêiner do Docker".into(),
            " by a container of Docker".into(),
        )
    } else if let (Some(name), Some(pid)) = (holder.name, holder.pids.first()) {
        (
            format!(" por {name} (processo {pid})"),
            format!(" by {name} (process {pid})"),
        )
    } else {
        (" por outro programa".into(), " by another program".into())
    };
    Some(say(
        format!("A porta {port} já está em uso{}.", who.0),
        format!("The port {port} is already in use{}.", who.1),
    ))
}

/// Whether these still are the real paths, as they were when the person saw them.
pub(super) async fn stays(folder: &str, files: &[String]) -> bool {
    let paths: Vec<String> = files.iter().cloned().chain([folder.to_owned()]).collect();
    let look = move || {
        let mut paths = paths.iter();
        paths.all(|path| real_path(Path::new(path)) == *path)
    };
    blocking(look).await.unwrap_or(false)
}

fn moved(folder: &str) -> Text {
    say(
        format!("A pasta {folder} agora leva a outro lugar."),
        format!("The folder {folder} leads elsewhere now."),
    )
}

fn full_paths(folder: &str, files: &[String]) -> Vec<String> {
    let files = files.iter().map(|file| Path::new(folder).join(file));
    files
        .map(|file| file.to_string_lossy().into_owned())
        .collect()
}

/// Waits for something that changes nothing by itself.
async fn or_cancelled<T>(
    stop: &CancellationToken,
    wait: impl Future<Output = T>,
) -> Result<T, Text> {
    let result = stop.run_until_cancelled(wait).await;
    result.ok_or_else(|| Failure::Cancelled.text())
}

/// Compose is getting an image, or it is not anymore.
fn is_downloading(line: &str) -> Option<bool> {
    let mut words = line.split_whitespace();
    words.find_map(|word| match word {
        "Pulling" | "Downloading" | "Extracting" | "Verifying" => Some(true),
        "Pulled" | "Creating" | "Created" | "Starting" | "Started" => Some(false),
        _ => None,
    })
}

impl Registry {
    /// To be called after anything that may matter to an environment.
    pub(super) fn mind_environments(self: &Arc<Self>, state: &mut State) {
        for task in state.step_environments() {
            tokio::spawn(self.clone().run_task(task));
        }
        self.look_at_services(state);
        self.follow_containers(state);
        state.show_environments();
        state.mind_requests();
    }

    /// Minds it for as long as it is under way: not everything that matters is
    /// told, such as the time.
    async fn tend(self: Arc<Self>, id: String, turn: u64) {
        // Not idle meanwhile, even without a window.
        let _process = self.processes.enter();
        loop {
            {
                let mut state = lock(&self.state);
                self.mind_environments(&mut state);
                let run = state.environments.runs.get(&id);
                let ours = run.is_some_and(|run| run.turn == turn && run.phase != Phase::Idle);
                if !ours || state.shutting_down {
                    return;
                }
            }
            tokio::time::sleep(TICK).await;
        }
    }

    async fn run_task(self: Arc<Self>, task: Task) {
        let failed = |detail, runs, stops| Step::Failed {
            detail,
            code: Some("docker_failed".into()),
            runs,
            stops,
        };
        let step = match &task.what {
            What::StartService(service) => return self.launch_item(&task, service).await,
            What::StartContainer(target) => match self.start_item(&task, target).await {
                Ok(()) => Step::Started {
                    at: Instant::now(),
                    fresh: true,
                },
                Err(detail) => failed(detail, false, false),
            },
            What::StopContainer(target) => match self.stop_item(&task, target).await {
                Ok(step) => step,
                Err((detail, runs)) => failed(detail, runs, true),
            },
        };
        let mut state = lock(&self.state);
        self.finish_task(&mut state, &task, step);
    }

    fn finish_task(self: &Arc<Self>, state: &mut State, task: &Task, step: Step) {
        if let Some(run) = state.environments.runs.get_mut(&task.environment) {
            run.busy.remove(&task.key);
            if run.turn == task.turn {
                run.steps.insert(task.key.clone(), step);
            }
        }
        self.mind_environments(state);
    }

    /// Starts a service, unless somebody has the port that it expects.
    async fn launch_item(self: &Arc<Self>, task: &Task, service: &str) {
        let (port, services, containers) = {
            let state = lock(&self.state);
            let port = state.service(service).ok().and_then(|each| each.port);
            let entries = state
                .sessions
                .values()
                .filter(|entry| entry.is_live_service());
            let services = entries.map(|entry| (entry.info.title.clone(), entry.terminal.clone()));
            let known = state
                .known_containers()
                .iter()
                .map(|found| &found.container);
            let known = known.map(|each| (each.service.clone(), each.ports.clone()));
            (
                port,
                services.collect::<Vec<_>>(),
                known.collect::<Vec<_>>(),
            )
        };
        let taken = match port {
            Some(port) => blocking(move || who_has(port, &services, &containers)).await,
            None => Ok(None),
        };
        let mut state = lock(&self.state);
        let run = state.environments.runs.get(&task.environment);
        if run.is_none_or(|run| run.turn != task.turn) {
            return self.finish_task(&mut state, task, Step::Done);
        }
        // Somebody else may have started it since, and then the port is its own.
        let runs = !state.real_service(service).is_down();
        let step = match taken {
            Ok(Some(detail)) if !runs => Step::Failed {
                detail,
                code: Some("port_in_use".into()),
                runs: false,
                stops: false,
            },
            _ => {
                let last = state.service_entry(service);
                let (cols, rows) = last.map_or(SIZE, |entry| (entry.info.cols, entry.info.rows));
                match self.request_start(&mut state, service, (cols, rows), false, None) {
                    Ok(_) => Step::Started {
                        at: Instant::now(),
                        fresh: true,
                    },
                    Err(failure) => Step::failed(in_english(&failure)),
                }
            }
        };
        self.finish_task(&mut state, task, step);
    }

    /// Asks Docker for the containers, and tells everybody.
    pub(super) async fn look_at_containers(&self, stop: &CancellationToken) -> Result<(), Text> {
        let known = self.docker.list(stop).await;
        let known = known.map_err(|failure| failure.text())?;
        lock(&self.state).know_containers(known);
        Ok(())
    }

    async fn start_item(self: &Arc<Self>, task: &Task, target: &ItemTarget) -> Result<(), Text> {
        let result = self.bring_up(task, target).await;
        if task.cancel.is_cancelled() {
            // It may have started all the same, and then it is to be stopped.
            let _ = self.look_at_containers(&self.docker.token()).await;
        }
        result
    }

    async fn bring_up(self: &Arc<Self>, task: &Task, target: &ItemTarget) -> Result<(), Text> {
        let ItemTarget::Container {
            folder,
            files,
            service,
        } = target
        else {
            return Ok(());
        };
        let stop = &task.cancel;
        or_cancelled(stop, self.docker.settled()).await?;
        let vetted = lock(&self.state).is_vetted(folder, files);
        if vetted && !stays(folder, files).await {
            return Err(moved(folder));
        }
        let (place, own) = {
            let mut state = lock(&self.state);
            let place = state.place(folder, files);
            let own = state.lock_of(format!("{}\n{service}", place.place));
            (place, own)
        };
        let _own = or_cancelled(stop, own.lock()).await?;
        self.learn_one_shots(target, &place, stop).await;
        self.look_at_containers(stop).await?;
        let (found, sibling) = {
            let state = lock(&self.state);
            let mut known = state.known_containers().iter();
            let sibling = known.find(|found| place.has(found)).cloned();
            (state.found(target).cloned(), sibling)
        };
        match found {
            Some(found) if found.container.state.is_active() => return Ok(()),
            // Not with Compose, which may also change its networks if the file
            // is not the same anymore, and stop others for that.
            Some(found) => {
                lock(&self.state).expect_running(&found.container.id);
                let started = self.docker.act(&["start", &found.docker]).await;
                started.map_err(|failure| failure.text())?;
            }
            None => {
                self.create(task, target, &place, sibling).await?;
            }
        }
        self.look_at_containers(stop).await?;
        let state = lock(&self.state);
        if state.found(target).is_some() {
            return Ok(());
        }
        let mut known = state.known_containers().iter();
        let other =
            known.any(|found| found.place == place.place && found.container.service == *service);
        Err(if other {
            say(
                format!("O contêiner de {service} foi criado com outros arquivos do Compose."),
                format!("The container of {service} was created with other Compose files."),
            )
        } else {
            say(
                format!("O Compose não criou o contêiner de {service}."),
                format!("Compose did not create the container of {service}."),
            )
        })
    }

    /// Without an answer nothing waits for an end that it does not know about.
    async fn learn_one_shots(&self, target: &ItemTarget, place: &Place, stop: &CancellationToken) {
        let ItemTarget::Container { folder, files, .. } = target else {
            return;
        };
        let files = full_paths(folder, files);
        let source = Source {
            project: None,
            folder,
            files: &files,
        };
        if let Ok(found) = self.docker.one_shots(&source, stop).await {
            let known = &mut lock(&self.state).environments.one_shots;
            known.retain(|(folder, _)| *folder != place.place);
            known.extend(found.into_iter().map(|name| (place.place.clone(), name)));
        }
    }

    /// `sibling` is another container of the same files.
    async fn create(
        self: &Arc<Self>,
        task: &Task,
        target: &ItemTarget,
        place: &Place,
        sibling: Option<Found>,
    ) -> Result<(), Text> {
        let ItemTarget::Container {
            folder,
            files,
            service,
        } = target
        else {
            return Ok(());
        };
        // The first one creates the network too. If more did it at a time, there
        // could be two with the same name.
        let project = lock(&self.state).lock_of(place.place.clone());
        let first = or_cancelled(&task.cancel, project.lock()).await?;
        let sibling = match sibling {
            Some(sibling) => Some(sibling),
            None => {
                self.look_at_containers(&task.cancel).await?;
                let state = lock(&self.state);
                let mut known = state.known_containers().iter();
                known.find(|found| place.has(found)).cloned()
            }
        };
        let _first = sibling.is_none().then_some(first);
        let files = full_paths(folder, files);
        let source = Source {
            project: sibling
                .as_ref()
                .map(|found| &*found.container.compose_project),
            folder,
            files: &files,
        };
        // Not even if the file changed, and it would change what they share.
        let others = sibling.as_ref().is_some_and(|sibling| {
            let state = lock(&self.state);
            let mut known = state.known_containers().iter();
            known.any(|found| {
                found.container.compose_project == sibling.container.compose_project
                    && found.container.state.is_active()
            })
        });
        if others {
            let harm = self.docker.harm_of_up(&source, service, &task.cancel);
            let harm = harm.await.map_err(|failure| failure.text())?;
            let Some(harm) = harm else {
                return Err(say(
                    format!(
                        "O Compose instalado não consegue verificar se iniciar {service} mexeria \
                         no que está rodando. Atualize o Compose ou crie o contêiner à mão."
                    ),
                    format!(
                        "The installed Compose cannot check whether starting {service} would \
                         touch what is running. Update Compose, or create the container by hand."
                    ),
                ));
            };
            if !harm.is_empty() {
                let harm = harm.into_iter().collect::<Vec<_>>().join(", ");
                return Err(say(
                    format!(
                        "O arquivo do Compose mudou, e criar {service} pararia ou refaria: \
                         {harm}. Aplique a mudança com o Compose no projeto inteiro antes."
                    ),
                    format!(
                        "The Compose file changed, and creating {service} would stop or \
                         recreate: {harm}. Apply the change to the whole project with Compose \
                         first."
                    ),
                ));
            }
        }
        let said = |line: &str| {
            if let Some(downloading) = is_downloading(line) {
                let note = downloading.then(|| say("Baixando a imagem.", "Downloading the image."));
                self.note(task, note);
            }
        };
        let created = self.docker.up(&source, service, &task.cancel, &said).await;
        created.map_err(|failure| failure.text())
    }

    fn note(&self, task: &Task, new: Option<Text>) {
        let mut state = lock(&self.state);
        let run = state.environments.runs.get_mut(&task.environment);
        if let Some(run) = run.filter(|run| run.turn == task.turn)
            && let Some(Step::Launching { note }) = run.steps.get_mut(&task.key)
            && *note != new
        {
            *note = new;
            state.show_environments();
        }
    }

    /// Returns where the item is then. A failure tells whether it was running.
    async fn stop_item(
        self: &Arc<Self>,
        task: &Task,
        target: &ItemTarget,
    ) -> Result<Step, (Text, bool)> {
        let ItemTarget::Container {
            folder,
            files,
            service,
        } = target
        else {
            return Ok(Step::Done);
        };
        self.docker.settled().await;
        let own = {
            let mut state = lock(&self.state);
            let place = state.place(folder, files);
            state.lock_of(format!("{}\n{service}", place.place))
        };
        let _own = own.lock().await;
        let stop = self.docker.token();
        let known = self.docker.list(&stop).await;
        let known = known.map_err(|failure| (failure.text(), false))?;
        let container = {
            let mut state = lock(&self.state);
            state.know_containers(known);
            let found = state.found(target).map(|found| found.container.clone());
            let Some(container) = found.filter(|container| container.state.is_active()) else {
                return Ok(Step::Done);
            };
            // From here on nobody takes it as running until it stopped.
            let kept = state.kept_now(&task.environment, &task.key);
            if let Some(detail) = kept {
                return Ok(Step::Kept { detail });
            }
            state.begin_end(&container.id);
            container
        };
        // The name of the project is enough, even if the files are gone.
        let args = ["compose", "-p", &container.compose_project, "stop", service];
        let stopped = self.docker.act(&args).await;
        let looked = self.look_at_containers(&stop).await;
        lock(&self.state).ended(&container.id);
        stopped.map_err(|failure| (failure.text(), true))?;
        looked.map_err(|detail| (detail, false))?;
        Ok(Step::Done)
    }

    /// Finds out when the services of the environments are ready.
    fn look_at_services(self: &Arc<Self>, state: &mut State) {
        let environments = state.environments.all.iter();
        let items = environments.flat_map(|environment| &environment.items);
        let mut services: BTreeSet<String> = items
            .filter_map(|item| match &item.target {
                ItemTarget::Service { service_id } => Some(service_id.clone()),
                ItemTarget::Container { .. } => None,
            })
            .collect();
        services.extend(state.services_to_look_at());
        for entry in state.sessions.values_mut() {
            let ours = entry.info.service_id.as_deref();
            if ours.is_some_and(|service| services.contains(service))
                && entry.is_live_service()
                && entry.look == Look::Unknown
            {
                entry.look = Look::Looking;
                tokio::spawn(self.clone().look_at_service(entry.terminal.clone()));
            }
        }
    }

    async fn look_at_service(self: Arc<Self>, terminal: Arc<Terminal>) {
        let start = Instant::now();
        while !terminal.pty.is_prepared() && start.elapsed() < PREPARE_LIMIT {
            tokio::time::sleep(PORT_CHECK / 4).await;
        }
        let mut settled = false;
        let look = loop {
            let port = {
                let state = lock(&self.state);
                let entry = state.sessions.get(&terminal.id);
                // Also if its service is gone.
                let Some(entry) = entry.filter(|entry| entry.is_live_service()) else {
                    return;
                };
                let service = entry.info.service_id.as_deref();
                let service = service.and_then(|service| state.service(service).ok());
                service.and_then(|service| service.port)
            };
            match port {
                None if settled => break Look::Ready,
                None => {
                    settled = true;
                    tokio::time::sleep(SETTLE).await;
                    continue;
                }
                Some(port) => {
                    let looked = terminal.clone();
                    let members = move || looked.pty.members(&mut Table::read());
                    let open = blocking(move || monitor::opens(port, members)).await;
                    if open.unwrap_or(false) {
                        break Look::Ready;
                    }
                }
            }
            if start.elapsed() > ready_limit() {
                break Look::Late;
            }
            let soon = start.elapsed() < SOON;
            tokio::time::sleep(if soon { PORT_CHECK } else { LATE_PORT_CHECK }).await;
        };
        let mut state = lock(&self.state);
        if let Some(entry) = state.sessions.get_mut(&terminal.id) {
            entry.look = look;
            self.mind_environments(&mut state);
        }
    }

    // Requests

    pub(super) async fn set_environment(
        self: &Arc<Self>,
        reply: &Reply<'_>,
        params: Value,
    ) -> Result<()> {
        let SetEnvironment {
            id,
            name,
            mut items,
        } = parse(params)?;
        let name = label(&name, "O nome do ambiente", MAX_NAME)?;
        for item in &mut items {
            let mut seen = BTreeSet::new();
            item.needs.retain(|need| seen.insert(need.clone()));
        }
        environment::check(&items).map_err(|failure| invalid(failure.pt))?;
        let wanted = items.clone();
        let places = blocking(move || find_places(wanted.iter())).await?;

        let _saving = self.saving.lock().await;
        let (new, all) = {
            let state = lock(&self.state);
            for item in &items {
                if let ItemTarget::Service { service_id } = &item.target {
                    state.service(service_id)?;
                }
            }
            let mut all = state.environments.all.clone();
            let new = if let Some(id) = id {
                let old = all.iter_mut().find(|environment| environment.id == id);
                let old = old.ok_or_else(no_environment)?;
                state.check_idle(&id)?;
                *old = Environment { id, name, items };
                old.clone()
            } else {
                let id = new_id(all.iter().map(|environment| &*environment.id));
                let new = Environment { id, name, items };
                all.push(new.clone());
                new
            };
            (new, all)
        };
        self.save_environments(all.clone()).await?;

        let mut state = lock(&self.state);
        // Nothing else changes them while `saving` is held.
        state.forget_vetted(&new);
        state.change_environments(all, places);
        self.mind_environments(&mut state);
        state.refresh_containers();
        reply.ok(new);
        Ok(())
    }

    pub(super) async fn remove_environment(
        self: &Arc<Self>,
        reply: &Reply<'_>,
        params: Value,
    ) -> Result<()> {
        let EnvironmentId { id } = parse(params)?;
        let _saving = self.saving.lock().await;
        let left = {
            let state = lock(&self.state);
            let mut left = state.environments.all.clone();
            left.retain(|environment| environment.id != id);
            if left.len() == state.environments.all.len() {
                return Err(no_environment());
            }
            state.check_idle(&id)?;
            left
        };
        self.save_environments(left.clone()).await?;

        let mut state = lock(&self.state);
        state.environments.all = left;
        if let Some(run) = state.environments.runs.remove(&id) {
            run.cancel.cancel();
        }
        self.mind_environments(&mut state);
        state.refresh_containers();
        reply.ok(json!({}));
        Ok(())
    }

    pub(super) async fn start_environment(
        self: &Arc<Self>,
        reply: &Reply<'_>,
        params: Value,
    ) -> Result<()> {
        let EnvironmentId { id } = parse(params)?;
        self.begin_environment(&id, |_| reply.ok(json!({}))).await
    }

    /// `begun` is called once nothing can fail anymore, before anything starts.
    pub(super) async fn begin_environment(
        self: &Arc<Self>,
        id: &str,
        begun: impl FnOnce(&mut State),
    ) -> Result<()> {
        let items = lock(&self.state).environment(id)?.items;
        // A link may lead somewhere else by now.
        let places = blocking(move || find_places(items.iter())).await?;

        let mut state = lock(&self.state);
        if state.shutting_down {
            return Err(ending());
        }
        let environment = state.environment(id)?;
        state.environments.learn(places);
        begun(&mut state);
        let run = state.environments.runs.get(id);
        if run.is_some_and(|run| run.phase == Phase::Starting) {
            return Ok(());
        }
        for item in &environment.items {
            if let ItemTarget::Service { service_id } = &item.target
                && let Some(entry) = state.session_of(service_id)
                && entry.look == Look::Late
            {
                entry.look = Look::Unknown;
            }
        }
        let keys = environment.items.iter().map(|item| item.key.clone());
        let steps = keys.map(|key| (key, Step::Waiting)).collect();
        let turn = state.begin(id, Phase::Starting, steps);
        if let Some(run) = state.environments.runs.get_mut(id) {
            run.cancel = self.docker.token();
        }
        tokio::spawn(self.clone().tend(id.into(), turn));
        self.mind_environments(&mut state);
        Ok(())
    }

    pub(super) fn stop_environment(
        self: &Arc<Self>,
        reply: &Reply<'_>,
        params: Value,
    ) -> Result<()> {
        let EnvironmentId { id } = parse(params)?;
        let mut state = lock(&self.state);
        state.environment(&id)?;
        reply.ok(json!({}));
        self.end_environment(&mut state, &id)
    }

    pub(super) fn end_environment(self: &Arc<Self>, state: &mut State, id: &str) -> Result<()> {
        let environment = state.environment(id)?;
        let run = state.environments.runs.get(id);
        if run.is_some_and(|run| run.phase == Phase::Stopping) {
            return Ok(());
        }
        let steps = state.steps_to_stop(&environment);
        let turn = state.begin(id, Phase::Stopping, steps);
        tokio::spawn(self.clone().tend(id.into(), turn));
        self.mind_environments(state);
        Ok(())
    }

    /// The caller holds `saving`.
    pub(super) async fn save_environments(&self, environments: Vec<Environment>) -> Result<()> {
        let store = self.environment_store.clone();
        blocking(move || store.save(environments))
            .await?
            .map_err(|failure| {
                log::write(format_args!("environments not saved: {failure}"));
                error(
                    "internal",
                    format!("Não foi possível salvar os ambientes: {failure}"),
                )
            })
    }

    /// Takes services that were removed out of the environments. The caller holds
    /// `saving`. A file that cannot be saved is no reason to have the services
    /// back: they do not show without it either.
    pub(super) async fn forget_services(&self, services: &[String]) {
        let left = lock(&self.state).environments_without(services);
        if let Some(left) = left {
            let _ = self.save_environments(left.clone()).await;
            lock(&self.state).environments.all = left;
        }
    }

    /// Goes on with what another engine was doing.
    pub(super) fn resume_environments(
        self: &Arc<Self>,
        state: &mut State,
        runs: BTreeMap<String, Run>,
        one_shots: BTreeSet<(String, String)>,
    ) {
        state.environments.one_shots = one_shots;
        for (id, mut run) in runs {
            for step in run.steps.values_mut() {
                // Their tasks are gone. Each one looks at how things are first.
                match step {
                    Step::Launching { .. } => *step = Step::Waiting,
                    Step::Stopping => *step = Step::Leaving,
                    _ => {}
                }
            }
            state.environments.turn += 1;
            run.turn = state.environments.turn;
            run.cancel = self.docker.token();
            if run.phase != Phase::Idle {
                tokio::spawn(self.clone().tend(id.clone(), run.turn));
            }
            state.environments.runs.insert(id, run);
        }
        self.mind_environments(state);
        state.refresh_containers();
        let ending = state.all_ending();
        if !ending.is_empty() {
            let registry = self.clone();
            let process = self.processes.enter();
            tokio::spawn(async move {
                let _process = process;
                registry.docker.settled().await;
                let _ = registry.look_at_containers(&registry.docker.token()).await;
                let mut state = lock(&registry.state);
                for container in ending {
                    state.ended(&container);
                }
                registry.mind_environments(&mut state);
            });
        }
    }
}

impl State {
    /// The caller holds `saving`, and has saved them.
    pub(super) fn change_environments(&mut self, all: Vec<Environment>, places: Vec<Place>) {
        let old = std::mem::replace(&mut self.environments.all, all);
        self.environments.learn(places);
        for (id, run) in &mut self.environments.runs {
            let target = |all: &[Environment], key: &str| {
                let environment = all.iter().find(|each| each.id == *id)?;
                let item = environment.items.iter().find(|item| item.key == key)?;
                Some(item.target.clone())
            };
            // What is known of an item is not about another one.
            run.steps.retain(|key, _| {
                let now = target(&self.environments.all, key);
                now.is_some() && now == target(&old, key)
            });
        }
    }

    /// The real path of the folder of a container, as far as it is known.
    pub(super) fn real_place(&self, folder: &str) -> String {
        let mut places = self.environments.places.iter();
        let known = places.find(|place| place.folder == folder);
        known.map_or(folder.into(), |place| place.place.clone())
    }

    pub(super) fn state_of_item(
        &self,
        environment: &Environment,
        item: &EnvironmentItem,
    ) -> (ItemState, Option<Text>) {
        let idle = Run::default();
        let run = self.environments.runs.get(&environment.id).unwrap_or(&idle);
        let (state, detail, _) = self.item_progress(run, item);
        (state, detail)
    }

    fn environment(&self, id: &str) -> Result<Environment> {
        let mut all = self.environments().into_iter();
        all.find(|environment| environment.id == id)
            .ok_or_else(no_environment)
    }

    fn kept_now(&self, environment: &str, key: &str) -> Option<Text> {
        let environment = self.environment(environment).ok()?;
        let run = self.environments.runs.get(&environment.id)?;
        let item = environment.items.iter().find(|item| item.key == key)?;
        self.kept(&environment, run, item)
    }

    pub(super) fn check_idle(&self, id: &str) -> Result<()> {
        let run = self.environments.runs.get(id);
        if run.is_some_and(|run| run.phase != Phase::Idle) {
            return Err(is_busy());
        }
        Ok(())
    }
}

impl Environments {
    pub(super) fn new(all: Vec<Environment>, places: Vec<Place>) -> Self {
        Self {
            all,
            places,
            ..Self::default()
        }
    }

    fn learn(&mut self, places: Vec<Place>) {
        for new in places {
            let same = |old: &Place| old.folder == new.folder && old.files == new.files;
            self.places.retain(|old| !same(old));
            self.places.push(new);
        }
        let all = &self.all;
        self.places.retain(|place| {
            State::containers_of(all.iter()).any(|item| {
                matches!(&item.target, ItemTarget::Container { folder, files, .. }
                    if *folder == place.folder && *files == place.files)
            })
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_compose_is_doing_is_understood() {
        for (line, expected) in [
            (" Image redis:7-alpine Pulling ", Some(true)),
            (" 4f4fb700ef54 Pulling fs layer", Some(true)),
            (" 4f4fb700ef54 Downloading [==>  ]  1MB/2MB", Some(true)),
            (" Image redis:7-alpine Pulled ", Some(false)),
            (" Container revenue-redis-1 Creating ", Some(false)),
            ("something else", None),
            ("", None),
        ] {
            assert_eq!(is_downloading(line), expected, "{line}");
        }
    }
}
