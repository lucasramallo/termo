//! Services, from the file where they are kept to the end of all that they
//! started.

use super::*;

const SIZE: (u16, u16) = (80, 24);

/// Long enough for a busy computer, and far from the ten seconds of a stop that
/// has to be forced.
const PROMPT: Duration = Duration::from_secs(6);

pub fn add(client: &mut Client, project: &str, name: &str, command: &str) -> String {
    let params = json!({"projectId": project, "name": name, "command": command});
    let service = client.ok("service.add", params);
    service["id"].as_str().unwrap().to_owned()
}

pub fn sized(id: &str) -> Value {
    json!({"id": id, "cols": SIZE.0, "rows": SIZE.1})
}

/// Returns the id of the session.
pub fn start(client: &mut Client, service: &str) -> u32 {
    number(&client.ok("service.start", sized(service)))
}

fn number(session: &Value) -> u32 {
    session["id"].as_u64().unwrap() as u32
}

/// Adds a service with this command and starts it.
pub fn run(client: &mut Client, project: &str, command: &str) -> (String, u32) {
    let service = add(client, project, "api", command);
    let session = start(client, &service);
    (service, session)
}

/// Waits for the end, and checks that it was told as it should.
pub fn wait_end(client: &mut Client, session: u32) -> Value {
    loop {
        let updated = client.event("session.updated");
        if updated["id"] == session && updated["status"] == "exited" {
            assert_eq!(updated["stopping"], false);
            return updated;
        }
    }
}

fn sessions(client: &mut Client) -> Vec<Value> {
    let mut state = client.ok("state", json!({}));
    std::mem::take(state["sessions"].as_array_mut().unwrap())
}

/// Reads a file in `work` that a service writes as a whole line.
pub fn wait_line(sandbox: &Sandbox, name: &str) -> String {
    let file = sandbox.path("work").join(name);
    let mut line = String::new();
    eventually(name, || {
        line = fs::read_to_string(&file).unwrap_or_default();
        line.ends_with('\n')
    });
    line.trim().to_owned()
}

pub fn wait_pid(sandbox: &Sandbox, name: &str) -> i32 {
    wait_line(sandbox, name).parse().unwrap()
}

/// The processes whose terminal session is the one of `leader`.
fn members(leader: i32) -> Vec<String> {
    let output = Command::new("ps")
        .args(["-A", "-o", "sess=,pid=,stat=,args="])
        .output()
        .unwrap();
    let list = String::from_utf8_lossy(&output.stdout).into_owned();
    list.lines()
        .filter(|line| {
            let mut fields = line.split_whitespace();
            fields.next() == Some(&leader.to_string())
                && fields.nth(1).is_some_and(|stat| !stat.starts_with('Z'))
        })
        .map(str::to_owned)
        .collect()
}

/// Ignores SIGTERM along with all that it runs.
pub const STUBBORN: &str = "trap '' TERM; echo $$ >leader; while :; do sleep 1; done";

/// Tells each SIGTERM and goes on for as long as it can.
pub const COUNTING: &str =
    "exec sh -c 'trap \"echo asked >>asked\" TERM; echo $$ >leader; while :; do sleep 0.2; done'";

/// Leaves a process that is in another session, whose parent ended, and that
/// ignores SIGTERM.
pub const ORPHANING: &str = "sh -c 'setsid sh -c \"trap : TERM; echo \\$\\$ >child; \
     while :; do :; done\" & while [ ! -e go ]; do sleep 0.1; done'; echo $$ >leader; sleep 1005";

/// Waits until the engine found it, and then takes its parent away.
pub fn orphan(sandbox: &Sandbox, client: &mut Client, session: u32) -> i32 {
    let child = wait_pid(sandbox, "child");
    wait_busy(client, session);
    fs::write(sandbox.path("work/go"), "").unwrap();
    wait_pid(sandbox, "leader");
    let parent = Command::new("ps")
        .args(["-o", "ppid=", "-p", &child.to_string()])
        .output()
        .unwrap();
    let parent = String::from_utf8(parent.stdout).unwrap();
    assert!(
        !members(wait_pid(sandbox, "leader"))
            .iter()
            .any(|line| { line.split_whitespace().nth(1) == Some(parent.trim()) })
    );
    child
}

/// Waits for a sample that has what a busy process uses.
pub fn wait_busy(client: &mut Client, session: u32) {
    client.ok("monitor.watch", json!({"on": true}));
    let start = Instant::now();
    loop {
        assert!(start.elapsed() < DEADLINE, "nothing is busy");
        let sample = client.event("monitor.sample");
        let mut sessions = sample["sessions"].as_array().unwrap().iter();
        let usage = sessions.find(|usage| usage["id"] == session);
        if usage.is_some_and(|usage| usage["cpu"].as_f64().unwrap() > 1.0) {
            return;
        }
    }
}

// The file

#[test]
fn services_are_saved_announced_and_checked() {
    let sandbox = Sandbox::new();
    let mut engine = sandbox.start();
    let mut client = sandbox.client();
    let mut other = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let service = client.ok(
        "service.add",
        json!({"projectId": project, "name": " api ", "command": " npm run\tdev "}),
    );
    let id = service["id"].as_str().unwrap().to_owned();
    assert_eq!(
        service,
        json!({
            "id": id, "projectId": project, "name": "api", "command": "npm run\tdev",
            "folder": "", "port": null,
        })
    );
    let all = json!({"services": [service]});
    assert_eq!(client.event("services.updated"), all);
    assert_eq!(other.event("services.updated"), all);
    assert_eq!(client.ok("state", json!({}))["services"], all["services"]);
    // The same name is fine.
    let second = add(&mut client, &project, "api", "true");
    assert_ne!(second, id);

    let long = "é".repeat(41);
    let huge = "é".repeat(1001);
    for (name, command) in [
        ("", "x"),
        ("  ", "x"),
        (&*long, "x"),
        ("a\nb", "x"),
        ("a", ""),
        ("a", " "),
        ("a", &huge),
        ("a", "b\nc"),
        ("a", "b\0c"),
        ("a", "b\u{2028}c"),
    ] {
        let mut params = json!({"projectId": project, "name": name, "command": command});
        let code = client.err("service.add", params.clone());
        assert_eq!(code, "invalid_params", "{name:?} {command:?}");
        params["id"] = json!(id);
        assert_eq!(client.err("service.update", params), "invalid_params");
    }
    let params = json!({"projectId": "none", "name": "a", "command": "b"});
    assert_eq!(client.err("service.add", params), "not_found");
    let params = json!({"id": "none", "name": "a", "command": "b"});
    assert_eq!(client.err("service.update", params), "not_found");
    for method in [
        "service.start",
        "service.restart",
        "service.stop",
        "service.remove",
    ] {
        assert_eq!(client.err(method, sized("none")), "not_found");
    }
    for method in ["service.start", "service.restart"] {
        let params = json!({"id": id, "cols": 0, "rows": 24});
        assert_eq!(client.err(method, params), "invalid_params");
    }

    let params = json!({"id": id, "name": "web", "command": "é".repeat(1000)});
    let updated = client.ok("service.update", params);
    assert_eq!(updated["projectId"], project);
    client.ok("service.remove", json!({"id": second}));
    let file = sandbox.path("data/services.json");
    let saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved, json!({"version": 1, "services": [updated]}));
    assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);
    // An older engine would drop them from there.
    let projects = fs::read_to_string(sandbox.path("data/projects.json")).unwrap();
    assert!(!projects.contains("web"));

    engine.signal("-TERM");
    engine.wait();
    let _engine = sandbox.start();
    let mut client = sandbox.client();
    let state = client.ok("state", json!({}));
    assert_eq!(state["services"], json!([updated]));
    assert_eq!(state["sessions"], json!([]));
}

#[test]
fn a_change_that_cannot_be_saved_does_not_happen() {
    let (sandbox, _engine, mut client, project) = setup();
    let id = add(&mut client, &project, "api", "true");
    client.events.clear();
    let before = client.ok("state", json!({}));
    let data = sandbox.path("data");
    fs::set_permissions(&data, PermissionsExt::from_mode(0o500)).unwrap();
    let params = json!({"projectId": project, "id": id, "name": "b", "command": "c"});
    for method in ["service.add", "service.update", "service.remove"] {
        assert_eq!(client.err(method, params.clone()), "internal");
    }
    assert_eq!(client.ok("state", json!({})), before);
    assert!(client.events.is_empty());
    fs::set_permissions(&data, PermissionsExt::from_mode(0o700)).unwrap();
    // A removal that failed leaves it working.
    start(&mut client, &id);
}

#[test]
fn a_corrupt_file_of_services_is_preserved() {
    let sandbox = Sandbox::new();
    fs::write(sandbox.path("data/services.json"), "{broken").unwrap();
    let _engine = sandbox.start();
    let mut client = sandbox.client();
    assert_eq!(client.ok("state", json!({}))["services"], json!([]));
    let project = client.add_project(&sandbox.path("work"));
    add(&mut client, &project, "api", "true");
    let mut names = fs::read_dir(sandbox.path("data")).unwrap();
    let kept = names.find_map(|entry| {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap();
        name.starts_with("services.json.corrupt-").then_some(path)
    });
    assert_eq!(fs::read_to_string(kept.unwrap()).unwrap(), "{broken");
}

#[test]
fn services_of_a_lost_project_are_kept_and_not_shown() {
    let sandbox = Sandbox::new();
    let lost = json!({"id": "1", "projectId": "gone", "name": "a", "command": "b"});
    let file = sandbox.path("data/services.json");
    fs::write(&file, json!({"version": 1, "services": [lost]}).to_string()).unwrap();
    let _engine = sandbox.start();
    let mut client = sandbox.client();
    assert_eq!(client.ok("state", json!({}))["services"], json!([]));
    assert_eq!(client.err("service.start", sized("1")), "not_found");
    let project = client.add_project(&sandbox.path("work"));
    add(&mut client, &project, "api", "true");
    let saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let mut kept = lost;
    kept["folder"] = json!("");
    kept["port"] = Value::Null;
    assert_eq!(saved["services"][0], kept);
    assert_eq!(saved["services"].as_array().unwrap().len(), 2);
}

// Running

#[test]
fn a_service_is_a_session_that_ends_with_its_command() {
    let (sandbox, _engine, mut client, project) = setup();
    let command = "echo \"in $PWD\"; env | grep ^TERMO_; echo READY; read line; exit $line";
    let service = add(&mut client, &project, "api", command);
    let session = client.ok(
        "service.start",
        json!({"id": service, "cols": 90, "rows": 30}),
    );
    let id = number(&session);
    assert_eq!(client.event("session.created"), session);
    let work = sandbox.path("work");
    for (name, value) in [
        ("kind", json!("service")),
        ("serviceId", json!(service)),
        ("projectId", json!(project)),
        ("title", json!("api")),
        ("cwd", json!(work)),
        ("cols", json!(90)),
        ("status", json!("running")),
        ("stopping", json!(false)),
        ("stopped", json!(false)),
    ] {
        assert_eq!(session[name], value, "{name}");
    }
    client.attach(id);
    client.wait_text(id, "READY");
    let log = String::from_utf8_lossy(client.data(id)).into_owned();
    assert!(log.contains(&format!("in {}", work.display())));
    assert!(!log.contains("TERMO_"), "{log}");
    // Already running.
    assert_eq!(client.ok("service.start", sized(&service)), session);

    client.input(id, "3\n");
    let ended = wait_end(&mut client, id);
    assert_eq!(
        (&ended["exitCode"], &ended["stopped"]),
        (&json!(3), &json!(false))
    );
    assert_eq!(ended["agent"], Value::Null);
    // The log stays until the next start.
    client.attach(id);
    client.wait_text(id, "READY");
    let next = client.ok("service.start", sized(&service));
    assert_ne!(number(&next), id);
    assert_eq!(client.event("session.closed"), json!({"id": id}));
    assert_eq!(client.err("session.attach", json!({"id": id})), "not_found");
    assert_eq!(sessions(&mut client).len(), 1);

    let id = number(&next);
    client.input(id, "0\n");
    let ended = wait_end(&mut client, id);
    assert_eq!(
        (&ended["exitCode"], &ended["stopped"]),
        (&json!(0), &json!(true))
    );
}

#[test]
fn a_service_that_cannot_start_says_so() {
    let (sandbox, _engine, mut client, project) = setup();
    let (service, id) = run(&mut client, &project, "exit 4");
    wait_end(&mut client, id);
    fs::remove_dir(sandbox.path("work")).unwrap();
    assert_eq!(client.err("service.start", sized(&service)), "cwd_missing");
    // The last session is still there to be looked at.
    assert_eq!(number(&sessions(&mut client)[0]), id);
    fs::create_dir(sandbox.path("work")).unwrap();
    assert_ne!(start(&mut client, &service), id);
}

#[test]
fn a_service_and_its_session_have_the_same_name() {
    let (_sandbox, _engine, mut client, project) = setup();
    let (service, id) = run(&mut client, &project, "sleep 1000");
    client.events.clear();
    client.ok(
        "service.update",
        json!({"id": service, "name": "web", "command": "true"}),
    );
    assert_eq!(
        client.event("services.updated")["services"][0]["name"],
        "web"
    );
    assert_eq!(client.event("session.updated")["title"], "web");
    let params = json!({"id": id, "title": "other"});
    assert_eq!(client.err("session.rename", params), "invalid_params");
    let params = json!({"projectId": project, "kind": "service", "cols": 80, "rows": 24});
    assert_eq!(client.err("session.create", params), "invalid_params");
    // The new command is for the next start.
    let next = number(&client.ok("service.restart", sized(&service)));
    assert_eq!(wait_end(&mut client, next)["exitCode"], 0);
}

#[test]
fn the_color_of_a_service_is_kept_with_it() {
    let (sandbox, mut engine, mut client, project) = setup();
    let (service, id) = run(&mut client, &project, "sleep 1000");
    client.events.clear();
    let session = client.ok("session.color", json!({"id": id, "color": "green"}));
    assert_eq!(session["color"], "green");
    assert_eq!(
        client.event("services.updated")["services"][0]["color"],
        "green"
    );
    // The next session of it has it too.
    let next = number(&client.ok("service.restart", sized(&service)));
    let state = client.ok("state", json!({}));
    let sessions = state["sessions"].as_array().unwrap();
    let again = sessions.iter().find(|session| session["id"] == next);
    assert_eq!(again.unwrap()["color"], "green");
    drop(client);
    engine.signal("-TERM");
    engine.wait();

    let _engine = sandbox.start();
    let state = sandbox.client().ok("state", json!({}));
    assert_eq!(state["services"][0]["color"], "green");
}

// Stopping

#[test]
fn a_stop_ends_all_that_the_service_started_and_nothing_else() {
    let (sandbox, _engine, mut client, project) = setup();
    // An interactive shell gives each job a group of its own. The last one leaves
    // the session, and one that it starts does it again.
    let command = "echo $$ >leader; \
         sleep 1001 & \
         sh -c 'sleep 1002 & sh -c \"set -m; sleep 1003 & wait\" & wait' & \
         sh -c 'setsid sh -c \"setsid sleep 1008 & echo \\$! >far; \
         echo \\$\\$ >daemon; exec sleep 1004\" & wait' & \
         sleep 1005; echo next >next";
    let stranger = Engine(Command::new("sleep").arg("1006").spawn().unwrap());
    let other = client.create(&project, "shell");
    client.input(other, "sleep 1007 & echo $! >job\n");
    let (service, id) = run(&mut client, &project, command);
    let leader = wait_pid(&sandbox, "leader");
    let daemons = ["far", "daemon"].map(|name| wait_pid(&sandbox, name));
    // Another service, which did the same.
    let theirs =
        "sh -c 'setsid sh -c \"echo \\$\\$ >theirs; exec sleep 1009\" & wait' & sleep 1010";
    run(&mut client, &project, theirs);
    let theirs = wait_pid(&sandbox, "theirs");
    let job = wait_pid(&sandbox, "job");
    eventually("all of them", || {
        let members = members(leader).join("\n");
        [1001, 1002, 1003, 1005]
            .iter()
            .all(|time| members.contains(&format!("sleep {time}")))
    });

    let asked = Instant::now();
    assert_eq!(client.ok("service.stop", json!({"id": service})), json!({}));
    let stopping = client.event("session.updated");
    assert_eq!(
        (&stopping["status"], &stopping["stopping"]),
        (&json!("running"), &json!(true))
    );
    let ended = wait_end(&mut client, id);
    // Nothing is left by the time that the end is told.
    assert_eq!(members(leader), [""; 0]);
    assert!(asked.elapsed() < PROMPT, "{:?}", asked.elapsed());
    assert_eq!(ended["stopped"], true);
    assert_eq!(ended["exitCode"], 143);
    // The shell did not go on.
    assert!(!sandbox.path("work/next").exists());

    for pid in daemons {
        assert!(!is_running(pid));
    }
    for pid in [theirs, job, stranger.0.id() as i32] {
        assert!(is_running(pid));
    }
    // Again, with nothing to stop.
    client.ok("service.stop", json!({"id": service}));
    assert_eq!(sessions(&mut client).len(), 3);
}

#[test]
fn what_left_the_terminal_ends_with_a_service_that_ends_by_itself() {
    let (sandbox, _engine, mut client, project) = setup();
    let command = "sh -c 'setsid sh -c \"echo \\$\\$ >child; while :; do :; done\" & wait' & \
         while [ ! -e go ]; do sleep 0.1; done; exit 7";
    let (_, id) = run(&mut client, &project, command);
    let child = wait_pid(&sandbox, "child");
    wait_busy(&mut client, id);
    fs::write(sandbox.path("work/go"), "").unwrap();
    assert_eq!(wait_end(&mut client, id)["exitCode"], 7);
    assert!(!is_running(child));
}

#[test]
fn what_left_the_terminal_ends_with_the_engine() {
    let (sandbox, mut engine, mut client, project) = setup();
    let (_, id) = run(&mut client, &project, ORPHANING);
    let child = orphan(&sandbox, &mut client, id);
    engine.signal("-TERM");
    assert!(engine.wait().success());
    assert!(!is_running(child));
}

#[test]
fn a_service_may_take_its_time_and_is_asked_once() {
    let (sandbox, _engine, mut client, project) = setup();
    let command = "exec sh -c 'trap \"echo asked >>asked\" TERM; echo $$ >leader; \
         while [ ! -e go ]; do sleep 0.1; done; echo bye; exit 5'";
    let (service, id) = run(&mut client, &project, command);
    client.attach(id);
    let leader = wait_pid(&sandbox, "leader");
    for _ in 0..3 {
        client.ok("service.stop", json!({"id": service}));
    }
    wait_line(&sandbox, "asked");
    assert!(is_running(leader));
    fs::write(sandbox.path("work/go"), "").unwrap();
    let ended = wait_end(&mut client, id);
    // What the person asked for is not a failure.
    assert_eq!(
        (&ended["exitCode"], &ended["stopped"]),
        (&json!(5), &json!(true))
    );
    client.wait_text(id, "bye");
    assert_eq!(wait_line(&sandbox, "asked"), "asked");
}

#[test]
fn a_service_that_ignores_sigterm_is_forced_without_holding_up_anything() {
    let (sandbox, _engine, mut client, project) = setup();
    let shell = client.create(&project, "shell");
    client.attach(shell);
    let (service, id) = run(&mut client, &project, STUBBORN);
    let leader = wait_pid(&sandbox, "leader");
    let asked = Instant::now();
    let restart = client.send_request("service.restart", sized(&service));
    // The same connection goes on meanwhile.
    client.run(shell, "true");
    assert!(asked.elapsed() < PROMPT);
    assert!(!client.responses.contains_key(&restart));
    assert!(is_running(leader));
    assert_eq!(
        client.err("service.remove", json!({"id": service})),
        "service_running"
    );
    let code = client.err("project.remove", json!({"id": project}));
    assert_eq!(code, "project_has_sessions");

    let ended = wait_end(&mut client, id);
    let took = asked.elapsed();
    assert!(took > Duration::from_millis(9500), "{took:?}");
    assert_eq!(members(leader), [""; 0]);
    assert_eq!(
        (&ended["exitCode"], &ended["stopped"]),
        (&json!(137), &json!(true))
    );
    let next = client.response(restart);
    assert_ne!(next["result"]["id"], id);
    assert_eq!(next["result"]["status"], "running");
}

#[test]
fn what_a_leader_leaves_behind_is_ended_too() {
    let (sandbox, _engine, mut client, project) = setup();
    // One that obeys and one that does not.
    let command = "echo $$ >leader; \
         sh -c 'trap \"\" HUP; trap \"echo asked >>asked; exit\" TERM; echo $$ >child; \
         while :; do sleep 0.1; done' & \
         sh -c 'trap \"\" HUP TERM; echo $$ >stubborn; while :; do sleep 1; done' & \
         while [ ! -e go ]; do sleep 0.1; done; exit 6";
    let (service, id) = run(&mut client, &project, command);
    let leader = wait_pid(&sandbox, "leader");
    let child = wait_pid(&sandbox, "child");
    let stubborn = wait_pid(&sandbox, "stubborn");
    fs::write(sandbox.path("work/go"), "").unwrap();
    // It is told that there is something to wait for.
    let stopping = client.event("session.updated");
    assert_eq!(
        (&stopping["status"], &stopping["stopping"]),
        (&json!("running"), &json!(true))
    );
    eventually("the child to end", || !is_running(child));
    assert_eq!(wait_line(&sandbox, "asked"), "asked");
    assert!(is_running(stubborn));
    let ended = wait_end(&mut client, id);
    assert_eq!(members(leader), [""; 0]);
    // Nobody asked for it, and it failed.
    assert_eq!(
        (&ended["exitCode"], &ended["stopped"]),
        (&json!(6), &json!(false))
    );
    client.ok("service.remove", json!({"id": service}));
}

#[test]
fn a_service_can_be_stopped_while_its_shell_starts() {
    let (sandbox, _engine, mut client, project) = setup();
    let profile = sandbox.path("home/.bash_profile");
    fs::write(
        &profile,
        "echo x >starting; while [ ! -e go ]; do sleep 0.05; done\n",
    )
    .unwrap();
    let (service, id) = run(&mut client, &project, "sleep 1000");
    wait_line(&sandbox, "starting");
    client.ok("service.stop", json!({"id": service}));
    let asked = Instant::now();
    fs::write(sandbox.path("work/go"), "").unwrap();
    let ended = wait_end(&mut client, id);
    // Only Linux tells that the shell is not listening yet.
    if cfg!(target_os = "linux") {
        assert!(asked.elapsed() < PROMPT, "{:?}", asked.elapsed());
    }
    assert_eq!(ended["stopped"], true);
}

/// The shell gets the signal just before it starts the command, and only notices
/// once that ends.
fn stop_before_the_command(prepare: &str) {
    let (sandbox, _engine, mut client, project) = setup();
    let command = format!("{prepare}; while [ -z \"$got\" ]; do :; done; sleep 1000");
    let (service, id) = run(&mut client, &project, &command);
    wait_line(&sandbox, "starting");
    client.ok("service.stop", json!({"id": service}));
    let asked = Instant::now();
    fs::write(sandbox.path("work/go"), "").unwrap();
    wait_end(&mut client, id);
    if cfg!(target_os = "linux") {
        assert!(asked.elapsed() < PROMPT, "{:?}", asked.elapsed());
    }
}

#[test]
fn a_command_that_starts_right_after_the_stop_ends_too() {
    stop_before_the_command("trap 'got=1' TERM; echo x >starting");
}

#[test]
fn a_command_that_starts_after_a_late_stop_ends_too() {
    let prepare = "trap '' TERM; echo x >starting; while [ ! -e go ]; do sleep 0.05; done; \
         trap 'got=1' TERM";
    stop_before_the_command(prepare);
}

/// Runs a script of bash that has nothing under it when it is asked to end.
fn stop_a_script(on_end: &str) -> (Sandbox, Engine, Client, u32) {
    let (sandbox, engine, mut client, project) = setup();
    let script = format!(
        "wait_a_bit() {{ sleep 0.6; }}\n\
         trap '{on_end}; exit' TERM\nmkfifo never; exec 3<>never\necho $$ >leader\n\
         while :; do read -t 0.5 <&3; done\n"
    );
    fs::write(sandbox.path("work/script"), script).unwrap();
    let (service, id) = run(&mut client, &project, "exec bash script");
    wait_pid(&sandbox, "leader");
    client.ok("service.stop", json!({"id": service}));
    (sandbox, engine, client, id)
}

#[test]
fn what_a_program_starts_to_end_well_is_left_alone() {
    let tidy = "sh -c \"trap \\\"echo x >hurt; exit\\\" TERM; \
         sleep 1.5; echo x >tidied\"";
    let (sandbox, _engine, mut client, id) = stop_a_script(tidy);
    wait_end(&mut client, id);
    assert!(!sandbox.path("work/hurt").exists());
    assert!(sandbox.path("work/tidied").exists());
}

#[test]
fn a_program_that_ignores_it_while_it_ends_is_not_asked_again() {
    let on_end =
        "trap \"\" TERM; wait_a_bit; trap \"echo x >again\" TERM; wait_a_bit; echo x >ended";
    let (sandbox, _engine, mut client, id) = stop_a_script(on_end);
    wait_end(&mut client, id);
    assert!(!sandbox.path("work/again").exists());
    assert!(sandbox.path("work/ended").exists());
}

#[test]
fn a_stopped_job_ends_too() {
    let (sandbox, _engine, mut client, project) = setup();
    let command = "sleep 1000 & echo $! >job; kill -STOP $!; sleep 1000";
    let (service, id) = run(&mut client, &project, command);
    let job = wait_pid(&sandbox, "job");
    eventually("the job to stop", || {
        let mut ps = Command::new("ps");
        ps.args(["-o", "stat=", "-p", &job.to_string()]);
        ps.output().unwrap().stdout.starts_with(b"T")
    });
    let asked = Instant::now();
    client.ok("service.stop", json!({"id": service}));
    wait_end(&mut client, id);
    assert!(asked.elapsed() < PROMPT);
    assert!(!is_running(job));
}

#[test]
fn an_engine_that_ends_leaves_no_service_behind() {
    let (sandbox, mut engine, mut client, project) = setup();
    run(&mut client, &project, STUBBORN);
    let leader = wait_pid(&sandbox, "leader");
    engine.signal("-TERM");
    assert!(engine.wait().success());
    eventually("the service to end", || members(leader).is_empty());
}

// More than one request

#[test]
fn many_requests_never_make_two_sessions_of_a_service() {
    let (_sandbox, _engine, mut first, project) = setup();
    let mut second = _sandbox.client();
    let service = add(&mut first, &project, "api", "sleep 1000");
    let mut requests = [Vec::new(), Vec::new()];
    for turn in 0..12 {
        let method = ["service.start", "service.restart", "service.start"][turn % 3];
        for (client, requests) in [&mut first, &mut second].into_iter().zip(&mut requests) {
            requests.push(client.send_request(method, sized(&service)));
        }
        if turn == 7 {
            first.send_request("service.stop", json!({"id": service}));
        }
    }
    for (client, requests) in [&mut first, &mut second].into_iter().zip(requests) {
        for request in requests {
            let answer = client.response(request);
            let stopped = answer["error"]["code"] == "service_stopped";
            assert!(
                stopped || answer["result"]["serviceId"] == *service,
                "{answer}"
            );
        }
    }
    // As the events tell it, there was never more than one.
    second.ok("state", json!({}));
    let mut open = 0;
    for (event, data) in std::mem::take(&mut second.events) {
        match &*event {
            "session.created" => open += 1,
            "session.closed" => open -= 1,
            _ => {}
        }
        assert!((0..=1).contains(&open), "{event} {data}");
    }
    let left = sessions(&mut first);
    assert_eq!(left.len(), 1);
    assert_eq!(left[0]["status"], "running");
}

#[test]
fn a_stop_cancels_a_restart() {
    let (sandbox, _engine, mut client, project) = setup();
    let (service, id) = run(&mut client, &project, COUNTING);
    let leader = wait_pid(&sandbox, "leader");
    let restarts = [(); 2].map(|()| client.send_request("service.restart", sized(&service)));
    client.ok("service.stop", json!({"id": service}));
    for restart in restarts {
        let answer = client.response(restart);
        assert_eq!(answer["error"]["code"], "service_stopped");
        assert!(is_running(leader));
    }
    wait_end(&mut client, id);
    let left = sessions(&mut client);
    assert_eq!((left.len(), &left[0]["id"]), (1, &json!(id)));
    assert_eq!(left[0]["status"], "exited");
}

#[test]
fn closing_the_session_of_a_service_stops_it_first() {
    let (sandbox, _engine, mut client, project) = setup();
    let command = "exec sh -c 'trap \"echo asked >>asked; exit\" TERM; echo $$ >leader; \
         while :; do sleep 0.1; done'";
    let (service, id) = run(&mut client, &project, command);
    let leader = wait_pid(&sandbox, "leader");
    client.ok("session.close", json!({"id": id}));
    assert_eq!(client.event("session.closed"), json!({"id": id}));
    assert!(!is_running(leader));
    assert_eq!(wait_line(&sandbox, "asked"), "asked");
    let state = client.ok("state", json!({}));
    assert_eq!(state["sessions"], json!([]));
    assert_eq!(state["services"][0]["id"], *service);

    // One that ended goes at once.
    let id = start(&mut client, &service);
    client.ok("service.stop", json!({"id": service}));
    wait_end(&mut client, id);
    client.ok("session.close", json!({"id": id}));
    assert_eq!(sessions(&mut client), [Value::Null; 0]);
}

#[test]
fn removing_takes_the_session_and_the_services_along() {
    let (sandbox, _engine, mut client, project) = setup();
    let (service, id) = run(&mut client, &project, "sleep 1000");
    let kept = add(&mut client, &project, "web", "true");
    assert_eq!(
        client.err("service.remove", json!({"id": service})),
        "service_running"
    );
    let code = client.err("project.remove", json!({"id": project}));
    assert_eq!(code, "project_has_sessions");
    client.ok("service.stop", json!({"id": service}));
    wait_end(&mut client, id);
    client.events.clear();
    client.ok("service.remove", json!({"id": service}));
    assert_eq!(client.event("session.closed"), json!({"id": id}));
    let left = client.event("services.updated");
    assert_eq!(left["services"][0]["id"], *kept);
    assert_eq!(left["services"].as_array().unwrap().len(), 1);

    let id = start(&mut client, &kept);
    wait_end(&mut client, id);
    client.ok("project.remove", json!({"id": project}));
    assert_eq!(client.event("services.updated"), json!({"services": []}));
    let state = client.ok("state", json!({}));
    assert_eq!(
        (&state["services"], &state["sessions"]),
        (&json!([]), &json!([]))
    );
    let saved = fs::read(sandbox.path("data/services.json")).unwrap();
    let saved: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(saved["services"], json!([]));
}
