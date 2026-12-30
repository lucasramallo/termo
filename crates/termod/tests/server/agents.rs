//! The status of the agents, from the hook to the clients.

use super::*;

/// What the plugin of Claude Code runs.
const HOOK_COMMAND: &str =
    r#"sh -c 'test -z "$TERMO_HOOK" || "$TERMO_HOOK" hook claude 2>/dev/null || true'"#;

fn write_program(sandbox: &Sandbox, name: &str, script: &str) {
    fs::write(sandbox.path("home/bin").join(name), script).unwrap();
}

/// Runs `command` in a shell session and returns all that it printed.
pub fn capture(sandbox: &Sandbox, client: &mut Client, session: u32, command: &str) -> String {
    let file = sandbox.path("home/captured");
    let _ = fs::remove_file(&file);
    // Renamed when complete. What asks for input gets none.
    client.input(
        session,
        &format!("{{ {command}\n}} >~/capturing 2>&1 </dev/null; mv ~/capturing ~/captured\n"),
    );
    eventually("the output of a command", || file.exists());
    fs::read_to_string(&file).unwrap()
}

/// A process in the terminal of a session, which passes for an agent.
pub struct FakeAgent {
    session: u32,
    key: String,
    pid: u32,
}

impl FakeAgent {
    pub fn start(sandbox: &Sandbox, client: &mut Client, session: u32) -> Self {
        let started = capture(
            sandbox,
            client,
            session,
            "sleep 1000 >/dev/null 2>&1 & echo $! $TERMO_SESSION_KEY",
        );
        // An interactive shell also tells the number of the job.
        let last = started.lines().last().unwrap();
        let (pid, key) = last.split_once(' ').unwrap();
        Self {
            session,
            key: key.into(),
            pid: pid.parse().unwrap(),
        }
    }

    #[cfg(target_os = "linux")]
    pub fn of(session: u32, key: String, pid: u32) -> Self {
        Self { session, key, pid }
    }

    fn params(&self, name: &str, fields: Value) -> Value {
        let mut event = json!({"name": name, "conversation": "c"});
        for (name, value) in fields.as_object().unwrap() {
            event[name] = value.clone();
        }
        json!({
            "session": self.session, "key": self.key, "agent": "claude", "pid": self.pid,
            "event": event,
        })
    }

    /// Like `termod hook`: a connection of its own, without `hello`.
    pub fn report(&self, sandbox: &Sandbox, name: &str, fields: Value) {
        let result = sandbox
            .connect()
            .ok("agent.report", self.params(name, fields));
        assert_eq!(result, json!({}));
    }

    pub fn kill(&self) {
        let pid = self.pid.to_string();
        let status = Command::new("kill").args(["-9", &pid]).status().unwrap();
        assert!(status.success());
        eventually("the agent to end", || !is_running(self.pid as i32));
    }
}

/// Status, detail and unread.
pub fn shown(client: &mut Client, session: u32) -> (Value, Value, bool) {
    let mut state = client.ok("state", json!({}));
    let sessions = state["sessions"].as_array_mut().unwrap();
    let session = sessions.iter_mut().find(|s| s["id"] == session).unwrap();
    let unread = session["unread"].as_bool().unwrap();
    let agent = &mut session["agent"];
    if agent.is_null() {
        return (Value::Null, Value::Null, unread);
    }
    (agent["status"].take(), agent["detail"].take(), unread)
}

/// The names of the events received so far about the status, and forgets them.
fn news(client: &mut Client) -> Vec<String> {
    // The reply comes after every event that was sent before it.
    client.ok("state", json!({}));
    let events = std::mem::take(&mut client.events);
    let names = events.into_iter().map(|(name, _)| name);
    names.filter(|name| name.starts_with("session.")).collect()
}

pub fn wait_status(client: &mut Client, session: u32, status: impl Into<Value>) -> Value {
    let status = status.into();
    loop {
        let updated = client.event("session.updated");
        if updated["id"] == session && updated["agent"]["status"] == status {
            return updated;
        }
    }
}

// The hook

fn run_hook(args: &[&str], envs: &[(&str, &str)], input: &[u8]) -> Duration {
    let start = Instant::now();
    let mut child = Command::new(env!("CARGO_BIN_EXE_termod"))
        .arg("hook")
        .args(args)
        .env_clear()
        .envs(envs.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // It may not even read it.
    let _ = child.stdin.take().unwrap().write_all(input);
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{args:?} {envs:?}");
    assert!(output.stdout.is_empty() && output.stderr.is_empty());
    start.elapsed()
}

const PROMPT: &[u8] = br#"{"session_id": "c", "hook_event_name": "UserPromptSubmit"}"#;

#[test]
fn the_hook_never_fails() {
    let sandbox = Sandbox::new();
    let nobody = sandbox.path("nobody.sock");
    let silent = sandbox.path("silent.sock");
    let _silent = UnixListener::bind(&silent).unwrap();
    // Answers with something that is not a frame, and closes.
    let rude = sandbox.path("rude.sock");
    let listener = UnixListener::bind(&rude).unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let _ = stream.unwrap().write_all(&[0xff; 64]);
        }
    });

    fn session(socket: &Path) -> [(&str, &str); 3] {
        [
            ("TERMO_SOCKET", socket.to_str().unwrap()),
            ("TERMO_SESSION", "1"),
            ("TERMO_SESSION_KEY", "k"),
        ]
    }
    for args in [&["claude"][..], &["codex"]] {
        for socket in [&nobody, &silent, &rude] {
            let took = run_hook(args, &session(socket), PROMPT);
            // Far from the 20 seconds that would mean waiting for an answer.
            assert!(took < Duration::from_secs(5), "{took:?}");
        }
    }
    let envs = session(&silent);
    for args in [&[][..], &["vim"], &["claude", "x"], &["--help"]] {
        run_hook(args, &envs, PROMPT);
    }
    let deep = "[".repeat(1_000_000);
    let huge = vec![b' '; 16 * 1024 * 1024 + 1];
    for input in [
        b"",
        &b"{"[..],
        b"[]",
        b"{}",
        b"\xff\0",
        deep.as_bytes(),
        &huge,
    ] {
        run_hook(&["claude"], &envs, input);
    }
    for missing in 0..3 {
        let mut envs = envs.to_vec();
        envs.remove(missing);
        run_hook(&["claude"], &envs, PROMPT);
    }
    let mut envs = envs;
    envs[1].1 = "one";
    run_hook(&["claude"], &envs, PROMPT);
    run_hook(&["claude"], &[], PROMPT);
}

/// Sends every line typed to the hook, the way the real agent does.
#[cfg(target_os = "linux")]
fn install_reporting_claude(sandbox: &Sandbox) {
    let script = format!(
        "#!/bin/sh
        echo fake claude
        while read -r line; do
            case \"$line\" in
                exit*) exit ${{line#exit }} ;;
                '') ;;
                *) printf %s \"$line\" >~/event; {HOOK_COMMAND} <~/event; echo \"told $?\" ;;
            esac
        done"
    );
    write_program(sandbox, "claude", &script);
}

// Elsewhere the system calls a script by the name of its shell, and the hook
// would not take it for an agent.
#[cfg(target_os = "linux")]
#[test]
fn the_hook_reports_from_inside_the_session() {
    let (sandbox, _engine, mut client, project) = setup();
    install_reporting_claude(&sandbox);
    let opened = client.create(&project, "claude");
    let typed = client.create(&project, "shell");
    client.input(typed, "claude\n");
    for session in [opened, typed] {
        client.attach(session);
        client.wait_text(session, "fake claude");
        let tell = |client: &mut Client, event: Value, status: &str| {
            // On a busy computer a notice may be lost, by design.
            let start = Instant::now();
            loop {
                client.output.remove(&session);
                client.input(session, &format!("{event}\n"));
                client.wait_text(session, "told 0");
                if shown(client, session).0 == status {
                    return;
                }
                assert!(start.elapsed() < DEADLINE, "{event} never arrived");
            }
        };
        let prompt = json!({"session_id": "c", "hook_event_name": "UserPromptSubmit"});
        tell(&mut client, prompt, "working");
        let request = json!({
            "session_id": "c", "hook_event_name": "PermissionRequest", "tool_name": "Bash",
            "tool_input": {"command": "npm test"},
        });
        tell(&mut client, request, "needs");
        assert_eq!(shown(&mut client, session).1, "npm test");
        let stop = json!({"session_id": "c", "hook_event_name": "Stop"});
        tell(&mut client, stop, "done");
        client.events.clear();
    }

    // The end of the one typed leaves a terminal like any other.
    client.input(typed, "exit 3\n");
    wait_status(&mut client, typed, Value::Null);
    client.input(opened, "exit 3\n");
    let failed = wait_status(&mut client, opened, "failed");
    assert_eq!(failed["agent"]["detail"], "Encerrado com código 3");
    assert_eq!(failed["status"], "running");
}

// Reports

#[test]
fn reports_change_the_session_and_call_for_attention() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let agent = FakeAgent::start(&sandbox, &mut client, session);
    // The keys are for the agent, not for the shell to run something with.
    client.attach(session);
    client.input(session, "echo RE''ADY; cat >/dev/null\n");
    client.wait_text(session, "READY");
    news(&mut client);

    agent.report(&sandbox, "SessionStart", json!({}));
    let started = client.event("session.updated");
    assert_eq!(started["agent"]["name"], "claude");
    assert_eq!(started["agent"]["status"], "idle");
    assert_eq!(started["agent"]["detail"], Value::Null);
    assert!(started["agent"]["since"].as_u64().unwrap() > 1_600_000_000_000);
    assert_eq!(started["conversation"], "c");
    agent.report(&sandbox, "SessionStart", json!({}));
    assert_eq!(news(&mut client), [""; 0], "nothing changed");

    let ask = |input: &str| {
        let fields =
            json!({"tool": "Bash", "input": input, "detail": format!("run\n{input}\u{7}")});
        agent.report(&sandbox, "PermissionRequest", fields);
    };
    ask("a");
    assert_eq!(
        client.event("session.attention"),
        json!({"id": session, "status": "needs"})
    );
    assert_eq!(news(&mut client), ["session.updated"]);
    let detail = json!("run a");
    assert_eq!(
        shown(&mut client, session),
        ("needs".into(), detail.clone(), true)
    );
    ask("a");
    assert_eq!(news(&mut client), [""; 0]);

    // Seen, and still waiting.
    assert_eq!(client.ok("session.seen", json!({"id": session})), json!({}));
    assert_eq!(news(&mut client), ["session.updated"]);
    assert_eq!(
        shown(&mut client, session),
        ("needs".into(), detail.clone(), false)
    );
    client.ok("session.seen", json!({"id": session}));
    assert_eq!(news(&mut client), [""; 0]);
    assert_eq!(client.err("session.seen", json!({"id": 99})), "not_found");

    // Another request is news again.
    ask("b");
    assert_eq!(news(&mut client), ["session.updated", "session.attention"]);
    assert_eq!(shown(&mut client, session), ("needs".into(), detail, true));

    // Only keys that can answer do.
    client.input(session, "\x1b[A");
    client.input(session, "x");
    assert_eq!(news(&mut client), [""; 0]);
    client.input(session, "\r");
    assert_eq!(shown(&mut client, session).1, "run b");
    client.input(session, "1");
    assert_eq!(
        shown(&mut client, session),
        ("working".into(), "Respondido".into(), true)
    );
    news(&mut client);

    for (event, status) in [("Stop", "done"), ("StopFailure", "failed")] {
        agent.report(&sandbox, event, json!({}));
        assert_eq!(client.event("session.attention")["status"], status);
    }
    // The shell is busy, and would leave it behind.
    agent.kill();
}

#[test]
fn reports_that_are_not_from_the_session_are_refused() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let agent = FakeAgent::start(&sandbox, &mut client, session);
    let mut stranger = sandbox.connect();
    for (field, value, code) in [
        ("key", json!(""), "not_found"),
        ("key", json!("0".repeat(32)), "not_found"),
        ("session", json!(session + 1), "not_found"),
        ("agent", json!("vim"), "invalid_params"),
        ("pid", json!(-1), "invalid_params"),
        ("event", json!({"name": "Stop"}), "invalid_params"),
        (
            "event",
            json!({"name": "Stop", "conversation": "c".repeat(1000)}),
            "invalid_params",
        ),
    ] {
        let mut params = agent.params("UserPromptSubmit", json!({}));
        params[field] = value;
        assert_eq!(stranger.err("agent.report", params), code, "{field}");
    }
    // The key opens nothing else.
    assert_eq!(
        stranger.err("session.seen", json!({"id": session})),
        "hello_required"
    );
    assert_eq!(shown(&mut client, session).0, Value::Null);
}

#[test]
fn a_process_outside_the_terminal_does_not_change_the_status() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let agent = FakeAgent::start(&sandbox, &mut client, session);
    // Like the shared server of Codex, started from this session long ago.
    let mut server = Command::new("sleep").arg("1000").spawn().unwrap();
    let statuses = [server.id(), std::process::id(), 0, u32::MAX].map(|pid| {
        let outside = FakeAgent {
            session,
            key: agent.key.clone(),
            pid,
        };
        outside.report(&sandbox, "UserPromptSubmit", json!({}));
        shown(&mut client, session).0
    });
    server.kill().unwrap();
    server.wait().unwrap();
    assert!(statuses.iter().all(Value::is_null), "{statuses:?}");

    // The hook itself, with all that the session gives to its processes.
    let socket = sandbox.socket();
    let envs = [
        ("TERMO_SOCKET", socket.to_str().unwrap()),
        ("TERMO_SESSION", &session.to_string()),
        ("TERMO_SESSION_KEY", &agent.key),
    ];
    run_hook(&["codex"], &envs, PROMPT);
    assert_eq!(shown(&mut client, session).0, Value::Null);

    agent.report(&sandbox, "UserPromptSubmit", json!({}));
    assert_eq!(shown(&mut client, session).0, "working");
}

#[test]
fn an_agent_inside_another_is_ignored_until_the_first_ends() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let first = FakeAgent::start(&sandbox, &mut client, session);
    let second = FakeAgent::start(&sandbox, &mut client, session);
    first.report(&sandbox, "UserPromptSubmit", json!({}));
    second.report(&sandbox, "Stop", json!({}));
    second.report(&sandbox, "SessionEnd", json!({}));
    assert_eq!(shown(&mut client, session).0, "working");

    // As in `/clear`.
    first.report(&sandbox, "SessionEnd", json!({}));
    assert_eq!(shown(&mut client, session).0, Value::Null);
    second.report(&sandbox, "UserPromptSubmit", json!({}));
    assert_eq!(shown(&mut client, session).0, Value::Null);
    first.report(&sandbox, "SessionStart", json!({"conversation": "d"}));
    assert_eq!(shown(&mut client, session).0, "idle");

    first.kill();
    second.report(&sandbox, "UserPromptSubmit", json!({}));
    assert_eq!(shown(&mut client, session).0, "working");
}

#[test]
fn an_agent_that_is_killed_loses_its_status() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let agent = FakeAgent::start(&sandbox, &mut client, session);
    agent.report(&sandbox, "PermissionRequest", json!({}));
    client.events.clear();
    agent.kill();
    let updated = wait_status(&mut client, session, Value::Null);
    assert_eq!(updated["agent"], Value::Null);
    assert_eq!(updated["status"], "running");
}

#[test]
fn the_focus_is_not_an_answer() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let agent = FakeAgent::start(&sandbox, &mut client, session);
    let program = record_input(&sandbox, &mut client, session, "\\033[?1004h");
    let fields = json!({"tool": "Bash", "input": "a", "detail": "run a"});
    agent.report(&sandbox, "PermissionRequest", fields);

    // From the client, and then from the engine.
    client.input(session, "\x1b[O\x1b[I");
    client.input(session, "\x1b[I");
    client.ok("session.detach", json!({"id": session}));
    program.assert_input("\x1b[O\x1b[I\x1b[I\x1b[O");
    assert_eq!(
        shown(&mut client, session),
        ("needs".into(), "run a".into(), true)
    );
    agent.kill();
}

#[test]
fn the_status_survives_a_disconnect() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let agent = FakeAgent::start(&sandbox, &mut client, session);
    agent.report(&sandbox, "UserPromptSubmit", json!({}));
    drop(client);
    agent.report(&sandbox, "Stop", json!({"background": 1}));
    let detail = "1 tarefa em segundo plano".into();
    assert_eq!(
        shown(&mut sandbox.client(), session),
        ("working".into(), detail, false)
    );
    agent.report(&sandbox, "Stop", json!({"background": 0}));
    let (status, _, unread) = shown(&mut sandbox.client(), session);
    assert_eq!((status, unread), ("done".into(), true));
}

#[test]
fn an_agent_that_ends_leaves_a_terminal() {
    let (sandbox, _engine, mut client, project) = setup();
    write_program(
        &sandbox,
        "claude",
        "#!/bin/sh\necho \"$$ $TERMO_SESSION_KEY\" >~/started\nread code\nexit $code\n",
    );
    for (code, status) in [(7, json!("failed")), (0, json!(null)), (130, json!(null))] {
        let started = sandbox.path("home/started");
        let _ = fs::remove_file(&started);
        let session = client.create(&project, "claude");
        let mut line = String::new();
        eventually("the agent to start", || {
            line = fs::read_to_string(&started).unwrap_or_default();
            line.ends_with('\n')
        });
        let (pid, key) = line.trim().split_once(' ').unwrap();
        let agent = FakeAgent {
            session,
            key: key.into(),
            pid: pid.parse().unwrap(),
        };
        agent.report(&sandbox, "UserPromptSubmit", json!({}));
        client.events.clear();
        client.input(session, &format!("{code}\n"));
        let ended = client.wait("the exit", |client| {
            let (_, session) = client
                .events
                .iter()
                .find(|(name, data)| name == "session.updated" && data["kind"] == "shell")?;
            Some(session.clone())
        });
        assert_eq!(ended["agent"]["status"], status, "{code}");
        assert_eq!(ended["status"], "running");
        assert_eq!(ended["title"], "Terminal");
        assert_eq!(ended["unread"], !status.is_null());
        if !status.is_null() {
            assert_eq!(client.event("session.attention")["status"], status);
        }
        // Too late.
        agent.report(&sandbox, "Stop", json!({}));
        assert_eq!(shown(&mut client, session).0, status);
        // The shell is in the folder of the project, and using it is seeing the failure.
        let folder = capture(&sandbox, &mut client, session, "pwd");
        assert!(
            folder.starts_with(sandbox.path("work").to_str().unwrap()),
            "{folder}"
        );
        client.input(session, "\r");
        eventually("the failure to be seen", || {
            shown(&mut client, session).0.is_null()
        });
        client.ok("session.close", json!({"id": session}));
        let late = agent.params("Stop", json!({}));
        assert_eq!(sandbox.connect().err("agent.report", late), "not_found");
    }
}

#[test]
fn closing_an_agent_is_not_a_failure() {
    let (_sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "claude");
    client.attach(session);
    client.wait_text(session, "fake claude");
    client.ok("session.close", json!({"id": session}));
    let closed = client.event("session.closed");
    assert_eq!(closed, json!({"id": session}));
    assert!(
        client
            .events
            .iter()
            .all(|(name, _)| name != "session.attention")
    );
}

#[test]
fn nothing_that_the_agent_says_is_kept_on_disk() {
    let (sandbox, engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let agent = FakeAgent::start(&sandbox, &mut client, session);
    let fields = json!({"tool": "Bash", "detail": "s3cret"});
    agent.report(&sandbox, "PermissionRequest", fields);
    let mut params = agent.params("Stop", json!({}));
    params["event"] = json!("s3cret");
    sandbox.connect().err("agent.report", params);
    drop(engine);
    for file in fs::read_dir(sandbox.path("data")).unwrap() {
        let text = fs::read_to_string(file.unwrap().path()).unwrap();
        assert!(!text.contains("s3cret") && !text.contains(&agent.key));
    }
}

// The environment of the sessions

#[test]
fn every_session_has_its_own_data() {
    let sandbox = Sandbox::new();
    // As if started from a session of another engine.
    let _engine = sandbox.start_with(&[
        ("TERMO_HOOK", "/old"),
        ("TERMO_SOCKET", "/old"),
        ("TERMO_SESSION", "99"),
        ("TERMO_SESSION_KEY", "old"),
        ("TERMO_OTHER", "old"),
        ("BASH_FUNC_codex%%", "() { echo old; }"),
    ]);
    let mut client = sandbox.client();
    client.ok("settings.set", json!({"codexOwnProcess": false}));
    let project = client.add_project(&sandbox.path("work"));
    let mut keys = Vec::new();
    for _ in 0..2 {
        let session = client.create(&project, "shell");
        let list = capture(
            &sandbox,
            &mut client,
            session,
            "env | grep -a TERMO_ | sort; type codex",
        );
        let lines: Vec<&str> = list.lines().collect();
        let hook = Path::new(env!("CARGO_BIN_EXE_termod"))
            .canonicalize()
            .unwrap();
        assert_eq!(lines[0], format!("TERMO_HOOK={}", hook.display()));
        assert_eq!(lines[1], format!("TERMO_SESSION={session}"));
        let key = lines[2].strip_prefix("TERMO_SESSION_KEY=").unwrap();
        assert!(key.len() == 32 && key.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(
            lines[3],
            format!("TERMO_SOCKET={}", sandbox.socket().display())
        );
        let codex = sandbox.path("home/bin/codex");
        assert!(lines[4].ends_with(codex.to_str().unwrap()), "{list}");
        assert_eq!(lines.len(), 5, "{list}");
        keys.push(key.to_owned());
    }
    assert_ne!(keys[0], keys[1]);
}

/// Prints its arguments, and exits with 7. `~/old` makes it lack the option.
const FAKE_CODEX: &str = r#"#!/bin/sh
if [ "$*" = --help ]; then
    test -e ~/old || echo "      --no-daemon  Run without the server"
    exit 0
fi
echo "$#"; for arg in "$@"; do echo "<$arg>"; done
exit 7
"#;

fn codex_output(args: &[&str]) -> String {
    let args: String = args.iter().map(|arg| format!("<{arg}>\n")).collect();
    format!("{}\n{args}=7\n", args.matches("<").count())
}

#[test]
fn codex_runs_in_a_process_of_its_own() {
    let (sandbox, _engine, mut client, project) = setup();
    write_program(&sandbox, "codex", FAKE_CODEX);
    let session = client.create(&project, "shell");
    let mut run = |command: &str| {
        let command = format!("{command}\necho \"=$?\"");
        capture(&sandbox, &mut client, session, &command)
    };
    for (command, args) in [
        ("codex", &["--no-daemon"][..]),
        ("codex ''", &["--no-daemon", ""]),
        ("codex -m 'a  b'", &["--no-daemon", "-m", "a  b"]),
        ("codex resume --last", &["--no-daemon", "resume", "--last"]),
        ("codex fork", &["--no-daemon", "fork"]),
        (
            r#"codex 'say "hi" $HOME *' '' "it's""#,
            &["--no-daemon", r#"say "hi" $HOME *"#, "", "it's"],
        ),
        ("codex -- --remote", &["--no-daemon", "--", "--remote"]),
        // Not the interface, or already decided.
        ("codex exec 'do it' ''", &["exec", "do it", ""]),
        ("codex mcp list", &["mcp", "list"]),
        ("codex hello", &["hello"]),
        ("codex resume --no-daemon", &["resume", "--no-daemon"]),
        ("codex -c a=b queue x", &["-c", "a=b", "queue", "x"]),
        (
            "codex --enable f remote-control stop",
            &["--enable", "f", "remote-control", "stop"],
        ),
        ("codex -m x exec y", &["-m", "x", "exec", "y"]),
        (
            "codex -m x -- exec",
            &["--no-daemon", "-m", "x", "--", "exec"],
        ),
        ("codex --remote x", &["--remote", "x"]),
        ("codex --remote=x", &["--remote=x"]),
        // Inherited by other shells, where `exec` does not see it.
        ("bash -l -i -c codex 2>/dev/null", &["--no-daemon"]),
        ("bash -c 'set -eu; codex'", &["--no-daemon"]),
        ("bash -c 'exec codex a'", &["a"]),
        ("sh -c 'exec codex'", &[]),
    ] {
        assert_eq!(run(command), codex_output(args), "{command}");
    }

    fs::write(sandbox.path("home/old"), "").unwrap();
    assert_eq!(run("codex -m x"), codex_output(&["-m", "x"]));
    fs::remove_file(sandbox.path("home/bin/codex")).unwrap();
    assert!(run("hash -r; codex").ends_with("=127\n"));
}

#[test]
fn codex_opened_by_the_app_gets_the_option_if_it_has_it() {
    let (sandbox, _engine, mut client, project) = setup();
    write_program(&sandbox, "codex", FAKE_CODEX);
    for (set, old, expected) in [
        (true, false, "1\r\n<--no-daemon>"),
        (true, true, "0\r\n"),
        (false, false, "0\r\n"),
    ] {
        client.ok("settings.set", json!({"codexOwnProcess": set}));
        if old {
            fs::write(sandbox.path("home/old"), "").unwrap();
        } else {
            let _ = fs::remove_file(sandbox.path("home/old"));
        }
        let session = client.create(&project, "codex");
        client.attach(session);
        client.wait_text(session, expected);
        let failed = wait_status(&mut client, session, "failed");
        assert_eq!(failed["agent"]["name"], "codex");
        assert_eq!(failed["agent"]["detail"], "Encerrado com código 7");
    }
}

// Settings

#[test]
fn settings_are_kept_and_apply_to_new_sessions() {
    let sandbox = Sandbox::new();
    let mut engine = sandbox.start();
    let mut client = sandbox.client();
    write_program(&sandbox, "codex", FAKE_CODEX);
    let project = client.add_project(&sandbox.path("work"));
    let before = client.create(&project, "shell");

    let off = json!({"codexOwnProcess": false, "autoServices": false});
    assert_eq!(client.ok("settings.set", off.clone()), off);
    assert_eq!(client.event("settings.updated"), off);
    assert_eq!(client.ok("state", json!({}))["settings"], off);
    // Nothing changed.
    client.ok("settings.set", off.clone());
    assert!(
        client
            .events
            .iter()
            .all(|(name, _)| name != "settings.updated")
    );
    for params in [json!({}), json!({"codexOwnProcess": 1})] {
        assert_eq!(client.err("settings.set", params), "invalid_params");
    }

    let after = client.create(&project, "shell");
    for (session, args) in [(before, &["--no-daemon"][..]), (after, &[])] {
        let output = capture(&sandbox, &mut client, session, "codex\necho \"=$?\"");
        assert_eq!(output, codex_output(args));
    }

    engine.signal("-TERM");
    engine.wait();
    let mut engine = sandbox.start();
    assert_eq!(sandbox.client().ok("state", json!({}))["settings"], off);
    engine.signal("-TERM");
    engine.wait();
    let file = sandbox.path("data/settings.json");
    // As an older engine saved it.
    fs::write(&file, r#"{"version": 1, "codexOwnProcess": false}"#).unwrap();
    let mut engine = sandbox.start();
    assert_eq!(sandbox.client().ok("state", json!({}))["settings"], off);
    engine.signal("-TERM");
    engine.wait();
    for invalid in ["", "{}", r#"{"version": 2, "codexOwnProcess": false}"#] {
        fs::write(&file, invalid).unwrap();
        let _engine = sandbox.start();
        let state = sandbox.client().ok("state", json!({}));
        assert_eq!(
            state["settings"],
            json!({"codexOwnProcess": true, "autoServices": false})
        );
    }
}

#[test]
fn settings_that_cannot_be_saved_do_not_change() {
    let (sandbox, _engine, mut client, _) = setup();
    fs::create_dir_all(sandbox.path("data/settings.json/x")).unwrap();
    let off = json!({"codexOwnProcess": false, "autoServices": false});
    assert_eq!(client.err("settings.set", off), "internal");
    let state = client.ok("state", json!({}));
    assert_eq!(
        state["settings"],
        json!({"codexOwnProcess": true, "autoServices": false})
    );
}
