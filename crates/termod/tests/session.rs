//! Sessions running real processes in a real PTY.
#![cfg(unix)]

use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use termod::protocol::SessionStatus;
use termod::session::{
    CommandSpec, INPUT_CAP, PtySession, SessionError, SessionTick, SpawnSpec, WriteError,
};
use tokio::time::timeout;

const DEADLINE: Duration = Duration::from_secs(20);

fn spec(script: &str) -> SpawnSpec {
    SpawnSpec {
        command: CommandSpec {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            env: [
                ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
                ("TERM", "xterm-256color"),
                ("LC_ALL", "C"),
            ]
            .map(|(k, v)| (k.into(), v.into()))
            .into(),
        },
        cwd: "/".into(),
        cols: 80,
        rows: 24,
    }
}

fn spawn(script: &str) -> Arc<PtySession> {
    PtySession::spawn(spec(script)).expect("failed to spawn session")
}

fn output(session: &PtySession) -> Vec<u8> {
    session.read_from(0, usize::MAX).1.to_vec()
}

fn text(session: &PtySession) -> String {
    String::from_utf8_lossy(&output(session)).into_owned()
}

/// Waits until `check` returns a value, looking again on every tick.
async fn wait_for<T>(session: &PtySession, mut check: impl FnMut(SessionTick) -> Option<T>) -> T {
    let mut ticks = session.subscribe();
    let result = timeout(DEADLINE, async {
        loop {
            let tick = *ticks.borrow_and_update();
            if let Some(value) = check(tick) {
                return value;
            }
            ticks.changed().await.expect("session ended early");
        }
    })
    .await;
    result.unwrap_or_else(|_| {
        let out = text(session);
        let tail: String = out.chars().rev().take(500).collect();
        panic!(
            "timed out; {:?}; output ends with {:?}",
            session.subscribe().borrow(),
            tail.chars().rev().collect::<String>()
        )
    })
}

async fn wait_text(session: &PtySession, needle: &str) {
    wait_for(session, |_| text(session).contains(needle).then_some(())).await
}

async fn wait_exit(session: &PtySession) -> Option<i32> {
    wait_for(session, |tick| {
        (tick.status == SessionStatus::Exited).then_some(tick.exit_code)
    })
    .await
}

/// Reads the number printed as `<name>=<number>;`.
async fn wait_number(session: &PtySession, name: &str) -> i32 {
    let prefix = format!("{name}=");
    wait_for(session, |_| {
        let out = text(session);
        let (_, rest) = out.split_once(&prefix)?;
        rest.split_once(';')?.0.parse().ok()
    })
    .await
}

fn eventually(what: &str, mut check: impl FnMut() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(start.elapsed() < DEADLINE, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn is_running(pid: i32) -> bool {
    let ps = Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .expect("failed to run ps");
    let stat = String::from_utf8_lossy(&ps.stdout).trim().to_owned();
    !stat.is_empty() && !stat.starts_with('Z')
}

/// Threads are named `pty-<role>-<pid>`.
#[cfg(target_os = "linux")]
fn session_threads(pid: i32) -> usize {
    let suffix = format!("-{pid}");
    std::fs::read_dir("/proc/self/task")
        .unwrap()
        .filter_map(|task| std::fs::read_to_string(task.ok()?.path().join("comm")).ok())
        .filter(|name| name.starts_with("pty-") && name.trim_end().ends_with(&suffix))
        .count()
}

#[tokio::test]
async fn echoes_utf8_intact() {
    let session = spawn("stty raw -echo; printf 'READY;'; exec cat");
    wait_text(&session, "READY;").await;

    let message = "olá 🚀".as_bytes();
    session.write(Bytes::from_static(message)).unwrap();
    for byte in message {
        session.write(Bytes::copy_from_slice(&[*byte])).unwrap();
    }

    let expected = [b"READY;", message, message].concat();
    wait_for(&session, |tick| {
        (tick.end >= expected.len() as u64).then_some(())
    })
    .await;
    assert_eq!(output(&session), expected);
}

#[tokio::test]
async fn resize_reaches_the_terminal() {
    let session = spawn("stty -echo; printf 'READY;'; read -r _; stty size");
    wait_text(&session, "READY;").await;
    session.resize(100, 30).unwrap();
    session.write(Bytes::from_static(b"\n")).unwrap();
    wait_text(&session, "30 100").await;
}

#[tokio::test]
async fn reports_the_exit_code() {
    let session = spawn("exit 3");
    assert_eq!(wait_exit(&session).await, Some(3));
    assert_eq!(
        session.write(Bytes::from_static(b"x")),
        Err(WriteError::Exited)
    );
    session.kill();
    session.set_paused(true);
    assert_eq!(session.subscribe().borrow().exit_code, Some(3));
}

#[tokio::test]
async fn reports_a_signal_like_a_shell_does() {
    let session = spawn("kill -TERM $$");
    assert_eq!(wait_exit(&session).await, Some(128 + 15));
}

#[tokio::test]
async fn all_output_is_stored_before_the_exit_is_visible() {
    const LEN: usize = 200_000;
    for _ in 0..20 {
        let session = spawn(&format!("head -c {LEN} /dev/zero | tr '\\0' x; exit 5"));
        assert_eq!(wait_exit(&session).await, Some(5));
        assert_eq!(output(&session).len(), LEN);
    }
}

#[tokio::test]
async fn exit_while_paused_still_delivers_the_output() {
    let session = spawn("stty -echo; printf 'READY;'; read -r _; printf last; exit 4");
    wait_text(&session, "READY;").await;
    session.set_paused(true);
    session.write(Bytes::from_static(b"\n")).unwrap();
    assert_eq!(wait_exit(&session).await, Some(4));
    assert!(text(&session).ends_with("last"), "{:?}", text(&session));
}

#[tokio::test]
async fn exit_does_not_wait_for_background_processes() {
    // The survivor ignores SIGHUP and keeps the terminal open. The leader only
    // exits once the survivor is ready, or its end could take it along.
    let session = spawn(
        "(trap '' HUP; printf 'READY;'; exec sleep 600) & printf 'BG=%s;' $!; read -r _; exit 0",
    );
    let survivor = wait_number(&session, "BG").await;
    wait_text(&session, "READY;").await;
    session.write(Bytes::from_static(b"\n")).unwrap();
    assert_eq!(wait_exit(&session).await, Some(0));

    let survived = is_running(survivor);
    Command::new("kill")
        .args(["-9", &survivor.to_string()])
        .status()
        .unwrap();
    assert!(survived, "the background process ended with the shell");
}

#[tokio::test]
async fn large_paste_arrives_complete() {
    const LEN: usize = 256 * 1024;
    let session = spawn(&format!(
        "stty raw -echo; printf 'READY;'; exec head -c {LEN}"
    ));
    wait_text(&session, "READY;").await;

    // Every byte value, including newlines and control characters.
    let paste: Vec<u8> = (0..LEN).map(|i| (i % 251 + i / 251 % 6) as u8).collect();
    session.write(Bytes::from(paste.clone())).unwrap();

    assert_eq!(wait_exit(&session).await, Some(0));
    let received = output(&session).split_off("READY;".len());
    assert_eq!(received.len(), paste.len());
    assert!(received == paste, "the paste arrived altered");
}

#[tokio::test]
async fn write_never_blocks_and_the_queue_is_bounded() {
    let session = spawn("stty raw -echo; printf 'READY;'; exec sleep 600");
    wait_text(&session, "READY;").await;
    session.write(Bytes::from(vec![b'x'; INPUT_CAP])).unwrap();
    assert_eq!(
        session.write(Bytes::from(vec![b'x'; INPUT_CAP])),
        Err(WriteError::QueueFull)
    );
}

#[tokio::test]
async fn kill_ends_the_children_too() {
    let session = spawn("sleep 600 & printf 'CHILD=%s;' $!; wait");
    let child = wait_number(&session, "CHILD").await;
    assert!(is_running(child));
    session.kill();
    assert_eq!(wait_exit(&session).await, Some(128 + 1));
    eventually("the child to end", || !is_running(child));
}

#[tokio::test]
async fn kill_ends_the_job_of_an_interactive_shell() {
    // Job control puts the command in a process group of its own.
    let mut spec = spec("");
    spec.command.program = "/bin/bash".into();
    spec.command.args = ["--noprofile", "--norc", "-i"].map(Into::into).into();
    let session = PtySession::spawn(spec).unwrap();
    session
        .write(Bytes::from_static(
            b"sh -c 'printf \"JO\"\"B=%s;\" $$; exec sleep 600'\n",
        ))
        .unwrap();
    let job = wait_number(&session, "JOB").await;
    assert!(is_running(job));
    session.kill();
    wait_exit(&session).await;
    eventually("the job to end", || !is_running(job));
}

fn state_of(pid: i32) -> String {
    let ps = Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .expect("failed to run ps");
    String::from_utf8_lossy(&ps.stdout).trim().to_owned()
}

#[tokio::test]
async fn a_leader_that_stops_goes_on() {
    // Like Claude Code on Ctrl+Z: its whole group, children included.
    let session = spawn(
        "stty -echo; sleep 600 & printf 'CHILD=%s;' $!; \
         read -r _; kill -STOP 0; printf 'BACK;'; read -r _; exit 7",
    );
    let child = wait_number(&session, "CHILD").await;
    session.write(Bytes::from_static(b"\n")).unwrap();
    wait_text(&session, "BACK;").await;
    eventually("the child to go on", || !state_of(child).starts_with('T'));
    session.write(Bytes::from_static(b"\n")).unwrap();
    assert_eq!(wait_exit(&session).await, Some(7));
}

#[tokio::test]
async fn a_leader_that_keeps_stopping_is_not_resumed_in_a_hurry() {
    let start = Instant::now();
    let session = spawn("for i in 1 2 3 4 5 6; do kill -STOP $$; done; exit 7");
    assert_eq!(wait_exit(&session).await, Some(7));
    assert!(start.elapsed() >= Duration::from_millis(500));

    // One that never gives up can still be ended.
    let session = spawn("printf 'READY;'; while :; do kill -STOP $$; done");
    wait_text(&session, "READY;").await;
    session.kill();
    assert_eq!(wait_exit(&session).await, Some(128 + 1));
}

#[tokio::test]
async fn a_shell_keeps_its_stopped_jobs() {
    let mut spec = spec("");
    spec.command.program = "/bin/bash".into();
    spec.command.args = ["--noprofile", "--norc", "-i"].map(Into::into).into();
    let session = PtySession::spawn(spec).unwrap();
    let write = |text: &'static str| session.write(Bytes::from_static(text.as_bytes())).unwrap();
    write("sh -c 'printf \"JO\"\"B=%s;\" $$; read -r line; echo \"go\"\"t $line\"'\n");
    let job = wait_number(&session, "JOB").await;
    write("\x1a");
    wait_text(&session, "Stopped").await;
    // The shell itself goes on, and the job waits for it.
    write("echo us''able\n");
    wait_text(&session, "usable").await;
    assert!(state_of(job).starts_with('T'), "{}", state_of(job));
    write("fg\n");
    eventually("the job to go on", || !state_of(job).starts_with('T'));
    write("this\n");
    wait_text(&session, "got this").await;
}

#[tokio::test]
async fn kill_forces_processes_that_ignore_sighup() {
    // The leader dies from SIGHUP at once, the child needs SIGKILL.
    let session =
        spawn("(trap '' HUP; printf 'READY;'; exec sleep 600) & printf 'CHILD=%s;' $!; wait");
    let child = wait_number(&session, "CHILD").await;
    wait_text(&session, "READY;").await;
    session.kill();
    wait_exit(&session).await;
    eventually("the child to be killed", || !is_running(child));

    let session = spawn("trap '' HUP; printf 'READY;'; while :; do sleep 600; done");
    wait_text(&session, "READY;").await;
    session.kill();
    assert_eq!(wait_exit(&session).await, Some(128 + 9));
}

#[tokio::test]
async fn dropping_the_session_ends_the_process() {
    let session = spawn("printf 'PID=%s;' $$; exec sleep 600");
    let pid = wait_number(&session, "PID").await;
    drop(session);
    eventually("the process to end", || !is_running(pid));
}

#[tokio::test]
async fn pause_stops_reading_and_resume_continues() {
    let session = spawn("exec yes");
    let mut ticks = session.subscribe();
    wait_for(&session, |tick| (tick.end > 0).then_some(())).await;
    session.set_paused(true);

    // `yes` never stops by itself, so a quiet window means nobody is reading.
    timeout(DEADLINE, async {
        loop {
            ticks.borrow_and_update();
            if timeout(Duration::from_millis(300), ticks.changed())
                .await
                .is_err()
            {
                break;
            }
        }
    })
    .await
    .expect("output kept growing while paused");

    let end = ticks.borrow().end;
    session.set_paused(false);
    wait_for(&session, |tick| (tick.end > end + 1_000_000).then_some(())).await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn kill_works_while_paused_and_leaves_no_threads() {
    // Both directions are stuck: output is paused and input is never read.
    let session = spawn("stty raw -echo; printf 'PID=%s;' $$; exec yes");
    let pid = wait_number(&session, "PID").await;
    session.set_paused(true);
    session.write(Bytes::from(vec![b'x'; 1024 * 1024])).unwrap();
    assert!(session_threads(pid) >= 3);

    session.kill();
    assert_eq!(wait_exit(&session).await, Some(128 + 1));
    eventually("the session threads to end", || session_threads(pid) == 0);
}

#[test]
fn spawn_reports_a_missing_directory_or_program() {
    let mut missing_dir = spec("exit 0");
    missing_dir.cwd = "/nonexistent-termo-dir".into();
    assert!(matches!(
        PtySession::spawn(missing_dir),
        Err(SessionError::CwdMissing(_))
    ));

    let mut missing_program = spec("exit 0");
    missing_program.command.program = "/nonexistent-termo-program".into();
    assert!(matches!(
        PtySession::spawn(missing_program),
        Err(SessionError::Pty(_))
    ));
}
