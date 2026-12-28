//! The limits of Claude Code, from the command of its plugin to the clients.

use super::agents::capture;
use super::*;

/// Far enough to be ahead of now for long.
const RENEWAL: &str = "2099-12-28T15:00:00-03:00";

fn list(kind: &str, percent: f64, resets_at: Option<&str>) -> Value {
    let mut window = json!({"kind": kind, "percentUsed": percent});
    if let Some(time) = resets_at {
        window["resetsAt"] = json!(time);
    }
    json!([window])
}

/// A time this many hours from now, both ways of writing it.
fn from_now(hours: i64) -> (u64, String) {
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs() as i64;
    let time = now + hours * 3600;
    let output = Command::new("date")
        .args(["-u", "-d", &format!("@{time}"), "+%Y-%m-%dT%H:%M:%SZ"])
        .output()
        .unwrap();
    let mut text = String::from_utf8(output.stdout).unwrap();
    if text.is_empty() {
        // The one of macOS.
        let date = Command::new("date")
            .args(["-u", "-r", &time.to_string(), "+%Y-%m-%dT%H:%M:%SZ"])
            .output();
        text = String::from_utf8(date.unwrap().stdout).unwrap();
    }
    (time as u64 * 1000, text.trim().to_owned())
}

fn limits(client: &mut Client) -> Value {
    client.ok("state", json!({}))["limits"].take()
}

/// Runs the command in a session, as the plugin does.
fn tell(sandbox: &Sandbox, client: &mut Client, session: u32, list: &Value) {
    fs::write(sandbox.path("home/list"), list.to_string()).unwrap();
    let command = "\"$TERMO_HOOK\" limits claude <~/list; echo \"told $?\"";
    assert_eq!(capture(sandbox, client, session, command), "told 0\n");
}

/// On a busy computer a report may be lost, by design.
fn tell_until(sandbox: &Sandbox, client: &mut Client, session: u32, list: &Value) -> Value {
    client.events.clear();
    let start = Instant::now();
    loop {
        tell(sandbox, client, session, list);
        client.ok("state", json!({}));
        let events = std::mem::take(&mut client.events);
        let mut events = events.into_iter().rev();
        if let Some((_, data)) = events.find(|(name, _)| name == "limits.updated") {
            return data;
        }
        assert!(start.elapsed() < DEADLINE, "{list} never arrived");
    }
}

pub fn key(sandbox: &Sandbox, client: &mut Client, session: u32) -> String {
    let key = capture(sandbox, client, session, "echo $TERMO_SESSION_KEY");
    key.trim().to_owned()
}

pub fn report(client: &mut Client, session: u32, key: &str, windows: Value) {
    let params = json!({"session": session, "key": key, "windows": windows});
    client.ok("limits.report", params);
}

pub fn window(kind: &str, percent: f64, resets_at: Option<u64>) -> Value {
    json!({"minutes": 300, "kind": kind, "percentUsed": percent, "resetsAt": resets_at})
}

#[test]
fn the_sessions_of_claude_code_share_their_limits() {
    let (sandbox, _engine, mut client, project) = setup();
    assert_eq!(limits(&mut client), json!([]));
    let [first, second] = [(); 2].map(|()| client.create(&project, "shell"));
    let (soon_ms, soon) = from_now(1);
    let (later_ms, later) = from_now(6);
    let told = tell_until(
        &sandbox,
        &mut client,
        first,
        &json!([
            {"kind": "seven_day", "percentUsed": 71},
            {"kind": "five_hour", "percentUsed": 23.5, "resetsAt": soon},
            {"kind": "other", "percentUsed": 0, "resetsAt": null},
        ]),
    );
    let read_at = told["limits"][0]["readAt"].as_u64().unwrap();
    assert!(read_at > 1_600_000_000_000);
    assert_eq!(
        told,
        json!({"limits": [{"agent": "claude", "readAt": read_at, "windows": [
            {"minutes": 300, "kind": "five_hour", "percentUsed": 23.5, "resetsAt": soon_ms},
            {"minutes": 10080, "kind": "seven_day", "percentUsed": 71.0, "resetsAt": null},
            {"minutes": null, "kind": "other", "percentUsed": 0.0, "resetsAt": null},
        ]}]})
    );
    assert_eq!(limits(&mut client), told["limits"]);

    // The one that knows less changes nothing, and the renewal does.
    for (session, percent, resets_at, expected) in [
        (second, 10.0, &soon, (23.5, soon_ms)),
        (second, 40.0, &soon, (40.0, soon_ms)),
        (first, 30.0, &soon, (40.0, soon_ms)),
        (first, 2.0, &later, (2.0, later_ms)),
    ] {
        let list = list("five_hour", percent, Some(resets_at));
        let told = tell_until(&sandbox, &mut client, session, &list);
        let window = &told["limits"][0]["windows"][0];
        assert_eq!(
            (window["percentUsed"].as_f64(), window["resetsAt"].as_u64()),
            (Some(expected.0), Some(expected.1))
        );
    }
    let before = limits(&mut client);
    let key = key(&sandbox, &mut client, second);
    client.events.clear();
    report(
        &mut client,
        second,
        &key,
        json!([window("five_hour", 90.0, Some(soon_ms))]),
    );
    assert_eq!(limits(&mut client), before, "from before the renewal");
    assert!(client.events.is_empty());
}

#[test]
fn reports_that_are_not_right_change_nothing() {
    let (sandbox, _engine, mut client, project) = setup();
    let session = client.create(&project, "shell");
    let key = key(&sandbox, &mut client, session);
    let (soon, _) = from_now(1);
    let good = window("five_hour", 5.0, Some(soon));
    report(&mut client, session, &key, json!([good]));
    let before = limits(&mut client);
    client.events.clear();

    // Without `hello`, like the command.
    let mut other = sandbox.connect();
    let news = json!([window("five_hour", 50.0, Some(soon))]);
    for (session, key) in [(session, "wrong"), (session, ""), (99, &*key)] {
        let params = json!({"session": session, "key": key, "windows": news});
        assert_eq!(other.err("limits.report", params), "not_found");
    }
    let many: Vec<Value> = (0..17)
        .map(|at| window(&at.to_string(), 1.0, None))
        .collect();
    for windows in [
        json!(null),
        json!([]),
        json!([{}]),
        json!([good, {"kind": 1}]),
        json!([good, window("a", -1.0, None)]),
        json!([good, window("a", 1e300, None)]),
        json!([good, window(&"a".repeat(65), 1.0, None)]),
        json!([good, window("a", 1.0, Some(u64::MAX))]),
        json!([good, good]),
        json!(many),
    ] {
        let params = json!({"session": session, "key": key, "windows": windows});
        assert_eq!(other.err("limits.report", params), "invalid_params");
    }
    assert_eq!(limits(&mut client), before);
    assert!(client.events.is_empty());
}

#[test]
fn the_command_never_fails_nor_prints() {
    let sandbox = Sandbox::new();
    let silent = sandbox.path("silent.sock");
    let _silent = UnixListener::bind(&silent).unwrap();
    let run = |args: &[&str], envs: &[(&str, &str)], input: &[u8]| {
        let start = Instant::now();
        let mut child = Command::new(env!("CARGO_BIN_EXE_termod"))
            .arg("limits")
            .args(args)
            .env_clear()
            .envs(envs.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let _ = child.stdin.take().unwrap().write_all(input);
        let output = child.wait_with_output().unwrap();
        assert_eq!(output.status.code(), Some(0), "{args:?} {envs:?}");
        assert!(output.stdout.is_empty() && output.stderr.is_empty());
        let took = start.elapsed();
        // Far from what would mean waiting for an answer.
        assert!(took < Duration::from_secs(5), "{took:?}");
    };
    let good = list("five_hour", 1.0, Some(RENEWAL)).to_string();
    let envs = [
        ("TERMO_SOCKET", silent.to_str().unwrap()),
        ("TERMO_SESSION", "1"),
        ("TERMO_SESSION_KEY", "k"),
    ];
    for args in [&["claude"][..], &["codex"], &[], &["vim"]] {
        run(args, &envs, good.as_bytes());
    }
    let nobody = [("TERMO_SOCKET", "/nonexistent"), envs[1], envs[2]];
    for envs in [&nobody[..], &envs[..2], &[]] {
        run(&["claude"], envs, good.as_bytes());
    }
    let huge = vec![b' '; 1024 * 1024];
    for input in [&b""[..], b"{", b"{}", b"[]", b"[1]", b"\xff", &huge] {
        run(&["claude"], &envs, input);
    }
}
