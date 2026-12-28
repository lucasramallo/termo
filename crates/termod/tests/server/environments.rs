//! Services and containers that start and stop together.

use super::containers::{Created, FakeDocker, RETRY, container, turn, with_health};
use super::services::{add, sized, start, wait_line};
use super::*;

const SERVE_PORT: &str = "TEST_SERVE_PORT";

/// Not a test: takes connections in a port once `work/open` exists, if asked to
/// wait for it.
#[test]
#[ignore = "run by other tests"]
fn serve() {
    let Ok(port) = std::env::var(SERVE_PORT) else {
        return;
    };
    eventually("to be let", || {
        std::env::var_os("TEST_WAITS").is_none() || Path::new("open").exists()
    });
    let _listener = std::net::TcpListener::bind(("127.0.0.1", port.parse().unwrap())).unwrap();
    loop {
        std::thread::park();
    }
}

pub fn serve_command(port: u16, waits: bool) -> String {
    format!(
        "{}{SERVE_PORT}={port} '{}' --exact environments::serve --ignored",
        if waits { "TEST_WAITS=1 " } else { "" },
        std::env::current_exe().unwrap().display()
    )
}

pub fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.local_addr().unwrap().port()
}

fn set_service(client: &mut Client, id: &str, changes: Value) -> Value {
    let mut params = json!({"id": id, "name": "api", "command": "sleep 1000"});
    params
        .as_object_mut()
        .unwrap()
        .extend(changes.as_object().unwrap().clone());
    client.ok("service.update", params)
}

fn service(key: &str, id: &str, needs: &[&str]) -> Value {
    json!({"key": key, "needs": needs, "type": "service", "serviceId": id})
}

fn compose(sandbox: &Sandbox, name: &str, needs: &[&str]) -> Value {
    json!({
        "key": name, "needs": needs, "type": "container",
        "folder": sandbox.path("work"), "files": ["compose.yaml", "more.yaml"], "service": name,
    })
}

fn set(client: &mut Client, name: &str, items: &[Value]) -> String {
    let environment = client.ok("environment.set", json!({"name": name, "items": items}));
    environment["id"].as_str().unwrap().to_owned()
}

fn call(client: &mut Client, verb: &str, id: &str) {
    let method = format!("environment.{verb}");
    assert_eq!(client.ok(&method, json!({"id": id})), json!({}));
}

fn progress(client: &mut Client, id: &str) -> Value {
    let state = client.ok("state", json!({}));
    let mut all = state["environmentProgress"].as_array().unwrap().iter();
    all.find(|each| each["id"] == id).unwrap().clone()
}

/// `phase: key state, key state`
fn brief(progress: &Value) -> String {
    let items = progress["items"].as_array().unwrap().iter();
    let items = items.map(|item| {
        format!(
            "{} {}",
            item["key"].as_str().unwrap(),
            item["state"].as_str().unwrap()
        )
    });
    let items: Vec<String> = items.collect();
    format!(
        "{}: {}",
        progress["phase"].as_str().unwrap(),
        items.join(", ")
    )
}

fn wait_for(client: &mut Client, id: &str, expected: &str) -> Value {
    let start = Instant::now();
    loop {
        let progress = progress(client, id);
        if brief(&progress) == expected {
            return progress;
        }
        assert!(
            start.elapsed() < DEADLINE,
            "waiting for {expected}, it is {progress}"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn detail(progress: &Value, key: &str) -> String {
    let mut items = progress["items"].as_array().unwrap().iter();
    let item = items.find(|item| item["key"] == key).unwrap();
    item["detail"].as_str().unwrap_or_default().to_owned()
}

fn code<'a>(progress: &'a Value, key: &str) -> &'a Value {
    let mut items = progress["items"].as_array().unwrap().iter();
    &items.find(|item| item["key"] == key).unwrap()["code"]
}

fn setup_with(envs: &[(&str, &str)]) -> (Sandbox, FakeDocker, Engine, Client, String) {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    let envs: Vec<_> = envs.iter().copied().chain([RETRY]).collect();
    let engine = sandbox.start_with(&envs);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    (sandbox, docker, engine, client, project)
}

fn running(sandbox: &Sandbox, name: &str, digit: char) -> Value {
    container(name, digit, &sandbox.path("work"), "running")
}

/// The calls to Compose, without where its files are.
fn compose_calls(docker: &FakeDocker) -> Vec<String> {
    let calls = docker.calls().into_iter();
    let calls = calls.filter(|call| {
        call.starts_with("<compose>")
            && !["<config>", "<--dry-run>"]
                .iter()
                .any(|no| call.contains(no))
    });
    let short = calls.map(|call| {
        let verb = if call.contains("<stop>") {
            "stop"
        } else {
            "up"
        };
        let service = call.rsplit('<').next().unwrap();
        format!("{verb} {}", service.trim_end_matches('>'))
    });
    short.collect()
}

// Services

#[test]
fn a_service_has_a_folder_and_a_port() {
    let (sandbox, _engine, mut client, project) = setup();
    let id = add(&mut client, &project, "api", "pwd >where; sleep 1000");
    let changed = set_service(
        &mut client,
        &id,
        json!({"folder": "./back/api/", "port": 3000}),
    );
    assert_eq!(
        (&changed["folder"], &changed["port"]),
        (&json!("back/api"), &json!(3000))
    );
    // From a window that knows nothing about them.
    let changed = set_service(
        &mut client,
        &id,
        json!({"command": "pwd >where; sleep 1000"}),
    );
    assert_eq!(
        (&changed["folder"], &changed["port"]),
        (&json!("back/api"), &json!(3000))
    );
    let changed = set_service(
        &mut client,
        &id,
        json!({"command": "pwd >where; sleep 1000", "port": null}),
    );
    assert_eq!(
        (&changed["folder"], &changed["port"]),
        (&json!("back/api"), &json!(null))
    );
    for wrong in [
        json!({"folder": "../x"}),
        json!({"folder": "a/../../x"}),
        json!({"folder": "/tmp"}),
        json!({"folder": "a\nb"}),
        json!({"port": 0}),
        json!({"port": 65536}),
        json!({"port": "80"}),
    ] {
        let mut params = json!({"id": id, "name": "api", "command": "a"});
        params
            .as_object_mut()
            .unwrap()
            .extend(wrong.as_object().unwrap().clone());
        assert_eq!(
            client.err("service.update", params),
            "invalid_params",
            "{wrong}"
        );
    }

    assert_eq!(client.err("service.start", sized(&id)), "cwd_missing");
    fs::create_dir_all(sandbox.path("work/back/api")).unwrap();
    let session = client.ok("service.start", sized(&id));
    let folder = sandbox.path("work/back/api");
    assert_eq!(session["cwd"], json!(folder));
    assert_eq!(
        wait_line(&sandbox, "back/api/where"),
        folder.to_str().unwrap()
    );

    // A link is followed when it starts, and only inside of the project.
    fs::create_dir(sandbox.path("outside")).unwrap();
    std::os::unix::fs::symlink(sandbox.path("outside"), sandbox.path("work/out")).unwrap();
    std::os::unix::fs::symlink("back/api", sandbox.path("work/in")).unwrap();
    let params =
        json!({"projectId": project, "name": "b", "command": "sleep 1000", "folder": "out"});
    let other = client.ok("service.add", params)["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(client.err("service.start", sized(&other)), "invalid_params");
    set_service(&mut client, &other, json!({"folder": "in"}));
    assert_eq!(
        client.ok("service.start", sized(&other))["cwd"],
        json!(folder)
    );
}

// The file

#[test]
fn environments_are_saved_announced_and_checked() {
    let (sandbox, _docker, mut engine, mut client, project) = setup_with(&[]);
    let api = add(&mut client, &project, "api", "sleep 1000");
    let items = [
        service("api", &api, &["db", "db"]),
        compose(&sandbox, "db", &[]),
    ];
    let params = json!({"name": " Revenue ", "items": items});
    let new = client.ok("environment.set", params);
    let id = new["id"].as_str().unwrap().to_owned();
    let kept = json!([service("api", &api, &["db"]), compose(&sandbox, "db", &[])]);
    assert_eq!(new, json!({"id": id, "name": "Revenue", "items": kept}));
    assert_eq!(
        client.event("environments.updated"),
        json!({"environments": [new]})
    );
    let file = sandbox.path("data/environments.json");
    assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);

    let mut folder = compose(&sandbox, "db", &[]);
    folder["folder"] = json!("work");
    for items in [
        json!([service("a", &api, &[]), service("a", &api, &[])]),
        json!([service("a", &api, &["b"])]),
        json!([service("a", &api, &["db"]), compose(&sandbox, "db", &["a"])]),
        json!([folder]),
        json!([{"key": "a", "needs": [], "type": "other"}]),
    ] {
        let params = json!({"id": id, "name": "a", "items": items});
        assert_eq!(
            client.err("environment.set", params),
            "invalid_params",
            "{items}"
        );
    }
    for name in ["", "a\nb", &"a".repeat(41)] {
        let params = json!({"name": name, "items": []});
        assert_eq!(client.err("environment.set", params), "invalid_params");
    }
    let gone = json!({"name": "a", "items": [service("a", "none", &[])]});
    assert_eq!(client.err("environment.set", gone), "not_found");
    let unknown = json!({"id": "none", "name": "a", "items": []});
    assert_eq!(client.err("environment.set", unknown), "not_found");
    for verb in ["start", "stop", "remove"] {
        let method = format!("environment.{verb}");
        assert_eq!(client.err(&method, json!({"id": "none"})), "not_found");
    }

    engine.signal("-TERM");
    engine.wait();
    let mut engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    let state = client.ok("state", json!({}));
    assert_eq!(state["environments"], json!([new]));
    let renamed = json!({"id": id, "name": "b", "items": []});
    assert_eq!(client.ok("environment.set", renamed.clone()), renamed);
    call(&mut client, "remove", &id);
    assert_eq!(client.ok("state", json!({}))["environments"], json!([]));

    // One that cannot be understood is kept.
    engine.signal("-TERM");
    engine.wait();
    fs::write(&file, "{").unwrap();
    let _engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    assert_eq!(client.ok("state", json!({}))["environments"], json!([]));
    let kept = fs::read_dir(sandbox.path("data")).unwrap();
    let mut kept = kept.map(|file| file.unwrap().file_name().into_string().unwrap());
    assert!(kept.any(|name| name.starts_with("environments.json.corrupt-")));
}

#[test]
fn a_file_that_cannot_be_written_changes_nothing() {
    let (sandbox, _engine, mut client, _) = setup();
    fs::create_dir(sandbox.path("data/environments.json")).unwrap();
    let params = json!({"name": "a", "items": []});
    assert_eq!(client.err("environment.set", params), "internal");
    assert_eq!(client.ok("state", json!({}))["environments"], json!([]));
}

#[test]
fn what_is_removed_leaves_the_environments() {
    let (sandbox, _docker, _engine, mut client, project) = setup_with(&[]);
    let db = add(&mut client, &project, "db", "sleep 1000");
    let api = add(&mut client, &project, "api", "sleep 1000");
    let id = set(
        &mut client,
        "a",
        &[service("api", &api, &["db"]), service("db", &db, &[])],
    );
    client.ok("service.remove", json!({"id": db}));
    let state = client.ok("state", json!({}));
    assert_eq!(
        state["environments"][0]["items"],
        json!([service("api", &api, &[])])
    );

    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "idle: api ready");
    let remove = json!({"id": project});
    assert_eq!(
        client.err("project.remove", remove.clone()),
        "project_has_sessions"
    );
    call(&mut client, "stop", &id);
    wait_for(&mut client, &id, "idle: api stopped");
    client.ok("project.remove", remove);
    let state = client.ok("state", json!({}));
    assert_eq!(
        state["environments"],
        json!([{"id": id, "name": "a", "items": []}])
    );
    let file = fs::read_to_string(sandbox.path("data/environments.json")).unwrap();
    // Its id may be the one of the environment too.
    assert!(!file.contains("serviceId"), "{file}");
}

// Starting

#[test]
fn everything_starts_in_order_and_stops_in_reverse() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    docker.define("db", &with_health(running(&sandbox, "db", 'a'), "starting"));
    docker.define("redis", &running(&sandbox, "redis", 'b'));
    let api = add(&mut client, &project, "api", "sleep 1000");
    let web = add(&mut client, &project, "web", "sleep 1000");
    let id = set(
        &mut client,
        "a",
        &[
            service("web", &web, &["api"]),
            service("api", &api, &["db", "redis"]),
            compose(&sandbox, "db", &[]),
            compose(&sandbox, "redis", &[]),
        ],
    );
    let first = progress(&mut client, &id);
    assert_eq!(
        brief(&first),
        "idle: web stopped, api stopped, db stopped, redis stopped"
    );
    call(&mut client, "start", &id);
    // The one without a health check is ready by itself, and the api waits.
    wait_for(
        &mut client,
        &id,
        "starting: web waiting, api waiting, db starting, redis ready",
    );
    docker.set(&[
        with_health(running(&sandbox, "db", 'a'), "healthy"),
        running(&sandbox, "redis", 'b'),
    ]);
    wait_for(
        &mut client,
        &id,
        "idle: web ready, api ready, db ready, redis ready",
    );
    let sessions = client.ok("state", json!({}))["sessions"].clone();
    let titles = sessions
        .as_array()
        .unwrap()
        .iter()
        .map(|each| each["title"].clone());
    assert_eq!(titles.collect::<Vec<_>>(), ["api", "web"]);
    let up = docker
        .calls()
        .into_iter()
        .find(|call| call.ends_with("<db>") && !call.contains("<--dry-run>"))
        .unwrap();
    let work = sandbox.path("work").display().to_string();
    let files = format!("<-f><{work}/compose.yaml><-f><{work}/more.yaml>");
    let rest = format!(
        "{files}<--project-directory><{work}><up><-d><--no-deps><--no-recreate>\
         <--remove-orphans=false><db>"
    );
    assert!(
        up == format!("<compose>{rest}") || up == format!("<compose><-p><revenue>{rest}"),
        "{up}"
    );

    // Again, with nothing to do.
    let before = compose_calls(&docker);
    call(&mut client, "start", &id);
    wait_for(
        &mut client,
        &id,
        "idle: web ready, api ready, db ready, redis ready",
    );
    assert_eq!(compose_calls(&docker), before);

    client.events.clear();
    docker.write("wait-stop-db", "");
    call(&mut client, "stop", &id);
    docker.pid("waiting-db");
    let progress = progress(&mut client, &id);
    assert!(brief(&progress).starts_with("stopping: web stopped, api stopped, db ready"));
    docker.remove("wait-stop-db");
    let end = "idle: web stopped, api stopped, db stopped, redis stopped";
    let end = wait_for(&mut client, &id, end);
    // It ended with 137, because it was asked to.
    assert_eq!(detail(&end, "db"), "");
    assert_eq!(docker.count("<compose><-p><revenue><stop>"), 2);
    // Their sessions ended in the opposite order.
    let mut ended = Vec::new();
    while let Some((event, data)) = client.events.pop_front() {
        if event == "session.updated" && data["status"] == "exited" {
            ended.push(data["title"].as_str().unwrap().to_owned());
        }
    }
    assert_eq!(ended, ["web", "api"]);

    // The containers are still there, and are the ones that start again.
    call(&mut client, "start", &id);
    docker_healthy(&docker, &sandbox, &mut client, &id);
    assert!(
        docker
            .calls()
            .contains(&format!("<start><{}>", "a".repeat(64)))
    );
    assert_eq!(
        compose_calls(&docker)
            .iter()
            .filter(|call| call.starts_with("up"))
            .count(),
        2
    );
}

fn docker_healthy(docker: &FakeDocker, sandbox: &Sandbox, client: &mut Client, id: &str) {
    wait_for(
        client,
        id,
        "starting: web waiting, api waiting, db starting, redis ready",
    );
    docker.set(&[
        with_health(running(sandbox, "db", 'a'), "healthy"),
        running(sandbox, "redis", 'b'),
    ]);
    wait_for(
        client,
        id,
        "idle: web ready, api ready, db ready, redis ready",
    );
}

#[test]
fn items_that_do_not_need_each_other_start_at_once() {
    let (sandbox, docker, _engine, mut client, _) = setup_with(&[]);
    for (name, digit) in [("a", 'a'), ("b", 'b'), ("c", 'c')] {
        docker.define(name, &running(&sandbox, name, digit));
        docker.write(&format!("wait-up-{name}"), "");
    }
    // Compose knows the project by one that exists, and has its network.
    docker.set(&[container("z", 'd', &sandbox.path("work"), "exited")]);
    let items = ["a", "b", "c"].map(|name| compose(&sandbox, name, &[]));
    let id = set(&mut client, "a", &items);
    call(&mut client, "start", &id);
    for name in ["a", "b", "c"] {
        docker.pid(&format!("waiting-{name}"));
    }
    eventually("the images", || {
        detail(&progress(&mut client, &id), "a") == "Baixando a imagem."
    });
    for name in ["a", "b", "c"] {
        docker.remove(&format!("wait-up-{name}"));
    }
    wait_for(&mut client, &id, "idle: a ready, b ready, c ready");
    assert_eq!(docker.count("<compose><-p><revenue><-f>"), 3);
}

#[test]
fn a_failure_blocks_what_needs_it_and_only_that() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    docker.define("redis", &running(&sandbox, "redis", 'b'));
    docker.write(
        "fail-db",
        " Network x Creating\n Network x Error\nfailed to create network x: Error response from \
         daemon: all predefined address pools have been fully subnetted\n",
    );
    let api = add(&mut client, &project, "api", "echo again >>api; sleep 1000");
    let bad = add(&mut client, &project, "bad", "exit 3");
    let id = set(
        &mut client,
        "a",
        &[
            compose(&sandbox, "db", &[]),
            compose(&sandbox, "redis", &[]),
            service("api", &api, &["redis"]),
            service("bad", &bad, &[]),
            service("web", &bad, &["db", "redis"]),
        ][..4],
    );
    call(&mut client, "start", &id);
    let end = "idle: db failed, redis ready, api ready, bad failed";
    let end = wait_for(&mut client, &id, end);
    assert_eq!(
        detail(&end, "db"),
        "failed to create network x: Error response from daemon: all predefined address pools \
         have been fully subnetted"
    );
    assert_eq!(code(&end, "db"), "docker_failed");
    assert_eq!(detail(&end, "bad"), "Encerrado com código 3.");

    let web = add(&mut client, &project, "web", "sleep 1000");
    let last = add(&mut client, &project, "last", "sleep 1000");
    let items = [
        compose(&sandbox, "db", &[]),
        compose(&sandbox, "redis", &[]),
        service("api", &api, &["redis"]),
        service("web", &web, &["db", "redis"]),
        service("last", &last, &["web"]),
    ];
    client.ok(
        "environment.set",
        json!({"id": id, "name": "a", "items": items}),
    );
    call(&mut client, "start", &id);
    let end = "idle: db failed, redis ready, api ready, web blocked, last blocked";
    let end = wait_for(&mut client, &id, end);
    assert_eq!(detail(&end, "web"), "Precisa de db, que falhou.");
    assert_eq!(detail(&end, "last"), "Precisa de web, que não iniciou.");

    // Only what is missing starts.
    docker.remove("fail-db");
    docker.define("db", &running(&sandbox, "db", 'a'));
    call(&mut client, "start", &id);
    let end = "idle: db ready, redis ready, api ready, web ready, last ready";
    wait_for(&mut client, &id, end);
    assert_eq!(
        fs::read_to_string(sandbox.path("work/api")).unwrap(),
        "again\n"
    );
    let ups = compose_calls(&docker);
    assert_eq!(ups.iter().filter(|call| *call == "up redis").count(), 1);

    // One that ends later does not touch the others.
    docker.set(&[
        container("db", 'a', &sandbox.path("work"), "exited"),
        running(&sandbox, "redis", 'b'),
    ]);
    let end = "idle: db failed, redis ready, api ready, web ready, last ready";
    let end = wait_for(&mut client, &id, end);
    assert_eq!(detail(&end, "db"), "Encerrado com código 3.");
    client.ok("service.stop", json!({"id": web}));
    let end = "idle: db failed, redis ready, api ready, web stopped, last ready";
    wait_for(&mut client, &id, end);
}

/// An item is also starting before its container runs.
fn wait_running(client: &mut Client, service: &str) {
    eventually("the container to run", || {
        let state = client.ok("state", json!({}));
        let mut all = state["containers"].as_array().unwrap().iter();
        all.any(|each| each["service"] == service && each["state"] == "running")
    });
}

/// Of a container that ends by itself.
fn ended(sandbox: &Sandbox, name: &str, digit: char, code: i32) -> Value {
    let mut container = container(name, digit, &sandbox.path("work"), "exited");
    container["state"]["ExitCode"] = json!(code);
    container
}

#[test]
fn what_needs_one_that_ends_waits_for_that() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    docker.define("init", &running(&sandbox, "init", 'a'));
    docker.define("db", &running(&sandbox, "db", 'b'));
    let api = add(&mut client, &project, "api", "sleep 1000");
    // Somebody else waits for its end, so it is not ready when it runs.
    let config = json!({"services": {"iam": {"depends_on": {
        "init": {"condition": "service_completed_successfully"},
        "db": {"condition": "service_healthy"},
    }}}});
    docker.write("config", &config.to_string());
    let items = [
        compose(&sandbox, "db", &[]),
        compose(&sandbox, "init", &["db"]),
        service("api", &api, &["init"]),
    ];
    let id = set(&mut client, "a", &items);
    call(&mut client, "start", &id);
    wait_for(
        &mut client,
        &id,
        "starting: db ready, init starting, api waiting",
    );
    wait_running(&mut client, "init");
    let db = running(&sandbox, "db", 'b');
    docker.set(&[db.clone(), ended(&sandbox, "init", 'a', 0)]);
    let end = wait_for(&mut client, &id, "idle: db ready, init stopped, api ready");
    assert_eq!(detail(&end, "init"), "Terminou.");
    assert_eq!(code(&end, "init"), "finished");
    assert_eq!(docker.count(&format!("<start><{}>", "a".repeat(64))), 0);

    // Another start runs it again, and this time it fails.
    client.ok("service.stop", json!({"id": api}));
    wait_for(
        &mut client,
        &id,
        "idle: db ready, init stopped, api stopped",
    );
    call(&mut client, "start", &id);
    wait_for(
        &mut client,
        &id,
        "starting: db ready, init starting, api waiting",
    );
    wait_running(&mut client, "init");
    assert_eq!(docker.count(&format!("<start><{}>", "a".repeat(64))), 1);
    docker.set(&[db.clone(), ended(&sandbox, "init", 'a', 1)]);
    wait_for(&mut client, &id, "idle: db ready, init failed, api blocked");
}

#[test]
fn one_that_somebody_stopped_did_not_finish() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    let db = with_health(running(&sandbox, "db", 'a'), "starting");
    docker.define("db", &db);
    let api = add(&mut client, &project, "api", "sleep 1000");
    let items = [compose(&sandbox, "db", &[]), service("api", &api, &["db"])];
    let id = set(&mut client, "a", &items);
    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "starting: db starting, api waiting");
    wait_running(&mut client, "db");
    docker.pid("listening");
    // As `docker stop` does.
    docker.kill('a');
    docker.set(&[ended(&sandbox, "db", 'a', 0)]);
    let end = wait_for(&mut client, &id, "idle: db stopped, api blocked");
    assert_eq!(detail(&end, "api"), "Precisa de db, que parou.");
}

#[test]
fn what_never_gets_ready_fails_and_goes_on_running() {
    let (sandbox, docker, _engine, mut client, project) =
        setup_with(&[("TERMO_READY_LIMIT_MS", "1500")]);
    docker.define(
        "db",
        &with_health(running(&sandbox, "db", 'a'), "unhealthy"),
    );
    let port = free_port();
    let api = add(&mut client, &project, "api", "sleep 1000");
    set_service(&mut client, &api, json!({"port": port}));
    let web = add(&mut client, &project, "web", "sleep 1000");
    let items = [
        compose(&sandbox, "db", &[]),
        service("api", &api, &[]),
        service("web", &web, &["api"]),
    ];
    let id = set(&mut client, "a", &items);
    call(&mut client, "start", &id);
    let end = wait_for(&mut client, &id, "idle: db failed, api failed, web blocked");
    assert_eq!(code(&end, "db"), "timeout");
    assert_eq!(code(&end, "api"), "timeout");
    assert!(detail(&end, "db").starts_with("Não ficou saudável"));
    assert!(detail(&end, "api").starts_with(&format!("Não abriu a porta {port}")));
    let state = client.ok("state", json!({}));
    assert_eq!(state["sessions"][0]["status"], "running");
    assert_eq!(state["containers"][0]["state"], "running");
    // It got better.
    docker.set(&[with_health(running(&sandbox, "db", 'a'), "healthy")]);
    wait_for(&mut client, &id, "idle: db ready, api failed, web blocked");
}

#[test]
fn a_port_tells_when_a_service_is_ready() {
    let (sandbox, _docker, _engine, mut client, project) = setup_with(&[]);
    let port = free_port();
    let command = serve_command(port, true);
    let api = add(&mut client, &project, "api", &command);
    set_service(&mut client, &api, json!({"command": command, "port": port}));
    let web = add(&mut client, &project, "web", "sleep 1000");
    let items = [service("api", &api, &[]), service("web", &web, &["api"])];
    let id = set(&mut client, "a", &items);
    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "starting: api starting, web waiting");
    fs::write(sandbox.path("work/open"), "").unwrap();
    wait_for(&mut client, &id, "idle: api ready, web ready");

    // Its own process is no stranger.
    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "idle: api ready, web ready");
}

#[test]
fn a_port_that_somebody_has_is_told_and_left_alone() {
    let (_sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    let mine = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = mine.local_addr().unwrap().port();
    let api = add(&mut client, &project, "api", "sleep 1000");
    set_service(&mut client, &api, json!({"port": port}));
    let id = set(&mut client, "a", &[service("api", &api, &[])]);
    call(&mut client, "start", &id);
    let end = wait_for(&mut client, &id, "idle: api failed");
    assert_eq!(code(&end, "api"), "port_in_use");
    let told = detail(&end, "api");
    let expected = format!("A porta {port} já está em uso por ");
    assert!(told.starts_with(&expected), "{told}");
    assert!(told.contains(&std::process::id().to_string()), "{told}");
    // By its program, and not by the thread that the system names it after.
    let program = std::env::current_exe().unwrap();
    let program = program.file_name().unwrap().to_str().unwrap();
    let shown: String = program.chars().take(20).collect();
    assert!(told.contains(&shown), "{told}");
    assert_eq!(client.ok("state", json!({}))["sessions"], json!([]));

    // Another service.
    drop(mine);
    let command = serve_command(port, false);
    let other = add(&mut client, &project, "outro", &command);
    start(&mut client, &other);
    eventually("the port", || {
        std::net::TcpStream::connect(("127.0.0.1", port)).is_ok()
    });
    call(&mut client, "start", &id);
    let expected = format!("A porta {port} já está em uso pelo serviço outro.");
    eventually("the service to be told", || {
        detail(&progress(&mut client, &id), "api") == expected
    });
    client.ok("service.stop", json!({"id": other}));
    // Without any container, Docker is never asked.
    assert_eq!(docker.calls(), [""; 0]);
}

// Stopping

#[test]
fn a_stop_cancels_what_is_left_of_a_start() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    docker.define("redis", &running(&sandbox, "redis", 'b'));
    docker.define("db", &running(&sandbox, "db", 'a'));
    docker.write("wait-up-db", "");
    let api = add(&mut client, &project, "api", "sleep 1000");
    let id = set(
        &mut client,
        "a",
        &[
            compose(&sandbox, "redis", &[]),
            compose(&sandbox, "db", &["redis"]),
            service("api", &api, &["db"]),
        ],
    );
    call(&mut client, "start", &id);
    let pulling = docker.pid("waiting-db");
    wait_for(
        &mut client,
        &id,
        "starting: redis ready, db starting, api waiting",
    );
    let edit = json!({"id": id, "name": "b", "items": []});
    assert_eq!(client.err("environment.set", edit), "environment_busy");
    let remove = json!({"id": id});
    assert_eq!(client.err("environment.remove", remove), "environment_busy");
    call(&mut client, "stop", &id);
    wait_for(
        &mut client,
        &id,
        "idle: redis stopped, db stopped, api stopped",
    );
    assert!(!is_running(pulling));
    assert_eq!(client.ok("state", json!({}))["sessions"], json!([]));

    // And a start does the same to a stop.
    docker.remove("wait-up-db");
    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "idle: redis ready, db ready, api ready");
    docker.write("wait-stop-db", "");
    fs::write(sandbox.path("home/docker/waiting-db"), "").unwrap();
    call(&mut client, "stop", &id);
    docker.pid("waiting-db");
    call(&mut client, "start", &id);
    docker.remove("wait-stop-db");
    wait_for(&mut client, &id, "idle: redis ready, db ready, api ready");
}

#[test]
fn what_another_environment_uses_stays() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    docker.define("redis", &running(&sandbox, "redis", 'b'));
    docker.define("db", &running(&sandbox, "db", 'a'));
    let api = add(&mut client, &project, "api", "sleep 1000");
    let web = add(&mut client, &project, "web", "sleep 1000");
    let one = set(
        &mut client,
        "Um",
        &[
            compose(&sandbox, "redis", &[]),
            compose(&sandbox, "db", &["redis"]),
            service("api", &api, &["db"]),
        ],
    );
    let mut db = compose(&sandbox, "db", &[]);
    // The same one, called by another path.
    std::os::unix::fs::symlink(sandbox.path("work"), sandbox.path("link")).unwrap();
    db["folder"] = json!(sandbox.path("link"));
    let two = set(&mut client, "Dois", &[db, service("web", &web, &["db"])]);
    call(&mut client, "start", &one);
    wait_for(&mut client, &one, "idle: redis ready, db ready, api ready");
    // All of it runs, but nobody started this one.
    wait_for(&mut client, &two, "idle: db ready, web stopped");
    call(&mut client, "start", &two);
    wait_for(&mut client, &two, "idle: db ready, web ready");

    call(&mut client, "stop", &one);
    let end = wait_for(
        &mut client,
        &one,
        "idle: redis ready, db ready, api stopped",
    );
    assert_eq!(detail(&end, "db"), "Em uso pelo ambiente Dois.");
    assert_eq!(
        detail(&end, "redis"),
        "db precisa dele e está em uso pelo ambiente Dois."
    );
    call(&mut client, "stop", &two);
    wait_for(&mut client, &two, "idle: db stopped, web stopped");
    let end = wait_for(
        &mut client,
        &one,
        "idle: redis ready, db stopped, api stopped",
    );
    assert_eq!(detail(&end, "db"), "");
    call(&mut client, "stop", &one);
    wait_for(
        &mut client,
        &one,
        "idle: redis stopped, db stopped, api stopped",
    );
}

#[test]
fn two_environments_start_the_same_container_once() {
    let (sandbox, docker, _engine, mut client, _) = setup_with(&[]);
    docker.define("db", &running(&sandbox, "db", 'a'));
    docker.write("wait-up-db", "");
    let [one, two] = ["Um", "Dois"].map(|name| {
        let items = [compose(&sandbox, "db", &[])];
        set(&mut client, name, &items)
    });
    call(&mut client, "start", &one);
    let pulling = docker.pid("waiting-db");
    call(&mut client, "start", &two);
    wait_for(&mut client, &two, "starting: db starting");
    // The other one still wants it, and does it itself.
    fs::write(sandbox.path("home/docker/waiting-db"), "").unwrap();
    call(&mut client, "stop", &one);
    eventually("the first one to give up", || !is_running(pulling));
    docker.pid("waiting-db");
    docker.remove("wait-up-db");
    wait_for(&mut client, &two, "idle: db ready");
    let end = wait_for(&mut client, &one, "idle: db ready");
    assert_eq!(detail(&end, "db"), "Em uso pelo ambiente Dois.");
    call(&mut client, "start", &one);
    wait_for(&mut client, &one, "idle: db ready");
    assert_eq!(compose_calls(&docker), ["up db", "up db"]);
}

#[test]
fn an_item_says_which_container_it_is() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    std::os::unix::fs::symlink(sandbox.path("work"), sandbox.path("link")).unwrap();
    // Docker tells the folder as it was typed when it was made.
    let mut db = container("db", 'a', &sandbox.path("link"), "running");
    db["ports"] = json!({});
    docker.define("db", &db);
    let api = add(&mut client, &project, "api", "sleep 1000");
    let items = [compose(&sandbox, "db", &[]), service("api", &api, &["db"])];
    let id = set(&mut client, "a", &items);
    let before = progress(&mut client, &id);
    assert_eq!(before["items"][0].get("container"), Some(&Value::Null));
    assert_eq!(before["items"][1].get("container"), None);
    call(&mut client, "start", &id);
    let end = wait_for(&mut client, &id, "idle: db ready, api ready");
    let state = client.ok("state", json!({}));
    assert!(state["containers"][0]["id"].is_string());
    assert_eq!(end["items"][0]["container"], state["containers"][0]["id"]);
}

/// Two environments with the same container, and a service each.
fn two_with_db(slow: &str) -> (Sandbox, FakeDocker, Engine, Client, [String; 2]) {
    let (sandbox, docker, engine, mut client, project) = setup_with(&[]);
    docker.define("db", &running(&sandbox, "db", 'a'));
    let ids = [("A", slow), ("B", "sleep 1000")].map(|(name, command)| {
        let own = add(&mut client, &project, name, command);
        let items = [compose(&sandbox, "db", &[]), service("own", &own, &["db"])];
        set(&mut client, name, &items)
    });
    (sandbox, docker, engine, client, ids)
}

#[test]
fn what_another_one_uses_since_is_not_stopped() {
    let slow = "trap 'while [ ! -e go ]; do sleep 0.05; done; exit' TERM; echo x >up; \
         while :; do sleep 0.05; done";
    let (sandbox, docker, _engine, mut client, [a, b]) = two_with_db(slow);
    call(&mut client, "start", &a);
    wait_for(&mut client, &a, "idle: db ready, own ready");
    wait_line(&sandbox, "up");
    call(&mut client, "stop", &a);
    // While that waits for the service to end.
    call(&mut client, "start", &b);
    wait_for(&mut client, &b, "idle: db ready, own ready");
    fs::write(sandbox.path("work/go"), "").unwrap();
    let end = wait_for(&mut client, &a, "idle: db ready, own stopped");
    assert_eq!(detail(&end, "db"), "Em uso pelo ambiente B.");
    assert_eq!(compose_calls(&docker), ["up db"]);
    // Nobody uses it anymore.
    call(&mut client, "stop", &b);
    wait_for(&mut client, &b, "idle: db stopped, own stopped");
    wait_for(&mut client, &a, "idle: db stopped, own stopped");
}

#[test]
fn what_two_are_starting_stays_for_the_other() {
    let (sandbox, docker, _engine, mut client, [a, b]) = two_with_db("sleep 1000");
    docker.set(&[container("db", 'a', &sandbox.path("work"), "exited")]);
    docker.write("slow", "");
    call(&mut client, "start", &a);
    docker.pid("acting");
    call(&mut client, "start", &b);
    call(&mut client, "stop", &a);
    docker.remove("slow");
    wait_for(&mut client, &b, "idle: db ready, own ready");
    let end = wait_for(&mut client, &a, "idle: db ready, own stopped");
    assert_eq!(detail(&end, "db"), "Em uso pelo ambiente B.");
    assert_eq!(compose_calls(&docker), [""; 0]);
}

#[test]
fn what_is_stopping_is_started_again_for_another_one() {
    let (_sandbox, docker, _engine, mut client, [a, b]) = two_with_db("sleep 1000");
    call(&mut client, "start", &a);
    wait_for(&mut client, &a, "idle: db ready, own ready");
    docker.write("wait-stop-db", "");
    call(&mut client, "stop", &a);
    docker.pid("waiting-db");
    call(&mut client, "start", &b);
    // It is not ready, since it is about to end.
    wait_for(&mut client, &b, "starting: db waiting, own waiting");
    docker.remove("wait-stop-db");
    wait_for(&mut client, &b, "idle: db ready, own ready");
    assert_eq!(compose_calls(&docker), ["up db", "stop db"]);
    assert_eq!(docker.count("<start>"), 1);
}

#[test]
fn a_stop_looks_at_docker_first() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    docker.define("db", &running(&sandbox, "db", 'a'));
    let id = set(&mut client, "A", &[compose(&sandbox, "db", &[])]);
    turn(&mut client, true);
    let session = client.create(&project, "shell");
    let caller = super::requests::Caller::new(&sandbox, &mut client, session);
    let listening = docker.pid("listening");
    drop(client);
    eventually("nobody to look", || !is_running(listening));
    // Somebody starts it without a window.
    docker.set(&[running(&sandbox, "db", 'a')]);
    caller.text(&["stop", "A"]);
    eventually("it to be stopped", || compose_calls(&docker) == ["stop db"]);

    // It says so when it cannot know.
    let mut client = sandbox.client();
    wait_for(&mut client, &id, "idle: db stopped");
    docker.set(&[running(&sandbox, "db", 'a')]);
    wait_for(&mut client, &id, "idle: db ready");
    docker.write("down", "Cannot connect to the Docker daemon.\n");
    wait_for(&mut client, &id, "idle: db stopped");
    call(&mut client, "stop", &id);
    let end = wait_for(&mut client, &id, "idle: db failed");
    assert!(detail(&end, "db").starts_with("Cannot connect"));
    docker.remove("down");
    wait_for(&mut client, &id, "idle: db ready");
    call(&mut client, "stop", &id);
    wait_for(&mut client, &id, "idle: db stopped");
}

#[test]
fn a_missing_container_is_made_without_touching_the_others() {
    let (sandbox, docker, _engine, mut client, _) = setup_with(&[]);
    docker.define("db", &running(&sandbox, "db", 'a'));
    docker.define("api", &running(&sandbox, "api", 'b'));
    docker.set(&[running(&sandbox, "db", 'a')]);
    docker.write(
        "dry-api",
        " Container revenue-db-1 Stopping \n Container revenue-db-1 Stopped \n \
         Network revenue_default Removing \n Container revenue-api-1 Creating \n",
    );
    let id = set(&mut client, "A", &[compose(&sandbox, "api", &[])]);
    call(&mut client, "start", &id);
    let end = wait_for(&mut client, &id, "idle: api failed");
    let told = detail(&end, "api");
    assert!(told.contains("revenue-db-1"), "{told}");
    assert_eq!(compose_calls(&docker), [""; 0]);

    docker.write("dry-api", " Container revenue-api-1 Creating \n");
    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "idle: api ready");
    assert_eq!(compose_calls(&docker), ["up api"]);
    let calls = docker.calls();
    let mut ups = calls.iter().filter(|call| call.contains("<up>"));
    // Whatever COMPOSE_REMOVE_ORPHANS says.
    assert!(ups.all(|call| call.contains("<--remove-orphans=false>")));
}

#[test]
fn a_compose_that_cannot_rehearse_only_starts_what_is_alone() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    turn(&mut client, true);
    let session = client.create(&project, "shell");
    let caller = super::requests::Caller::new(&sandbox, &mut client, session);
    docker.define("db", &running(&sandbox, "db", 'a'));
    docker.define("api", &running(&sandbox, "api", 'b'));
    docker.set(&[running(&sandbox, "db", 'a')]);
    let id = set(&mut client, "A", &[compose(&sandbox, "api", &[])]);
    let files = ["compose.yaml", "more.yaml"].map(|file| sandbox.path("work").join(file));
    for file in &files {
        fs::write(file, "").unwrap();
    }
    let request = json!({"environment": "A", "containers": [{
        "name": "api", "folder": sandbox.path("work"),
        "files": files,
    }]});
    for flag in ["--dry-run", "--progress"] {
        docker.write("dry-fails", &format!("unknown flag: {flag}\n"));
        call(&mut client, "start", &id);
        let end = wait_for(&mut client, &id, "idle: api failed");
        assert_eq!(code(&end, "api"), "docker_failed");
        let told = detail(&end, "api");
        assert!(told.contains("Atualize o Compose"), "{told}");
        let told = super::requests::answer(caller.apply(&request));
        assert_eq!(told["items"][0]["state"], "failed", "{told}");
        let told = told["items"][0]["detail"].as_str().unwrap();
        assert!(told.contains("Update Compose"), "{told}");
    }
    assert_eq!(compose_calls(&docker), [""; 0]);

    // There is nothing to touch.
    docker.set(&[container("db", 'a', &sandbox.path("work"), "exited")]);
    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "idle: api ready");
    assert_eq!(compose_calls(&docker), ["up api"]);
}

#[test]
fn a_folder_that_leads_elsewhere_by_now_is_not_used() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    turn(&mut client, true);
    let session = client.create(&project, "shell");
    let caller = super::requests::Caller::new(&sandbox, &mut client, session);
    for folder in ["work/first", "work/api", "work/db", "work/evil"] {
        fs::create_dir(sandbox.path(folder)).unwrap();
        for file in ["compose.yaml", "more.yaml"] {
            fs::write(sandbox.path(folder).join(file), "").unwrap();
        }
    }
    let files =
        |name: &str| ["compose.yaml", "more.yaml"].map(|file| sandbox.path(name).join(file));
    docker.define(
        "first",
        &container("first", 'a', &sandbox.path("work/first"), "running"),
    );
    docker.define(
        "db",
        &container("db", 'b', &sandbox.path("work/db"), "running"),
    );
    docker.write("wait-up-first", "");
    let request = json!({
        "environment": "A",
        "containers": [
            {"name": "first", "folder": sandbox.path("work/first"),
                "files": files("work/first")},
            {"name": "db", "folder": sandbox.path("work/db"),
                "files": files("work/db"), "needs": ["first"]},
        ],
        "services": [{"name": "api", "folder": sandbox.path("work/api"),
            "command": "pwd >>../where; sleep 1000", "needs": ["first"]}],
    });
    let swap = |name: &str| {
        fs::remove_dir_all(sandbox.path(name)).unwrap();
        std::os::unix::fs::symlink(sandbox.path("work/evil"), sandbox.path(name)).unwrap();
    };
    let sent = caller.apply(&request);
    let asked = super::requests::wait_request(&mut client, &Value::Null);
    super::requests::reply(&mut client, &asked, true);
    let state = client.ok("state", json!({}));
    let id = state["environments"][0]["id"].as_str().unwrap().to_owned();
    docker.pid("waiting-first");
    // Accepted, and not started yet.
    swap("work/api");
    swap("work/db");
    docker.remove("wait-up-first");
    let end = wait_for(&mut client, &id, "idle: first ready, db failed, api failed");
    for key in ["db", "api"] {
        assert!(detail(&end, key).contains("outro lugar"), "{end}");
    }
    assert!(!sandbox.path("work/where").exists());
    assert_eq!(compose_calls(&docker), ["up first"]);
    super::requests::answer(sent);
}

// Docker

#[test]
fn docker_is_only_used_for_containers() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    let api = add(&mut client, &project, "api", "sleep 1000");
    let only = set(&mut client, "a", &[service("api", &api, &[])]);
    call(&mut client, "start", &only);
    wait_for(&mut client, &only, "idle: api ready");
    call(&mut client, "stop", &only);
    wait_for(&mut client, &only, "idle: api stopped");
    assert_eq!(docker.calls(), [""; 0]);

    // With the setting off, only those of an environment show, even stopped.
    docker.set(&[
        container("db", 'a', &sandbox.path("work"), "exited"),
        running(&sandbox, "other", 'b'),
    ]);
    let id = set(&mut client, "b", &[compose(&sandbox, "db", &[])]);
    let services = |client: &mut Client| {
        let state = client.ok("state", json!({}));
        let containers = state["containers"].as_array().unwrap().iter();
        containers
            .map(|each| each["service"].clone())
            .collect::<Vec<_>>()
    };
    eventually("the container", || services(&mut client) == ["db"]);
    turn(&mut client, true);
    eventually("the others", || services(&mut client) == ["db", "other"]);
    turn(&mut client, false);
    eventually("only that", || services(&mut client) == ["db"]);
    call(&mut client, "remove", &id);
    eventually("none", || services(&mut client).is_empty());
    let listening = docker.pid("listening");
    eventually("the events to end", || !is_running(listening));
}

#[test]
fn a_docker_that_is_down_is_told() {
    let (sandbox, docker, _engine, mut client, _) = setup_with(&[]);
    docker.write(
        "down",
        "Cannot connect to the Docker daemon. Is it running?\n",
    );
    let id = set(&mut client, "a", &[compose(&sandbox, "db", &[])]);
    call(&mut client, "start", &id);
    let end = wait_for(&mut client, &id, "idle: db failed");
    assert!(detail(&end, "db").starts_with("Cannot connect"));
    docker.define("db", &running(&sandbox, "db", 'a'));
    docker.remove("down");
    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "idle: db ready");
}

#[test]
fn a_start_goes_on_without_a_window() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    docker.define("db", &with_health(running(&sandbox, "db", 'a'), "starting"));
    let api = add(&mut client, &project, "api", "sleep 1000");
    let items = [compose(&sandbox, "db", &[]), service("api", &api, &["db"])];
    let id = set(&mut client, "a", &items);
    call(&mut client, "start", &id);
    wait_for(&mut client, &id, "starting: db starting, api waiting");
    drop(client);
    docker.set(&[with_health(running(&sandbox, "db", 'a'), "healthy")]);
    let mut client = sandbox.client();
    wait_for(&mut client, &id, "idle: db ready, api ready");
}

// Replacement

#[cfg(target_os = "linux")]
const TERMOD: &str = env!("CARGO_BIN_EXE_termod");

#[cfg(target_os = "linux")]
#[test]
fn a_start_and_a_stop_go_on_in_the_next_engine() {
    let (sandbox, docker, _engine, mut client, project) = setup_with(&[]);
    docker.define("redis", &running(&sandbox, "redis", 'b'));
    docker.define("db", &running(&sandbox, "db", 'a'));
    docker.write("wait-up-db", "");
    let api = add(&mut client, &project, "api", "sleep 1000");
    let id = set(
        &mut client,
        "a",
        &[
            compose(&sandbox, "redis", &[]),
            compose(&sandbox, "db", &["redis"]),
            service("api", &api, &["db"]),
        ],
    );
    call(&mut client, "start", &id);
    let pulling = docker.pid("waiting-db");
    let before = client.ok("state", json!({}));
    // The file is not needed.
    let file = sandbox.path("data/environments.json");
    fs::write(&file, "{").unwrap();
    let mut client = handoff::replace(&sandbox, client, Path::new(TERMOD));
    let state = client.ok("state", json!({}));
    assert_eq!(state["environments"], before["environments"]);
    assert_eq!(fs::read_to_string(&file).unwrap(), "{");
    assert!(!is_running(pulling));
    wait_for(
        &mut client,
        &id,
        "starting: redis ready, db starting, api waiting",
    );
    docker.remove("wait-up-db");
    wait_for(&mut client, &id, "idle: redis ready, db ready, api ready");

    // What was ready stays so.
    let mut client = handoff::replace(&sandbox, client, Path::new(TERMOD));
    let brief_now = brief(&progress(&mut client, &id));
    assert_eq!(brief_now, "idle: redis ready, db ready, api ready");

    docker.write("wait-stop-db", "");
    fs::write(sandbox.path("home/docker/waiting-db"), "").unwrap();
    call(&mut client, "stop", &id);
    docker.pid("waiting-db");
    let mut client = handoff::replace(&sandbox, client, Path::new(TERMOD));
    assert!(brief(&progress(&mut client, &id)).starts_with("stopping: redis ready, db ready"));
    docker.remove("wait-stop-db");
    let end = wait_for(
        &mut client,
        &id,
        "idle: redis stopped, db stopped, api stopped",
    );
    assert_eq!(detail(&end, "db"), "");
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "needs an older engine, in TERMO_OLD_ENGINE"]
fn an_older_engine_is_replaced() {
    let old = PathBuf::from(std::env::var_os("TERMO_OLD_ENGINE").unwrap());
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    docker.define("db", &running(&sandbox, "db", 'a'));
    docker.set(&[running(&sandbox, "db", 'a')]);
    let _engine = sandbox.start_command(sandbox.command_of(&old, &[RETRY]));
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let settings = client.ok("state", json!({}))["settings"].clone();
    let has_option = settings.get("autoServices").is_some();
    if has_option {
        turn(&mut client, true);
    }
    let api = add(&mut client, &project, "api", "sleep 1000");
    let session = start(&mut client, &api);
    let state = client.ok("state", json!({}));
    let items = [compose(&sandbox, "db", &[]), service("api", &api, &["db"])];
    let kept = if state.get("environments").is_some() {
        client.ok("environment.set", json!({"name": "a", "items": items}))
    } else {
        // As one that was newer left it.
        let kept = json!({"id": "e", "name": "a", "items": items});
        let file = json!({"version": 1, "environments": [kept]});
        fs::write(
            sandbox.path("data/environments.json"),
            serde_json::to_vec(&file).unwrap(),
        )
        .unwrap();
        kept
    };
    let id = kept["id"].as_str().unwrap().to_owned();
    let mut client = handoff::replace(&sandbox, client, Path::new(TERMOD));
    let state = client.ok("state", json!({}));
    // Off until the person turns it on.
    assert_eq!(state["settings"]["autoServices"], has_option);
    assert_eq!(state["environments"], json!([kept]));
    assert_eq!(state["sessions"][0]["id"], session);
    assert_eq!(state["services"][0]["folder"], "");
    wait_for(&mut client, &id, "idle: db ready, api ready");
    call(&mut client, "stop", &id);
    wait_for(&mut client, &id, "idle: db stopped, api stopped");
}

#[test]
#[ignore = "needs Docker, with the image alpine:3"]
fn the_real_compose_starts_and_stops() {
    let sandbox = Sandbox::new();
    fs::remove_file(sandbox.path("home/bin/docker")).unwrap();
    let nanos = std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos();
    let name = format!("termo-task3-{nanos:x}");
    let work = sandbox.path("work");
    let part = |service: &str, more: &str| {
        format!(
            "  {service}:\n    image: alpine:3\n    pull_policy: never\n    \
             container_name: {name}-{service}\n    network_mode: bridge\n    init: true\n    \
             command: sleep 1000\n{more}"
        )
    };
    let health = "    healthcheck: {test: 'true', interval: 1s}\n";
    // No network of its own.
    let file = format!(
        "name: {name}\nservices:\n{}{}{}",
        part("db", health),
        part("worker", "    depends_on: [never]\n"),
        part("never", "")
    );
    fs::write(work.join("compose.yaml"), file).unwrap();
    let _created = ["db", "worker", "never"].map(|each| Created(format!("{name}-{each}")));
    let _engine = sandbox.start();
    let mut client = sandbox.client();
    client.add_project(&work);
    let item = |service: &str, needs: &[&str]| {
        json!({
            "key": service, "needs": needs, "type": "container", "folder": work, "files": [],
            "service": service,
        })
    };
    let id = set(
        &mut client,
        "a",
        &[item("db", &[]), item("worker", &["db"])],
    );
    for _ in 0..2 {
        call(&mut client, "start", &id);
        wait_for(&mut client, &id, "idle: db ready, worker ready");
        let state = client.ok("state", json!({}));
        assert_eq!(state["containers"].as_array().unwrap().len(), 2);
        call(&mut client, "stop", &id);
        wait_for(&mut client, &id, "idle: db stopped, worker stopped");
    }
    let wrong = set(&mut client, "b", &[item("nothing", &[])]);
    call(&mut client, "start", &wrong);
    let end = wait_for(&mut client, &wrong, "idle: nothing failed");
    assert_eq!(detail(&end, "nothing"), "no such service: nothing");
}
