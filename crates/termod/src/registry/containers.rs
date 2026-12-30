//! The containers of Docker Compose, in the project that has their folder.
//!
//! They are followed only while something needs them, see
//! [`State::needs_containers`]. Every request looks for its container again: the
//! one that is known may have been replaced, and may not be followed at all.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

pub(super) use crate::docker::Found;
use crate::docker::{Failure, Measures, env_ms};
use crate::monitor::{Contained, ContainerUsage};
use crate::protocol::{Container, ContainerState, Project, Session, SessionKind, SessionStatus};
use crate::session::{PtySession, SpawnSpec};
use crate::text::Text;
use crate::{lock, log, now_ms};

use super::{
    Registry, Reply, Result, RpcError, State, blocking, check_size, error, not_started, parse,
    random_key,
};

/// Until Docker is tried again. Each time takes twice as long as the last.
const RETRY: Duration = Duration::from_secs(1);

const MAX_RETRY: Duration = Duration::from_secs(30);

/// Once it worked for this long, the next problem is a new one.
const STEADY: Duration = Duration::from_secs(30);

/// Between a change and a look, since most of them do not come alone.
const SETTLE: Duration = Duration::from_millis(50);

/// Between two looks without any news, in case some were lost: the clock of
/// Docker may be another one.
const RECHECK: Duration = Duration::from_secs(60);

/// For somebody to look at the logs that were asked for.
const ATTACH_LIMIT: Duration = Duration::from_secs(10);

/// After this the measures of Docker say nothing about now.
const STATS_AGE: Duration = Duration::from_secs(15);

#[derive(Default)]
pub(super) struct Containers {
    /// All those of Compose, at the last look.
    known: Vec<Found>,
    /// Those that were running with this engine there. One that has stopped is
    /// only shown if it is here: there may be dozens of old ones.
    seen: BTreeSet<String>,
    /// What the clients were told.
    pub shown: Vec<Container>,
    /// Those that Termo stopped: however they end, it is no failure.
    stopped: BTreeSet<String>,
    /// Those that Termo is stopping, and how many times: whoever needs one waits,
    /// and then starts it.
    ending: BTreeMap<String, u32>,
    /// Why nothing is known about them.
    problem: Option<Text>,
    /// They are followed, and Docker answered since that began.
    fresh: bool,
    /// Ends the task that follows them, if there is one.
    following: Option<CancellationToken>,
    /// By container, cancelled once the last action that was asked for is done.
    turns: BTreeMap<String, CancellationToken>,
}

/// For the next engine. Those that are shown follow from these.
#[derive(Default, Serialize, Deserialize)]
pub(super) struct SavedContainers {
    known: Vec<Found>,
    seen: BTreeSet<String>,
    #[serde(default)]
    stopped: BTreeSet<String>,
    #[serde(default)]
    ending: BTreeMap<String, u32>,
    #[serde(default)]
    problem: Option<Text>,
    /// Programs that change one, which only a parent can wait for.
    acting: Vec<i32>,
}

/// What a request does to a container.
#[derive(Clone, Copy)]
pub(super) enum Verb {
    Start,
    Stop,
    Restart,
}

impl Verb {
    fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
        }
    }
}

#[derive(Deserialize)]
struct ContainerId {
    id: String,
}

#[derive(Deserialize)]
struct OpenLogs {
    id: String,
    cols: u16,
    rows: u16,
}

fn docker_failed(failure: &Failure) -> RpcError {
    error("docker_failed", failure.message())
}

fn no_container() -> RpcError {
    error("not_found", "O contêiner não existe mais.")
}

/// The closest project that has this folder. Both are real paths.
pub(super) fn project_of(projects: &[Project], place: &str) -> Option<String> {
    let place = Path::new(place);
    let around = projects
        .iter()
        .filter(|project| place.starts_with(&project.path));
    let closest = around.max_by_key(|project| Path::new(&project.path).components().count());
    closest.map(|project| project.id.clone())
}

impl State {
    /// Whether somebody has a use for the containers now.
    fn needs_containers(&self) -> bool {
        let wanted = self.may_show_containers() && !self.clients.is_empty();
        (wanted || self.uses_containers(true)) && !self.shutting_down
    }

    /// Whether there may be any to show.
    pub(super) fn may_show_containers(&self) -> bool {
        self.settings.auto_services || self.uses_containers(false)
    }

    /// All those of Compose, at the last look.
    pub(super) fn known_containers(&self) -> &[Found] {
        &self.containers.known
    }

    /// Why nothing is known about them, if something is wrong.
    pub(super) fn docker_problem(&self) -> Option<&Text> {
        self.containers.problem.as_ref()
    }

    pub(super) fn was_stopped(&self, container: &str) -> bool {
        self.containers.stopped.contains(container)
    }

    pub(super) fn expect_stopped(&mut self, container: &str) {
        self.containers.stopped.insert(container.into());
    }

    pub(super) fn is_ending(&self, container: &str) -> bool {
        self.containers.ending.contains_key(container)
    }

    /// Until [`ended`](Self::ended).
    pub(super) fn begin_end(&mut self, container: &str) {
        self.expect_stopped(container);
        *self.containers.ending.entry(container.into()).or_default() += 1;
    }

    pub(super) fn ended(&mut self, container: &str) {
        if let Some(count) = self.containers.ending.get_mut(container) {
            *count -= 1;
            if *count == 0 {
                self.containers.ending.remove(container);
            }
        }
    }

    /// Those that the programs of another engine are stopping.
    pub(super) fn all_ending(&self) -> Vec<String> {
        self.containers.ending.keys().cloned().collect()
    }

    /// Whether what is known of them is of now. Without a window nobody follows
    /// them.
    pub(super) fn sees_containers(&self) -> bool {
        self.containers.fresh
    }

    pub(super) fn expect_running(&mut self, container: &str) {
        self.containers.stopped.remove(container);
    }

    fn with_project(&self, found: &Found) -> Container {
        Container {
            project_id: project_of(&self.projects, &found.place),
            ..found.container.clone()
        }
    }

    /// Somebody else may stop one, and then its end says nothing about it.
    fn see_event(&mut self, action: &str, docker: &str) {
        let mut known = self.containers.known.iter();
        let Some(found) = known.find(|found| found.docker == docker) else {
            return;
        };
        let id = found.container.id.clone();
        match action {
            "kill" => self.expect_stopped(&id),
            "start" => self.expect_running(&id),
            _ => {}
        }
    }

    /// Works out which containers show, and announces any change.
    pub(super) fn refresh_containers(&mut self) {
        let known = self.containers.known.iter();
        let known = known.filter(|found| self.is_shown(found));
        let shown: Vec<_> = known.map(|found| self.with_project(found)).collect();
        if shown != self.containers.shown {
            self.containers.shown = shown;
            let data = json!({"containers": self.containers.shown});
            self.broadcast("containers.updated", data);
        }
    }

    /// Whether the person sees it, now or once Docker answers.
    pub(super) fn is_shown(&self, found: &Found) -> bool {
        let container = &found.container;
        let recent = container.state.is_active() || self.containers.seen.contains(&container.id);
        let found_by_itself = self.settings.auto_services
            && recent
            && project_of(&self.projects, &found.place).is_some();
        found_by_itself || self.is_in_environment(found)
    }

    pub(super) fn know_containers(&mut self, known: Vec<Found>) {
        let containers = &mut self.containers;
        containers.problem = None;
        containers.fresh = containers.following.is_some();
        let runs = |all: &[Found], id: &str| {
            let mut all = all.iter();
            let found = all.find(|found| found.container.id == id);
            found.map(|found| found.container.state.is_active())
        };
        // Somebody started them since, or they are gone.
        containers.stopped.retain(|id| match runs(&known, id) {
            Some(now) => !now || runs(&containers.known, id) != Some(false),
            None => false,
        });
        containers.seen.retain(|id| {
            let mut known = known.iter();
            known.any(|found| found.container.id == *id)
        });
        let active = known.iter().map(|found| &found.container);
        let active = active.filter(|container| container.state.is_active());
        containers.seen.extend(active.map(|each| each.id.clone()));
        containers.known = known;
        self.refresh_containers();
    }

    /// Docker does not answer. Once it does, those that stopped along with it are
    /// to be shown.
    fn lose_containers(&mut self, problem: Text) {
        self.containers.problem = Some(problem);
        self.containers.fresh = false;
        self.containers.known.clear();
        self.refresh_containers();
    }

    /// Stops following them if nobody needs it.
    pub(super) fn leave_containers(&mut self) {
        if self.needs_containers() {
            return;
        }
        if let Some(following) = self.containers.following.take() {
            following.cancel();
            self.containers.fresh = false;
        }
        if !self.may_show_containers() {
            self.containers.known.clear();
            self.containers.seen.clear();
            self.containers.stopped.clear();
            self.containers.problem = None;
            self.refresh_containers();
        }
    }

    pub(super) fn save_containers(&self, acting: Vec<i32>) -> SavedContainers {
        SavedContainers {
            known: self.containers.known.clone(),
            seen: self.containers.seen.clone(),
            stopped: self.containers.stopped.clone(),
            ending: self.containers.ending.clone(),
            problem: self.containers.problem.clone(),
            acting,
        }
    }

    /// Those that are shown and can be measured.
    pub(super) fn running_containers(&self) -> Vec<Contained> {
        let known = self.containers.known.iter().filter(|found| {
            let mut shown = self.containers.shown.iter();
            matches!(
                found.container.state,
                ContainerState::Running | ContainerState::Paused
            ) && shown.any(|shown| shown.id == found.container.id)
        });
        let running = known.map(|found| Contained {
            id: found.container.id.clone(),
            docker: found.docker.clone(),
            pid: found.pid,
        });
        running.collect()
    }
}

impl Registry {
    /// Follows the containers, or stops doing it, after something that may
    /// matter to [`State::needs_containers`] changed.
    pub(super) fn follow_containers(self: &Arc<Self>, state: &mut State) {
        state.leave_containers();
        if state.needs_containers() && state.containers.following.is_none() {
            let stop = self.docker.token();
            state.containers.following = Some(stop.clone());
            tokio::spawn(self.clone().keep_containers(stop));
        }
    }

    /// Until `stop`, whatever happens to Docker.
    async fn keep_containers(self: Arc<Self>, stop: CancellationToken) {
        let first = env_ms("TERMO_DOCKER_RETRY_MS").unwrap_or(RETRY);
        self.docker.forget().await;
        let mut wait = first;
        let mut last_problem = None;
        while !stop.is_cancelled() {
            let start = Instant::now();
            let failure = self.watch_containers(&stop).await;
            if start.elapsed() > STEADY {
                (wait, last_problem) = (first, None);
            }
            let message = match failure {
                Failure::Cancelled => return,
                // This engine goes on after all.
                Failure::Held => continue,
                failure => failure.message(),
            };
            // Once in a row, or it could fill the disk.
            if last_problem.as_ref() != Some(&message) {
                log::write(format_args!("docker: {message}"));
                last_problem = Some(message);
            }
            tokio::select! {
                () = stop.cancelled() => return,
                () = tokio::time::sleep(wait) => {}
            }
            wait = (wait * 2).min(MAX_RETRY.max(first));
        }
    }

    /// Looks at the containers whenever Docker tells that something happened,
    /// until it cannot.
    async fn watch_containers(self: &Arc<Self>, stop: &CancellationToken) -> Failure {
        let turn = stop.child_token();
        let changed = Notify::new();
        let seen = |action: &str, id: &str| lock(&self.state).see_event(action, id);
        let listen = async {
            let failure = self.docker.listen(&changed, &seen, &turn).await;
            turn.cancel();
            failure
        };
        let look = async {
            let failure = loop {
                match self.docker.list(&turn).await {
                    Ok(known) => {
                        let mut state = lock(&self.state);
                        // Another task may already be doing this.
                        if !stop.is_cancelled() {
                            state.know_containers(known);
                            self.mind_environments(&mut state);
                        }
                    }
                    Err(failure) => break failure,
                }
                tokio::select! {
                    () = turn.cancelled() => break Failure::Cancelled,
                    () = changed.notified() => {}
                    () = tokio::time::sleep(RECHECK) => {}
                }
                tokio::time::sleep(SETTLE).await;
            };
            turn.cancel();
            failure
        };
        // Each one ends the other, and only one of them has a reason.
        let (listened, looked) = tokio::join!(listen, look);
        let looked_lost = looked.is_loss();
        // Without news, the look may be over before it could tell.
        let lost = if listened.is_loss() && !looked_lost {
            self.docker.list(stop).await.err()
        } else {
            None
        };
        let failure = match listened {
            Failure::Cancelled => looked,
            listened => listened,
        };
        let lost = lost.as_ref().or(looked_lost.then_some(&failure));
        if let Some(lost) = lost.filter(|lost| lost.is_loss()) {
            let mut state = lock(&self.state);
            if !stop.is_cancelled() {
                state.lose_containers(lost.text());
                self.mind_environments(&mut state);
            }
        }
        failure
    }

    /// All of them, for the person to choose from.
    pub(super) fn list_containers(self: &Arc<Self>, reply: &Reply) {
        let (client, id) = reply.keep();
        let registry = self.clone();
        tokio::spawn(async move {
            let found = registry.docker.list(&registry.docker.token()).await;
            let found = found.map_err(|failure| docker_failed(&failure));
            let state = lock(&registry.state);
            let result = found.map(|found| {
                let containers = found.iter().map(|found| state.with_project(found));
                json!({"containers": containers.collect::<Vec<_>>()})
            });
            let client = &client;
            Reply { client, id }.finish(result);
        });
    }

    /// Answers once it is done, which may take long. The actions on a container
    /// are done in the order that they are asked for.
    pub(super) fn act_on_container(
        self: &Arc<Self>,
        reply: &Reply,
        params: Value,
        verb: Verb,
    ) -> Result<()> {
        let ContainerId { id: container } = parse(params)?;
        let done = CancellationToken::new();
        let previous = {
            let turns = &mut lock(&self.state).containers.turns;
            turns.retain(|_, done| !done.is_cancelled());
            turns.insert(container.clone(), done.clone())
        };
        let (client, id) = reply.keep();
        let registry = self.clone();
        tokio::spawn(async move {
            let _done = done.drop_guard();
            if let Some(previous) = previous {
                previous.cancelled().await;
            }
            let result = registry.act(&container, verb).await;
            let client = &client;
            Reply { client, id }.finish(result);
        });
        Ok(())
    }

    async fn act(self: &Arc<Self>, id: &str, verb: Verb) -> Result<Value> {
        let found = self.find_container(id).await?;
        let acted = self.change_container(id, &found.docker, verb).await;
        acted.map_err(|failure| docker_failed(&failure))?;
        Ok(json!({}))
    }

    /// What an environment does with it meanwhile waits for a stop to be over.
    pub(super) async fn change_container(
        self: &Arc<Self>,
        id: &str,
        docker: &str,
        verb: Verb,
    ) -> std::result::Result<(), Failure> {
        let stops = matches!(verb, Verb::Stop);
        match verb {
            Verb::Start => {}
            Verb::Stop => lock(&self.state).begin_end(id),
            Verb::Restart => lock(&self.state).expect_stopped(id),
        }
        let acted = self.docker.act(&[verb.as_str(), docker]).await;
        if stops && acted.is_ok() && lock(&self.state).uses_containers(true) {
            // Or it would seem to run until the next look.
            let _ = self.look_at_containers(&self.docker.token()).await;
        }
        let mut state = lock(&self.state);
        if stops {
            state.ended(id);
        }
        if !stops || acted.is_err() {
            state.expect_running(id);
        }
        if stops {
            self.mind_environments(&mut state);
        }
        acted
    }

    async fn find_container(&self, id: &str) -> Result<Found> {
        let found = self.docker.list(&self.docker.token()).await;
        let found = found.map_err(|failure| docker_failed(&failure))?;
        let mut found = found.into_iter();
        let found = found.find(|found| found.container.id == id);
        found.ok_or_else(no_container)
    }

    pub(super) fn open_logs(self: &Arc<Self>, reply: &Reply, params: Value) -> Result<()> {
        let OpenLogs { id, cols, rows } = parse(params)?;
        check_size(cols, rows)?;
        let (client, request) = reply.keep();
        let registry = self.clone();
        tokio::spawn(async move {
            let client = &client;
            let reply = Reply {
                client,
                id: request,
            };
            if let Err(failure) = registry.start_logs(&reply, &id, cols, rows).await {
                reply.fail(&failure);
            }
        });
        Ok(())
    }

    async fn start_logs(
        self: &Arc<Self>,
        reply: &Reply<'_>,
        id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<()> {
        let Found {
            container,
            docker,
            place,
            ..
        } = self.find_container(id).await?;
        let command = self.docker.logs(&docker).await;
        let spec = SpawnSpec {
            command: command.map_err(|failure| docker_failed(&failure))?,
            cwd: "/".into(),
            cols,
            rows,
        };
        let key = random_key()?;
        let _spawning = self.spawning.read().await;
        let process = self.processes.enter();
        let spawned = blocking(move || PtySession::spawn(spec)).await?;
        let pty = spawned.map_err(|failure| not_started(&failure))?;

        let mut state = lock(&self.state);
        let session = state.next_session;
        state.next_session += 1;
        let info = Session {
            id: session,
            project_id: project_of(&state.projects, &place).unwrap_or_default(),
            kind: SessionKind::Logs,
            title: container.service,
            cwd: container.folder,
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
            conversation: None,
        };
        self.insert_session(&mut state, info.clone(), pty, key, process);
        if state.clients.contains_key(&reply.client.id) {
            state.entry(session)?.viewers.insert(reply.client.id);
            self.expect_viewer(session);
        } else {
            state.close_session(session)?;
        }
        reply.ok(info);
        Ok(())
    }

    /// Ends logs that nobody comes to see.
    pub(super) fn expect_viewer(self: &Arc<Self>, session: u32) {
        let registry = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(ATTACH_LIMIT).await;
            let mut state = lock(&registry.state);
            let entry = state.sessions.get(&session);
            if entry.is_some_and(|entry| !entry.terminal.is_watched()) {
                let _ = state.close_session(session);
            }
        });
    }

    /// Goes on with what another engine knew.
    pub(super) fn resume_containers(&self, state: &mut State, saved: SavedContainers) {
        state.containers.known = saved.known;
        state.containers.seen = saved.seen;
        state.containers.stopped = saved.stopped;
        state.containers.ending = saved.ending;
        state.containers.problem = saved.problem;
        state.refresh_containers();
        self.docker.adopt(saved.acting);
    }

    /// The latest that Docker told about these, which are asked for again
    /// meanwhile: it takes longer than the time between two samples.
    pub(super) fn ask_stats(
        self: &Arc<Self>,
        stats: &Arc<Mutex<Stats>>,
        containers: Vec<Contained>,
    ) -> Vec<ContainerUsage> {
        if containers.is_empty() {
            return Vec::new();
        }
        let mut current = lock(stats);
        let recent = current.told.as_ref();
        let recent = recent.filter(|(at, _)| at.elapsed() < STATS_AGE);
        let usage = containers.iter().filter_map(|container| {
            let (cpu, memory) = recent?.1.get(&container.docker)?;
            Some(ContainerUsage::new(container.id.clone(), *cpu, *memory))
        });
        let usage = usage.collect();
        if !std::mem::replace(&mut current.asking, true) {
            let (registry, stats) = (self.clone(), stats.clone());
            let ids: Vec<_> = containers.into_iter().map(|each| each.docker).collect();
            tokio::spawn(async move {
                let stop = registry.docker.token();
                let told = registry.docker.stats(&ids, &stop).await;
                let mut stats = lock(&stats);
                stats.asking = false;
                if let Ok(told) = told {
                    stats.told = Some((Instant::now(), told));
                }
            });
        }
        usage
    }
}

/// What `docker stats` told.
#[derive(Default)]
pub(super) struct Stats {
    told: Option<(Instant, Measures)>,
    asking: bool,
}
