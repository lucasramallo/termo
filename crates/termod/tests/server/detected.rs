//! Servers that the agents left running outside of their terminals.

use super::agents::{FakeAgent, shown};
use super::containers::turn;
use super::environments::{free_port, serve_command};
use super::limits::key;
use super::services::wait_pid;
use super::*;

/// Runs each command that it is given in a session of the system of its own, as
/// Claude Code does. Its tools, such as MCP servers, stay in the terminal.
const AGENT: &str = r#"
echo $$ >agent
while :; do
  for file in ask/*; do
    [ -e "$file" ] || continue
    command=$(cat "$file")
    case "$file" in
      */tool*) bash -c "$command" </dev/null >/dev/null 2>&1 & ;;
      *) setsid bash -c "$command" </dev/null >/dev/null 2>&1 & ;;
    esac
    rm "$file"
  done
  sleep 0.05
done
"#;

struct Setup {
    sandbox: Sandbox,
    client: Client,
    session: u32,
    agent: FakeAgent,
    engine: Engine,
}

impl Drop for Setup {
    fn drop(&mut self) {
        // The engine only ends what is in a terminal. All of these have the socket
        // of this test, which no other process has.
        let socket = format!("TERMO_SOCKET={}", self.sandbox.socket().display());
        for entry in fs::read_dir("/proc").unwrap().flatten() {
            let vars = fs::read(entry.path().join("environ")).unwrap_or_default();
            let mut vars = vars.split(|byte| *byte == 0);
            let pid = entry.file_name().into_string().unwrap_or_default();
            if pid.parse::<u32>().is_ok() && vars.any(|var| var == socket.as_bytes()) {
                let _ = Command::new("kill")
                    .args(["-9", &pid])
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }
}

impl Setup {
    fn new() -> Self {
        let sandbox = Sandbox::new();
        let engine = sandbox.start();
        let mut client = sandbox.client();
        let project = client.add_project(&sandbox.path("work"));
        turn(&mut client, true);
        let session = client.create(&project, "shell");
        let key = key(&sandbox, &mut client, session);
        fs::create_dir(sandbox.path("work/ask")).unwrap();
        fs::write(sandbox.path("work/agent.sh"), AGENT).unwrap();
        client.input(session, "sh agent.sh\n");
        let pid = wait_pid(&sandbox, "agent");
        let agent = FakeAgent::of(session, key, pid as u32);
        agent.report(&sandbox, "UserPromptSubmit", json!({}));
        Self {
            sandbox,
            client,
            session,
            agent,
            engine,
        }
    }

    /// The agent runs a command. `tool` in the name is one of its tools.
    fn ask(&self, name: &str, command: &str) {
        fs::write(self.sandbox.path("work/new"), command).unwrap();
        let file = self.sandbox.path("work/ask").join(name);
        fs::rename(self.sandbox.path("work/new"), file).unwrap();
    }

    /// Runs a script that writes its pid and becomes a server.
    fn serve(&self, name: &str, port: u16) -> i32 {
        let script = format!(
            "echo $$ >{name}.pid\n{}\nexit\n",
            serve_command(port, false)
        );
        fs::write(self.sandbox.path("work").join(name), script).unwrap();
        self.ask(name, &format!("sh {name}; true"));
        wait_pid(&self.sandbox, &format!("{name}.pid"))
    }

    fn detected(&mut self) -> Vec<Value> {
        let mut state = self.client.ok("state", json!({}));
        std::mem::take(state["detected"].as_array_mut().unwrap())
    }

    fn wait_detected(&mut self, count: usize) -> Vec<Value> {
        let mut found = Vec::new();
        eventually("the servers", || {
            found = self.detected();
            found.len() == count
        });
        found
    }

    fn wait_shown(&mut self, status: &str) {
        eventually(status, || shown(&mut self.client, self.session).0 == status);
    }
}

fn is_free(port: u16) -> bool {
    std::net::TcpStream::connect(("127.0.0.1", port)).is_err()
}

#[test]
fn servers_of_an_agent_are_found_and_stopped() {
    let mut setup = Setup::new();
    let (port, other, tool) = (free_port(), free_port(), free_port());
    let top = setup.serve("web.sh", port);
    setup.serve("other.sh", other);
    setup.ask("tool", &serve_command(tool, false));
    setup.ask("job", "echo $$ >job.pid; while :; do sleep 1; done");
    eventually("the tool", || !is_free(tool));
    let found = setup.wait_detected(2);
    let web = found.iter().find(|each| each["name"] == "web.sh").unwrap();
    let project = setup.client.ok("state", json!({}))["projects"][0]["id"].take();
    assert_eq!(
        *web,
        json!({
            "id": web["id"], "sessionId": setup.session, "agent": "claude", "projectId": project,
            "name": "web.sh", "command": "sh web.sh", "folder": setup.sandbox.path("work"),
            "ports": [port], "stopping": false,
        })
    );

    setup.client.ok("monitor.watch", json!({"on": true}));
    let sample = setup.client.wait("a sample", |client| {
        let at = client.events.iter().position(|(name, data)| {
            name == "monitor.sample" && data["detected"].as_array().unwrap().len() == 2
        })?;
        client.events.remove(at)
    });
    let mut usage = sample.1["detected"].as_array().unwrap().iter();
    let usage = usage.find(|usage| usage["id"] == web["id"]).unwrap();
    assert!(usage["memory"].as_u64().unwrap() > 100_000, "{usage}");
    setup.client.ok("monitor.watch", json!({"on": false}));

    let id = json!({"id": web["id"]});
    assert_eq!(setup.client.ok("detected.stop", id.clone()), json!({}));
    assert!(is_free(port) && !is_running(top));
    assert_eq!(setup.client.err("detected.stop", id), "not_found");
    let left = setup.wait_detected(1);
    assert_eq!(left[0]["name"], "other.sh");
    // Nothing else ended.
    assert!(!is_free(other) && !is_free(tool));
    assert!(is_running(wait_pid(&setup.sandbox, "job.pid")));
    assert!(is_running(wait_pid(&setup.sandbox, "agent")));
}

#[test]
fn servers_outlive_their_session_and_the_setting() {
    let mut setup = Setup::new();
    let port = free_port();
    setup.serve("web.sh", port);
    let before = setup.wait_detected(1);
    let id = setup.session;
    setup.client.ok("session.close", json!({"id": id}));
    let after = setup.wait_detected(1);
    assert_eq!(after[0]["sessionId"], Value::Null);
    assert_eq!(after[0]["id"], before[0]["id"]);
    let agent = wait_pid(&setup.sandbox, "agent");
    eventually("the agent to end", || !is_running(agent));
    assert_eq!(setup.detected()[0]["agent"], "claude");

    turn(&mut setup.client, false);
    assert_eq!(setup.detected(), [] as [Value; 0]);
    assert!(!is_free(port));
}

#[test]
fn an_agent_that_left_only_servers_is_done() {
    let mut setup = Setup::new();
    let port = free_port();
    setup.serve("web.sh", port);
    setup.wait_detected(1);
    let stop = |setup: &Setup, count: u32| {
        setup
            .agent
            .report(&setup.sandbox, "UserPromptSubmit", json!({}));
        setup
            .agent
            .report(&setup.sandbox, "Stop", json!({"background": count}));
    };
    stop(&setup, 1);
    setup.wait_shown("done");

    // More than what is known here.
    stop(&setup, 2);
    assert_eq!(shown(&mut setup.client, setup.session).0, "working");
    // One that is no server.
    setup.ask("job", "echo $$ >job.pid; while :; do sleep 1; done");
    let job = wait_pid(&setup.sandbox, "job.pid");
    stop(&setup, 2);
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(3) {
        assert_eq!(shown(&mut setup.client, setup.session).0, "working");
        std::thread::sleep(Duration::from_millis(50));
    }
    Command::new("kill")
        .args(["-9", &job.to_string()])
        .status()
        .unwrap();
    eventually("the job to end", || !is_running(job));
    stop(&setup, 1);
    setup.wait_shown("done");
    // It is as before without the setting.
    turn(&mut setup.client, false);
    let detail = json!("1 tarefa em segundo plano");
    assert_eq!(
        shown(&mut setup.client, setup.session),
        ("working".into(), detail, true)
    );
    turn(&mut setup.client, true);
    setup.wait_shown("done");
    // The server is gone, and the agent will say so.
    let id = setup.wait_detected(1)[0]["id"].take();
    setup.client.ok("detected.stop", json!({"id": id}));
    setup.wait_shown("working");
}

#[test]
fn a_server_becomes_a_service() {
    let mut setup = Setup::new();
    let port = free_port();
    let top = setup.serve("web.sh", port);
    let found = setup.wait_detected(1).remove(0);
    let adopt = |changes: Value| {
        let mut params = json!({
            "id": found["id"], "name": "web", "command": found["command"],
            "folder": found["folder"], "port": port,
        });
        params
            .as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        params
    };
    for (changes, code) in [
        (json!({"id": "1-1"}), "not_found"),
        (json!({"folder": "/"}), "invalid_params"),
        (json!({"command": ""}), "invalid_params"),
        (json!({"name": "a\nb"}), "invalid_params"),
        (json!({"port": 0}), "invalid_params"),
    ] {
        assert_eq!(setup.client.err("detected.adopt", adopt(changes)), code);
    }
    assert!(is_running(top));

    fs::remove_file(setup.sandbox.path("work/web.sh.pid")).unwrap();
    let service = setup.client.ok("detected.adopt", adopt(json!({})));
    assert!(!is_running(top));
    assert_eq!(service["command"], "sh web.sh");
    assert_eq!(service["folder"], "");
    let next = wait_pid(&setup.sandbox, "web.sh.pid");
    assert_ne!(next, top);
    eventually("the service", || !is_free(port));
    // It is not detected as well.
    setup.wait_detected(0);
    let state = setup.client.ok("state", json!({}));
    assert_eq!(state["services"], json!([service]));
    setup
        .client
        .ok("service.stop", json!({"id": service["id"]}));
    eventually("the service to end", || is_free(port));
}

#[test]
fn what_cannot_be_replaced_is_not_registered() {
    let mut setup = Setup::new();
    let port = free_port();
    // It ignores the first request to end, and only that ends it.
    let command = format!(
        "trap '' TERM; echo $$ >web.pid; {}; true",
        serve_command(port, false)
    );
    fs::write(setup.sandbox.path("work/web"), command).unwrap();
    setup.ask("web", "bash web; true");
    let top = wait_pid(&setup.sandbox, "web.pid");
    let found = setup.wait_detected(1);
    // Somebody else has the port that the service is to have.
    let other = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let taken = other.local_addr().unwrap().port();
    let params = json!({
        "id": found[0]["id"], "name": "web", "command": "echo x >adopted; sleep 1000",
        "folder": found[0]["folder"], "port": taken,
    });
    let code = setup.client.err("detected.adopt", params);
    assert_eq!(code, "port_in_use");
    assert!(!is_running(top) && is_free(port));
    let state = setup.client.ok("state", json!({}));
    assert_eq!(state["services"], json!([]));
    assert!(!setup.sandbox.path("work/adopted").exists());
}

#[test]
fn only_what_has_the_key_of_a_session_is_of_it() {
    let mut setup = Setup::new();
    let (port, other) = (free_port(), free_port());
    let script = format!("echo $$ >fake.pid\n{}\nexit\n", serve_command(port, false));
    fs::write(setup.sandbox.path("work/fake"), script).unwrap();
    setup.ask("fake", "TERMO_SESSION_KEY=x sh fake; true");
    wait_pid(&setup.sandbox, "fake.pid");
    eventually("the port", || !is_free(port));
    // Found after it, by a later look.
    setup.serve("web.sh", other);
    assert_eq!(setup.wait_detected(1)[0]["name"], "web.sh");
}

#[test]
fn another_engine_goes_on_with_what_was_detected() {
    let mut setup = Setup::new();
    let port = free_port();
    // Takes longer to end than the engine takes to be replaced.
    let command = format!(
        "trap '' TERM; echo $$ >web.pid; {}; true",
        serve_command(port, false)
    );
    fs::write(setup.sandbox.path("work/web"), command).unwrap();
    setup.ask("web", "bash web; true");
    let top = wait_pid(&setup.sandbox, "web.pid");
    let found = setup.wait_detected(1);
    let params = json!({
        "id": found[0]["id"], "name": "web", "command": "echo x >adopted; sleep 1000",
        "folder": found[0]["folder"], "port": null,
    });
    setup.client.send_request("detected.adopt", params);
    eventually("the stop", || {
        setup
            .detected()
            .first()
            .is_some_and(|found| found["stopping"] == true)
    });
    let termod = Path::new(env!("CARGO_BIN_EXE_termod"));
    let next = setup.sandbox.client();
    let old = std::mem::replace(&mut setup.client, next);
    setup.client = super::handoff::replace(&setup.sandbox, old, termod);
    let kept = setup.detected();
    assert_eq!(kept[0]["id"], found[0]["id"]);
    assert_eq!(kept[0]["stopping"], true);
    assert!(is_running(top));
    super::services::wait_line(&setup.sandbox, "adopted");
    assert!(!is_running(top) && is_free(port));
    setup.wait_detected(0);
    assert!(setup.engine.is_running());
}
