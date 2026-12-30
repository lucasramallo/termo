//! The real engine, driven through its socket.
#![cfg(unix)]

use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use bytes::{Bytes, BytesMut};
use serde_json::{Value, json};
use tempfile::TempDir;
use termod::protocol::{Frame, FrameCodec, MAX_FRAME_LEN};
use tokio_util::codec::{Decoder, Encoder};

#[path = "server/agents.rs"]
mod agents;
#[path = "server/containers.rs"]
mod containers;
#[cfg(target_os = "linux")]
#[path = "server/detected.rs"]
mod detected;
#[path = "server/environments.rs"]
mod environments;
// Only there can an engine be replaced.
#[cfg(target_os = "linux")]
#[path = "server/handoff.rs"]
mod handoff;
#[path = "server/limits.rs"]
mod limits;
#[path = "server/monitor.rs"]
mod monitor;
#[path = "server/requests.rs"]
mod requests;
#[path = "server/services.rs"]
mod services;

const DEADLINE: Duration = Duration::from_secs(20);
/// How long nothing may arrive before a stream counts as stopped.
const QUIET: Duration = Duration::from_millis(400);
const WINDOW: usize = 1024 * 1024;

/// Directories of one test. The home is empty, so no personal setup runs.
struct Sandbox {
    root: TempDir,
}

impl Sandbox {
    fn new() -> Self {
        let root = TempDir::with_prefix("termo-").unwrap();
        for dir in ["home/bin", "data", "work"] {
            fs::create_dir_all(root.path().join(dir)).unwrap();
        }
        fs::write(
            root.path().join("home/.bash_profile"),
            "PS1='$ '\nPATH=\"$HOME/bin:$PATH\"\nunset HISTFILE\n",
        )
        .unwrap();
        // Never the real agents, nor the real Docker.
        for agent in ["claude", "codex", "docker"] {
            let path = root.path().join("home/bin").join(agent);
            fs::write(&path, format!("#!/bin/sh\necho \"fake {agent}\"\nread _\n")).unwrap();
            fs::set_permissions(&path, PermissionsExt::from_mode(0o755)).unwrap();
        }
        Self { root }
    }

    fn path(&self, name: &str) -> PathBuf {
        // The engine reports canonical paths, and /tmp is a link on macOS.
        self.root.path().canonicalize().unwrap().join(name)
    }

    fn socket(&self) -> PathBuf {
        self.path("run/termod.sock")
    }

    fn command(&self, envs: &[(&str, &str)]) -> Command {
        self.command_of(Path::new(env!("CARGO_BIN_EXE_termod")), envs)
    }

    fn command_of(&self, program: &Path, envs: &[(&str, &str)]) -> Command {
        let mut command = Command::new(program);
        command
            .arg("serve")
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("LC_ALL", "C")
            .env("SHELL", "/bin/bash")
            .env("HOME", self.path("home"))
            .env("TERMO_RUNTIME_DIR", self.path("run"))
            .env("TERMO_DATA_DIR", self.path("data"))
            .envs(envs.iter().copied())
            .stdin(Stdio::null())
            .stdout(Stdio::piped());
        command
    }

    fn start(&self) -> Engine {
        self.start_with(&[])
    }

    fn start_with(&self, envs: &[(&str, &str)]) -> Engine {
        self.start_command(self.command(envs))
    }

    fn start_command(&self, mut command: Command) -> Engine {
        let mut child = command.spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let engine = Engine(child);
        assert_eq!(line, "ready\n");
        engine
    }

    fn connect(&self) -> Client {
        Client::new(UnixStream::connect(self.socket()).unwrap())
    }

    fn client(&self) -> Client {
        let mut client = self.connect();
        client.ok("hello", json!({"protocol": 1}));
        client
    }
}

struct Engine(Child);

impl Engine {
    fn signal(&self, signal: &str) {
        let status = Command::new("kill")
            .args([signal, &self.0.id().to_string()])
            .status()
            .unwrap();
        assert!(status.success());
    }

    fn is_running(&mut self) -> bool {
        self.0.try_wait().unwrap().is_none()
    }

    fn wait(&mut self) -> ExitStatus {
        wait_for_exit(&mut self.0)
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None)) {
            // SIGTERM lets the engine end the processes of its sessions.
            self.signal("-TERM");
            let start = Instant::now();
            while matches!(self.0.try_wait(), Ok(None)) {
                if start.elapsed() > DEADLINE {
                    let _ = self.0.kill();
                    let _ = self.0.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

fn wait_for_exit(child: &mut Child) -> ExitStatus {
    let mut status = None;
    eventually("the engine to exit", || {
        status = child.try_wait().unwrap();
        status.is_some()
    });
    status.unwrap()
}

fn eventually(what: &str, mut check: impl FnMut() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(start.elapsed() < DEADLINE, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn is_running(pid: i32) -> bool {
    let ps = Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let stat = String::from_utf8_lossy(&ps.stdout).trim().to_owned();
    !stat.is_empty() && !stat.starts_with('Z')
}

/// Output received for a session since the last attach.
#[derive(Default)]
struct Received {
    start: Option<u64>,
    end: u64,
    data: Vec<u8>,
}

struct Client {
    stream: UnixStream,
    buf: BytesMut,
    next_id: u64,
    responses: BTreeMap<u64, Value>,
    events: VecDeque<(String, Value)>,
    output: BTreeMap<u32, Received>,
    /// Request and session of an attach without a reply yet.
    attaching: Option<(u64, u32)>,
    /// Acknowledge output as soon as it arrives.
    auto_ack: bool,
}

impl Client {
    fn new(stream: UnixStream) -> Self {
        stream.set_write_timeout(Some(DEADLINE)).unwrap();
        Self {
            stream,
            buf: BytesMut::new(),
            next_id: 0,
            responses: BTreeMap::new(),
            events: VecDeque::new(),
            output: BTreeMap::new(),
            attaching: None,
            auto_ack: true,
        }
    }

    fn send(&mut self, frame: Frame) {
        let mut wire = BytesMut::new();
        FrameCodec.encode(frame, &mut wire).unwrap();
        self.stream.write_all(&wire).unwrap();
    }

    fn send_request(&mut self, method: &str, params: Value) -> u64 {
        self.next_id += 1;
        let id = self.next_id;
        self.send(Frame::Json(
            json!({"id": id, "method": method, "params": params}),
        ));
        id
    }

    fn input(&mut self, session: u32, data: &str) {
        self.send(Frame::Input {
            session,
            data: Bytes::copy_from_slice(data.as_bytes()),
        });
    }

    /// Receives one frame. `Ok(false)` if nothing came in time, an error once
    /// the engine closed the connection.
    fn receive(&mut self, wait: Duration) -> std::io::Result<bool> {
        let deadline = Instant::now() + wait;
        let frame = loop {
            if let Some(frame) = FrameCodec.decode(&mut self.buf).unwrap() {
                break frame;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(false);
            }
            self.stream.set_read_timeout(Some(left))?;
            let mut chunk = [0; 64 * 1024];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
                Ok(len) => self.buf.extend_from_slice(&chunk[..len]),
                Err(error)
                    if matches!(
                        error.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                    ) => {}
                Err(error) => return Err(error),
            }
        };
        match frame {
            Frame::Json(mut value) => {
                if let Some(id) = value.get("id").map(|id| id.as_u64().unwrap()) {
                    if let Some((_, session)) =
                        self.attaching.take_if(|(request, _)| *request == id)
                    {
                        // Until here it came from the previous attach.
                        self.output.remove(&session);
                    }
                    self.responses.insert(id, value);
                } else {
                    let name = value["event"].as_str().unwrap().to_owned();
                    self.events.push_back((name, value["data"].take()));
                }
            }
            Frame::Output {
                session,
                offset,
                data,
            } => {
                let received = self.output.entry(session).or_default();
                assert!(!data.is_empty());
                if received.start.is_none() {
                    received.start = Some(offset);
                    received.end = offset;
                }
                assert!(offset >= received.end, "output was repeated");
                if offset > received.end {
                    let (name, data) = self.events.back().expect("a gap without notice");
                    assert_eq!(name, "session.skipped");
                    assert_eq!(
                        (&data["id"], &data["offset"]),
                        (&session.into(), &offset.into())
                    );
                }
                received.end = offset + data.len() as u64;
                received.data.extend_from_slice(&data);
                let end = received.end;
                if self.auto_ack {
                    self.send_request("session.ack", json!({"id": session, "offset": end}));
                }
            }
            Frame::Input { .. } => panic!("the engine sent input"),
        }
        Ok(true)
    }

    /// Receives frames until `check` returns a value.
    fn wait<T>(&mut self, what: &str, mut check: impl FnMut(&mut Self) -> Option<T>) -> T {
        let start = Instant::now();
        loop {
            if let Some(value) = check(self) {
                return value;
            }
            let left = DEADLINE.saturating_sub(start.elapsed());
            if !self.receive(left).unwrap() {
                let tails: Vec<_> = self
                    .output
                    .values()
                    .map(|o| String::from_utf8_lossy(&o.data[o.data.len().saturating_sub(300)..]))
                    .collect();
                panic!("timed out waiting for {what}; output: {tails:?}");
            }
        }
    }

    fn response(&mut self, id: u64) -> Value {
        self.wait("a response", |client| client.responses.remove(&id))
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.send_request(method, params);
        let mut response = self.response(id);
        if response.get("error").is_some() {
            assert!(response.get("result").is_none());
            assert!(!response["error"]["message"].as_str().unwrap().is_empty());
            return Err(response["error"]["code"].as_str().unwrap().to_owned());
        }
        Ok(response
            .get_mut("result")
            .expect("neither result nor error")
            .take())
    }

    fn ok(&mut self, method: &str, params: Value) -> Value {
        self.call(method, params)
            .unwrap_or_else(|code| panic!("{method} failed: {code}"))
    }

    fn err(&mut self, method: &str, params: Value) -> String {
        match self.call(method, params) {
            Err(code) => code,
            Ok(value) => panic!("{method} should have failed, got {value}"),
        }
    }

    fn event(&mut self, name: &str) -> Value {
        self.wait(name, |client| {
            let at = client.events.iter().position(|(event, _)| event == name)?;
            client.events.remove(at).map(|(_, data)| data)
        })
    }

    fn add_project(&mut self, path: &Path) -> String {
        let project = self.ok("project.add", json!({"path": path}));
        project["id"].as_str().unwrap().to_owned()
    }

    fn create(&mut self, project: &str, kind: &str) -> u32 {
        let session = self.ok(
            "session.create",
            json!({"projectId": project, "kind": kind, "cols": 80, "rows": 24}),
        );
        session["id"].as_u64().unwrap() as u32
    }

    /// Returns the whole result.
    fn attach_result(&mut self, session: u32) -> Value {
        let id = self.send_request("session.attach", json!({"id": session}));
        self.attaching = Some((id, session));
        self.response(id)["result"].take()
    }

    fn attach(&mut self, session: u32) -> (u64, u64) {
        let range = self.attach_result(session);
        (
            range["replayStart"].as_u64().unwrap(),
            range["replayEnd"].as_u64().unwrap(),
        )
    }

    fn data(&self, session: u32) -> &[u8] {
        self.output.get(&session).map_or(&[], |o| &o.data)
    }

    fn wait_text(&mut self, session: u32, needle: &str) {
        self.wait(needle, |client| {
            client
                .data(session)
                .windows(needle.len())
                .any(|part| part == needle.as_bytes())
                .then_some(())
        });
    }

    /// Runs `command` and waits for it to finish.
    fn run(&mut self, session: u32, command: &str) {
        // The echo of the command does not contain the text it prints.
        self.input(session, &format!("{command}; echo DO''NE\n"));
        self.wait_text(session, "DONE");
    }

    /// Receives until the engine has nothing more to send.
    fn drain(&mut self) {
        while self.receive(QUIET).unwrap() {}
    }

    fn assert_closed(&mut self) {
        let start = Instant::now();
        while start.elapsed() < DEADLINE {
            if self.receive(DEADLINE).is_err() {
                return;
            }
        }
        panic!("the connection is still open");
    }
}

/// A running engine with a greeted client and a project in `work`.
fn setup() -> (Sandbox, Engine, Client, String) {
    let sandbox = Sandbox::new();
    let engine = sandbox.start();
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    (sandbox, engine, client, project)
}

// Requests

#[test]
fn hello_is_required_first() {
    let sandbox = Sandbox::new();
    let engine = sandbox.start();
    let mut client = sandbox.connect();
    assert_eq!(client.err("state", json!({})), "hello_required");
    assert_eq!(client.err("nope", json!({})), "hello_required");
    assert_eq!(client.err("hello", json!({})), "invalid_params");
    assert_eq!(
        client.err("hello", json!({"protocol": 2})),
        "protocol_mismatch"
    );
    assert_eq!(client.err("state", json!({})), "hello_required");
    let build = Command::new(env!("CARGO_BIN_EXE_termod"))
        .arg("build")
        .output()
        .unwrap();
    assert_eq!(
        client.ok("hello", json!({"protocol": 1})),
        json!({
            "protocol": 1,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": engine.0.id(),
            "build": String::from_utf8(build.stdout).unwrap().trim(),
            "canReplace": cfg!(target_os = "linux"),
        })
    );
    assert_eq!(
        client.ok("state", json!({})),
        json!({
            "projects": [], "services": [], "sessions": [], "limits": [], "containers": [],
            "environments": [], "environmentProgress": [], "requests": [], "detected": [],
            "settings": {"codexOwnProcess": true, "autoServices": false}, "canResume": true,
        })
    );
    assert_eq!(client.err("nope", json!({})), "unknown_method");
}

#[test]
fn unusable_frames_close_only_their_connection() {
    let sandbox = Sandbox::new();
    let _engine = sandbox.start();
    let mut healthy = sandbox.client();

    let too_large = (MAX_FRAME_LEN as u32 + 1).to_be_bytes();
    let bad: [&[u8]; 6] = [
        &too_large,
        b"\0\0\0\x02\x09x",
        b"\0\0\0\x02\0{",
        b"\0\0\0\x03\0[]",
        b"\0\0\0\x0a\0{\"id\":1} ",
        // Only the engine sends output.
        b"\0\0\0\x0d\x01\0\0\0\x01\0\0\0\0\0\0\0\0",
    ];
    for bytes in bad {
        let mut client = sandbox.client();
        client.stream.write_all(bytes).unwrap();
        client.assert_closed();
        healthy.ok("state", json!({}));
    }
}

#[test]
fn projects_are_added_once_and_persisted() {
    let sandbox = Sandbox::new();
    let mut engine = sandbox.start();
    let mut client = sandbox.client();
    let work = sandbox.path("work");
    let project = client.ok("project.add", json!({"path": work}));
    assert_eq!(project["name"], "work");
    assert_eq!(project["path"], json!(work));
    assert_eq!(project["color"], "#4f9dff");
    assert_eq!(client.event("project.added"), project);

    // The same directory through another path.
    let link = sandbox.path("link");
    std::os::unix::fs::symlink(&work, &link).unwrap();
    assert_eq!(client.ok("project.add", json!({"path": link})), project);

    fs::write(sandbox.path("file"), "").unwrap();
    for path in ["file", "missing"] {
        assert_eq!(
            client.err("project.add", json!({"path": sandbox.path(path)})),
            "not_a_directory"
        );
    }
    for params in [json!({}), json!({"path": 1}), json!({"path": "relative"})] {
        assert_eq!(client.err("project.add", params), "invalid_params");
    }

    // The colors start over after the seventh.
    let mut colors = vec![project["color"].clone()];
    for i in 0..7 {
        let dir = sandbox.path(&format!("work/{i}"));
        fs::create_dir(&dir).unwrap();
        colors.push(client.ok("project.add", json!({"path": dir}))["color"].take());
    }
    assert_eq!(
        json!(colors),
        json!([
            "#4f9dff", "#9a78ff", "#35cfae", "#ff78b4", "#cbd65c", "#dfe3ea", "#7f96bd", "#4f9dff"
        ])
    );

    let before = client.ok("state", json!({}));
    assert_eq!(before["projects"].as_array().unwrap().len(), 8);
    engine.signal("-TERM");
    assert!(engine.wait().success());
    let _engine = sandbox.start();
    assert_eq!(sandbox.client().ok("state", json!({})), before);
}

#[test]
fn projects_are_removed_only_without_running_sessions() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let id = json!({"id": project});
    assert_eq!(
        client.err("project.remove", id.clone()),
        "project_has_sessions"
    );

    client.input(session, "exit\n");
    client.wait("the exit", |c| {
        c.events
            .iter()
            .any(|(name, data)| name == "session.updated" && data["status"] == "exited")
            .then_some(())
    });
    assert_eq!(client.ok("project.remove", id.clone()), json!({}));
    assert_eq!(client.event("session.closed"), json!({"id": session}));
    assert_eq!(client.event("project.removed"), id);
    assert_eq!(client.err("project.remove", id), "not_found");
    assert_eq!(client.err("project.remove", json!({})), "invalid_params");
    let state = client.ok("state", json!({}));
    assert_eq!(
        (&state["projects"], &state["sessions"]),
        (&json!([]), &json!([]))
    );

    let stored = fs::read_to_string(sandbox.path("data/projects.json")).unwrap();
    assert!(!stored.contains("work"), "{stored}");
}

#[test]
fn a_change_that_cannot_be_saved_is_refused() {
    let (sandbox, _engine, mut client, _) = setup();
    let before = client.ok("state", json!({}));
    // A directory in the way of the file cannot be replaced.
    let file = sandbox.path("data/projects.json");
    fs::remove_file(&file).unwrap();
    fs::create_dir_all(file.join("x")).unwrap();
    assert_eq!(
        client.err("project.add", json!({"path": sandbox.path("home")})),
        "internal"
    );
    assert_eq!(client.ok("state", json!({})), before);
}

/// A running engine with a greeted client and the projects `a`, `b` and `c`.
fn setup_areas() -> (Sandbox, Engine, Client, [String; 3]) {
    let sandbox = Sandbox::new();
    let engine = sandbox.start();
    let mut client = sandbox.client();
    let projects = ["a", "b", "c"].map(|name| {
        let dir = sandbox.path(&format!("work/{name}"));
        fs::create_dir(&dir).unwrap();
        client.add_project(&dir)
    });
    (sandbox, engine, client, projects)
}

/// The area of each project, in order.
fn areas(projects: &Value) -> Value {
    let projects = projects.as_array().unwrap();
    projects
        .iter()
        .map(|project| project.get("area").expect("no area field").clone())
        .collect()
}

impl Client {
    /// Sets an area and checks that the reply, the only event and the state agree.
    /// Returns the area of each project.
    fn set_area(&mut self, params: Value) -> Value {
        let result = self.ok("area.set", params);
        assert_eq!(self.event("projects.updated"), result);
        self.assert_no_area_event();
        assert_eq!(
            self.ok("state", json!({}))["projects"],
            result["projects"],
            "the state differs from the reply"
        );
        areas(&result["projects"])
    }

    /// An event is always queued before the reply to a later request.
    fn assert_no_area_event(&mut self) {
        self.ok("state", json!({}));
        let updated = |(name, _): &(String, Value)| name == "projects.updated";
        assert!(!self.events.iter().any(updated), "{:?}", self.events);
    }
}

#[test]
fn areas_are_created_edited_renamed_and_deleted() {
    let (sandbox, _engine, mut client, [a, b, c]) = setup_areas();
    let mut other = sandbox.client();
    let before = client.ok("state", json!({}))["projects"].take();
    assert_eq!(areas(&before), json!([null, null, null]));

    // The name is trimmed, and a repeated project counts once.
    assert_eq!(
        client.set_area(json!({"name": " Work\n", "projects": [a, b, a]})),
        json!(["Work", "Work", null])
    );
    let event = other.event("projects.updated");
    let mut expected = before.clone();
    expected[0]["area"] = json!("Work");
    expected[1]["area"] = json!("Work");
    assert_eq!(event, json!({"projects": expected}));

    // Other projects, under the same name.
    assert_eq!(
        client.set_area(json!({"name": "Work", "projects": [b, c]})),
        json!([null, "Work", "Work"])
    );
    // Another name and other projects at once.
    assert_eq!(
        client.set_area(json!({"name": "Clients", "previous": "Work", "projects": [a, c]})),
        json!(["Clients", null, "Clients"])
    );
    // From one area to another. The old one stays while it has a project.
    assert_eq!(
        client.set_area(json!({"name": "Home", "previous": null, "projects": [b, c]})),
        json!(["Clients", "Home", "Home"])
    );
    // Only the area named is deleted, and its projects stay.
    assert_eq!(
        client.set_area(json!({"name": "Home", "projects": []})),
        json!(["Clients", null, null])
    );
    assert_eq!(
        client.set_area(json!({"name": "Any", "previous": "Clients", "projects": []})),
        json!([null, null, null])
    );
    assert_eq!(client.ok("state", json!({}))["projects"], before);
}

#[test]
fn area_names_are_unique_whatever_their_case() {
    let (_sandbox, _engine, mut client, [a, b, c]) = setup_areas();
    client.set_area(json!({"name": "Ação", "projects": [a]}));
    client.set_area(json!({"name": "Home", "projects": [b]}));
    let before = client.ok("state", json!({}));
    for params in [
        json!({"name": "AÇÃO", "projects": [c]}),
        json!({"name": "ação", "projects": []}),
        json!({"name": "home", "previous": "Ação", "projects": [a]}),
        // No merging, not even with all the projects of the other.
        json!({"name": "Home", "previous": "Ação", "projects": [a, b]}),
        json!({"name": "Home", "previous": "Ação", "projects": []}),
    ] {
        let id = client.send_request("area.set", params);
        assert_eq!(
            client.response(id)["error"],
            json!({"code": "area_exists", "message": "Já existe uma área com esse nome."})
        );
    }
    client.assert_no_area_event();
    assert_eq!(client.ok("state", json!({})), before);

    // Its own name in another case is no other area.
    assert_eq!(
        client.set_area(json!({"name": "AÇÃO", "previous": "Ação", "projects": [a]})),
        json!(["AÇÃO", "Home", null])
    );
}

#[test]
fn area_requests_that_are_not_valid_change_nothing() {
    let (_sandbox, _engine, mut client, [a, b, _]) = setup_areas();
    client.set_area(json!({"name": "Work", "projects": [a]}));
    let before = client.ok("state", json!({}));
    for name in ["", " \t\n", "a\nb", "a\rb", "a\u{2028}b", &"é".repeat(41)] {
        for params in [
            json!({"name": name, "projects": [b]}),
            json!({"name": name, "previous": "Work", "projects": []}),
        ] {
            assert_eq!(
                client.err("area.set", params),
                "invalid_params",
                "{name:?} was accepted"
            );
        }
    }
    for params in [
        json!({}),
        json!({"projects": [a]}),
        // Not the same as an empty list, which deletes.
        json!({"name": "Work"}),
        json!({"name": "Work", "projects": null}),
        json!({"name": "Work", "projects": [1]}),
        json!({"name": 1, "projects": [a]}),
        json!({"name": "Work", "previous": 1, "projects": [a]}),
    ] {
        assert_eq!(client.err("area.set", params), "invalid_params");
    }
    for params in [
        json!({"name": "Work", "projects": [b, "missing"]}),
        json!({"name": "New", "previous": "Gone", "projects": [b]}),
        json!({"name": "New", "previous": "work", "projects": [b]}),
    ] {
        assert_eq!(client.err("area.set", params), "not_found");
    }
    client.assert_no_area_event();
    assert_eq!(client.ok("state", json!({})), before);

    // The limit is in characters, after trimming. Unknown fields are ignored.
    let longest = "é".repeat(40);
    assert_eq!(
        client.set_area(json!({"name": format!(" {longest} "), "projects": [b], "color": "red"})),
        json!(["Work", longest, null])
    );
}

#[test]
fn an_area_request_that_changes_nothing_is_not_saved_nor_told() {
    let (sandbox, _engine, mut client, [a, b, _]) = setup_areas();
    client.set_area(json!({"name": "Work", "projects": [a, b]}));
    let state = client.ok("state", json!({}));
    let file = sandbox.path("data/projects.json");
    fs::remove_file(&file).unwrap();
    for params in [
        json!({"name": "Work", "projects": [b, a]}),
        json!({"name": "Work", "previous": "Work", "projects": [a, b]}),
        json!({"name": "Missing", "projects": []}),
    ] {
        let result = client.ok("area.set", params);
        assert_eq!(result, json!({"projects": state["projects"]}));
    }
    client.assert_no_area_event();
    assert!(!file.exists());
}

#[test]
fn a_new_project_can_have_an_area() {
    let (sandbox, _engine, mut client, project) = setup();
    let home = sandbox.path("home");
    for area in [json!(""), json!("a\nb"), json!("x".repeat(41)), json!(1)] {
        assert_eq!(
            client.err("project.add", json!({"path": home, "area": area})),
            "invalid_params"
        );
    }
    client.event("project.added");
    let added = client.ok("project.add", json!({"path": home, "area": " Work "}));
    assert_eq!(added["area"], "Work");
    assert_eq!(client.event("project.added"), added);

    // One that is already there keeps its own, or none.
    let again = client.ok("project.add", json!({"path": home, "area": "Other"}));
    assert_eq!(again, added);
    let work = sandbox.path("work");
    let again = client.ok("project.add", json!({"path": work, "area": "Work"}));
    assert_eq!(
        (&again["id"], &again["area"]),
        (&json!(project), &json!(null))
    );

    // No second area that differs only in case.
    let data = sandbox.path("data");
    let added = client.ok("project.add", json!({"path": data, "area": "WORK"}));
    assert_eq!(added["area"], "Work");
    let run = sandbox.path("run");
    let added = client.ok("project.add", json!({"path": run, "area": null}));
    assert_eq!(added["area"], json!(null));
}

#[test]
fn an_area_that_cannot_be_saved_is_refused() {
    let (sandbox, _engine, mut client, [a, b, _]) = setup_areas();
    client.set_area(json!({"name": "Work", "projects": [a]}));
    let before = client.ok("state", json!({}));
    let file = sandbox.path("data/projects.json");
    fs::remove_file(&file).unwrap();
    fs::create_dir_all(file.join("x")).unwrap();
    let params = json!({"name": "Clients", "previous": "Work", "projects": [b]});
    assert_eq!(client.err("area.set", params.clone()), "internal");
    client.assert_no_area_event();
    assert_eq!(client.ok("state", json!({})), before);

    // Nothing is left behind that stops the next try.
    fs::remove_dir_all(&file).unwrap();
    assert_eq!(client.set_area(params), json!([null, "Clients", null]));
}

#[test]
fn areas_survive_a_restart() {
    let (sandbox, mut engine, mut client, [a, _, c]) = setup_areas();
    client.set_area(json!({"name": "Ação", "projects": [a, c]}));
    let before = client.ok("state", json!({}));
    engine.signal("-TERM");
    assert!(engine.wait().success());
    let _engine = sandbox.start();
    assert_eq!(sandbox.client().ok("state", json!({})), before);
}

#[test]
fn projects_saved_before_areas_are_kept() {
    let sandbox = Sandbox::new();
    let mut projects = json!([
        {"id": "1", "name": "a", "path": sandbox.path("work"), "color": "#4f9dff"},
        {"id": "2", "name": "b", "path": sandbox.path("home"), "color": "#9a78ff"},
    ]);
    let file = sandbox.path("data/projects.json");
    let contents = json!({"version": 1, "projects": projects});
    fs::write(&file, contents.to_string()).unwrap();
    let _engine = sandbox.start();
    let mut client = sandbox.client();
    projects[0]["area"] = json!(null);
    projects[1]["area"] = json!(null);
    assert_eq!(client.ok("state", json!({}))["projects"], projects);

    client.set_area(json!({"name": "Work", "projects": ["2"]}));
    projects[1]["area"] = json!("Work");
    let stored: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(stored, json!({"version": 1, "projects": projects}));
}

#[test]
fn sessions_are_created_with_the_documented_fields() {
    let (sandbox, _engine, mut client, project) = setup();
    for (id, kind, title) in [
        (1, "shell", "Terminal"),
        (2, "claude", "Claude Code"),
        (3, "codex", "Codex"),
    ] {
        let mut session = client.ok(
            "session.create",
            json!({"projectId": project, "kind": kind, "cols": 90, "rows": 25}),
        );
        assert_eq!(client.event("session.created"), session);
        assert!(session["createdAt"].take().as_u64().unwrap() > 1_600_000_000_000);
        assert_eq!(
            session,
            json!({
                "id": id, "projectId": project, "kind": kind, "title": title,
                "cwd": sandbox.path("work"), "status": "running", "exitCode": null,
                "cols": 90, "rows": 25, "createdAt": null, "agent": null, "unread": false,
                "serviceId": null, "stopping": false, "stopped": false, "color": null,
                "conversation": null
            })
        );
    }
    for (id, agent) in [(2, "claude"), (3, "codex")] {
        client.attach(id);
        client.wait_text(id, &format!("fake {agent}"));
    }
    let state = client.ok("state", json!({}));
    assert_eq!(state["sessions"].as_array().unwrap().len(), 3);
}

#[test]
fn a_session_goes_on_with_a_conversation() {
    let (sandbox, _engine, mut client, project) = setup();
    fs::write(
        sandbox.path("home/bin/claude"),
        "#!/bin/sh\necho \"got $*.\"\nread _\n",
    )
    .unwrap();
    let params = |kind: &str, resume: &str, title: &str| {
        json!({
            "projectId": project, "kind": kind, "cols": 80, "rows": 24,
            "resume": resume, "title": title,
        })
    };
    for (kind, resume, title) in [
        ("shell", "0a-1b", "t"),
        ("codex", "0a-1b", "t"),
        ("claude", "a; b", "t"),
        ("claude", "--help", "t"),
        ("claude", "0a-1b", " "),
    ] {
        let params = params(kind, resume, title);
        assert_eq!(client.err("session.create", params), "invalid_params");
    }

    let session = client.ok("session.create", params("claude", "0a-1b", " deploy "));
    assert_eq!(session["title"], "deploy");
    assert_eq!(session["conversation"], "0a-1b");
    let id = session["id"].as_u64().unwrap() as u32;
    client.attach(id);
    client.wait_text(id, "got --resume 0a-1b.");
    // Once the agent ends, the conversation is not open there any more.
    client.input(id, "\n");
    loop {
        let session = client.event("session.updated");
        if session["kind"] == "shell" {
            assert_eq!(session["conversation"], Value::Null);
            assert_eq!(session["title"], "deploy");
            break;
        }
    }
}

#[test]
fn session_create_reports_errors() {
    let sandbox = Sandbox::new();
    let _engine = sandbox.start_with(&[("SHELL", "/nonexistent-termo-shell")]);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let params =
        |project: &str| json!({"projectId": project, "kind": "shell", "cols": 80, "rows": 24});

    assert_eq!(client.err("session.create", params("nope")), "not_found");
    assert_eq!(
        client.err("session.create", params(&project)),
        "spawn_failed"
    );
    for (name, value) in [
        ("projectId", json!(1)),
        ("kind", json!("vim")),
        ("cols", json!(0)),
        ("rows", json!(70000)),
        ("rows", json!(null)),
    ] {
        let mut params = params(&project);
        params[name] = value;
        assert_eq!(client.err("session.create", params), "invalid_params");
    }
    fs::remove_dir(sandbox.path("work")).unwrap();
    assert_eq!(
        client.err("session.create", params(&project)),
        "cwd_missing"
    );
    // A failed creation must not keep the project busy.
    client.ok("project.remove", json!({"id": project}));
}

#[test]
fn sessions_are_renamed_and_resized() {
    let (_sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    let longest = "é".repeat(80);
    for (title, stored) in [("  build  ", "build"), (&longest, &longest)] {
        let session = client.ok("session.rename", json!({"id": id, "title": title}));
        assert_eq!(session["title"], stored);
        assert_eq!(client.event("session.updated"), session);
    }
    for title in [json!(""), json!("  "), json!("x".repeat(81)), json!(1)] {
        assert_eq!(
            client.err("session.rename", json!({"id": id, "title": title})),
            "invalid_params"
        );
    }

    client.attach(id);
    let size = json!({"id": id, "cols": 100, "rows": 30});
    assert_eq!(client.ok("session.resize", size), json!({}));
    let updated = client.event("session.updated");
    assert_eq!(
        (&updated["cols"], &updated["rows"]),
        (&json!(100), &json!(30))
    );
    client.input(id, "stty size\n");
    client.wait_text(id, "30 100");
    assert_eq!(
        client.err("session.resize", json!({"id": id, "cols": 0, "rows": 30})),
        "invalid_params"
    );
}

#[test]
fn sessions_are_colored() {
    let (_sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    for color in [json!("purple"), json!(null)] {
        let session = client.ok("session.color", json!({"id": id, "color": color}));
        assert_eq!(session["color"], color);
        assert_eq!(client.event("session.updated"), session);
    }
    for params in [
        json!({"id": id}),
        json!({"id": id, "color": "#fff"}),
        json!({"id": id, "color": 1}),
    ] {
        assert_eq!(client.err("session.color", params), "invalid_params");
    }
}

#[test]
fn unknown_sessions_are_not_found() {
    let (_sandbox, _engine, mut client, _) = setup();
    for (method, params) in [
        ("session.rename", json!({"id": 9, "title": "x"})),
        ("session.close", json!({"id": 9})),
        ("session.resize", json!({"id": 9, "cols": 80, "rows": 24})),
        ("session.attach", json!({"id": 9})),
        ("session.detach", json!({"id": 9})),
        ("session.ack", json!({"id": 9, "offset": 0})),
    ] {
        assert_eq!(client.err(method, params), "not_found", "{method}");
        assert_eq!(client.err(method, json!({})), "invalid_params", "{method}");
    }
    // Input has no reply: it is dropped and the connection goes on.
    client.input(9, "x");
    client.ok("state", json!({}));
}

#[test]
fn exited_sessions_stay_until_closed() {
    let (_sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    client.input(id, "echo by''e; exit 3\n");
    let updated = client.event("session.updated");
    assert_eq!(updated["status"], "exited");
    assert_eq!(updated["exitCode"], 3);
    assert_eq!(client.ok("state", json!({}))["sessions"], json!([updated]));

    let (_, end) = client.attach(id);
    client.wait("the replay", |c| {
        (c.output.get(&id)?.end == end).then_some(())
    });
    client.wait_text(id, "bye");
    assert_eq!(client.ok("session.close", json!({"id": id})), json!({}));
    assert_eq!(client.event("session.closed"), json!({"id": id}));
    assert_eq!(client.ok("state", json!({}))["sessions"], json!([]));
}

#[test]
fn close_ends_the_process_group() {
    let (_sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    client.attach(id);
    client.input(id, "sh -c 'echo \"PI\"\"D=$$;\"; exec sleep 600'\n");
    let pid = client.wait("the pid", |c| {
        let text = String::from_utf8_lossy(c.data(id)).into_owned();
        let (_, rest) = text.split_once("PID=")?;
        rest.split_once(';')?.0.parse().ok()
    });
    assert!(is_running(pid));
    client.ok("session.close", json!({"id": id}));
    client.event("session.closed");
    eventually("the process to end", || !is_running(pid));
}

// Output

#[test]
fn session_survives_disconnect() {
    let (sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    client.attach(id);
    client.run(id, "echo fir''st");
    client.wait_text(id, "first");
    drop(client);

    let mut client = sandbox.client();
    let state = client.ok("state", json!({}));
    assert_eq!(state["sessions"][0]["status"], "running");
    let (start, end) = client.attach(id);
    assert_eq!(start, 0);
    client.wait("the replay", |c| {
        (c.output.get(&id)?.end >= end).then_some(())
    });
    client.wait_text(id, "first");
    client.input(id, "echo sec''ond\n");
    client.wait_text(id, "second");
}

#[test]
fn replay_and_live_output_join_without_loss() {
    let (sandbox, _engine, mut typist, project) = setup();
    let id = typist.create(&project, "shell");
    typist.attach(id);
    // Below the size of the history, so that nothing may be missing. The empty
    // line keeps the first number apart from what the shell prints before it.
    typist.input(
        id,
        "stty -echo; echo; seq 100000 175000; read _; seq 175001 250000; echo DO''NE\n",
    );
    typist.wait_text(id, "\n100001");

    // Attach over and over while the output is coming. The second half only
    // starts after the first attach, which therefore has to see live output.
    let mut viewer = sandbox.client();
    let mut live = Vec::new();
    loop {
        let (start, end) = viewer.attach(id);
        assert_eq!(start, 0);
        if live.is_empty() {
            typist.input(id, "\n");
        }
        let done = viewer.wait("output after the replay", |c| {
            let output = c.output.get(&id)?;
            assert_eq!(output.start, Some(start));
            let done = output.data.windows(4).any(|part| part == b"DONE");
            (output.end > end || done).then_some(done)
        });
        live.push(viewer.output[&id].end > end);
        if done {
            break;
        }
    }
    assert!(live[0], "no attach received live output");
    typist.wait_text(id, "DONE");
    for client in [&typist, &viewer] {
        let text = String::from_utf8_lossy(client.data(id)).into_owned();
        let numbers: Vec<u32> = text
            .lines()
            .filter_map(|line| line.trim().parse().ok())
            .collect();
        assert!(numbers.iter().copied().eq(100_000..=250_000));
        let output = &client.output[&id];
        assert_eq!(output.end - output.start.unwrap(), output.data.len() as u64);
    }
}

#[test]
fn a_long_session_is_replayed_with_its_modes() {
    let (_sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    let first = client.attach_result(id);
    assert_eq!(first["prelude"], "");

    // Modes set before 3 MB of numbered lines, and changed after them. `cat`
    // keeps the shell from setting its own.
    client.input(
        id,
        "stty -echo; printf '\\033[?1049;2004h\\033[?25l'; seq 1000000 1400000; \
         printf '\\033[?1049;2004lDO''NE'; cat\n",
    );
    client.wait_text(id, "DONE");

    let again = client.attach_result(id);
    assert_eq!(again["prelude"], "\x1b[?1049h\x1b[?25l\x1b[?2004h");
    let start = again["replayStart"].as_u64().unwrap();
    assert!(start > 0);
    client.wait_text(id, "DONE");
    let output = &client.output[&id];
    assert_eq!(output.start, Some(start));
    // From the start of a line, without gaps.
    let text = std::str::from_utf8(&output.data).unwrap();
    let numbers: Vec<u32> = text.lines().map_while(|line| line.parse().ok()).collect();
    assert!(numbers.iter().copied().eq(numbers[0]..=1_400_000));
    assert!(output.data.len() > 2 * WINDOW - 100);
}

#[test]
fn flood_respects_ack_window() {
    let (sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    client.auto_ack = false;
    client.attach(id);
    client.input(id, "yes\n");
    client.wait("a full window", |c| {
        (c.data(id).len() >= WINDOW).then_some(())
    });
    client.drain();
    assert_eq!(client.data(id).len(), WINDOW);

    // The terminal itself is not being read either.
    let mut other = sandbox.client();
    let (_, end) = other.attach(id);
    other.drain();
    assert_eq!(other.attach(id).1, end);
    other.ok("session.detach", json!({"id": id}));

    // These are ignored: backwards, and beyond what was sent.
    let sent = client.output[&id].end;
    for offset in [0, sent + 1, u64::MAX] {
        client.ok("session.ack", json!({"id": id, "offset": offset}));
    }
    client.drain();
    assert_eq!(client.data(id).len(), WINDOW);

    let half = client.output[&id].start.unwrap() + WINDOW as u64 / 2;
    client.ok("session.ack", json!({"id": id, "offset": half}));
    client.wait("the rest of the window", |c| {
        (c.data(id).len() >= WINDOW + WINDOW / 2).then_some(())
    });
    client.drain();
    assert_eq!(client.data(id).len(), WINDOW + WINDOW / 2);

    // Ctrl+C gets through while the output is stopped.
    client.input(id, "\x03");
    client.auto_ack = true;
    let end = client.output[&id].end;
    client.ok("session.ack", json!({"id": id, "offset": end}));
    client.run(id, "echo sto''pped");
    client.wait_text(id, "stopped");
}

#[test]
fn a_client_that_falls_behind_skips_ahead() {
    // Acknowledges like the window does, by the amount it processed.
    const ACK_EVERY: usize = 128 * 1024;

    let (sandbox, _engine, mut probe, project) = setup();
    let id = probe.create(&project, "shell");
    let mut late = sandbox.client();
    late.auto_ack = false;
    late.attach(id);
    // The mode is set before what will be dropped.
    late.input(id, "printf '\\033[?1002h'; yes\n");

    // `late` stops reading. The socket fills up before the window does, so the
    // process goes on, and the history drops what `late` was not sent.
    let start = Instant::now();
    while probe.attach(id).0 < 4 * WINDOW as u64 {
        assert!(start.elapsed() < DEADLINE, "the output does not advance");
        probe.ok("session.detach", json!({"id": id}));
    }
    probe.ok("session.detach", json!({"id": id}));

    let skipped = |c: &Client| {
        let output = &c.output[&id];
        output.end - output.start.unwrap() - output.data.len() as u64
    };
    let mut acked = 0;
    let mut until = None;
    late.wait("the output to skip ahead and go on", |c| {
        let len = c.data(id).len();
        if len - acked >= ACK_EVERY {
            acked = len;
            let end = c.output[&id].end;
            c.send_request("session.ack", json!({"id": id, "offset": end}));
        }
        if until.is_none() && len > 0 && skipped(c) > 0 {
            until = Some(len + 4 * WINDOW);
        }
        (len >= until?).then_some(())
    });
    assert!(skipped(&late) > WINDOW as u64);

    // Told each time, with the modes, for the window to start over.
    let told: Vec<Value> = late
        .events
        .iter()
        .filter(|(name, _)| name == "session.skipped")
        .map(|(_, data)| data.clone())
        .collect();
    assert!(!told.is_empty());
    for skip in told {
        assert_eq!(skip["id"], id);
        assert!(skip["prelude"].as_str().unwrap().contains("\x1b[?1002h"));
    }
}

#[test]
fn a_full_client_stops_holding_the_session_when_it_leaves() {
    let (sandbox, _engine, mut reader, project) = setup();
    let id = reader.create(&project, "shell");
    reader.attach(id);
    let fill = |mut client: Client| {
        client.auto_ack = false;
        client.attach(id);
        client.wait("a full window", |c| {
            (c.data(id).len() >= WINDOW).then_some(())
        });
        client
    };
    let resumes = |reader: &mut Client| {
        let end = reader.output[&id].end;
        reader.wait("more output", |c| {
            (c.output[&id].end > end + 4 * WINDOW as u64).then_some(())
        });
    };
    reader.input(id, "yes\n");

    let mut stuck = fill(sandbox.client());
    reader.drain();
    stuck.ok("session.detach", json!({"id": id}));
    resumes(&mut reader);

    let stuck = fill(stuck);
    reader.drain();
    drop(stuck);
    resumes(&mut reader);

    // Attaching again starts a new window.
    let mut stuck = fill(sandbox.client());
    reader.drain();
    stuck.auto_ack = true;
    stuck.attach(id);
    resumes(&mut reader);
}

#[test]
fn a_client_that_reads_nothing_blocks_nobody() {
    let (sandbox, mut engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    let mut deaf = sandbox.client();
    deaf.attach(id);
    client.input(id, "yes\n");

    // Other sessions work, and so does everything else.
    let other = client.create(&project, "shell");
    client.attach(other);
    client.run(other, "echo ali''ve");
    client.wait_text(other, "alive");

    // Events for the deaf client pile up to a limit, and then it is dropped.
    let title = "🚀".repeat(80);
    let start = Instant::now();
    let mut renames = 0;
    let closed = |deaf: &Client| {
        rustix::event::poll(
            &mut [rustix::event::PollFd::new(
                &deaf.stream,
                rustix::event::PollFlags::empty(),
            )],
            Some(&rustix::event::Timespec::default()),
        )
        .unwrap()
            > 0
    };
    while !closed(&deaf) {
        assert!(start.elapsed() < DEADLINE, "still open after {renames}");
        let last = (0..200)
            .map(|_| client.send_request("session.rename", json!({"id": other, "title": title})))
            .last()
            .unwrap();
        client.response(last);
        client.responses.clear();
        client.events.clear();
        renames += 200;
    }
    assert!(engine.is_running());
    client.ok("state", json!({}));
}

#[test]
fn two_clients_receive_events() {
    let (sandbox, _engine, mut first, project) = setup();
    let mut second = sandbox.client();
    let mut silent = sandbox.connect();

    let id = second.create(&project, "shell");
    first.ok("session.rename", json!({"id": id, "title": "x"}));
    second.ok("session.close", json!({"id": id}));
    first.ok("project.remove", json!({"id": project}));
    for client in [&mut first, &mut second] {
        assert_eq!(client.event("session.created")["id"], id);
        assert_eq!(client.event("session.updated")["title"], "x");
        assert_eq!(client.event("session.closed"), json!({"id": id}));
        assert_eq!(client.event("project.removed"), json!({"id": project}));
    }
    // No events before `hello`.
    silent.err("state", json!({}));
    assert!(silent.events.is_empty());
}

#[test]
fn two_clients_have_their_own_offsets() {
    let (sandbox, _engine, mut first, project) = setup();
    let id = first.create(&project, "shell");
    first.attach(id);
    first.run(id, "echo o''ne");
    let mut second = sandbox.client();
    second.attach(id);
    second.wait_text(id, "one");
    second.input(id, "echo t''wo\n");
    first.wait_text(id, "two");
    second.wait_text(id, "two");
    second.ok("session.detach", json!({"id": id}));
    let before = second.data(id).len();
    first.run(id, "echo thr''ee");
    first.wait_text(id, "three");
    second.ok("state", json!({}));
    assert_eq!(second.data(id).len(), before);
}

/// Runs a program that writes `output` and keeps all of its input in a file.
fn record_input(sandbox: &Sandbox, client: &mut Client, session: u32, output: &str) -> Recorded {
    let file = sandbox.path(&format!("home/input{session}"));
    client.attach(session);
    client.input(
        session,
        &format!("stty raw -echo; printf '{output}REA''DY'; cat >~/input{session}\n"),
    );
    client.wait_text(session, "READY");
    // Not swallowed by the change of the terminal to raw.
    eventually("the program to start", || file.exists());
    Recorded { file }
}

struct Recorded {
    file: PathBuf,
}

impl Recorded {
    /// Waits for the end of the input and checks all of it.
    fn assert_input(&self, expected: &str) {
        let last = expected.as_bytes().last();
        let mut input = Vec::new();
        eventually("the input", || {
            input = fs::read(&self.file).unwrap();
            input.len() >= expected.len() && input.last() == last
        });
        assert_eq!(String::from_utf8_lossy(&input), expected);
    }
}

#[test]
fn a_program_is_told_when_nobody_shows_it_anymore() {
    let (sandbox, _engine, mut first, project) = setup();
    let id = first.create(&project, "shell");
    let program = record_input(&sandbox, &mut first, id, "\\033[?1004h");
    let mut second = sandbox.client();
    second.attach(id);

    // Not while another client is attached, nor when one starts over.
    first.ok("session.detach", json!({"id": id}));
    second.attach(id);
    second.input(id, "a");
    program.assert_input("a");

    // The connection of the last one ends.
    drop(second);
    program.assert_input("a\x1b[O");

    // Back at once, and what it tells about the focus comes after.
    first.attach(id);
    first.ok("session.detach", json!({"id": id}));
    first.attach(id);
    first.input(id, "\x1b[I");
    program.assert_input("a\x1b[O\x1b[O\x1b[I");

    // Whoever is not attached does not leave.
    first.ok("session.detach", json!({"id": id}));
    first.ok("session.detach", json!({"id": id}));
    first.input(id, "b");
    program.assert_input("a\x1b[O\x1b[O\x1b[I\x1b[Ob");
}

#[test]
fn a_program_that_did_not_ask_is_not_told_about_the_focus() {
    let (sandbox, _engine, mut client, project) = setup();
    for output in ["", "\\033[?1004h\\033[?1004l"] {
        let id = client.create(&project, "shell");
        let program = record_input(&sandbox, &mut client, id, output);
        client.ok("session.detach", json!({"id": id}));
        client.input(id, "a");
        program.assert_input("a");
    }
}

// Life of the engine

#[test]
fn inherited_descriptors_are_closed() {
    let sandbox = Sandbox::new();
    let (mut ours, inherited) = UnixStream::pair().unwrap();
    let mut command = sandbox.command(&[]);
    // SAFETY: only makes a system call, which is allowed between fork and exec.
    unsafe {
        command.pre_exec(move || {
            rustix::io::fcntl_setfd(&inherited, rustix::io::FdFlags::empty())?;
            Ok(())
        });
    }
    // This also drops the copy of this process, inside `command`.
    let mut engine = sandbox.start_command(command);

    ours.set_read_timeout(Some(DEADLINE)).unwrap();
    assert_eq!(ours.read(&mut [0]).expect("still open in the engine"), 0);
    assert!(engine.is_running());
    sandbox.client();
}

#[test]
fn second_daemon_exits() {
    let sandbox = Sandbox::new();
    let mut engine = sandbox.start();
    let inode = fs::metadata(sandbox.socket()).unwrap().ino();
    let mut second = sandbox.command(&[]).spawn().unwrap();
    assert!(wait_for_exit(&mut second).success());
    let mut stdout = String::new();
    second.stdout.unwrap().read_to_string(&mut stdout).unwrap();
    assert_eq!(stdout, "");
    assert_eq!(fs::metadata(sandbox.socket()).unwrap().ino(), inode);
    assert!(engine.is_running());
    sandbox.client();
}

#[test]
fn simultaneous_starts_leave_one_engine() {
    let sandbox = Sandbox::new();
    let children: Vec<_> = (0..8)
        .map(|_| sandbox.command(&[]).spawn().unwrap())
        .collect();
    let mut engines: Vec<_> = children.into_iter().map(Engine).collect();
    eventually("a single engine", || {
        let running: Vec<bool> = engines.iter_mut().map(Engine::is_running).collect();
        running.into_iter().filter(|running| *running).count() == 1
    });
    eventually("the socket", || {
        UnixStream::connect(sandbox.socket()).is_ok()
    });
    let pid = sandbox.connect().ok("hello", json!({"protocol": 1}))["pid"].take();
    engines.retain_mut(Engine::is_running);
    assert_eq!(engines.len(), 1);
    assert_eq!(pid, engines[0].0.id());
}

#[test]
fn stale_socket_is_replaced() {
    let sandbox = Sandbox::new();
    fs::create_dir(sandbox.path("run")).unwrap();
    drop(UnixListener::bind(sandbox.socket()).unwrap());
    assert!(sandbox.socket().exists());
    let mut engine = sandbox.start();
    sandbox.client();

    // The lock of an engine that crashed is gone with it.
    engine.0.kill().unwrap();
    engine.wait();
    assert!(sandbox.socket().exists());
    let _engine = sandbox.start();
    sandbox.client();
}

#[test]
fn idle_exit() {
    let sandbox = Sandbox::new();
    let mut engine = sandbox.start_with(&[("TERMO_IDLE_MS", "1500")]);
    let stays = |engine: &mut Engine, mut busy: Option<&mut Client>| {
        let start = Instant::now();
        while start.elapsed() < Duration::from_millis(2000) {
            assert!(engine.is_running());
            match &mut busy {
                Some(client) => drop(client.receive(Duration::from_millis(20)).unwrap()),
                None => std::thread::sleep(Duration::from_millis(5)),
            }
        }
    };
    let mut client = sandbox.client();
    stays(&mut engine, Some(&mut client));

    let project = client.add_project(&sandbox.path("work"));
    let id = client.create(&project, "shell");
    drop(client);
    stays(&mut engine, None);

    // A session that exited does not count, even though it is still listed.
    let mut client = sandbox.client();
    client.input(id, "exit\n");
    client.event("session.updated");
    drop(client);
    assert!(engine.wait().success());
    assert!(!sandbox.socket().exists());
}

#[test]
fn idle_exit_serves_whoever_connected() {
    // Without any delay, the engine is always about to exit.
    for _ in 0..25 {
        let sandbox = Sandbox::new();
        let mut engine = sandbox.start_with(&[("TERMO_IDLE_MS", "0")]);
        let start = Instant::now();
        while let Ok(stream) = UnixStream::connect(sandbox.socket()) {
            Client::new(stream).ok("hello", json!({"protocol": 1}));
            if start.elapsed() > Duration::from_millis(100) {
                break;
            }
        }
        assert!(engine.wait().success());
    }
}

#[test]
fn sigterm_ends_the_sessions() {
    let (sandbox, mut engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    client.attach(id);
    // A job that ignores SIGHUP: only the SIGKILL after the grace ends it.
    client.input(
        id,
        "exec sh -c 'trap \"\" HUP; sleep 600 & echo \"PI\"\"D=$!;\"; trap - HUP; wait'\n",
    );
    let pid = client.wait("the pid", |c| {
        let text = String::from_utf8_lossy(c.data(id)).into_owned();
        let (_, rest) = text.split_once("PID=")?;
        rest.split_once(';')?.0.parse().ok()
    });
    assert!(is_running(pid));
    engine.signal("-TERM");
    assert!(engine.wait().success());
    eventually("the job to end", || !is_running(pid));
    assert!(!sandbox.socket().exists());
}

#[test]
fn corrupt_store_is_preserved() {
    let sandbox = Sandbox::new();
    fs::write(sandbox.path("data/projects.json"), "{broken").unwrap();
    let _engine = sandbox.start();
    let mut client = sandbox.client();
    assert_eq!(client.ok("state", json!({}))["projects"], json!([]));
    client.add_project(&sandbox.path("work"));

    let kept: Vec<_> = fs::read_dir(sandbox.path("data"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            let name = path.file_name().unwrap().to_str().unwrap();
            name.strip_prefix("projects.json.corrupt-")
                .is_some_and(|ms| ms.parse::<u64>().is_ok())
        })
        .collect();
    assert_eq!(kept.len(), 1);
    assert_eq!(fs::read_to_string(&kept[0]).unwrap(), "{broken");
}

#[test]
fn runtime_dir_is_0700() {
    let sandbox = Sandbox::new();
    let mode = || fs::metadata(sandbox.path("run")).unwrap().mode() & 0o777;
    drop(sandbox.start());
    assert_eq!(mode(), 0o700);
    fs::set_permissions(sandbox.path("run"), PermissionsExt::from_mode(0o755)).unwrap();
    drop(sandbox.start());
    assert_eq!(mode(), 0o700);
}

#[test]
fn the_runtime_dir_cannot_be_a_link() {
    let sandbox = Sandbox::new();
    std::os::unix::fs::symlink(sandbox.path("work"), sandbox.path("run")).unwrap();
    let output = sandbox
        .command(&[])
        .stderr(Stdio::piped())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(!output.stderr.is_empty());
}

#[test]
fn the_log_is_truncated_and_has_no_terminal_content() {
    let sandbox = Sandbox::new();
    let log = sandbox.path("data/termod.log");
    fs::write(&log, vec![b'x'; 5 * 1024 * 1024 + 1]).unwrap();
    let engine = sandbox.start();
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let id = client.create(&project, "shell");
    client.attach(id);
    client.run(id, "echo hush''hush");
    client.input(id, "exit\n");
    client.event("session.updated");
    client.input(id, "hushhush");
    client.ok("state", json!({}));
    drop(client);
    drop(engine);

    let text = fs::read_to_string(&log).unwrap();
    assert!(text.len() < 10_000 && !text.starts_with('x'));
    assert!(
        text.contains("input"),
        "the dropped input is missing: {text}"
    );
    assert!(!text.contains("hush"), "{text}");
}
