//! What the computer and the services use.

use super::services::{add, run, start, wait_end, wait_line};
use super::*;

const PORT_FILE: &str = "TEST_PORT_FILE";

/// Not a test: a server for the ones below, which run this very program.
#[test]
#[ignore = "run by other tests"]
fn listen() {
    let Some(file) = std::env::var_os(PORT_FILE) else {
        return;
    };
    let bind = |address| std::net::TcpListener::bind((address, 0)).unwrap();
    let port = |listener: &std::net::TcpListener| listener.local_addr().unwrap().port();
    let listeners = [bind("127.0.0.1"), bind("0.0.0.0")];
    // Another descriptor of the same one, and a connection, which is no port.
    let _again = listeners[0].try_clone().unwrap();
    let _client = std::net::TcpStream::connect(listeners[0].local_addr().unwrap()).unwrap();
    let ports = format!("{} {}\n", port(&listeners[0]), port(&listeners[1]));
    fs::write(file, ports).unwrap();
    loop {
        std::thread::park();
    }
}

fn server_command() -> String {
    format!(
        "{PORT_FILE}=ports '{}' --exact monitor::listen --ignored & wait",
        std::env::current_exe().unwrap().display()
    )
}

/// One that leaves the terminal, as what Node calls `detached` does. The shell
/// around it keeps `setsid` from starting it with no parent.
fn detached_server_command() -> String {
    format!(
        "{PORT_FILE}=detached sh -c 'setsid \"{}\" --exact monitor::listen --ignored & wait'",
        std::env::current_exe().unwrap().display()
    )
}

/// What a sample says about a session.
fn usage(sample: &Value, session: u32) -> Option<&Value> {
    let mut sessions = sample["sessions"].as_array().unwrap().iter();
    sessions.find(|usage| usage["id"] == session)
}

#[test]
fn services_and_the_machine_are_measured() {
    let (sandbox, _engine, mut client, project) = setup();
    let shell = client.create(&project, "shell");
    let (_, server) = run(&mut client, &project, &server_command());
    let (_, detached) = run(&mut client, &project, &detached_server_command());
    let (_, busy) = run(&mut client, &project, "while :; do :; done");
    let [ports, detached_ports] = ["ports", "detached"].map(|name| {
        let ports = wait_line(&sandbox, name);
        let mut ports: Vec<u16> = ports.split(' ').map(|port| port.parse().unwrap()).collect();
        ports.sort_unstable();
        ports
    });

    assert_eq!(client.ok("monitor.watch", json!({"on": true})), json!({}));
    let first = client.event("monitor.sample");
    let machine = &first["machine"];
    let used = machine["memoryUsed"].as_u64().unwrap();
    assert!(used > 0 && used < machine["memoryTotal"].as_u64().unwrap());
    // The one that is busy counts from the first one.
    let cpu = machine["cpu"].as_f64().unwrap();
    assert!(cpu > 0.0 && cpu <= 100.0, "{cpu}");
    assert!(usage(&first, shell).is_none(), "only services");
    let usage_of = |id| usage(&first, id).unwrap();
    let cpu = usage_of(busy)["cpu"].as_f64().unwrap();
    // One core at the most, give or take what the clock misses.
    assert!(cpu > 5.0 && cpu < 130.0, "{cpu}");
    assert_eq!(usage_of(busy)["ports"], json!([]));
    assert_eq!(usage_of(server)["ports"], json!(ports));
    assert_eq!(usage_of(detached)["ports"], json!(detached_ports));
    assert!(usage_of(server)["memory"].as_u64().unwrap() > 1024 * 1024);

    // One that starts later comes with its numbers too, and one that ends goes.
    let late = add(&mut client, &project, "late", "while :; do :; done");
    let late_session = start(&mut client, &late);
    let cpu = client.wait("the late one", |client| {
        let (_, sample) = client.events.iter().find(|(event, sample)| {
            event == "monitor.sample" && usage(sample, late_session).is_some()
        })?;
        usage(sample, late_session).unwrap()["cpu"].as_f64()
    });
    assert!(cpu > 1.0, "{cpu}");
    client.ok("service.stop", json!({"id": late}));
    wait_end(&mut client, late_session);
    client.events.clear();
    let next = client.event("monitor.sample");
    assert!(usage(&next, late_session).is_none());
    assert!(usage(&next, server).is_some());
}

/// Bytes that the engine has read from files.
#[cfg(target_os = "linux")]
fn bytes_read(engine: &Engine) -> u64 {
    let io = fs::read_to_string(format!("/proc/{}/io", engine.0.id())).unwrap();
    let read = io.lines().find_map(|line| line.strip_prefix("rchar: "));
    read.unwrap().parse().unwrap()
}

/// Longer than the time between two samples.
#[cfg(target_os = "linux")]
const PAUSE: Duration = Duration::from_millis(2600);

#[cfg(target_os = "linux")]
#[test]
fn nothing_is_measured_without_somebody_to_see_it() {
    // What services start is looked at anyway, so there are none here.
    let (sandbox, engine, mut client, _) = setup();
    let mut other = sandbox.client();
    let mut assert_quiet = |engine: &Engine| {
        // One that was already going on may still end.
        eventually("the measuring to stop", || {
            let before = bytes_read(engine);
            while other.receive(PAUSE).unwrap() {}
            bytes_read(engine) == before
        });
        assert!(
            other
                .events
                .iter()
                .all(|(name, _)| name != "monitor.sample")
        );
    };
    assert_quiet(&engine);

    client.ok("monitor.watch", json!({"on": true}));
    client.event("monitor.sample");
    let before = bytes_read(&engine);
    client.event("monitor.sample");
    assert!(bytes_read(&engine) > before);
    client.ok("monitor.watch", json!({"on": false}));
    client.events.clear();
    assert_quiet(&engine);
    client.ok("state", json!({}));
    assert!(
        client
            .events
            .iter()
            .all(|(name, _)| name != "monitor.sample")
    );

    // Who leaves does not say so.
    client.ok("monitor.watch", json!({"on": true}));
    client.event("monitor.sample");
    drop(client);
    assert_quiet(&engine);
    // And it can start again.
    let mut client = sandbox.client();
    client.ok("monitor.watch", json!({"on": true}));
    client.event("monitor.sample");
}

#[test]
fn every_window_that_asks_gets_samples_at_their_pace() {
    let (sandbox, _engine, mut first, _) = setup();
    let mut second = sandbox.client();
    first.ok("monitor.watch", json!({"on": true}));
    first.ok("monitor.watch", json!({"on": true}));
    first.event("monitor.sample");
    second.ok("monitor.watch", json!({"on": true}));
    second.event("monitor.sample");
    first.event("monitor.sample");
    first.ok("monitor.watch", json!({"on": false}));
    first.events.clear();
    let start = Instant::now();
    second.event("monitor.sample");
    second.event("monitor.sample");
    let took = start.elapsed();
    assert!(took > Duration::from_millis(1900), "{took:?}");
    first.ok("state", json!({}));
    assert!(first.events.is_empty());
    for params in [json!({}), json!({"on": 1})] {
        assert_eq!(first.err("monitor.watch", params), "invalid_params");
    }
}
