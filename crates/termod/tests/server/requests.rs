//! What agents ask through `termod service`, and the answers of the person.

use std::process::Output;

use super::agents::{FakeAgent, capture, shown, wait_status};
use super::containers::{FakeDocker, RETRY, container, turn};
use super::limits::key;
use super::services::{add, run, start, wait_end, wait_line};
use super::*;

const WAIT: (&str, &str) = ("TERMO_SERVICE_WAIT_MS", "300");

const OFF: &str = "Automatic services are off.\n";

/// What a command of a session has.
pub struct Caller {
    envs: Vec<(String, String)>,
}

impl Caller {
    pub fn new(sandbox: &Sandbox, client: &mut Client, session: u32) -> Self {
        let key = key(sandbox, client, session);
        let (socket, session) = (sandbox.socket(), session.to_string());
        let envs = [
            ("TERMO_SOCKET", socket.to_str().unwrap()),
            ("TERMO_SESSION", &session),
            ("TERMO_SESSION_KEY", &key),
        ];
        Self {
            envs: envs.map(|(name, value)| (name.into(), value.into())).into(),
        }
    }

    pub fn with(mut self, name: &str, value: &str) -> Self {
        self.envs.retain(|(other, _)| other != name);
        self.envs.push((name.into(), value.into()));
        self
    }

    /// Runs in the background.
    fn spawn(&self, args: &[&str], input: &str) -> Child {
        let mut child = Command::new(env!("CARGO_BIN_EXE_termod"))
            .arg("service")
            .args(args)
            .env_clear()
            .envs(self.envs.iter().map(|(name, value)| (name, value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // It may not read it.
        let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
        child
    }

    fn output(&self, args: &[&str], input: &str) -> Output {
        self.spawn(args, input).wait_with_output().unwrap()
    }

    pub fn text(&self, args: &[&str]) -> String {
        success(self.output(args, ""))
    }

    pub fn ok(&self, args: &[&str]) -> Value {
        serde_json::from_str(&self.text(args)).unwrap()
    }

    /// The error.
    fn err(&self, args: &[&str], input: &str) -> String {
        let output = self.output(args, input);
        assert_eq!(output.status.code(), Some(1), "{output:?}");
        assert!(output.stdout.is_empty(), "{output:?}");
        String::from_utf8(output.stderr).unwrap()
    }

    pub fn apply(&self, request: &Value) -> Child {
        self.spawn(&["apply"], &request.to_string())
    }
}

fn success(output: Output) -> String {
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    String::from_utf8(output.stdout).unwrap()
}

pub fn answer(child: Child) -> Value {
    serde_json::from_str(&success(child.wait_with_output().unwrap())).unwrap()
}

fn requests(client: &mut Client) -> Vec<Value> {
    let mut state = client.ok("state", json!({}));
    std::mem::take(state["requests"].as_array_mut().unwrap())
}

/// The only one, once there is one that is not `old`.
pub fn wait_request(client: &mut Client, old: &Value) -> Value {
    let mut found = Value::Null;
    eventually("a request", || {
        let all = requests(client);
        found = all.first().cloned().unwrap_or_default();
        !found.is_null() && found["id"] != *old
    });
    found
}

pub fn reply(client: &mut Client, request: &Value, accept: bool) {
    let mut params = json!({"id": request["id"], "accept": accept});
    if accept {
        params["revision"] = request["revision"].clone();
    }
    assert_eq!(client.ok("request.answer", params), json!({}));
}

fn one(sandbox: &Sandbox, name: &str, command: &str) -> Value {
    json!({"services": [{"name": name, "folder": sandbox.path("work"), "command": command}]})
}

fn setup_with(envs: &[(&str, &str)]) -> (Sandbox, Engine, Client, String, u32, Caller) {
    let sandbox = Sandbox::new();
    let engine = sandbox.start_with(envs);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    turn(&mut client, true);
    let session = client.create(&project, "shell");
    let caller = Caller::new(&sandbox, &mut client, session);
    (sandbox, engine, client, project, session, caller)
}

fn services(client: &mut Client) -> Value {
    client.ok("state", json!({}))["services"].take()
}

// Who may ask

#[test]
fn without_the_setting_everything_says_that_it_is_off() {
    let (sandbox, _engine, mut client, _, _, caller) = setup_with(&[]);
    turn(&mut client, false);
    for args in [
        &["list"][..],
        &["logs", "api"],
        &["wait", "x"],
        &["start", "api"],
        &["stop", "api"],
        &["restart", "api"],
        &["apply"],
    ] {
        assert_eq!(caller.text(args), OFF, "{args:?}");
    }
    let sent = caller.apply(&one(&sandbox, "api", "true"));
    assert_eq!(success(sent.wait_with_output().unwrap()), OFF);
    assert_eq!(requests(&mut client), [] as [Value; 0]);
}

#[test]
fn only_a_session_may_ask() {
    let (sandbox, _engine, mut client, project, session, caller) = setup_with(&[]);
    let wrong = Caller::new(&sandbox, &mut client, session).with("TERMO_SESSION_KEY", "x");
    assert!(wrong.err(&["list"], "").contains("not a session"));
    // Also with the setting off.
    turn(&mut client, false);
    assert!(wrong.err(&["list"], "").contains("not a session"));
    turn(&mut client, true);
    let none = Caller { envs: Vec::new() };
    assert!(none.err(&["list"], "").contains("in a session of Termo"));

    let missing = sandbox.path("run/other.sock");
    let gone = Caller::new(&sandbox, &mut client, session);
    let gone = gone.with("TERMO_SOCKET", missing.to_str().unwrap());
    assert!(gone.err(&["list"], "").contains("not running"));
    let hidden = Caller::new(&sandbox, &mut client, session).with("TERMO_SOCKET", "/no/a.sock");
    assert!(hidden.err(&["list"], "").contains("sandbox"));
    let closed = sandbox.path("closed");
    fs::create_dir(&closed).unwrap();
    let _listener = UnixListener::bind(closed.join("a.sock")).unwrap();
    fs::set_permissions(closed.join("a.sock"), PermissionsExt::from_mode(0o000)).unwrap();
    let blocked = Caller::new(&sandbox, &mut client, session)
        .with("TERMO_SOCKET", closed.join("a.sock").to_str().unwrap());
    assert!(blocked.err(&["list"], "").contains("sandbox"));

    assert_eq!(caller.output(&["remove", "a"], "").status.code(), Some(2));
    assert_eq!(caller.output(&[], "").status.code(), Some(2));

    // What a session has does not answer a request.
    let mut child = caller.apply(&one(&sandbox, "api", "true"));
    let request = wait_request(&mut client, &Value::Null);
    let params = json!({
        "id": request["id"], "accept": true, "session": session,
        "key": key(&sandbox, &mut client, session),
    });
    let refused = sandbox.connect().err("request.answer", params);
    assert_eq!(refused, "hello_required");
    assert_eq!(services(&mut client), json!([]));
    child.kill().unwrap();
    child.wait().unwrap();

    // Nor does a service have what a session has.
    let command = "env >vars; echo x >done; sleep 1000";
    let (_, id) = run(&mut client, &project, command);
    wait_line(&sandbox, "done");
    let vars = fs::read_to_string(sandbox.path("work/vars")).unwrap();
    assert!(vars.contains("PATH=") && !vars.contains("TERMO_"), "{vars}");
    client.ok("session.close", json!({"id": id}));
}

// The authorization

#[test]
fn nothing_runs_before_the_person_accepts_it() {
    let (sandbox, _engine, mut client, project, session, caller) = setup_with(&[]);
    let sent = caller.apply(&json!({"services": [{
        "name": "api", "folder": sandbox.path("work"), "command": "echo ran >ran; sleep 1000",
    }]}));
    let request = wait_request(&mut client, &Value::Null);
    assert_eq!(
        request,
        json!({
            "id": request["id"], "sessionId": session, "agent": null, "environment": null,
            "environmentChange": null, "newProjects": [], "others": [],
            "revision": request["revision"],
            "items": [{
                "type": "service", "name": "api", "folder": sandbox.path("work"),
                "command": "echo ran >ran; sleep 1000", "port": null, "files": [], "needs": [],
                "change": "new", "restarts": false,
            }],
        })
    );
    assert_eq!(services(&mut client), json!([]));
    assert_eq!(caller.ok(&["list"])["pending"], request["id"]);
    assert!(!sandbox.path("work/ran").exists());

    reply(&mut client, &request, true);
    let told = answer(sent);
    assert_eq!(told, json!({"items": [{"name": "api", "state": "ready"}]}));
    assert_eq!(wait_line(&sandbox, "ran"), "ran");
    let saved = &services(&mut client)[0];
    assert_eq!(saved["command"], "echo ran >ran; sleep 1000");
    assert_eq!(saved["projectId"], project);
    // Only once.
    for accept in [true, false] {
        let params = json!({"id": request["id"], "accept": accept});
        assert_eq!(client.err("request.answer", params), "not_found");
    }
    assert_eq!(requests(&mut client), [] as [Value; 0]);
}

#[test]
fn a_refusal_is_told_and_forgotten() {
    let (sandbox, _engine, mut client, _, _, caller) = setup_with(&[]);
    let request = one(&sandbox, "api", "echo ran >ran");
    let sent = caller.apply(&request);
    let first = wait_request(&mut client, &Value::Null);
    reply(&mut client, &first, false);
    let told = answer(sent);
    assert!(told["refused"].as_str().unwrap().contains("refused"));
    let params = json!({"id": first["id"], "accept": true});
    assert_eq!(client.err("request.answer", params), "not_found");
    // Asked again, it is asked again.
    let sent = caller.apply(&request);
    let second = wait_request(&mut client, &first["id"]);
    reply(&mut client, &second, false);
    answer(sent);
    assert_eq!(services(&mut client), json!([]));
    assert!(!sandbox.path("work/ran").exists());
}

#[test]
fn what_is_registered_needs_no_authorization() {
    let (sandbox, _engine, mut client, project, _, caller) = setup_with(&[]);
    let api = add(&mut client, &project, "api", "echo $$ >pid; sleep 1000");
    let told = answer(caller.apply(&one(&sandbox, "api", "echo $$ >pid; sleep 1000")));
    assert_eq!(told["items"][0]["state"], "ready");
    let first = wait_line(&sandbox, "pid");
    // By another name it is still that one, which goes on.
    let told = answer(caller.apply(&one(&sandbox, "web", "echo $$ >pid; sleep 1000")));
    assert_eq!(told, json!({"items": [{"name": "api", "state": "ready"}]}));
    assert_eq!(wait_line(&sandbox, "pid"), first);
    assert_eq!(requests(&mut client), [] as [Value; 0]);

    // Another command, folder or port does need it.
    fs::create_dir(sandbox.path("work/sub")).unwrap();
    let mut port = one(&sandbox, "api", "echo $$ >pid; sleep 1000");
    port["services"][0]["port"] = json!(4000);
    let mut folder = one(&sandbox, "api", "echo $$ >pid; sleep 1000");
    folder["services"][0]["folder"] = json!(sandbox.path("work/sub"));
    let mut last = Value::Null;
    for request in [&port, &folder] {
        let sent = caller.apply(request);
        let asked = wait_request(&mut client, &last);
        assert_eq!(asked["items"][0]["change"], "changed");
        last = asked["id"].clone();
        reply(&mut client, &asked, false);
        answer(sent);
    }

    let sent = caller.apply(&one(&sandbox, "api", "echo new >new; sleep 1000"));
    let asked = wait_request(&mut client, &last);
    let item = &asked["items"][0];
    assert_eq!(item["change"], "changed");
    assert_eq!(item["restarts"], true);
    assert_eq!(
        item["previous"],
        json!({
            "command": "echo $$ >pid; sleep 1000", "folder": sandbox.path("work"), "port": null, "files": [],
            "needs": [],
        })
    );
    assert_eq!(wait_line(&sandbox, "pid"), first);
    assert!(is_running(first.parse().unwrap()));
    reply(&mut client, &asked, true);
    assert_eq!(answer(sent)["items"][0]["state"], "ready");
    assert_eq!(wait_line(&sandbox, "new"), "new");
    assert!(!is_running(first.parse().unwrap()));
    let all = services(&mut client);
    assert_eq!(all.as_array().unwrap().len(), 1);
    assert_eq!(all[0]["id"], api);
}

#[test]
fn a_restart_is_waited_for() {
    let (sandbox, _engine, mut client, project, _, caller) = setup_with(&[]);
    // It takes until somebody lets it end.
    let slow = "trap 'echo x >asked; while [ ! -e go ]; do sleep 0.05; done; exit' TERM; \
         echo x >up; while :; do sleep 0.05; done";
    let (_, _) = run(&mut client, &project, slow);
    wait_line(&sandbox, "up");
    let name = services(&mut client)[0]["name"].take();
    let sent = caller.apply(&one(
        &sandbox,
        name.as_str().unwrap(),
        "echo x >new; sleep 1000",
    ));
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(asked["items"][0]["restarts"], true);
    reply(&mut client, &asked, true);
    wait_line(&sandbox, "asked");
    let list = caller.ok(&["list"]);
    assert_eq!(list["services"][0]["state"], "starting");
    let id = asked["id"].as_str().unwrap();
    let quick = caller.with(WAIT.0, WAIT.1);
    assert_eq!(quick.ok(&["wait", id])["items"][0]["state"], "starting");
    fs::write(sandbox.path("work/go"), "").unwrap();
    assert_eq!(answer(sent)["items"][0]["state"], "ready");
    assert_eq!(wait_line(&sandbox, "new"), "x");
}

#[test]
fn a_change_wins_over_a_start_that_is_under_way() {
    let (sandbox, _engine, mut client, project, _, caller) = setup_with(&[]);
    let mut last = Value::Null;
    for turn in 0..15 {
        let name = format!("s{turn}");
        let old = add(&mut client, &project, &name, "echo old >>ran; sleep 1000");
        let new = format!("echo x >new{turn}; sleep 1000");
        let sent = caller.apply(&one(&sandbox, &name, &new));
        let asked = wait_request(&mut client, &last);
        last = asked["id"].clone();
        assert_eq!(asked["items"][0]["restarts"], false);
        client.send_request("service.start", json!({"id": old, "cols": 80, "rows": 24}));
        // It is now told to restart, and most times did not even start.
        let asked = requests(&mut client).remove(0);
        assert_eq!(asked["items"][0]["restarts"], true);
        reply(&mut client, &asked, true);
        let told = answer(sent);
        assert_eq!(told["items"][0]["state"], "ready", "{turn}: {told}");
        wait_line(&sandbox, &format!("new{turn}"));
        client.ok("service.stop", json!({"id": old}));
    }
}

#[test]
fn a_folder_that_changed_since_the_request_is_refused() {
    let (sandbox, _engine, mut client, _, _, caller) = setup_with(&[]);
    fs::create_dir(sandbox.path("work/api")).unwrap();
    fs::create_dir(sandbox.path("work/evil")).unwrap();
    let mut request = one(&sandbox, "api", "echo x >../ran; sleep 1000");
    request["services"][0]["folder"] = json!(sandbox.path("work/api"));
    let sent = caller.apply(&request);
    let asked = wait_request(&mut client, &Value::Null);
    fs::remove_dir(sandbox.path("work/api")).unwrap();
    std::os::unix::fs::symlink(sandbox.path("work/evil"), sandbox.path("work/api")).unwrap();
    let params = json!({"id": asked["id"], "accept": true, "revision": asked["revision"]});
    assert_eq!(client.err("request.answer", params), "request_changed");
    let told = answer(sent);
    assert!(
        told["cancelled"].as_str().unwrap().contains("elsewhere"),
        "{told}"
    );
    assert_eq!(requests(&mut client), [] as [Value; 0]);
    assert_eq!(services(&mut client), json!([]));
    assert!(!sandbox.path("work/ran").exists());
}

#[test]
fn a_request_follows_what_the_person_does_meanwhile() {
    let (sandbox, _engine, mut client, project, _, caller) = setup_with(&[]);
    let sent = caller.apply(&one(&sandbox, "api", "echo asked >asked; sleep 1000"));
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(asked["items"][0]["change"], "new");
    client.events.clear();
    add(&mut client, &project, "api", "sleep 1000");
    let told = client.event("requests.updated");
    let item = &told["requests"][0]["items"][0];
    assert_eq!(told["requests"][0]["id"], asked["id"]);
    assert_eq!(item["change"], "changed");
    assert_eq!(item["previous"]["command"], "sleep 1000");
    // What the agent asked for is always the same.
    assert_eq!(item["command"], "echo asked >asked; sleep 1000");
    // The answer is about what was shown before that, or does not say.
    let now = told["requests"][0].clone();
    assert_ne!(now["revision"], asked["revision"]);
    for revision in [&asked["revision"], &Value::Null, &json!("")] {
        let params = json!({"id": asked["id"], "accept": true, "revision": revision});
        assert_eq!(client.err("request.answer", params), "request_changed");
    }
    let params = json!({"id": asked["id"], "accept": true});
    assert_eq!(client.err("request.answer", params), "request_changed");
    assert_eq!(services(&mut client)[0]["command"], "sleep 1000");
    assert!(!sandbox.path("work/asked").exists());
    // Nothing else changes it.
    assert_eq!(requests(&mut client), std::slice::from_ref(&now));
    reply(&mut client, &now, true);
    answer(sent);
    assert_eq!(wait_line(&sandbox, "asked"), "asked");
    assert_eq!(services(&mut client).as_array().unwrap().len(), 1);
}

#[test]
fn a_request_tells_what_else_starts_and_what_needs_what() {
    let (sandbox, _engine, mut client, project, _, caller) = setup_with(&[]);
    let ids = ["api", "web", "api"].map(|name| add(&mut client, &project, name, "sleep 1000"));
    client.ok(
        "service.update",
        json!({"id": ids[2], "name": "api", "command": "sleep 1002"}),
    );
    // The person gave them other keys. The last one is called as the first.
    let items = json!([
        {"key": "one", "needs": [], "type": "service", "serviceId": ids[0]},
        {"key": "two", "needs": ["one"], "type": "service", "serviceId": ids[1]},
        {"key": "api", "needs": ["two"], "type": "service", "serviceId": ids[2]},
    ]);
    let kept = client.ok("environment.set", json!({"name": "Shop", "items": items}));
    let ask = |needs: Value| {
        json!({"environment": "Shop", "services": [
            {"name": "web", "folder": sandbox.path("work"), "command": "sleep 1000",
                "needs": needs},
            {"name": "new", "folder": sandbox.path("work"), "command": "sleep 1001"},
        ]})
    };
    let other = |command: &str, needs: Value| {
        json!({
            "type": "service", "name": "api", "folder": sandbox.path("work"),
            "command": command, "port": null, "files": [], "needs": needs,
            "change": "same", "restarts": false,
        })
    };
    let sent = caller.apply(&ask(json!(["one", "new"])));
    let asked = wait_request(&mut client, &Value::Null);
    // By what they are, and not by the name.
    let others = json!([
        other("sleep 1000", json!([])),
        other("sleep 1002", json!(["web"])),
    ]);
    assert_eq!(asked["others"], others);
    let web = &asked["items"][0];
    // Two are called api, so it is told by its key.
    assert_eq!(web["needs"], json!(["one", "new"]));
    assert_eq!(
        (&web["change"], &web["restarts"]),
        (&json!("changed"), &json!(false))
    );
    let previous = json!({
        "command": "sleep 1000", "folder": sandbox.path("work"), "port": null, "files": [],
        "needs": ["one"],
    });
    assert_eq!(web["previous"], previous);

    // One of the others changes meanwhile.
    client.ok(
        "service.update",
        json!({"id": ids[0], "name": "api", "command": "echo x >other; sleep 1000"}),
    );
    let old = json!({"id": asked["id"], "accept": true, "revision": asked["revision"]});
    assert_eq!(client.err("request.answer", old), "request_changed");
    assert_eq!(client.ok("state", json!({}))["environments"], json!([kept]));
    let now = requests(&mut client).remove(0);
    assert_ne!(now["revision"], asked["revision"]);
    assert_eq!(now["others"][0]["command"], "echo x >other; sleep 1000");

    // What only needs something else goes on running.
    let web = start(&mut client, &ids[1]);
    let now_running = requests(&mut client).remove(0);
    assert_eq!(now_running["items"][0]["restarts"], false);
    reply(&mut client, &now_running, true);
    answer(sent);
    wait_line(&sandbox, "other");
    let sessions = client.ok("state", json!({}))["sessions"].take();
    let mut sessions = sessions.as_array().unwrap().iter();
    let same = sessions.find(|each| each["serviceId"] == ids[1]).unwrap();
    assert_eq!(
        (&same["id"], &same["status"]),
        (&json!(web), &json!("running"))
    );

    // In another order it is the same.
    answer(caller.apply(&ask(json!(["new", "one"]))));
    assert_eq!(requests(&mut client), [] as [Value; 0]);
}

#[test]
fn what_could_deceive_is_never_shown() {
    let (sandbox, _engine, mut client, _, _, caller) = setup_with(&[]);
    for (command, reason) in [
        ("echo a\nrm b", "single line"),
        ("echo \u{202e}a", "single line"),
        ("echo a\u{200b}", "single line"),
        ("echo \u{1b}[8m", "single line"),
        (&"a".repeat(1001), "1000"),
        ("", "1000"),
    ] {
        let request = one(&sandbox, "api", command).to_string();
        let error = caller.err(&["apply"], &request);
        assert!(error.contains(reason), "{error}");
    }
    for request in ["", "{", "[]", r#"{"services": [], "x": 1}"#] {
        assert!(!caller.err(&["apply"], request).is_empty());
    }
    assert!(
        caller
            .err(&["apply"], &" ".repeat(300_000))
            .contains("long")
    );
    assert_eq!(requests(&mut client), [] as [Value; 0]);
}

#[test]
fn a_request_ends_along_with_who_made_it() {
    let (sandbox, _engine, mut client, project, session, caller) = setup_with(&[]);
    let agent = FakeAgent::start(&sandbox, &mut client, session);
    agent.report(&sandbox, "UserPromptSubmit", json!({}));
    wait_status(&mut client, session, "working");
    client.events.clear();
    let first = caller.apply(&one(&sandbox, "api", "true"));
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(asked["agent"], "claude");
    let detail = json!("Autorizar serviços");
    assert_eq!(
        shown(&mut client, session),
        ("needs".into(), detail.clone(), true)
    );
    let attention = client.event("session.attention");
    assert_eq!(attention, json!({"id": session, "status": "needs"}));
    // What it does meanwhile does not hide it, but its own questions come first.
    agent.report(
        &sandbox,
        "PreToolUse",
        json!({"tool": "Read", "detail": "Ler"}),
    );
    assert_eq!(shown(&mut client, session).1, detail);
    let permission = json!({"tool": "Bash", "input": "a", "detail": "ls"});
    agent.report(&sandbox, "PermissionRequest", permission.clone());
    assert_eq!(shown(&mut client, session).1, "ls");
    agent.report(&sandbox, "PostToolUse", permission);
    assert_eq!(shown(&mut client, session).1, detail);

    // Another one takes its place.
    let second = caller.apply(&one(&sandbox, "web", "true"));
    let next = wait_request(&mut client, &asked["id"]);
    assert_eq!(requests(&mut client).len(), 1);
    assert!(
        answer(first)["cancelled"]
            .as_str()
            .unwrap()
            .contains("place")
    );
    let old = json!({"id": asked["id"], "accept": true});
    assert_eq!(client.err("request.answer", old), "not_found");
    reply(&mut client, &next, false);
    answer(second);
    assert_eq!(shown(&mut client, session).0, "working");

    // The setting.
    let sent = caller.apply(&one(&sandbox, "api", "true"));
    let asked = wait_request(&mut client, &Value::Null);
    turn(&mut client, false);
    assert_eq!(requests(&mut client), [] as [Value; 0]);
    assert_eq!(success(sent.wait_with_output().unwrap()), OFF);
    assert_eq!(shown(&mut client, session).0, "working");
    turn(&mut client, true);
    let old = json!({"id": asked["id"], "accept": true});
    assert_eq!(client.err("request.answer", old), "not_found");

    // The agent.
    let sent = caller.apply(&one(&sandbox, "api", "true"));
    wait_request(&mut client, &Value::Null);
    agent.kill();
    eventually("the request to go", || requests(&mut client).is_empty());
    assert!(
        answer(sent)["cancelled"]
            .as_str()
            .unwrap()
            .contains("ended")
    );

    // The session.
    let other = client.create(&project, "shell");
    let caller = Caller::new(&sandbox, &mut client, other);
    let sent = caller.apply(&one(&sandbox, "api", "true"));
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(asked["agent"], Value::Null);
    client.ok("session.close", json!({"id": other}));
    assert_eq!(requests(&mut client), [] as [Value; 0]);
    let output = sent.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(services(&mut client), json!([]));
}

#[test]
fn folders_outside_of_the_projects_are_offered() {
    let (sandbox, _engine, mut client, project, _, caller) = setup_with(&[]);
    fs::create_dir_all(sandbox.path("iam/.git")).unwrap();
    fs::create_dir_all(sandbox.path("iam/api")).unwrap();
    std::os::unix::fs::symlink(sandbox.path("iam"), sandbox.path("work/link")).unwrap();
    // It looks as if it was in the project.
    let mut request = one(&sandbox, "iam", "pwd >where; sleep 1000");
    request["services"][0]["folder"] = json!(sandbox.path("work/link/api"));
    let sent = caller.apply(&request);
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(asked["newProjects"], json!([sandbox.path("iam")]));
    assert_eq!(asked["items"][0]["folder"], json!(sandbox.path("iam/api")));
    reply(&mut client, &asked, true);
    answer(sent);
    let state = client.ok("state", json!({}));
    let projects = state["projects"].as_array().unwrap();
    assert_eq!(projects.len(), 2);
    assert_eq!(projects[1]["path"], json!(sandbox.path("iam")));
    assert_eq!(state["services"][0]["projectId"], projects[1]["id"]);
    assert_eq!(state["services"][0]["folder"], "api");
    assert_ne!(projects[1]["id"], project);
    let file = sandbox.path("iam/api/where");
    eventually("it to run", || file.exists());
    // It can be named, although it is of another project.
    let list = caller.ok(&["list"]);
    assert_eq!(list["services"][0]["name"], "iam");
}

#[test]
fn accepting_is_all_or_nothing() {
    let (sandbox, _engine, mut client, _, _, caller) = setup_with(&[]);
    let caller = caller.with(WAIT.0, WAIT.1);
    fs::create_dir(sandbox.path("other")).unwrap();
    let request = json!({"environment": "shop", "services": [
        {"name": "a", "folder": sandbox.path("work"), "command": "echo a >a; sleep 1000"},
        {"name": "b", "folder": sandbox.path("other"), "command": "echo b >b; sleep 1000"},
    ]});
    let sent = caller.apply(&request);
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(answer(sent)["pending"], asked["id"]);
    let before = client.ok("state", json!({}));
    // The last of the files cannot be saved.
    let file = sandbox.path("data/environments.json");
    fs::create_dir_all(file.join("x")).unwrap();
    let params = json!({"id": asked["id"], "accept": true, "revision": asked["revision"]});
    assert_eq!(client.err("request.answer", params), "internal");
    assert_eq!(client.ok("state", json!({})), before);
    let saved = |name: &str| fs::read_to_string(sandbox.path("data").join(name)).unwrap();
    assert!(!saved("projects.json").contains("other"));
    assert!(!saved("services.json").contains("echo"));
    assert!(!sandbox.path("work/a").exists());

    // It can still be answered.
    fs::remove_dir_all(&file).unwrap();
    reply(&mut client, &asked, true);
    let id = asked["id"].as_str().unwrap();
    let mut told = Value::Null;
    eventually("both to be ready", || {
        told = caller.ok(&["wait", id]);
        told["items"][1]["state"] == "ready"
    });
    assert_eq!(told["environment"], "shop");
    assert!(saved("projects.json").contains("other"));
    assert_eq!(wait_line(&sandbox, "a"), "a");
}

#[test]
fn an_environment_is_asked_for_at_once() {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    let _engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    turn(&mut client, true);
    let session = client.create(&project, "shell");
    let caller = Caller::new(&sandbox, &mut client, session);
    docker.define(
        "db",
        &container("db", 'a', &sandbox.path("work"), "running"),
    );
    let files = ["compose.yaml", "more.yaml"].map(|name| sandbox.path("work").join(name));
    for file in &files {
        fs::write(file, "").unwrap();
    }
    let request = json!({
        "environment": "Shop",
        "containers": [{"name": "db", "folder": sandbox.path("work"), "files": files}],
        "services": [
            {"name": "api", "folder": sandbox.path("work"), "command": "sleep 1000",
                "needs": ["db"]},
            // With a port, or it would be ready if its shell took long to start.
            {"name": "bad", "folder": sandbox.path("work"), "command": "exit 3",
                "port": super::environments::free_port(),
                "needs": ["api"]},
        ],
    });
    let sent = caller.apply(&request);
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(asked["environment"], "Shop");
    assert_eq!(asked["environmentChange"], "new");
    assert_eq!(asked["items"][0]["type"], "container");
    assert_eq!(asked["items"][0]["command"], Value::Null);
    assert_eq!(asked["items"][0]["files"], json!(files));
    assert_eq!(asked["items"][1]["needs"], json!(["db"]));
    assert_eq!(docker.count("<compose>"), 0);
    reply(&mut client, &asked, true);
    let told = answer(sent);
    assert_eq!(told["items"][0], json!({"name": "db", "state": "ready"}));
    assert_eq!(told["items"][1], json!({"name": "api", "state": "ready"}));
    let detail = "It ended with the code 3.";
    assert_eq!(
        told["items"][2],
        json!({"name": "bad", "state": "failed", "detail": detail})
    );

    // The same again asks nothing, and in part it takes nothing out.
    let part = json!({"environment": "Shop", "services": [request["services"][0]]});
    for request in [&part, &request] {
        assert_eq!(answer(caller.apply(request))["environment"], "Shop");
    }
    assert_eq!(requests(&mut client), [] as [Value; 0]);
    let more = json!({"environment": "Shop", "services": [
        {"name": "web", "folder": sandbox.path("work"), "command": "sleep 1001", "needs": ["api"]},
    ]});
    let sent = caller.apply(&more);
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(asked["environmentChange"], "changed");
    assert_eq!(asked["items"].as_array().unwrap().len(), 1);
    reply(&mut client, &asked, true);
    answer(sent);
    let state = client.ok("state", json!({}));
    let items = state["environments"][0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 4);

    // Of both of its streams, in order.
    assert_eq!(caller.text(&["logs", "db"]), "first\nsecond\nthird\n");
    // One that nobody put in an environment is only to be stopped.
    let mut container = container("alone", 'b', &sandbox.path("work"), "running");
    container["ports"] = json!({});
    docker.define("alone", &container);
    docker.set(&[container]);
    eventually("the container", || {
        caller.ok(&["list"])["containers"][0]["name"] == "alone"
    });
    assert!(caller.err(&["restart", "alone"], "").contains("authorize"));
    assert_eq!(caller.ok(&["stop", "alone"])["state"], "stopped");
}

#[test]
fn other_files_correct_a_container_that_was_not_found() {
    let sandbox = Sandbox::new();
    let docker = FakeDocker::new(&sandbox);
    let _engine = sandbox.start_with(&[RETRY]);
    let mut client = sandbox.client();
    let work = sandbox.path("work");
    let project = client.add_project(&work);
    turn(&mut client, true);
    let session = client.create(&project, "shell");
    let caller = Caller::new(&sandbox, &mut client, session);
    // It runs since before, from both files.
    let db = container("db", 'a', &work, "running");
    docker.define("db", &db);
    docker.set(&[db]);
    let files = ["compose.yaml", "more.yaml"].map(|name| work.join(name));
    for file in &files {
        fs::write(file, "").unwrap();
    }
    let request = |files: &[PathBuf]| {
        json!({
            "environment": "Shop",
            "containers": [{"name": "db", "folder": work, "files": files}],
            "services": [
                {"name": "api", "folder": work, "command": "sleep 1000", "needs": ["db"]},
            ],
        })
    };
    let sent = caller.apply(&request(&files[..1]));
    let asked = wait_request(&mut client, &Value::Null);
    reply(&mut client, &asked, true);
    let told = answer(sent);
    assert_eq!(told["items"][0]["state"], "failed");
    let detail = "The container of db was created with other Compose files.";
    assert_eq!(told["items"][0]["detail"], detail);

    let sent = caller.apply(&request(&files));
    let asked = wait_request(&mut client, &asked["id"]);
    // The person sees what it was.
    let item = &asked["items"][0];
    assert_eq!(item["change"], "changed");
    assert_eq!(item["files"], json!(files));
    assert_eq!(item["previous"]["files"], json!(files[..1]));
    assert_eq!(asked["others"], json!([]));
    reply(&mut client, &asked, true);
    let told = answer(sent);
    for item in told["items"].as_array().unwrap() {
        assert_eq!(item["state"], "ready", "{told}");
    }
    let state = client.ok("state", json!({}));
    let items = state["environments"][0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["key"], "db");
    assert_eq!(items[0]["files"], json!(files));
    assert_eq!(items[1]["needs"], json!(["db"]));

    // One that is there is another one, and stays.
    let sent = caller.apply(&request(&files[..1]));
    let asked = wait_request(&mut client, &asked["id"]);
    assert_eq!(asked["items"][0]["change"], "new");
    assert_eq!(asked["others"][0]["files"], json!(files));
    reply(&mut client, &asked, false);
    answer(sent);
}

#[test]
fn it_tells_when_the_person_takes_long() {
    let (sandbox, _engine, mut client, _, _, caller) = setup_with(&[]);
    let caller = caller.with(WAIT.0, WAIT.1);
    let told = answer(caller.apply(&one(&sandbox, "api", "sleep 1000")));
    let id = told["pending"].as_str().unwrap();
    assert_eq!(caller.ok(&["wait", id]), told);
    let asked = wait_request(&mut client, &Value::Null);
    assert_eq!(asked["id"], id);
    reply(&mut client, &asked, true);
    eventually("it to be ready", || {
        caller.ok(&["wait", id])["items"][0]["state"] == "ready"
    });
    assert!(caller.err(&["wait", "x"], "").contains("no request"));
}

// The rest

#[test]
fn names_are_of_the_project_or_of_its_environments() {
    let (sandbox, _engine, mut client, project, _, caller) = setup_with(&[]);
    fs::create_dir(sandbox.path("other")).unwrap();
    let other = client.add_project(&sandbox.path("other"));
    let api = add(&mut client, &project, "api", "echo $$ >pid; sleep 1000");
    let hidden = add(&mut client, &other, "hidden", "sleep 1000");
    let error = caller.err(&["start", "hidden"], "");
    assert!(error.contains("There is: api."), "{error}");

    assert_eq!(
        caller.ok(&["start", "api"]),
        json!({"name": "api", "state": "starting"})
    );
    let first = wait_line(&sandbox, "pid");
    eventually("it to run", || {
        caller.ok(&["list"])["services"][0]["state"] == "running"
    });
    fs::remove_file(sandbox.path("work/pid")).unwrap();
    caller.ok(&["restart", "api"]);
    assert_ne!(wait_line(&sandbox, "pid"), first);
    caller.ok(&["stop", "api"]);
    eventually("it to stop", || {
        caller.ok(&["list"])["services"][0]["state"] == "stopped"
    });

    let second = add(&mut client, &project, "api", "sleep 1001");
    let error = caller.err(&["start", "api"], "");
    assert!(error.contains(&api) && error.contains(&second), "{error}");
    caller.ok(&["start", &second]);

    let items = json!([
        {"key": "a", "needs": [], "type": "service", "serviceId": api},
        {"key": "h", "needs": [], "type": "service", "serviceId": hidden},
    ]);
    client.ok("environment.set", json!({"name": "all", "items": items}));
    caller.ok(&["start", "hidden"]);
    caller.ok(&["stop", "all"]);
    eventually("all to stop", || {
        let list = caller.ok(&["list"]);
        let mut items = list["environments"][0]["items"].as_array().unwrap().iter();
        items.all(|item| item["state"] == "stopped")
    });
}

#[test]
fn logs_are_plain_and_limited() {
    let (_sandbox, _engine, mut client, project, _, caller) = setup_with(&[]);
    let command = r"printf '\033[31mred\033[0m\n'; seq 1000; printf '\033]0;t\007end\n'";
    let api = add(&mut client, &project, "api", command);
    assert!(caller.err(&["logs", "api"], "").contains("no logs"));
    let session = start(&mut client, &api);
    wait_end(&mut client, session);
    let logs = caller.text(&["logs", "api"]);
    let lines: Vec<&str> = logs.lines().collect();
    assert_eq!(lines.len(), 200);
    assert_eq!((lines[0], lines[199]), ("802", "end"));
    assert!(!logs.contains('\u{1b}'));
}

#[cfg(target_os = "linux")]
#[test]
fn another_engine_goes_on_with_a_request() {
    let (sandbox, _engine, mut client, _, session, caller) = setup_with(&[]);
    let sent = caller.apply(&one(&sandbox, "api", "echo ran >ran; sleep 1000"));
    let asked = wait_request(&mut client, &Value::Null);
    let termod = Path::new(env!("CARGO_BIN_EXE_termod"));
    let mut client = super::handoff::replace(&sandbox, client, termod);
    let now = requests(&mut client).remove(0);
    let mut same = asked.clone();
    same["revision"] = now["revision"].clone();
    assert_eq!(now, same);
    // This engine did not show that one.
    let old = json!({"id": asked["id"], "accept": true, "revision": asked["revision"]});
    assert_eq!(client.err("request.answer", old), "request_changed");
    assert!(!sandbox.path("work/ran").exists());
    reply(&mut client, &now, true);
    // The command that waited lost the first engine, and found the next one.
    assert_eq!(answer(sent)["items"][0]["state"], "ready");
    assert_eq!(wait_line(&sandbox, "ran"), "ran");
    assert!(capture(&sandbox, &mut client, session, "echo ok").contains("ok"));
}
