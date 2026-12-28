//! The containers of Docker Compose, with a `docker` that only reads files.

use super::*;

/// What it was called with goes to `calls`, one line each. Everything else is up
/// to the files that a test leaves in the same place.
const FAKE_DOCKER: &str = r#"#!/bin/sh
cd "$HOME/docker" || exit 1
line=
for arg in "$@"; do line="$line<$arg>"; done
printf '%s\n' "$line" >>calls
fail() { cat "$1" >&2; exit 1; }
# Replaces the container of the service $1 with the one in the file $2.
become() {
  until mkdir lock 2>/dev/null; do sleep 0.01; done
  { grep -vF "\"com.docker.compose.service\":\"$1\"" containers; cat "$2"; } >changed
  mv changed containers
  echo '"start"' >>events
  rmdir lock
}
case "$1" in
  ps | inspect | events | stats)
    if [ -e hang ]; then echo $$ >>hung; exec sleep 1000; fi
    # The answer of this one takes longer than the others to come.
    [ "$1" = ps ] && [ -e late ] || [ ! -e down ] || fail down ;;
esac
case "$1" in
  ps) if [ -e late ]; then sleep 0.3; [ ! -e down ] || fail down; fi
      if [ -e garbage ]; then cat garbage
      else grep -o '"id":"[0-9a-f]*"' containers | cut -d'"' -f4; fi ;;
  inspect) cat containers ;;
  events)
    # Without another program: the shell blocks some while it starts one.
    # The file may change while it is read, and miss a line.
    while [ -e /proc/$$/status ] && [ ! -s mask ]; do
      while read -r name value; do
        [ "$name" != SigBlk: ] || echo "$value" >mask
      done </proc/$$/status
    done
    echo $$ >listening
    tail -n +1 -f events &
    while [ ! -e down ]; do sleep 0.05; done
    kill $!
    fail down ;;
  stats) cat stats ;;
  start | stop | restart)
    if [ -e slow ]; then
      echo $$ >acting
      while [ -e slow ]; do sleep 0.02; done
      echo done >acted
    fi
    [ ! -e refuse ] || fail refuse
    if [ -e "$1-$2" ]; then become "$(cat "of-$2")" "$1-$2"; fi
    echo "$2" ;;
  compose)
    case "$line" in *"<config>"*)
      if [ -e config ]; then cat config; else echo '{}'; fi
      exit ;;
    esac
    for service in "$@"; do :; done
    # What it would do, on its standard error as the real one.
    case "$line" in *"<--dry-run>"*)
      [ ! -e "dry-$service" ] || cat "dry-$service" >&2
      [ ! -e "dry-fails" ] || fail dry-fails
      exit ;;
    esac
    case "$line" in *"<stop>"*) verb=stop ;; *) verb=up ;; esac
    if [ -e "wait-$verb-$service" ]; then
      echo $$ >"waiting-$service"
      echo " Image $service Pulling" >&2
      while [ -e "wait-$verb-$service" ]; do sleep 0.02; done
      echo " Image $service Pulled" >&2
    fi
    [ ! -e "fail-$service" ] || fail "fail-$service"
    [ -e "$verb-$service" ] || { echo "no such service: $service" >&2; exit 1; }
    become "$service" "$verb-$service" ;;
  logs)
    case "$line" in *"<--timestamps>"*)
      echo '2026-12-28T10:00:03Z third'
      echo '2026-12-28T10:00:01Z first'
      echo '2026-12-28T10:00:02Z second' >&2
      exit ;;
    esac
    echo $$ >logging
    printf 'one\ntwo %s\n' "$DOCKER_CONTEXT"
    while [ ! -e ended ]; do sleep 0.02; done
    echo three ;;
esac
"#;

const PS: &str = "<ps>";
pub const RETRY: (&str, &str) = ("TERMO_DOCKER_RETRY_MS", "20");

pub struct FakeDocker {
    dir: PathBuf,
}

impl FakeDocker {
    /// Only before the engine starts.
    pub fn new(sandbox: &Sandbox) -> Self {
        let dir = sandbox.path("home/docker");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("events"), "").unwrap();
        fs::write(sandbox.path("home/bin/docker"), FAKE_DOCKER).unwrap();
        // The programs of the person, without a real `docker` after them.
        fs::create_dir(sandbox.path("home/tools")).unwrap();
        for tool in [
            "sh", "cat", "grep", "cut", "tail", "sleep", "mkdir", "rmdir", "mv",
        ] {
            let found = ["/usr/bin", "/bin"].map(|dir| Path::new(dir).join(tool));
            let found = found.iter().find(|path| path.exists()).unwrap();
            std::os::unix::fs::symlink(found, sandbox.path("home/tools").join(tool)).unwrap();
        }
        fs::write(
            sandbox.path("home/.bash_profile"),
            "echo hello\nexport PATH=\"$HOME/bin:$HOME/tools\" DOCKER_CONTEXT=mine\nunset HISTFILE\n",
        )
        .unwrap();
        let fake = Self { dir };
        fake.set(&[]);
        fake
    }

    /// Replaces the containers and tells it.
    pub fn set(&self, containers: &[Value]) {
        self.set_quietly(containers);
        self.tell("start");
    }

    /// What Compose makes of a service: `running` with `up`, and `stopped` after
    /// a stop, which is no clean end.
    pub fn define(&self, service: &str, running: &Value) {
        let mut stopped = running.clone();
        stopped["state"] = json!({"Status": "exited", "Pid": 0, "ExitCode": 137});
        let docker = running["id"].as_str().unwrap();
        self.write(&format!("up-{service}"), &format!("{running}\n"));
        self.write(&format!("start-{docker}"), &format!("{running}\n"));
        self.write(&format!("of-{docker}"), service);
        self.write(&format!("stop-{service}"), &format!("{stopped}\n"));
    }

    fn set_quietly(&self, containers: &[Value]) {
        let lines = containers.iter().map(|each| format!("{each}\n"));
        self.write("containers", &lines.collect::<String>());
    }

    fn tell(&self, action: &str) {
        let mut events = fs::File::options()
            .append(true)
            .open(self.dir.join("events"))
            .unwrap();
        events
            .write_all(format!("{action:?}\n").as_bytes())
            .unwrap();
    }

    /// Somebody else sent a signal to a container.
    pub fn kill(&self, docker: char) {
        let events = fs::File::options()
            .append(true)
            .open(self.dir.join("events"));
        let id = docker.to_string().repeat(64);
        writeln!(events.unwrap(), "\"kill\" \"{id}\"").unwrap();
    }

    /// At once.
    pub fn write(&self, name: &str, contents: &str) {
        fs::write(self.dir.join("new"), contents).unwrap();
        fs::rename(self.dir.join("new"), self.dir.join(name)).unwrap();
    }

    pub fn remove(&self, name: &str) {
        fs::remove_file(self.dir.join(name)).unwrap();
    }

    fn exists(&self, name: &str) -> bool {
        self.dir.join(name).exists()
    }

    pub fn calls(&self) -> Vec<String> {
        let calls = fs::read_to_string(self.dir.join("calls")).unwrap_or_default();
        calls.lines().map(str::to_owned).collect()
    }

    pub fn count(&self, start: &str) -> usize {
        let calls = self.calls();
        calls.iter().filter(|call| call.starts_with(start)).count()
    }

    pub fn pid(&self, name: &str) -> i32 {
        let mut pid = None;
        eventually(name, || {
            let file = fs::read_to_string(self.dir.join(name)).unwrap_or_default();
            pid = file.strip_suffix('\n').and_then(|pid| pid.parse().ok());
            pid.is_some()
        });
        pid.unwrap()
    }
}

/// What the engine asks `docker inspect` for. `docker` is a hexadecimal digit.
pub fn container(service: &str, docker: char, folder: &Path, status: &str) -> Value {
    json!({
        "id": docker.to_string().repeat(64),
        "created": "2026-12-21T21:19:12.77019515Z",
        "state": {
            "Status": status, "Pid": 0, "ExitCode": if status == "exited" { 3 } else { 0 },
        },
        "labels": {
            "com.docker.compose.project": "revenue",
            "com.docker.compose.service": service,
            "com.docker.compose.container-number": "1",
            "com.docker.compose.oneoff": "False",
            "com.docker.compose.project.working_dir": folder,
            "com.docker.compose.project.config_files":
                format!("{0}/compose.yaml,{0}/more.yaml", folder.display()),
            "other": "a=b,com.docker.compose.service=c",
        },
        "ports": {},
    })
}

pub fn with_health(mut container: Value, health: &str) -> Value {
    container["state"]["Health"] = json!({"Status": health, "Log": []});
    container
}

pub fn turn(client: &mut Client, on: bool) {
    let settings = json!({"codexOwnProcess": true, "autoServices": on});
    assert_eq!(client.ok("settings.set", settings.clone()), settings);
}

/// `service state` of each one, or `-` for none.
fn brief(containers: &Value) -> String {
    let containers = containers.as_array().unwrap().iter();
    let brief = containers.map(|each| {
        let text = |name: &str| each[name].as_str().unwrap().to_owned();
        format!("{} {}", text("service"), text("state"))
    });
    let brief: Vec<String> = brief.collect();
    if brief.is_empty() {
        "-".into()
    } else {
        brief.join(", ")
    }
}

/// Waits for an event that is as it should, and returns its containers.
fn wait_event(client: &mut Client, event: &str, check: impl Fn(&Value) -> bool) -> Value {
    client.wait(event, |client| {
        while let Some((name, mut data)) = client.events.pop_front() {
            if name == event && check(&data) {
                return Some(data["containers"].take());
            }
        }
        None
    })
}

/// Waits for an event with exactly these.
fn wait_shown(client: &mut Client, expected: &str) -> Value {
    wait_event(client, "containers.updated", |data| {
        brief(&data["containers"]) == expected
    })
}

fn shown(client: &mut Client) -> Value {
    client.ok("state", json!({}))["containers"].take()
}

/// An engine that is following a `docker`.
fn setup_on(
    containers: impl FnOnce(&Sandbox) -> Vec<Value>,
) -> (Sandbox, FakeDocker, Engine, Client, String) {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    docker.set(&containers(&sandbox));
    let engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    turn(&mut client, true);
    (sandbox, docker, engine, client, project)
}

fn sample(client: &mut Client) -> Value {
    client.event("monitor.sample")["containers"].take()
}

/// The message of a failure.
fn docker_error(client: &mut Client, method: &str, params: Value) -> String {
    let id = client.send_request(method, params);
    let mut response = client.response(id);
    assert_eq!(response["error"]["code"], "docker_failed", "{response}");
    response["error"]["message"].take().as_str().unwrap().into()
}

fn action(id: &str) -> Value {
    json!({"id": id})
}

fn open_logs(client: &mut Client, id: &str) -> Value {
    let params = json!({"id": id, "cols": 80, "rows": 24});
    client.ok("container.logs", params)
}

fn number(session: &Value) -> u32 {
    session["id"].as_u64().unwrap() as u32
}

const POSTGRES: &str = "revenue/postgres/1";

fn postgres(sandbox: &Sandbox) -> Vec<Value> {
    vec![container("postgres", 'a', &sandbox.path("work"), "running")]
}

#[test]
fn nothing_runs_until_it_is_turned_on() {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    docker.set(&postgres(&sandbox));
    let _engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    client.create(&project, "shell");
    services::run(&mut client, &project, "sleep 1000");
    client.ok("monitor.watch", json!({"on": true}));
    for _ in 0..2 {
        assert_eq!(sample(&mut client), json!([]));
    }
    assert_eq!(shown(&mut client), json!([]));
    assert_eq!(docker.calls(), [""; 0]);

    turn(&mut client, true);
    wait_shown(&mut client, "postgres running");
    let events = docker.pid("listening");
    turn(&mut client, false);
    wait_shown(&mut client, "-");
    assert_eq!(shown(&mut client), json!([]));
    eventually("the events to end", || !is_running(events));
    let before = docker.calls();
    docker.tell("start");
    client.events.clear();
    for _ in 0..2 {
        assert_eq!(sample(&mut client), json!([]));
    }
    assert_eq!(docker.calls(), before);
}

#[test]
fn containers_are_gone_along_with_docker() {
    let (sandbox, docker, _engine, mut client, _) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    // The events fail while it is still looking.
    docker.write("late", "");
    docker.tell("start");
    docker.write("down", "Cannot connect to the Docker daemon.\n");
    wait_shown(&mut client, "-");
    docker.remove("down");
    docker.set(&postgres(&sandbox));
    wait_shown(&mut client, "postgres running");
}

#[cfg(target_os = "linux")]
#[test]
fn what_docker_runs_blocks_no_signal() {
    let (_sandbox, docker, _engine, mut client, _) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    docker.pid("listening");
    let mut mask = String::new();
    eventually("the mask", || {
        mask = fs::read_to_string(docker.dir.join("mask")).unwrap_or_default();
        mask.ends_with('\n')
    });
    assert_eq!(mask.trim(), "0000000000000000");
}

#[test]
fn an_older_window_does_not_change_what_it_does_not_know() {
    let (sandbox, _docker, mut engine, mut client, _) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    let settings = client.ok("settings.set", json!({"codexOwnProcess": false}));
    let expected = json!({"codexOwnProcess": false, "autoServices": true});
    assert_eq!(settings, expected);
    let params = json!({"codexOwnProcess": false, "autoServices": 1});
    assert_eq!(client.err("settings.set", params), "invalid_params");

    // It is on from the start too.
    engine.signal("-TERM");
    engine.wait();
    let _engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    assert_eq!(client.ok("state", json!({}))["settings"], expected);
    eventually("the containers", || {
        brief(&shown(&mut client)) == "postgres running"
    });
}

#[test]
fn containers_are_shown_in_the_closest_project() {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    for dir in ["work/api/infra", "workshop", "outside"] {
        fs::create_dir_all(sandbox.path(dir)).unwrap();
    }
    std::os::unix::fs::symlink(sandbox.path("work/api"), sandbox.path("link")).unwrap();
    let mut db = with_health(
        container("db", 'a', &sandbox.path("link/infra"), "running"),
        "starting",
    );
    db["ports"] = json!({
        "5432/tcp": [{"HostIp": "0.0.0.0", "HostPort": "5433"}, {"HostIp": "::", "HostPort": "5433"}],
        "80/tcp": [{"HostIp": "", "HostPort": "81"}], "90/tcp": null, "91/tcp": [{"HostPort": ""}],
    });
    let mut once = container("once", 'b', &sandbox.path("work"), "running");
    once["labels"]["com.docker.compose.oneoff"] = json!("True");
    docker.set(&[
        db,
        once,
        container("old", 'c', &sandbox.path("work"), "exited"),
        container("near", 'd', &sandbox.path("workshop"), "running"),
        container("far", 'e', &sandbox.path("outside"), "paused"),
    ]);
    let _engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    let work = client.add_project(&sandbox.path("work"));
    turn(&mut client, true);

    let list = wait_shown(&mut client, "db running");
    let folder = sandbox.path("link/infra");
    let mut expected = json!({
        "id": "revenue/db/1", "projectId": work, "composeProject": "revenue", "service": "db",
        "folder": folder, "files": [folder.join("compose.yaml"), folder.join("more.yaml")],
        "state": "running", "health": "starting", "exitCode": null, "ports": [81, 5433],
    });
    assert_eq!(list, json!([expected]));
    assert_eq!(shown(&mut client), list);

    // A project inside of the other one takes it, and gives it back.
    let api = client.add_project(&sandbox.path("work/api"));
    expected["projectId"] = json!(api);
    assert_eq!(wait_shown(&mut client, "db running"), json!([expected]));
    client.ok("project.remove", json!({"id": api}));
    expected["projectId"] = json!(work);
    assert_eq!(wait_shown(&mut client, "db running"), json!([expected]));
    client.ok("project.remove", json!({"id": work}));
    wait_shown(&mut client, "-");

    // To choose from, all of them, but those of a single command.
    let mut all = client.ok("container.list", json!({}));
    let all = all["containers"].take();
    assert_eq!(
        brief(&all),
        "db running, far paused, near running, old exited"
    );
    assert_eq!(all[3]["exitCode"], 3);
    assert!(
        all.as_array()
            .unwrap()
            .iter()
            .all(|each| each["projectId"].is_null())
    );
}

#[test]
fn changes_arrive_and_a_new_container_takes_the_place_of_the_last() {
    let (sandbox, docker, _engine, mut client, _) = setup_on(postgres);
    let work = sandbox.path("work");
    wait_shown(&mut client, "postgres running");
    let running = || container("postgres", 'a', &work, "running");
    for health in ["starting", "unhealthy", "healthy"] {
        docker.set_quietly(&[with_health(running(), health)]);
        docker.tell(&format!("health_status: {health}"));
        let list = wait_shown(&mut client, "postgres running");
        assert_eq!(list[0]["health"], health);
    }

    // Checks that go on all the time cost nothing.
    let before = docker.count(PS);
    for _ in 0..20 {
        docker.tell("exec_create: /bin/sh -c pg_isready\n");
        docker.tell("exec_die");
    }
    docker.set(&[with_health(
        container("postgres", 'a', &work, "exited"),
        "healthy",
    )]);
    let list = wait_shown(&mut client, "postgres exited");
    assert_eq!(
        (&list[0]["health"], &list[0]["exitCode"]),
        (&Value::Null, &json!(3))
    );
    assert!(docker.count(PS) - before <= 3, "{:?}", docker.calls());

    // Two at a time, as while one is replaced.
    let mut newer = container("postgres", 'b', &work, "created");
    newer["created"] = json!("2026-12-22T00:00:00Z");
    docker.set(&[newer.clone(), container("postgres", 'a', &work, "running")]);
    wait_shown(&mut client, "postgres running");
    newer["state"]["Status"] = json!("running");
    newer["ports"] = json!({"1/tcp": [{"HostPort": "7"}]});
    docker.set(&[newer]);
    let list = wait_shown(&mut client, "postgres running");
    assert_eq!(
        (&list[0]["id"], &list[0]["ports"]),
        (&json!(POSTGRES), &json!([7]))
    );
    docker.set(&[]);
    wait_shown(&mut client, "-");
}

#[test]
fn docker_may_be_missing_and_come_later() {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    docker.set(&postgres(&sandbox));
    let program = sandbox.path("home/bin/docker");
    fs::rename(&program, sandbox.path("home/kept")).unwrap();
    let _engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    client.add_project(&sandbox.path("work"));
    turn(&mut client, true);
    let message = docker_error(&mut client, "container.list", json!({}));
    assert_eq!(message, "O Docker não foi encontrado neste computador.");
    assert_eq!(shown(&mut client), json!([]));
    fs::rename(sandbox.path("home/kept"), &program).unwrap();
    wait_shown(&mut client, "postgres running");
    let log = fs::read_to_string(sandbox.path("data/termod.log")).unwrap();
    assert!(log.matches("docker").count() <= 2, "{log}");
}

#[test]
fn docker_may_stop_and_come_back() {
    let (sandbox, docker, _engine, mut client, _) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    for _ in 0..2 {
        docker.write(
            "down",
            "Cannot connect to the Docker daemon.\nIs it running?\n",
        );
        wait_shown(&mut client, "-");
        let message = docker_error(&mut client, "container.list", json!({}));
        assert_eq!(message, "Cannot connect to the Docker daemon.");
        docker.remove("down");
        wait_shown(&mut client, "postgres running");
    }
    // The containers stop along with it.
    docker.write("down", "No.\n");
    wait_shown(&mut client, "-");
    docker.set_quietly(&[container("postgres", 'a', &sandbox.path("work"), "exited")]);
    docker.remove("down");
    wait_shown(&mut client, "postgres exited");
}

#[test]
fn an_answer_that_makes_no_sense_is_not_used() {
    let (_sandbox, docker, _engine, mut client, _) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    let before = docker.count("<inspect>");
    for garbage in ["-rf\n", "<html>\n", "\u{1}\u{2}"] {
        docker.write("garbage", garbage);
        let message = docker_error(&mut client, "container.list", json!({}));
        assert_eq!(message, "O Docker deu uma resposta inesperada.");
    }
    assert_eq!(docker.count("<inspect>"), before);
    docker.remove("garbage");
    docker.write("containers", "{\"id\":\"aa\"}\nnothing\n");
    docker_error(&mut client, "container.list", json!({}));
}

#[test]
fn a_docker_that_hangs_is_ended() {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    docker.set(&postgres(&sandbox));
    docker.write("hang", "");
    let _engine = sandbox.start_with(&[RETRY, ("TERMO_DOCKER_LIMIT_MS", "1500")]);
    let mut client = sandbox.client();
    client.add_project(&sandbox.path("work"));
    let hung = || -> Vec<i32> {
        let pids = fs::read_to_string(docker.dir.join("hung")).unwrap_or_default();
        pids.lines().map(|pid| pid.parse().unwrap()).collect()
    };
    let list = client.send_request("container.list", json!({}));
    // Nobody else waits for it.
    eventually("the call", || !hung().is_empty());
    client.ok("state", json!({}));
    assert!(!client.responses.contains_key(&list));
    let response = client.response(list);
    assert_eq!(
        response["error"]["message"],
        "O Docker não respondeu a tempo."
    );
    turn(&mut client, true);
    eventually("more calls", || hung().len() > 3);
    // Turning it off ends them at once.
    turn(&mut client, false);
    eventually("the calls to end", || {
        !hung().iter().any(|pid| is_running(*pid))
    });
    docker.remove("hang");
    turn(&mut client, true);
    wait_shown(&mut client, "postgres running");
}

#[test]
fn actions_are_for_one_container_and_need_no_setting() {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    let work = sandbox.path("work");
    docker.set(&[
        container("postgres", 'a', &work, "running"),
        container("redis", 'b', &work, "exited"),
    ]);
    let _engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    let methods = ["container.start", "container.stop", "container.restart"];
    for method in methods {
        assert_eq!(client.ok(method, action("revenue/redis/1")), json!({}));
        for id in ["revenue/redis/2", "redis", "", "--all"] {
            assert_eq!(client.err(method, action(id)), "not_found");
        }
        assert_eq!(client.err(method, json!({})), "invalid_params");
    }
    let redis = "b".repeat(64);
    let calls = docker.calls();
    let acted: Vec<_> = calls
        .iter()
        .filter(|call| !call.starts_with(PS) && !call.starts_with("<inspect>"))
        .collect();
    let expected = ["start", "stop", "restart"].map(|verb| format!("<{verb}><{redis}>"));
    assert_eq!(acted, expected.iter().collect::<Vec<_>>());

    // The container is another one by now.
    docker.set(&[container("redis", 'c', &work, "exited")]);
    client.ok("container.start", action("revenue/redis/1"));
    assert_eq!(docker.count(&format!("<start><{}>", "c".repeat(64))), 1);

    let long = "é".repeat(2000);
    docker.write(
        "refuse",
        &format!("\nError response from daemon: Bind for 0.0.0.0:5432 failed\t\u{1b}[31m{long}\nError: no\n"),
    );
    let message = docker_error(&mut client, "container.start", action("revenue/redis/1"));
    let start = "Error response from daemon: Bind for 0.0.0.0:5432 failed ";
    assert!(message.starts_with(start), "{message}");
    assert!(message.chars().count() <= 400 && !message.contains(char::is_control));
    docker.write("refuse", "");
    docker_error(&mut client, "container.stop", action("revenue/redis/1"));
}

#[test]
fn an_action_that_takes_long_holds_nobody_up() {
    let (_sandbox, docker, _engine, mut client, _) = setup_on(postgres);
    docker.write("slow", "");
    let stop = client.send_request("container.stop", action(POSTGRES));
    docker.pid("acting");
    // Its order is kept.
    let start = client.send_request("container.start", action(POSTGRES));
    client.ok("state", json!({}));
    client.ok("container.list", json!({}));
    assert_eq!(docker.count("<start>"), 0);
    assert!(client.responses.is_empty());
    docker.remove("slow");
    assert_eq!(client.response(stop)["result"], json!({}));
    assert_eq!(client.response(start)["result"], json!({}));
}

#[test]
fn docker_is_followed_only_with_a_window() {
    let (sandbox, docker, _engine, mut client, _) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    let events = docker.pid("listening");
    let other = sandbox.client();
    drop(client);
    let mut hook = sandbox.connect();
    assert_eq!(hook.err("container.list", json!({})), "hello_required");
    drop(other);
    eventually("the events to end", || !is_running(events));

    // It was running with the engine there, so it still shows.
    let stopped = container("postgres", 'a', &sandbox.path("work"), "exited");
    docker.set(&[stopped]);
    let calls = docker.calls().len();
    assert_eq!(hook.err("state", json!({})), "hello_required");
    assert_eq!(docker.calls().len(), calls);
    let mut client = sandbox.client();
    wait_shown(&mut client, "postgres exited");
}

// Logs

#[test]
fn logs_are_for_who_asked_and_last_while_they_are_seen() {
    let (sandbox, docker, _engine, mut client, project) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    let mut other = sandbox.client();
    let session = open_logs(&mut client, POSTGRES);
    let id = number(&session);
    for (name, expected) in [
        ("kind", json!("logs")),
        ("title", json!("postgres")),
        ("projectId", json!(project)),
        ("status", json!("running")),
        ("cols", json!(80)),
        ("serviceId", Value::Null),
    ] {
        assert_eq!(session[name], expected, "{name}");
    }
    client.attach(id);
    client.wait_text(id, "one\r\ntwo mine\r\n");
    let args = format!("<logs><-f><--tail><1000><{}>", "a".repeat(64));
    assert_eq!(docker.count(&args), 1);
    let pid = docker.pid("logging");

    // It is read only, and nobody else hears about it.
    client.input(id, "x");
    client.input(id, "typed\n\u{3}");
    client.ok("session.resize", json!({"id": id, "cols": 100, "rows": 30}));
    assert_eq!(client.event("session.updated")["cols"], 100);
    let params = json!({"id": id, "title": "mine"});
    assert_eq!(client.err("session.rename", params), "invalid_params");
    for client in [&mut client, &mut other] {
        assert_eq!(client.ok("state", json!({}))["sessions"], json!([]));
        assert!(
            client
                .events
                .iter()
                .all(|(name, _)| !name.starts_with("session."))
        );
    }
    assert!(is_running(pid));
    assert_eq!(client.data(id), b"one\r\ntwo mine\r\n");

    client.ok("session.detach", json!({"id": id}));
    assert_eq!(client.event("session.closed"), json!({"id": id}));
    assert_eq!(client.err("session.attach", json!({"id": id})), "not_found");
    eventually("the logs to end", || !is_running(pid));

    // Those of a client that leaves, and those that nobody looks at.
    for attached in [true, false] {
        docker.remove("logging");
        let mut leaving = sandbox.client();
        let id = number(&open_logs(&mut leaving, POSTGRES));
        if attached {
            leaving.attach(id);
        }
        let pid = docker.pid("logging");
        drop(leaving);
        eventually("the logs to end", || !is_running(pid));
    }
    other.ok("state", json!({}));
    assert!(
        other
            .events
            .iter()
            .all(|(name, _)| !name.starts_with("session."))
    );
    let params = json!({"id": "none", "cols": 80, "rows": 24});
    assert_eq!(client.err("container.logs", params), "not_found");
    let params = json!({"id": POSTGRES, "cols": 0, "rows": 24});
    assert_eq!(client.err("container.logs", params), "invalid_params");
    let params = json!({"projectId": project, "kind": "logs", "cols": 80, "rows": 24});
    assert_eq!(client.err("session.create", params), "invalid_params");
}

#[test]
fn logs_that_end_can_still_be_read_and_do_not_hold_a_project() {
    let (_sandbox, docker, _engine, mut client, project) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    let ended = number(&open_logs(&mut client, POSTGRES));
    client.attach(ended);
    docker.write("ended", "");
    client.wait_text(ended, "three");
    let updated = client.event("session.updated");
    assert_eq!(
        (&updated["id"], &updated["status"]),
        (&json!(ended), &json!("exited"))
    );
    client.attach(ended);
    client.wait_text(ended, "three");

    docker.remove("ended");
    docker.remove("logging");
    let id = number(&open_logs(&mut client, POSTGRES));
    client.attach(id);
    let pid = docker.pid("logging");
    client.ok("project.remove", json!({"id": project}));
    let closed = [
        client.event("session.closed"),
        client.event("session.closed"),
    ];
    assert_eq!(closed, [json!({"id": ended}), json!({"id": id})]);
    eventually("the logs to end", || !is_running(pid));
}

// Measures

#[test]
fn containers_that_linux_does_not_tell_about_are_measured_by_docker() {
    let (sandbox, docker, _engine, mut client, _) = setup_on(|sandbox| {
        // A process of the computer that is no container, as with a remote Docker.
        let mut postgres = postgres(sandbox).remove(0);
        postgres["state"]["Pid"] = json!(std::process::id());
        vec![postgres]
    });
    wait_shown(&mut client, "postgres running");
    let stats = json!({
        "Container": "a".repeat(64), "CPUPerc": "12.34%", "MemUsage": "1.5MiB / 15GiB",
    });
    docker.write("stats", &format!("{stats}\n"));
    client.ok("monitor.watch", json!({"on": true}));
    let usage = wait_event(&mut client, "monitor.sample", |data| {
        data["containers"] != json!([])
    });
    let expected = json!([{"id": POSTGRES, "cpu": 12.3, "memory": 1536 * 1024}]);
    assert_eq!(usage, expected);

    // One that never answers does not delay the rest.
    docker.write("hang", "");
    client.events.clear();
    let start = Instant::now();
    sample(&mut client);
    sample(&mut client);
    assert!(start.elapsed() < Duration::from_secs(8));
    docker.set(&[container("postgres", 'a', &sandbox.path("work"), "exited")]);
}

// Replacement

#[cfg(target_os = "linux")]
#[test]
fn a_replacement_takes_what_is_known_of_docker() {
    let (sandbox, docker, engine, mut client, _) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    docker.set(&[container("postgres", 'a', &sandbox.path("work"), "exited")]);
    // This one would not show if it had not been seen running.
    let list = wait_shown(&mut client, "postgres exited");
    let session = number(&open_logs(&mut client, POSTGRES));
    client.attach(session);
    client.wait_text(session, "two mine");
    let logs = docker.pid("logging");
    let events = docker.pid("listening");
    docker.write("slow", "");
    client.send_request("container.start", action(POSTGRES));
    let acting = docker.pid("acting");

    let mut client = handoff::replace(&sandbox, client, Path::new(env!("CARGO_BIN_EXE_termod")));
    let state = client.ok("state", json!({}));
    assert_eq!(state["containers"], list);
    assert_eq!(state["settings"]["autoServices"], true);
    assert_eq!(state["sessions"], json!([]));
    assert!(!is_running(events));
    client.attach(session);
    client.wait_text(session, "two mine");
    client.event("session.updated");
    assert!(is_running(logs));

    // What was being done to a container goes on, and leaves nothing behind.
    docker.remove("slow");
    eventually("the action to end", || docker.exists("acted"));
    let stat = format!("/proc/{acting}/stat");
    eventually("the action to be reaped", || !Path::new(&stat).exists());
    docker.set(&postgres(&sandbox));
    wait_shown(&mut client, "postgres running");
    client.ok("session.detach", json!({"id": session}));
    eventually("the logs to end", || !is_running(logs));

    // Nobody looks at these after the next one.
    docker.remove("logging");
    let session = number(&open_logs(&mut client, POSTGRES));
    client.attach(session);
    let logs = docker.pid("logging");
    let _client = handoff::replace(&sandbox, client, Path::new(env!("CARGO_BIN_EXE_termod")));
    eventually("the logs to end", || !is_running(logs));
    drop(engine);
}

#[cfg(target_os = "linux")]
#[test]
fn a_docker_that_hangs_does_not_hold_a_replacement() {
    let (sandbox, docker, engine, mut client, _) = setup_on(postgres);
    wait_shown(&mut client, "postgres running");
    docker.write("hang", "");
    docker.tell("start");
    let hung = docker.pid("hung");
    // One that is only refused with the real state, when nothing runs anymore.
    let binary = sandbox.path("refusing");
    let script = format!(
        "#!/bin/sh\nif [ -e '{0}.once' ]; then exit 1; fi\n: >'{0}.once'\nexec '{1}' \"$@\"",
        binary.display(),
        env!("CARGO_BIN_EXE_termod")
    );
    handoff::write_script(&binary, &script);
    let params = json!({"binary": binary});
    assert_eq!(client.err("engine.replace", params), "update_failed");
    assert!(!is_running(hung));
    // All goes on as before.
    docker.remove("hang");
    docker.set(&[]);
    wait_shown(&mut client, "-");
    docker.set(&postgres(&sandbox));
    wait_shown(&mut client, "postgres running");
    docker.write("hang", "");
    fs::write(docker.dir.join("hung"), "").unwrap();
    docker.tell("start");
    let hung = docker.pid("hung");
    let mut client = handoff::replace(&sandbox, client, Path::new(env!("CARGO_BIN_EXE_termod")));
    assert!(!is_running(hung));
    docker.remove("hang");
    let running = container("postgres", 'a', &sandbox.path("work"), "paused");
    docker.set(&[running]);
    wait_shown(&mut client, "postgres paused");
    let children = format!("/proc/{0}/task/{0}/children", engine.0.id());
    let zombie = |pid: &str| {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        stat.contains(") Z ")
    };
    eventually("no process to be left", || {
        let children = fs::read_to_string(&children).unwrap();
        !children.split_whitespace().any(zombie)
    });
}

/// Removes the container that a test created, and nothing else.
pub struct Created(pub String);

impl Drop for Created {
    fn drop(&mut self) {
        let mut remove = Command::new("docker");
        let _ = remove.args(["rm", "-f", "-v", &self.0]).output();
    }
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "needs Docker, with the image alpine:3"]
fn the_real_docker_is_understood() {
    let sandbox = Sandbox::new();
    fs::remove_file(sandbox.path("home/bin/docker")).unwrap();
    let nanos = std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos();
    let name = format!("termo-task1-{nanos:x}");
    let work = sandbox.path("work");
    // No network of its own.
    let compose = format!(
        "name: {name}\nservices:\n  busy:\n    image: alpine:3\n    container_name: {name}\n    \
         network_mode: bridge\n    init: true\n    ports: ['127.0.0.1::80']\n    \
         command: sh -c 'echo ready; while :; do :; done'\n    \
         healthcheck: {{test: 'true', interval: 1s}}\n"
    );
    fs::write(work.join("compose.yaml"), compose).unwrap();
    let _engine = sandbox.start();
    let mut client = sandbox.client();
    client.add_project(&work);
    turn(&mut client, true);
    client.ok("container.list", json!({}));

    let created = Created(name.clone());
    let up = ["compose", "up", "-d", "--pull", "never"];
    let up = Command::new("docker")
        .args(up)
        .current_dir(&work)
        .output()
        .unwrap();
    assert!(
        up.status.success(),
        "{}",
        String::from_utf8_lossy(&up.stderr)
    );
    let list = wait_event(&mut client, "containers.updated", |data| {
        data["containers"][0]["health"] == "healthy"
    });
    let id = format!("{name}/busy/1");
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], id);
    assert_eq!(list[0]["files"], json!([work.join("compose.yaml")]));
    assert_eq!(list[0]["ports"].as_array().unwrap().len(), 1);

    client.ok("monitor.watch", json!({"on": true}));
    let usage = wait_event(&mut client, "monitor.sample", |data| {
        data["containers"] != json!([])
    });
    let usage = &usage[0];
    assert_eq!(usage["id"], id);
    assert!(usage["cpu"].as_f64().unwrap() > 5.0, "{usage}");
    assert!(usage["memory"].as_u64().unwrap() > 100_000, "{usage}");
    client.ok("monitor.watch", json!({"on": false}));

    let logs = number(&open_logs(&mut client, &id));
    client.attach(logs);
    client.wait_text(logs, "ready\r\n");
    client.ok("container.restart", action(&id));
    client.ok("container.stop", action(&id));
    wait_shown(&mut client, "busy exited");
    client.ok("container.start", action(&id));
    wait_shown(&mut client, "busy running");
    drop(created);
    wait_shown(&mut client, "-");
}
