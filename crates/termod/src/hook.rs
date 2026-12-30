//! `termod hook <claude|codex>`: tells the engine what an agent is doing.
//! `termod limits claude`: tells it how much of the plan was used.
//!
//! Agents run it and wait for it, so nothing here may get in their way: it
//! prints nothing, never fails and takes a limited time. A notice that cannot
//! be delivered is lost.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Read;
use std::sync::mpsc;
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
#[cfg(unix)]
use serde_json::json;

use crate::agent::{AgentEvent, one_line};
use crate::protocol::{AgentName, LimitWindow};
use crate::{limits, now_ms};

const MAX_INPUT: u64 = 16 * 1024 * 1024;

const MAX_LIMITS: u64 = 64 * 1024;

/// Agents give the hook one second in total.
const READ_LIMIT: Duration = Duration::from_millis(700);

/// To connect, send and get the answer.
const SEND_LIMIT: Duration = Duration::from_millis(200);

/// `agent` is the argument of the command.
pub fn run(agent: Option<&str>) {
    // By default it would print.
    std::panic::set_hook(Box::new(|_| {}));
    let Some(agent) = agent.and_then(named) else {
        return;
    };
    let read = within(READ_LIMIT, move || read_event(std::io::stdin().lock()));
    if let Some(event) = read.flatten() {
        within(SEND_LIMIT, move || send(agent, event));
    }
}

/// `agent` is the argument of the command. Only Claude Code has a plugin that
/// knows its limits.
pub fn limits(agent: Option<&str>) {
    std::panic::set_hook(Box::new(|_| {}));
    if agent.and_then(named) != Some(AgentName::Claude) {
        return;
    }
    let read = within(READ_LIMIT, move || {
        read_json(std::io::stdin().lock(), MAX_LIMITS)
            .map(|list| limits::from_claude(&list, now_ms()))
    });
    if let Some(windows) = read.flatten().filter(|windows| !windows.is_empty()) {
        within(SEND_LIMIT, move || send_limits(windows));
    }
}

fn named(agent: &str) -> Option<AgentName> {
    match agent {
        "claude" => Some(AgentName::Claude),
        "codex" => Some(AgentName::Codex),
        _ => None,
    }
}

/// Turns off what a program that did not end well may have left on: reports of
/// the mouse and of the focus, bracketed paste, keys in other formats, the
/// alternate screen, a hidden cursor and colors. Nothing here moves the cursor.
#[cfg(unix)]
const RESET_MODES: &str = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\
     \x1b[?2026l\x1b[<u\x1b[>4;0m\x1b[?1047l\x1b[?1l\x1b>\x1b[?25h\x1b[0m";

/// `termod ended <claude|codex> <code>`: run by a session opened as an agent,
/// once the agent is gone and before the shell that takes its place.
#[cfg(unix)]
pub fn ended(agent: Option<&str>, code: Option<i32>) {
    use std::io::Write;

    use rustix::termios::{QueueSelector, tcflush};

    std::panic::set_hook(Box::new(|_| {}));
    let (Some(agent), Some(code)) = (agent.and_then(named), code) else {
        return;
    };
    if code != 0 {
        let mut screen = std::io::stdout();
        let _ = screen.write_all(RESET_MODES.as_bytes());
        let _ = screen.flush();
    }
    // Meant for the agent, like the last moves of the mouse.
    let _ = tcflush(std::io::stdin(), QueueSelector::IFlush);
    within(SEND_LIMIT, move || {
        let pid = std::os::unix::process::parent_id();
        request(
            "agent.ended",
            json!({"agent": agent, "pid": pid, "code": code}),
        )
    });
}

/// `None` if it took too long or panicked. In the first case it goes on until
/// this process ends.
pub fn within<T: Send + 'static>(
    limit: Duration,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let (sender, result) = mpsc::channel();
    std::thread::Builder::new()
        .spawn(move || sender.send(work()))
        .ok()?;
    result.recv_timeout(limit).ok()
}

fn read_event(input: impl Read) -> Option<AgentEvent> {
    reduce(read_json(input, MAX_INPUT)?)
}

/// `None` if it is longer than `max` bytes or cannot be understood.
fn read_json<T: DeserializeOwned>(mut input: impl Read, max: u64) -> Option<T> {
    let mut json = Vec::new();
    input.by_ref().take(max + 1).read_to_end(&mut json).ok()?;
    if json.len() as u64 > max {
        // The agent could take a closed pipe as an error.
        let _ = std::io::copy(&mut input, &mut std::io::sink());
        return None;
    }
    serde_json::from_slice(&json).ok()
}

/// What the agents send, without what is not used. Any value is accepted, so
/// that a change in one of them does not lose the whole event.
#[derive(Deserialize)]
#[serde(default)]
#[derive(Default)]
struct Input {
    hook_event_name: Value,
    session_id: Value,
    cwd: Value,
    agent_id: Value,
    tool_name: Value,
    tool_use_id: Value,
    tool_input: Value,
    notification_type: Value,
    background_tasks: Value,
    source: Value,
    mcp_server_name: Value,
    elicitation_id: Value,
    message: Value,
    error: Value,
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

fn reduce(mut input: Input) -> Option<AgentEvent> {
    let owned = |value| text(value).map(str::to_owned);
    let name = owned(&input.hook_event_name)?;
    // Happens in the middle of the work and changes nothing.
    if name == "SessionStart" && text(&input.source) == Some("compact") {
        return None;
    }
    let mut event = AgentEvent {
        conversation: owned(&input.session_id)?,
        subagent: owned(&input.agent_id),
        tool: owned(&input.tool_name),
        tool_use: owned(&input.tool_use_id),
        notification: owned(&input.notification_type),
        name,
        ..AgentEvent::default()
    };
    let detail = match event.name.as_str() {
        "PreToolUse" | "PermissionRequest" => {
            let tool = event.tool.as_deref()?;
            Some(describe(tool, &input.tool_input, text(&input.cwd)))
        }
        "Elicitation" => owned(&input.message),
        "StopFailure" => Some(describe_error(text(&input.error)).into()),
        _ => None,
    };
    event.detail = detail.as_deref().and_then(one_line);
    if event.name.starts_with("Elicitation") {
        event.tool = owned(&input.mcp_server_name);
        event.tool_use = owned(&input.elicitation_id);
    }
    if event.name == "Stop"
        && let Some(tasks) = input.background_tasks.as_array()
    {
        let subagents = tasks.iter().filter(|task| task["type"] == "subagent");
        event.subagents = u32::try_from(subagents.count()).ok();
        let others = tasks.iter().filter(|task| is_work(task));
        event.background = u32::try_from(others.count()).ok();
    }
    if !input.tool_input.is_null() {
        event.input = Some(fingerprint(&mut input.tool_input));
    }
    Some(event)
}

/// Whether a task, other than a subagent, is something that the agent waits to
/// end. Claude Code also lists what only listens, for hours: after it publishes
/// an artifact, it watches the comments. That is not work, and neither is a type
/// that is not known, which would hold the status for as long.
fn is_work(task: &Value) -> bool {
    match text(&task["type"]) {
        Some("shell" | "workflow" | "teammate" | "cloud session" | "MCP task") => true,
        Some("monitor") => text(&task["command"]).is_some(),
        _ => false,
    }
}

/// The same for every notice about the same use of a tool.
fn fingerprint(input: &mut Value) -> String {
    // Codex has it only when it asks for permission.
    if let Some(fields) = input.as_object_mut() {
        fields.remove("description");
    }
    // Does not depend on the process, nor on the order of the fields.
    let mut hasher = DefaultHasher::new();
    input.to_string().hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// What the tool is about to do, for a person to read.
fn describe(tool: &str, input: &Value, cwd: Option<&str>) -> String {
    let field = |name: &str| text(&input[name]);
    let path = || {
        let path = field("file_path").or_else(|| field("notebook_path"))?;
        Some(cwd.map_or(path, |cwd| relative(path, cwd)))
    };
    let described = match tool {
        "AskUserQuestion" | "request_user_input" => {
            text(&input["questions"][0]["question"]).map(str::to_owned)
        }
        "ExitPlanMode" => Some("Plano pronto para aprovar".into()),
        "apply_patch" => field("command").and_then(patched_files),
        "Edit" | "MultiEdit" | "NotebookEdit" => path().map(|path| format!("Editar {path}")),
        "Write" => path().map(|path| format!("Gravar {path}")),
        "Read" => path().map(|path| format!("Ler {path}")),
        "Glob" | "Grep" => field("pattern").map(|pattern| format!("Buscar {pattern}")),
        "WebFetch" => field("url").map(|url| format!("Abrir {url}")),
        "WebSearch" => field("query").map(|query| format!("Pesquisar {query}")),
        "Agent" | "Task" => field("description").map(|task| format!("Subagent: {task}")),
        "Skill" => field("skill").map(|skill| format!("Skill: {skill}")),
        _ => field("command").map(str::to_owned),
    };
    described.unwrap_or_else(|| {
        let mcp = tool
            .strip_prefix("mcp__")
            .and_then(|tool| tool.split_once("__"));
        match mcp {
            Some((server, tool)) => format!("{server}: {tool}"),
            None => tool.into(),
        }
    })
}

fn relative<'a>(path: &'a str, dir: &str) -> &'a str {
    path.strip_prefix(dir)
        .and_then(|path| path.strip_prefix('/'))
        .filter(|path| !path.is_empty())
        .unwrap_or(path)
}

fn patched_files(patch: &str) -> Option<String> {
    let files: Vec<&str> = patch
        .lines()
        .filter_map(|line| {
            let line = line.strip_prefix("*** ")?;
            let (_, file) = line
                .split_once(" File: ")
                .filter(|(action, _)| matches!(*action, "Add" | "Update" | "Delete"))?;
            Some(file)
        })
        .collect();
    (!files.is_empty()).then(|| format!("Editar {}", files.join(", ")))
}

fn describe_error(error: Option<&str>) -> &'static str {
    match error {
        Some("rate_limit") => "Limite de uso atingido",
        Some("authentication_failed" | "oauth_org_not_allowed" | "cloud_credential_error") => {
            "Falha de autenticação"
        }
        Some("account_on_hold" | "billing_error") => "Problema na conta ou no pagamento",
        Some("invalid_request") => "Pedido inválido",
        Some("model_not_found") => "Modelo não encontrado",
        Some("server_error") => "Erro no servidor",
        Some("max_output_tokens") => "Resposta longa demais",
        _ => "A resposta terminou por erro",
    }
}

#[cfg(unix)]
fn send(agent: AgentName, event: AgentEvent) -> anyhow::Result<()> {
    let Some(pid) = crate::process::agent_above() else {
        return Ok(());
    };
    request(
        "agent.report",
        json!({"agent": agent, "pid": pid, "event": event}),
    )
}

#[cfg(unix)]
fn send_limits(windows: Vec<LimitWindow>) -> anyhow::Result<()> {
    request("limits.report", json!({"windows": windows}))
}

/// Adds to `params` what tells the session. Waits for the answer: the agent goes
/// on when this process ends, and the next notice must not get ahead of this one.
#[cfg(unix)]
fn request(method: &str, mut params: Value) -> anyhow::Result<()> {
    use std::io::Write;
    use std::os::unix::net::UnixStream;

    use bytes::BytesMut;
    use tokio_util::codec::{Decoder, Encoder};

    use crate::protocol::{Frame, FrameCodec};

    let session: u32 = std::env::var("TERMO_SESSION")?.parse()?;
    params["session"] = session.into();
    params["key"] = std::env::var("TERMO_SESSION_KEY")?.into();
    let socket = std::env::var_os("TERMO_SOCKET");
    let socket = socket.ok_or(std::env::VarError::NotPresent)?;
    let request = json!({"id": 1, "method": method, "params": params});
    let mut wire = BytesMut::new();
    FrameCodec.encode(Frame::Json(request), &mut wire)?;
    let mut stream = UnixStream::connect(socket)?;
    stream.write_all(&wire)?;

    wire.clear();
    let mut chunk = [0; 4096];
    while FrameCodec.decode(&mut wire)?.is_none() {
        match stream.read(&mut chunk)? {
            0 => break,
            len => wire.extend_from_slice(&chunk[..len]),
        }
    }
    Ok(())
}

/// The engine could not tell whether the notice is from the right terminal.
#[cfg(windows)]
fn send(_: AgentName, _: AgentEvent) {}

#[cfg(windows)]
fn send_limits(_: Vec<LimitWindow>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(fields: Value) -> Option<AgentEvent> {
        let mut input = json!({"session_id": "s", "cwd": "/work", "hook_event_name": "PreToolUse"});
        for (name, value) in fields.as_object().unwrap() {
            input[name] = value.clone();
        }
        read_event(input.to_string().as_bytes())
    }

    #[test]
    fn events_are_reduced() {
        let reduced = event(json!({
            "agent_id": "a", "tool_name": "Bash", "tool_use_id": "u",
            "tool_input": {"command": "npm  test\n", "description": "Runs"},
            "transcript_path": "/secret", "permission_mode": "default",
        }))
        .unwrap();
        let input = reduced.input.clone().unwrap();
        assert_eq!(input.len(), 16);
        assert_eq!(
            serde_json::to_value(reduced).unwrap(),
            json!({
                "name": "PreToolUse", "conversation": "s", "subagent": "a", "tool": "Bash",
                "toolUse": "u", "input": input, "detail": "npm test"
            })
        );
    }

    #[test]
    fn a_request_and_its_outcome_have_the_same_input() {
        let input = |input: Value| {
            event(json!({"tool_name": "Bash", "tool_input": input}))
                .unwrap()
                .input
        };
        let expected = input(json!({"command": "ls", "timeout": 1}));
        assert!(expected.is_some());
        assert_eq!(
            input(json!({"timeout": 1, "description": "Lists", "command": "ls"})),
            expected
        );
        assert_ne!(input(json!({"command": "ls"})), expected);
        assert_eq!(event(json!({"tool_name": "Bash"})).unwrap().input, None);
    }

    #[test]
    fn details_say_what_the_tool_does() {
        for (tool, input, expected) in [
            ("Bash", json!({"command": "ls"}), "ls"),
            ("Bash", json!({"command": 1}), "Bash"),
            (
                "Edit",
                json!({"file_path": "/work/src/a.rs"}),
                "Editar src/a.rs",
            ),
            (
                "Write",
                json!({"file_path": "/workshop/a"}),
                "Gravar /workshop/a",
            ),
            ("Read", json!({"file_path": "/work"}), "Ler /work"),
            ("Grep", json!({"pattern": "x"}), "Buscar x"),
            (
                "Agent",
                json!({"description": "Olhar", "prompt": "p"}),
                "Subagent: Olhar",
            ),
            (
                "ExitPlanMode",
                json!({"plan": "# x"}),
                "Plano pronto para aprovar",
            ),
            (
                "AskUserQuestion",
                json!({"questions": [{"question": "Qual?"}, {"question": "E?"}]}),
                "Qual?",
            ),
            (
                "request_user_input",
                json!({"questions": []}),
                "request_user_input",
            ),
            (
                "apply_patch",
                json!({"command": "*** Begin Patch\n*** Add File: a\n+*** Add File: no\n*** Update File: b\n*** End Patch"}),
                "Editar a, b",
            ),
            ("apply_patch", json!({"command": "?"}), "apply_patch"),
            (
                "mcp__files__read_file",
                json!({"path": "x"}),
                "files: read_file",
            ),
            ("update_plan", json!([]), "update_plan"),
        ] {
            for name in ["PreToolUse", "PermissionRequest"] {
                let event =
                    event(json!({"hook_event_name": name, "tool_name": tool, "tool_input": input}));
                assert_eq!(event.unwrap().detail.as_deref(), Some(expected));
            }
        }
    }

    #[test]
    fn what_only_listens_is_not_work() {
        let background = |tasks: Value| {
            let stop = json!({"hook_event_name": "Stop", "background_tasks": tasks});
            event(stop).unwrap().background
        };
        let watches = json!([
            {"type": "monitor", "description": "Artifact: x"},
            {"type": "monitor", "server": "s", "tool": "watch"},
            {"type": "artifact_watch"}, {}, null,
        ]);
        assert_eq!(background(watches), Some(0));
        let work = ["shell", "workflow", "teammate", "cloud session", "MCP task"];
        let work = work.map(|name| json!({"type": name}));
        assert_eq!(background(json!(work)), Some(5));
    }

    #[test]
    fn other_events_have_their_own_fields() {
        let stop = event(json!({
            "hook_event_name": "Stop", "last_assistant_message": "secret",
            "background_tasks": [
                {"type": "shell"}, {"type": "subagent"},
                {"type": "monitor", "command": "gh run watch"},
            ],
        }))
        .unwrap();
        assert_eq!((stop.subagents, stop.background), (Some(1), Some(2)));
        assert_eq!(stop.detail, None);

        let failure = event(json!({"hook_event_name": "StopFailure", "error": "rate_limit"}));
        let detail = failure.unwrap().detail;
        assert_eq!(detail.as_deref(), Some("Limite de uso atingido"));

        let ask = event(json!({
            "hook_event_name": "Elicitation", "mcp_server_name": "m", "message": "Nome?",
            "elicitation_id": "e",
        }))
        .unwrap();
        assert_eq!(ask.tool.as_deref(), Some("m"));
        assert_eq!(ask.tool_use.as_deref(), Some("e"));
        assert_eq!(ask.detail.as_deref(), Some("Nome?"));

        let prompt = event(json!({"hook_event_name": "UserPromptSubmit", "prompt": "secret"}));
        assert_eq!(prompt.unwrap().detail, None);
    }

    #[test]
    fn useless_input_is_discarded() {
        let start = |source| event(json!({"hook_event_name": "SessionStart", "source": source}));
        assert!(start("startup").is_some());
        assert!(start("compact").is_none());
        for input in [
            "",
            "{",
            "[]",
            "{}",
            r#"{"hook_event_name": "Stop"}"#,
            "\u{0}",
        ] {
            assert!(read_event(input.as_bytes()).is_none(), "{input:?}");
        }
        assert!(event(json!({"hook_event_name": 1})).is_none());
        // Fields that are not text are ignored, not an error.
        let odd = event(json!({"tool_name": "Bash", "agent_id": 3, "tool_use_id": null}));
        assert_eq!(odd.unwrap().subagent, None);
    }

    #[test]
    fn oversized_input_is_read_to_the_end() {
        let mut input = std::io::repeat(b' ').take(MAX_INPUT + 100_000);
        assert!(read_event(&mut input).is_none());
        assert_eq!(input.limit(), 0);
    }

    #[test]
    fn work_that_hangs_or_panics_is_abandoned() {
        assert_eq!(within(Duration::from_secs(20), || 1), Some(1));
        let (_sender, never) = mpsc::channel::<()>();
        let hang = move || never.recv().is_ok();
        assert_eq!(within(Duration::from_millis(1), hang), None);
        let panics = || -> u8 { std::panic::resume_unwind(Box::new(())) };
        assert_eq!(within(Duration::from_secs(20), panics), None);
    }
}
