//! Another build takes the place of a running engine.

use super::agents::{FakeAgent, capture, shown, wait_status};
use super::*;

use std::fs::File;
use std::os::unix::fs::OpenOptionsExt;

const TERMOD: &str = env!("CARGO_BIN_EXE_termod");

/// Writes files in a process of its own: one started by another test meanwhile
/// could keep them open for writing, and then they cannot be run.
fn shell(script: &str, args: &[&Path]) {
    let status = Command::new("sh")
        .args(["-c", script, "sh"])
        .args(args)
        .status()
        .unwrap();
    assert!(status.success(), "{script}");
}

/// A program that works the same and has another content.
fn other_build(path: &Path) {
    shell(
        r#"mkdir -p "${2%/*}" && cp "$1" "$2" && echo other >>"$2""#,
        &[Path::new(TERMOD), path],
    );
}

pub fn write_script(path: &Path, script: &str) {
    shell(
        r#"printf '%s\n' "$1" >"$2" && chmod 755 "$2""#,
        &[Path::new(script), path],
    );
}

fn make_fifo(path: &Path) {
    shell(r#"mkfifo "$1""#, &[path]);
}

fn build_of(program: &Path) -> String {
    let output = Command::new(program).arg("build").output().unwrap();
    assert!(output.status.success());
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn hello(sandbox: &Sandbox) -> (Client, Value) {
    let mut client = sandbox.connect();
    let hello = client.ok("hello", json!({"protocol": 1}));
    (client, hello)
}

fn ask_replace(client: &mut Client, binary: &Path) -> u64 {
    // The connection may end before the output is acknowledged.
    client.auto_ack = false;
    client.send_request("engine.replace", json!({"binary": binary}))
}

/// The connection ends without an answer.
fn assert_replaced(mut client: Client, request: u64) {
    client.assert_closed();
    let answer = client.responses.get(&request);
    assert!(answer.is_none(), "{answer:?}");
}

/// Returns a client of the new engine.
pub fn replace(sandbox: &Sandbox, mut client: Client, binary: &Path) -> Client {
    let request = ask_replace(&mut client, binary);
    assert_replaced(client, request);
    sandbox.client()
}

fn session_state(client: &mut Client, id: u32) -> Value {
    let mut state = client.ok("state", json!({}));
    let sessions = state["sessions"].as_array_mut().unwrap();
    let session = sessions.iter_mut().find(|session| session["id"] == id);
    session.expect("the session is gone").take()
}

/// Waits until the session exited and returns its code.
fn wait_exit(client: &mut Client, id: u32) -> Value {
    let mut session = Value::Null;
    eventually("the session to exit", || {
        session = session_state(client, id);
        session["status"] == "exited"
    });
    session["exitCode"].take()
}

fn shell_pid(sandbox: &Sandbox, client: &mut Client, id: u32) -> i32 {
    let pid = capture(sandbox, client, id, "echo $$");
    pid.trim().parse().unwrap()
}

/// How many descriptors the engine has. Checks that no program it starts would
/// get them.
fn descriptors(engine: &Engine) -> usize {
    let dir = format!("/proc/{}/fdinfo", engine.0.id());
    let mut count = 0;
    for entry in fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        // Some come and go.
        let Ok(info) = fs::read_to_string(entry.path()) else {
            continue;
        };
        let flags = info.lines().find_map(|line| line.strip_prefix("flags:"));
        let flags = u32::from_str_radix(flags.unwrap().trim(), 8).unwrap();
        let name = entry.file_name().into_string().unwrap();
        let close_on_exec = flags & 0o2_000_000 != 0;
        assert!(close_on_exec || matches!(&*name, "0" | "1" | "2"), "{name}");
        count += 1;
    }
    count
}

/// A replacement that stops half way, until told to go on.
enum Paused {
    /// In the check of the real state, while the old engine is frozen.
    InCheck { dir: PathBuf },
    /// While the new engine opens its log, already in the place of the old one.
    /// Not in a script: a shell would reap the processes of the sessions.
    InStart {
        log: PathBuf,
        /// What it writes there.
        written: Option<File>,
    },
}

/// Whether an engine begins in the place of another and waits for its log, the
/// first thing that it waits for: it has no threads yet, and sleeps.
fn is_beginning(pid: u64) -> bool {
    let args = fs::read_to_string(format!("/proc/{pid}/cmdline")).unwrap();
    let threads = fs::read_dir(format!("/proc/{pid}/task")).unwrap();
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    threads.count() == 1 && args.contains("--re") && stat.contains(") S ")
}

impl Paused {
    fn in_check(sandbox: &Sandbox) -> Self {
        let dir = sandbox.path("paused");
        fs::create_dir(&dir).unwrap();
        make_fifo(&dir.join("go"));
        // The first check has no sessions.
        let script = format!(
            "#!/bin/sh
            cd '{}'
            if [ \"$1\" = handoff-check ]; then
                if [ -e checked ]; then : >reached; read -r _ <go; else : >checked; fi
            fi
            exec '{TERMOD}' \"$@\"",
            dir.display()
        );
        write_script(&dir.join("termod"), &script);
        Self::InCheck { dir }
    }

    fn in_start(sandbox: &Sandbox) -> Self {
        Self::InStart {
            log: sandbox.path("data/termod.log"),
            written: None,
        }
    }

    /// Begins, and returns once it stopped.
    fn begin(&mut self, client: &mut Client) -> u64 {
        self.begin_with(client, Path::new(TERMOD))
    }

    /// `binary` is only for a pause in the start.
    fn begin_with(&mut self, client: &mut Client, binary: &Path) -> u64 {
        match self {
            Self::InCheck { dir } => {
                let request = ask_replace(client, &dir.join("termod"));
                eventually("the pause", || dir.join("reached").exists());
                request
            }
            Self::InStart { log, .. } => {
                let hello = client.ok("hello", json!({"protocol": 1}));
                fs::rename(&log, log.with_extension("kept")).unwrap();
                make_fifo(log);
                let request = ask_replace(client, binary);
                let pid = hello["pid"].as_u64().unwrap();
                eventually("the pause", || is_beginning(pid));
                request
            }
        }
    }

    fn go_on(&mut self) {
        match self {
            Self::InCheck { dir } => {
                for name in ["checked", "reached"] {
                    fs::remove_file(dir.join(name)).unwrap();
                }
                fs::write(dir.join("go"), "\n").unwrap();
            }
            Self::InStart { log, written } => {
                let mut options = File::options();
                // For both ends, so that opening it does not wait.
                options.read(true).write(true);
                options.custom_flags(libc::O_NONBLOCK);
                *written = Some(options.open(log).unwrap());
            }
        }
    }
}

impl Drop for Paused {
    /// Otherwise the engine would never end.
    fn drop(&mut self) {
        if let Self::InStart { written: None, log } = self
            && log.with_extension("kept").exists()
        {
            self.go_on();
        }
    }
}

/// Limits the files that a process may have open, of which the second number is
/// for good.
fn limit_files(pid: u32, soft: u64, hard: u64) {
    let limit = libc::rlimit {
        rlim_cur: soft,
        rlim_max: hard,
    };
    // SAFETY: it only reads `limit`.
    let result = unsafe {
        libc::prlimit(
            pid as i32,
            libc::RLIMIT_NOFILE,
            &limit,
            std::ptr::null_mut(),
        )
    };
    assert_eq!(result, 0);
}

fn start_limited(sandbox: &Sandbox, soft: u64, hard: u64) -> Engine {
    let mut command = sandbox.command(&[]);
    // SAFETY: it only makes a system call.
    unsafe {
        command.pre_exec(move || {
            limit_files(0, soft, hard);
            Ok(())
        });
    }
    sandbox.start_command(command)
}

#[test]
fn sessions_go_on_in_an_installed_update() {
    let sandbox = Sandbox::new();
    let installed = sandbox.path("app/termod");
    shell(
        r#"mkdir "${2%/*}" && cp "$1" "$2""#,
        &[Path::new(TERMOD), &installed],
    );
    let mut engine = sandbox.start_command(sandbox.command_of(&installed, &[]));

    // As the installer does it. The engine still tells what it really runs.
    other_build(&sandbox.path("app.new/termod"));
    fs::rename(sandbox.path("app"), sandbox.path("app.old")).unwrap();
    fs::rename(sandbox.path("app.new"), sandbox.path("app")).unwrap();
    let (mut client, before) = hello(&sandbox);
    assert_eq!(before["build"], build_of(Path::new(TERMOD)));

    let project = client.add_project(&sandbox.path("work"));
    let id = client.create(&project, "shell");
    client.ok("session.rename", json!({"id": id, "title": "Mine"}));
    client.attach(id);
    client.run(id, "kept=yes");
    let pid = shell_pid(&sandbox, &mut client, id);
    let state = client.ok("state", json!({}));
    let (_, end) = client.attach(id);

    let request = ask_replace(&mut client, &installed);
    assert_replaced(client, request);
    let (mut client, after) = hello(&sandbox);
    assert_eq!(after["pid"], before["pid"]);
    assert_eq!(after["build"], build_of(&installed));
    assert_ne!(after["build"], before["build"]);
    assert!(engine.is_running());
    assert_eq!(client.ok("state", json!({})), state);

    // Nothing of the old version is needed anymore.
    fs::remove_dir_all(sandbox.path("app.old")).unwrap();
    let (start, new_end) = client.attach(id);
    assert_eq!(start, 0);
    assert!(new_end >= end);
    client.wait_text(id, "DONE");
    assert_eq!(shell_pid(&sandbox, &mut client, id), pid);
    client.ok("session.resize", json!({"id": id, "cols": 101, "rows": 37}));
    client.input(id, "echo $kept; stty size\n");
    client.wait_text(id, "yes\r\n37 101");

    // Both run the hooks of the new version.
    let other = client.create(&project, "shell");
    assert_eq!(other, id + 1);
    for session in [id, other] {
        let hook = "echo $TERMO_HOOK; \"$TERMO_HOOK\" build";
        let expected = format!("{}\n{}\n", installed.display(), build_of(&installed));
        assert_eq!(capture(&sandbox, &mut client, session, hook), expected);
    }
    // The last one is of the listing itself.
    let open = capture(&sandbox, &mut client, other, "ls /proc/self/fd");
    assert_eq!(open, "0\n1\n2\n3\n");
    descriptors(&engine);
    let name = fs::read_to_string(format!("/proc/{}/comm", engine.0.id())).unwrap();
    assert_eq!(name, "termod\n");
}

#[test]
fn many_replacements_leave_nothing_behind() {
    let (sandbox, engine, mut client, project) = setup();
    let other = sandbox.path("other/termod");
    other_build(&other);
    let id = client.create(&project, "shell");
    let pid = shell_pid(&sandbox, &mut client, id);
    client = replace(&sandbox, client, &other);
    let mut before = 0;
    eventually("the first clients to leave", || {
        let now = descriptors(&engine);
        std::mem::replace(&mut before, now) == now
    });
    for turn in 0..10 {
        let binary = if turn % 2 == 0 {
            Path::new(TERMOD)
        } else {
            &other
        };
        client = replace(&sandbox, client, binary);
        client.ok("state", json!({}));
    }
    eventually("the descriptors to be closed", || {
        descriptors(&engine) <= before
    });
    assert_eq!(shell_pid(&sandbox, &mut client, id), pid);
}

#[test]
fn output_during_a_replacement_is_neither_lost_nor_repeated() {
    let (sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    client.attach(id);
    client.run(id, "stty -echo; PS1=");
    client.input(
        id,
        "i=0; echo BEGIN; until [ -e ~/stop ]; do i=$((i+1)); echo $i; done; echo LAST=$i=\n",
    );
    client.wait_text(id, "BEGIN");
    let mut written = 0;
    for _ in 0..5 {
        client = replace(&sandbox, client, Path::new(TERMOD));
        // It goes on writing after each one.
        eventually("more output", || {
            let (_, end) = client.attach(id);
            end > std::mem::replace(&mut written, end)
        });
    }
    fs::write(sandbox.path("home/stop"), "").unwrap();
    let (start, _) = client.attach(id);
    let (text, last) = client.wait("the end", |client| {
        let text = String::from_utf8_lossy(client.data(id)).into_owned();
        let (text, end) = text.split_once("LAST=")?;
        let (last, _) = end.split_once('=')?;
        Some((text.to_owned(), last.to_owned()))
    });
    let lines = match text.split_once("BEGIN\r\n") {
        Some((_, lines)) => lines,
        // The beginning was dropped by the limit of the history.
        None => {
            assert!(start > 0);
            &text
        }
    };
    let lines: Vec<&str> = lines.lines().collect();
    let mut next: u64 = if start == 0 {
        1
    } else {
        lines[0].parse().unwrap()
    };
    for line in lines {
        assert_eq!(line, next.to_string());
        next += 1;
    }
    assert_eq!(last, (next - 1).to_string());
}

#[test]
fn queued_input_reaches_the_program_after_a_replacement() {
    let (sandbox, _engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    let go = sandbox.path("home/go");
    make_fifo(&go);
    let input: String = (0..200_000).map(|line| format!("{line:07}\n")).collect();
    client.attach(id);
    client.input(
        id,
        &format!(
            "stty raw -echo; echo REA''DY; read -r _ <~/go; head -c {} >~/got; mv ~/got ~/all\n",
            input.len()
        ),
    );
    client.wait_text(id, "READY");
    // Far more than the terminal takes.
    client.input(id, &input);
    client = replace(&sandbox, client, Path::new(TERMOD));
    fs::write(&go, "\n").unwrap();
    let all = sandbox.path("home/all");
    eventually("all the input", || all.exists());
    assert!(fs::read_to_string(all).unwrap() == input);
    client.ok("state", json!({}));
}

#[test]
fn exit_codes_are_kept_whenever_the_process_ends() {
    for pause in [Paused::in_check, Paused::in_start] {
        let (sandbox, _engine, mut client, project) = setup();
        let mut paused = pause(&sandbox);
        let [before, during, killed, after] = [(); 4].map(|()| client.create(&project, "shell"));
        client.input(before, "exit 3\n");
        assert_eq!(wait_exit(&mut client, before), 3);
        let go = sandbox.path("home/go");
        make_fifo(&go);
        let ending = shell_pid(&sandbox, &mut client, during);
        let victim = shell_pid(&sandbox, &mut client, killed);
        client.input(
            during,
            "echo star''ted >~/started; read -r _ <~/go; echo la''st; exit 4\n",
        );
        let started = sandbox.path("home/started");
        eventually("the command to start", || started.exists());

        let request = paused.begin(&mut client);
        fs::write(&go, "\n").unwrap();
        shell("kill -9 \"$1\"", &[Path::new(&victim.to_string())]);
        eventually("both to end", || !is_running(ending) && !is_running(victim));
        paused.go_on();

        assert_replaced(client, request);
        let mut client = sandbox.client();
        assert_eq!(wait_exit(&mut client, during), 4);
        client.attach(during);
        client.wait_text(during, "last");
        assert_eq!(wait_exit(&mut client, killed), 137);
        assert_eq!(wait_exit(&mut client, before), 3);
        client.input(after, "exit 5\n");
        assert_eq!(wait_exit(&mut client, after), 5);

        // They were reaped, so nothing with these numbers is left.
        for pid in [ending, victim] {
            let dir = PathBuf::from(format!("/proc/{pid}"));
            eventually("the process to be reaped", || !dir.exists());
        }
        // Those that ended are still sessions like any other.
        let mut client = replace(&sandbox, client, Path::new(TERMOD));
        let codes = [before, during, killed, after].map(|id| wait_exit(&mut client, id));
        assert_eq!(json!(codes), json!([3, 4, 137, 5]));
        client.ok("project.remove", json!({"id": project}));
    }
}

#[test]
fn the_status_of_the_agent_is_kept() {
    let (sandbox, _engine, mut client, project) = setup();
    let [asking, leaving] = [(); 2].map(|()| client.create(&project, "shell"));
    let agent = FakeAgent::start(&sandbox, &mut client, asking);
    let gone = FakeAgent::start(&sandbox, &mut client, leaving);
    let request = json!({"tool": "Bash", "input": "a", "detail": "run a"});
    for agent in [&agent, &gone] {
        agent.report(&sandbox, "UserPromptSubmit", json!({}));
        agent.report(&sandbox, "PermissionRequest", request.clone());
    }
    let before = session_state(&mut client, asking);
    assert_eq!(before["agent"]["status"], "needs");

    let mut paused = Paused::in_start(&sandbox);
    let replacement = paused.begin(&mut client);
    gone.kill();
    paused.go_on();
    assert_replaced(client, replacement);
    let mut client = sandbox.client();
    assert_eq!(session_state(&mut client, asking), before);
    // It ended when nobody was looking.
    assert_eq!(shown(&mut client, leaving).0, Value::Null);

    // It is still known what it asked, whose session it is and when it ends.
    agent.report(&sandbox, "PostToolUse", request);
    assert_eq!(shown(&mut client, asking).0, "working");
    client.events.clear();
    agent.kill();
    wait_status(&mut client, asking, Value::Null);
}

#[test]
fn a_program_is_told_that_the_clients_are_gone() {
    let (sandbox, _engine, mut client, project) = setup();
    let [seen, unseen] = [(); 2].map(|()| client.create(&project, "shell"));
    let programs = [seen, unseen].map(|id| record_input(&sandbox, &mut client, id, "\\033[?1004h"));
    client.ok("session.detach", json!({"id": unseen}));
    let mut client = replace(&sandbox, client, Path::new(TERMOD));
    for id in [seen, unseen] {
        client.input(id, "a");
    }
    for program in programs {
        program.assert_input("\x1b[Oa");
    }
}

#[test]
fn a_session_being_closed_still_ends() {
    let sandbox = Sandbox::new();
    let mut engine = sandbox.start_with(&[("TERMO_IDLE_MS", "1500")]);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let id = client.create(&project, "shell");
    client.attach(id);
    // Only the SIGKILL after the grace ends it.
    client.input(
        id,
        "exec sh -c 'trap \"\" HUP; echo REA\"\"DY; read _; read _'\n",
    );
    client.wait_text(id, "READY");
    let pid = engine_child(&engine);
    client.ok("session.close", json!({"id": id}));
    let mut client = replace(&sandbox, client, Path::new(TERMOD));
    assert_eq!(client.ok("state", json!({}))["sessions"], json!([]));
    drop(client);
    // It waits for the process, and for nothing else.
    assert!(engine.wait().success());
    assert!(!is_running(pid));
}

/// The only process that the engine has started and not reaped.
fn engine_child(engine: &Engine) -> i32 {
    let output = Command::new("ps")
        .args(["-o", "pid=", "--ppid", &engine.0.id().to_string()])
        .output()
        .unwrap();
    let pid = String::from_utf8(output.stdout).unwrap();
    pid.trim().parse().unwrap()
}

#[test]
fn a_replaced_engine_ends_when_idle() {
    let sandbox = Sandbox::new();
    let mut engine = sandbox.start_with(&[("TERMO_IDLE_MS", "1500")]);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let id = client.create(&project, "shell");
    drop(replace(&sandbox, client, Path::new(TERMOD)));
    // The session keeps it from ending.
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(2000) {
        assert!(engine.is_running());
        std::thread::sleep(Duration::from_millis(5));
    }
    let mut client = sandbox.client();
    client.input(id, "exit\n");
    wait_exit(&mut client, id);
    drop(client);
    assert!(engine.wait().success());
    assert!(!sandbox.socket().exists());
    let _engine = sandbox.start();
}

#[test]
fn a_replaced_engine_still_obeys_sigterm() {
    let (sandbox, mut engine, mut client, project) = setup();
    let id = client.create(&project, "shell");
    let pid = shell_pid(&sandbox, &mut client, id);
    let mut client = replace(&sandbox, client, Path::new(TERMOD));
    engine.signal("-TERM");
    client.assert_closed();
    assert!(engine.wait().success());
    assert!(!is_running(pid));
    assert!(!sandbox.socket().exists());
}

#[test]
fn a_replaced_engine_still_holds_the_lock() {
    let (sandbox, mut engine, client, _) = setup();
    let _client = replace(&sandbox, client, Path::new(TERMOD));
    let output = sandbox.command(&[]).output().unwrap();
    assert!(output.status.success() && output.stdout.is_empty());
    assert!(engine.is_running());
}

#[test]
fn what_arrives_during_a_replacement_waits() {
    for pause in [Paused::in_check, Paused::in_start] {
        let (sandbox, mut engine, mut client, project) = setup();
        let mut paused = pause(&sandbox);
        let id = client.create(&project, "shell");
        let pid = shell_pid(&sandbox, &mut client, id);
        let request = paused.begin(&mut client);
        let mut early = sandbox.connect();
        let hello = early.send_request("hello", json!({"protocol": 1}));
        let state = early.send_request("state", json!({}));
        paused.go_on();
        assert_replaced(client, request);
        assert_eq!(early.response(hello)["result"]["pid"], engine.0.id());
        let state = early.response(state);
        assert_eq!(state["result"]["sessions"][0]["id"], id);

        // A signal is not lost either.
        paused.begin(&mut early);
        engine.signal("-TERM");
        paused.go_on();
        early.assert_closed();
        assert!(engine.wait().success());
        assert!(!is_running(pid));
        assert!(!sandbox.socket().exists());
    }
}

#[test]
fn a_program_that_does_not_work_changes_nothing() {
    let (sandbox, mut engine, mut client, project) = setup();
    let mut other = sandbox.client();
    let id = client.create(&project, "shell");
    client.attach(id);
    let pid = shell_pid(&sandbox, &mut client, id);
    let state = client.ok("state", json!({}));

    let bad = |name: &str, script: &str| {
        let path = sandbox.path(name);
        write_script(&path, script);
        path
    };
    let checked = sandbox.path("checked");
    let second = |then: &str| {
        format!(
            "#!/bin/sh\nif [ -e '{0}' ]; then rm '{0}'; {then}; fi\n: >'{0}'\nexec '{TERMOD}' \"$@\"",
            checked.display()
        )
    };
    let not_executable = bad("plain", "#!/bin/sh");
    fs::set_permissions(&not_executable, PermissionsExt::from_mode(0o644)).unwrap();
    let programs = [
        sandbox.path("missing"),
        sandbox.path("work"),
        not_executable,
        bad("garbage", "\u{1}\u{2} not a program"),
        bad("failing", "#!/bin/sh\nexit 101"),
        bad("silent", "#!/bin/sh"),
        bad("other", "#!/bin/sh\necho something else, and long enough"),
        bad("stuck", "#!/bin/sh\nexec sleep 600"),
        // An engine from before this, which only knows its usage.
        bad("old", "#!/bin/sh\necho usage >&2\nexit 2"),
        // These work until they get the real state.
        bad("late", &second("exit 1")),
        bad(
            "vanishing",
            &second(&format!("rm \"$0\"; exec '{TERMOD}' \"$@\"")),
        ),
    ];
    for program in &programs {
        assert_eq!(
            client.err("engine.replace", json!({"binary": program})),
            "update_failed",
            "{program:?}"
        );
        assert_eq!(client.ok("state", json!({})), state);
        assert_eq!(shell_pid(&sandbox, &mut client, id), pid, "{program:?}");
        other.ok("state", json!({}));
        descriptors(&engine);
    }
    for params in [json!({}), json!({"binary": 1}), json!({"binary": "termod"})] {
        assert_eq!(client.err("engine.replace", params), "invalid_params");
    }

    // All of it still works.
    let new = client.create(&project, "shell");
    client.input(new, "exit 6\n");
    assert_eq!(wait_exit(&mut client, new), 6);
    client.output.remove(&id);
    client.run(id, "true");
    sandbox.client();
    engine.signal("-TERM");
    assert!(engine.wait().success());
    assert!(!is_running(pid));
}

const HARD: u64 = 4096;

/// Leaves the files of the engine so that they can be neither read nor replaced.
fn unusable(sandbox: &Sandbox) {
    let data = sandbox.path("data");
    for (name, mode) in [("projects.json", 0o000), ("services.json", 0o400)] {
        let file = data.join(name);
        fs::write(&file, "{broken").unwrap();
        fs::set_permissions(&file, PermissionsExt::from_mode(mode)).unwrap();
    }
    fs::set_permissions(&data, PermissionsExt::from_mode(0o500)).unwrap();
}

#[test]
fn an_engine_goes_on_without_its_files() {
    let (sandbox, engine, mut client, project) = setup();
    let service = services::add(&mut client, &project, "api", "sleep 1001");
    client.ok("settings.set", json!({"codexOwnProcess": false}));
    let id = client.create(&project, "shell");
    let pid = shell_pid(&sandbox, &mut client, id);
    let state = client.ok("state", json!({}));
    let log = sandbox.path("data/termod.log");
    fs::set_permissions(&log, PermissionsExt::from_mode(0o400)).unwrap();
    unusable(&sandbox);
    for _ in 0..2 {
        client = replace(&sandbox, client, Path::new(TERMOD));
        assert_eq!(client.ok("state", json!({})), state);
        assert_eq!(shell_pid(&sandbox, &mut client, id), pid);
    }
    descriptors(&engine);

    // What it had is saved again with the next change.
    fs::set_permissions(sandbox.path("data"), PermissionsExt::from_mode(0o700)).unwrap();
    let added = client.add_project(&sandbox.path("home"));
    services::add(&mut client, &added, "web", "true");
    let state = client.ok("state", json!({}));
    for name in ["projects", "services"] {
        let file = sandbox.path("data").join(format!("{name}.json"));
        let saved: Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
        assert_eq!(saved[name], state[name]);
        assert_eq!(saved[name].as_array().unwrap().len(), 2);
    }
    services::start(&mut client, &service);
}

#[test]
fn many_sessions_go_on_and_programs_keep_the_usual_limit() {
    let sandbox = Sandbox::new();
    let _engine = start_limited(&sandbox, 256, HARD);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let ids: Vec<u32> = (0..60).map(|_| client.create(&project, "shell")).collect();
    let limits = "ulimit -Sn; ulimit -Hn";
    let expected = format!("256\n{HARD}\n");
    assert_eq!(capture(&sandbox, &mut client, ids[0], limits), expected);
    for _ in 0..2 {
        client = replace(&sandbox, client, Path::new(TERMOD));
    }
    for id in &ids {
        assert_eq!(session_state(&mut client, *id)["status"], "running");
    }
    let new = client.create(&project, "shell");
    for id in [ids[0], ids[59], new] {
        assert_eq!(capture(&sandbox, &mut client, id, limits), expected);
    }
}

#[test]
fn too_many_sessions_for_the_limit_are_not_risked() {
    let sandbox = Sandbox::new();
    let mut engine = start_limited(&sandbox, 256, 256);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let mut ids: Vec<u32> = (0..30).map(|_| client.create(&project, "shell")).collect();
    let request = client.send_request("engine.replace", json!({"binary": TERMOD}));
    let error = client.response(request)["error"].take();
    assert_eq!(error["code"], "update_failed");
    let message = error["message"].as_str().unwrap();
    assert!(message.contains("terminais demais"), "{message}");
    let pid = shell_pid(&sandbox, &mut client, ids[29]);

    for id in ids.drain(..8) {
        client.ok("session.close", json!({"id": id}));
    }
    // Those that were closed count until they end.
    eventually("the replacement", || {
        let request = ask_replace(&mut client, Path::new(TERMOD));
        loop {
            match client.receive(DEADLINE) {
                Ok(received) => assert!(received),
                Err(_) => return true,
            }
            if client.responses.remove(&request).is_some() {
                return false;
            }
        }
    });
    let mut client = sandbox.client();
    for id in &ids {
        assert_eq!(session_state(&mut client, *id)["status"], "running");
    }
    assert_eq!(shell_pid(&sandbox, &mut client, ids[21]), pid);
    assert!(engine.is_running());
}

#[test]
fn an_engine_that_returns_keeps_the_sessions_that_it_can() {
    let (sandbox, mut engine, mut client, project) = setup();
    let ids: Vec<u32> = (0..12).map(|_| client.create(&project, "shell")).collect();
    let pids: Vec<i32> = ids
        .iter()
        .map(|id| shell_pid(&sandbox, &mut client, *id))
        .collect();
    let mut paused = Paused::in_start(&sandbox);
    let request = paused.begin(&mut client);
    // Not enough for all of them, and no way to have more.
    limit_files(engine.0.id(), 45, 45);
    paused.go_on();
    assert_replaced(client, request);
    let mut client = sandbox.client();
    let state = client.ok("state", json!({}));
    let kept: Vec<_> = state["sessions"].as_array().unwrap().iter().collect();
    assert!((1..12).contains(&kept.len()), "{}", kept.len());
    for (id, pid) in ids.iter().zip(pids) {
        if kept.iter().any(|session| session["id"] == *id) {
            assert_eq!(shell_pid(&sandbox, &mut client, *id), pid);
        } else {
            eventually("the end of a lost one", || !is_running(pid));
        }
    }
    assert!(engine.is_running());
}

#[test]
fn a_program_that_cannot_go_on_gives_the_place_back() {
    let sandbox = Sandbox::new();
    let engine = start_limited(&sandbox, 1024, HARD);
    let mut client = sandbox.client();
    let project = client.add_project(&sandbox.path("work"));
    let id = client.create(&project, "shell");
    let pid = shell_pid(&sandbox, &mut client, id);
    let state = client.ok("state", json!({}));
    let build = build_of(Path::new(TERMOD));
    let other = sandbox.path("other/termod");
    other_build(&other);

    // Too few for it. The one that comes back takes more.
    let mut paused = Paused::in_start(&sandbox);
    let request = paused.begin_with(&mut client, &other);
    limit_files(engine.0.id(), 10, HARD);
    // Neither of them needs what it cannot have either.
    unusable(&sandbox);
    paused.go_on();
    let Paused::InStart { written, .. } = &mut paused else {
        unreachable!()
    };
    let mut log = String::new();
    eventually("the return", || {
        let mut chunk = [0; 4096];
        if let Ok(len) = written.as_mut().unwrap().read(&mut chunk) {
            log.push_str(&String::from_utf8_lossy(&chunk[..len]));
        }
        log.contains("back after")
    });
    assert!(log.contains("cannot go on"), "{log}");
    assert_replaced(client, request);
    let (mut client, hello) = hello(&sandbox);
    fs::set_permissions(sandbox.path("data"), PermissionsExt::from_mode(0o700)).unwrap();
    drop(paused);
    fs::remove_file(sandbox.path("data/termod.log")).unwrap();

    assert_eq!(hello["build"], build);
    assert_eq!(hello["pid"], engine.0.id());
    assert_eq!(client.ok("state", json!({})), state);
    assert_eq!(shell_pid(&sandbox, &mut client, id), pid);
    let name = fs::read_to_string(format!("/proc/{}/comm", engine.0.id())).unwrap();
    assert_eq!(name, "termod\n");
    descriptors(&engine);
    // The hooks run what they ran before.
    let new = client.create(&project, "shell");
    let hook = capture(&sandbox, &mut client, new, "echo $TERMO_HOOK");
    assert_eq!(Path::new(hook.trim()), Path::new(TERMOD));

    // And the next one may work.
    let request = ask_replace(&mut client, &other);
    assert_replaced(client, request);
    let (mut client, hello) = self::hello(&sandbox);
    assert_eq!(hello["build"], build_of(&other));
    assert_eq!(shell_pid(&sandbox, &mut client, id), pid);
}

// Services and limits

#[test]
fn a_service_and_the_limits_go_on() {
    let (sandbox, _engine, mut client, project) = setup();
    let shell = client.create(&project, "shell");
    let key = limits::key(&sandbox, &mut client, shell);
    let windows = json!([limits::window("five_hour", 12.5, Some(4))]);
    limits::report(&mut client, shell, &key, windows);
    let command = "echo $$ >leader; sleep 1001 & sleep 1002";
    let (service, id) = services::run(&mut client, &project, command);
    let leader = services::wait_pid(&sandbox, "leader");
    let (_, failed) = services::run(&mut client, &project, "exit 3");
    services::wait_end(&mut client, failed);
    let state = client.ok("state", json!({}));
    assert_eq!(state["limits"][0]["windows"][0]["percentUsed"], 12.5);

    let mut client = replace(&sandbox, client, Path::new(TERMOD));
    assert_eq!(client.ok("state", json!({})), state);
    assert_eq!(
        client.ok("service.start", services::sized(&service))["id"],
        id
    );
    client.ok("monitor.watch", json!({"on": true}));
    let sample = client.event("monitor.sample");
    assert_eq!(sample["sessions"][0]["id"], id);
    // It is still a service, of which nothing is left.
    client.ok("service.stop", json!({"id": service}));
    let ended = services::wait_end(&mut client, id);
    assert_eq!(ended["stopped"], true);
    assert!(!is_running(leader));
}

#[test]
fn a_stop_goes_on_in_the_next_engine() {
    for pause in [Paused::in_check, Paused::in_start] {
        let (sandbox, _engine, mut client, project) = setup();
        let mut paused = pause(&sandbox);
        let (service, id) = services::run(&mut client, &project, services::COUNTING);
        let leader = services::wait_pid(&sandbox, "leader");
        let start = Instant::now();
        client.ok("service.stop", json!({"id": service}));
        services::wait_line(&sandbox, "asked");
        let request = paused.begin(&mut client);
        paused.go_on();
        assert_replaced(client, request);
        let mut client = sandbox.client();
        let session = session_state(&mut client, id);
        assert_eq!(session["status"], "running");
        assert_eq!(session["stopping"], true);
        let ended = services::wait_end(&mut client, id);
        // The time that had passed counts, and it was not asked again.
        let took = start.elapsed();
        assert!(took > Duration::from_millis(9500), "{took:?}");
        assert!(took < Duration::from_millis(14_000), "{took:?}");
        assert_eq!(services::wait_line(&sandbox, "asked"), "asked");
        assert_eq!(
            (&ended["exitCode"], &ended["stopped"]),
            (&json!(137), &json!(true))
        );
        assert!(!is_running(leader));
    }
}

#[test]
fn what_left_the_terminal_is_still_known_by_the_next_engine() {
    let (sandbox, _engine, mut client, project) = setup();
    let (service, id) = services::run(&mut client, &project, services::ORPHANING);
    let child = services::orphan(&sandbox, &mut client, id);
    let start = Instant::now();
    client.ok("service.stop", json!({"id": service}));
    let mut client = replace(&sandbox, client, Path::new(TERMOD));
    assert!(is_running(child));
    services::wait_end(&mut client, id);
    let took = start.elapsed();
    assert!(took > Duration::from_millis(9500), "{took:?}");
    assert!(!is_running(child));
}

#[test]
fn a_restart_is_finished_by_the_next_engine() {
    let (sandbox, _engine, mut client, project) = setup();
    let command = "exec sh -c 'trap \"\" TERM; echo $$ >>leaders; \
         while [ ! -e go ]; do sleep 0.1; done'";
    let (service, id) = services::run(&mut client, &project, command);
    services::wait_line(&sandbox, "leaders");
    client.send_request("service.restart", services::sized(&service));
    client.ok("state", json!({}));

    // One that fails changes nothing.
    let missing = json!({"binary": sandbox.path("missing")});
    assert_eq!(client.err("engine.replace", missing), "update_failed");
    let mut client = replace(&sandbox, client, Path::new(TERMOD));
    assert_eq!(session_state(&mut client, id)["stopping"], true);
    fs::write(sandbox.path("work/go"), "").unwrap();
    let next = client.event("session.created");
    assert_eq!(next["serviceId"], *service);
    assert_ne!(next["id"], id);
    let state = client.ok("state", json!({}));
    assert_eq!(state["sessions"].as_array().unwrap().len(), 1);
}

#[test]
fn a_service_that_ends_during_a_replacement_leaves_nothing() {
    let (sandbox, _engine, mut client, project) = setup();
    let command = "sh -c 'trap \"\" HUP; echo $$ >child; exec sleep 1001' & \
         while [ ! -e go ]; do sleep 0.1; done; echo $$ >leader; exit 7";
    let (_, id) = services::run(&mut client, &project, command);
    let child = services::wait_pid(&sandbox, "child");
    let mut paused = Paused::in_start(&sandbox);
    let request = paused.begin(&mut client);
    fs::write(sandbox.path("work/go"), "").unwrap();
    let leader = services::wait_pid(&sandbox, "leader");
    eventually("the end", || !is_running(leader));
    assert!(is_running(child));
    paused.go_on();
    assert_replaced(client, request);
    let mut client = sandbox.client();
    assert_eq!(wait_exit(&mut client, id), 7);
    assert!(!is_running(child));
    assert_eq!(session_state(&mut client, id)["stopped"], false);
}
