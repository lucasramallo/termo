//! `termod service <command>`: what an agent uses to leave to Termo the programs
//! that have to keep running. See the skill that teaches it, in the app.
//!
//! The answers are JSON in the standard output. What goes wrong is told in the
//! standard error, with a failure. No command waits forever.

use std::io::{self, ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use bytes::BytesMut;
use serde_json::{Value, json};
use tokio_util::codec::{Decoder, Encoder};

use crate::hook::within;
use crate::protocol::{Frame, FrameCodec};
use crate::registry::wait_limit;

const USAGE: &str = "usage: termod service list
       termod service apply < request.json
       termod service wait <id>
       termod service logs|start|stop|restart <name>";

const OFF: &str = "Automatic services are off.";

const MAX_INPUT: u64 = 256 * 1024;

/// For the request to be written by whoever runs this.
const READ_LIMIT: Duration = Duration::from_secs(10);

/// For a single answer. The engine takes up to 20 s for the slowest.
const ANSWER_LIMIT: Duration = Duration::from_secs(40);

/// For another engine to take the place of the one that was lost.
const RETURN_LIMIT: Duration = Duration::from_secs(10);

const RETRY: Duration = Duration::from_millis(100);

type Result<T> = std::result::Result<T, Failure>;

enum Failure {
    /// The connection ended before the answer, as when the engine is replaced.
    Lost(String),
    /// Trying again is of no use.
    Final(String),
    Usage,
}

fn fail<T>(message: impl Into<String>) -> Result<T> {
    Err(Failure::Final(message.into()))
}

/// `args` are those after `service`.
pub fn run(args: &[Option<&str>]) -> ExitCode {
    match serve(args) {
        Ok(answer) => {
            let _ = writeln!(io::stdout(), "{answer}");
            ExitCode::SUCCESS
        }
        Err(Failure::Usage) => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
        Err(Failure::Lost(message) | Failure::Final(message)) => {
            eprintln!("termod service: {message}");
            ExitCode::FAILURE
        }
    }
}

fn serve(args: &[Option<&str>]) -> Result<String> {
    let session = Session::new()?;
    let params = match args {
        [Some("list")] => json!({"verb": "list"}),
        [Some("apply")] => {
            // First, so that nothing is read for nothing.
            if session.ask(json!({"verb": "list"}))?["off"] == true {
                return Ok(OFF.into());
            }
            let mut bytes = [0; 16];
            if getrandom::fill(&mut bytes).is_err() {
                return fail("The system gave no random number.");
            }
            let token = format!("{:032x}", u128::from_ne_bytes(bytes));
            let params = json!({"verb": "apply", "request": read_request()?, "token": token});
            let start = Instant::now();
            // With the same token it is the same request, even if sent again.
            let sent = session.insist(&params)?;
            return match sent["id"].as_str() {
                Some(id) => session.wait(id, start),
                None => Ok(told(&sent)),
            };
        }
        [Some("wait"), Some(id)] => return session.wait(id, Instant::now()),
        [
            Some(verb @ ("logs" | "start" | "stop" | "restart")),
            Some(name),
        ] => {
            json!({"verb": verb, "name": name})
        }
        _ => return Err(Failure::Usage),
    };
    Ok(told(&session.ask(params)?))
}

/// As the agent gets it.
fn told(answer: &Value) -> String {
    if answer["off"] == true {
        return OFF.into();
    }
    match answer["text"].as_str() {
        Some(text) => text.into(),
        None => answer.to_string(),
    }
}

fn read_request() -> Result<Value> {
    let read = within(READ_LIMIT, || {
        let mut json = Vec::new();
        let read = io::stdin()
            .lock()
            .take(MAX_INPUT + 1)
            .read_to_end(&mut json);
        read.map(|_| json)
    });
    let json = match read {
        Some(Ok(json)) => json,
        Some(Err(error)) => return fail(format!("The request could not be read: {error}")),
        None => return fail("Send the request in the standard input."),
    };
    if json.len() as u64 > MAX_INPUT {
        return fail("The request is too long.");
    }
    serde_json::from_slice(&json)
        .map_err(|error| Failure::Final(format!("The request is not valid JSON: {error}")))
}

struct Session {
    id: u32,
    key: String,
    socket: std::path::PathBuf,
}

impl Session {
    fn new() -> Result<Self> {
        let var = |name: &str| std::env::var(name).ok();
        let id = var("TERMO_SESSION").and_then(|id| id.parse().ok());
        let socket = std::env::var_os("TERMO_SOCKET");
        match (id, var("TERMO_SESSION_KEY"), socket) {
            (Some(id), Some(key), Some(socket)) => Ok(Self {
                id,
                key,
                socket: socket.into(),
            }),
            _ => fail("This only works in a session of Termo."),
        }
    }

    /// Waits for what a request leads to, for a limited time since `start`.
    fn wait(&self, id: &str, start: Instant) -> Result<String> {
        loop {
            let left = wait_limit().saturating_sub(start.elapsed());
            let limit = u64::try_from(left.as_millis()).unwrap_or(u64::MAX);
            let params = json!({"verb": "wait", "id": id, "limitMs": limit});
            let answer = self.insist(&params)?;
            if !answer["answer"].is_null() {
                return Ok(answer["answer"].to_string());
            }
            if answer["pending"].is_null() || left.is_zero() || start.elapsed() >= wait_limit() {
                return Ok(told(&answer));
            }
        }
    }

    /// Asks again if the engine is replaced meanwhile.
    fn insist(&self, params: &Value) -> Result<Value> {
        let mut lost: Option<Instant> = None;
        loop {
            match self.ask(params.clone()) {
                Err(Failure::Lost(message)) => {
                    if lost.get_or_insert_with(Instant::now).elapsed() > RETURN_LIMIT {
                        return fail(message);
                    }
                    std::thread::sleep(RETRY);
                }
                answer => return answer,
            }
        }
    }

    fn ask(&self, params: Value) -> Result<Value> {
        let (id, key, socket) = (self.id, self.key.clone(), self.socket.clone());
        let asked = within(ANSWER_LIMIT, move || {
            let mut params = params;
            params["session"] = id.into();
            params["key"] = key.into();
            ask(&socket, params)
        });
        asked.unwrap_or_else(|| fail("Termo did not answer in time."))
    }
}

fn ask(socket: &std::path::Path, params: Value) -> Result<Value> {
    let mut stream = UnixStream::connect(socket).map_err(|error| cannot_connect(socket, &error))?;
    let request = json!({"id": 1, "method": "agent.service", "params": params});
    let mut wire = BytesMut::new();
    if FrameCodec.encode(Frame::Json(request), &mut wire).is_err() {
        return fail("The request is too long.");
    }
    let lost = |_| Failure::Lost("The connection to Termo was lost.".into());
    stream.write_all(&wire).map_err(lost)?;
    wire.clear();
    let mut chunk = [0; 4096];
    let mut reply = loop {
        match FrameCodec.decode(&mut wire) {
            Ok(Some(Frame::Json(reply))) => break reply,
            Ok(None) => {}
            _ => return fail("Termo gave an unexpected answer."),
        }
        match stream.read(&mut chunk) {
            Ok(0) => return Err(lost(io::Error::from(ErrorKind::UnexpectedEof))),
            Ok(len) => wire.extend_from_slice(&chunk[..len]),
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) => return Err(lost(error)),
        }
    };
    match (
        reply["error"]["code"].as_str(),
        reply["error"]["message"].as_str(),
    ) {
        (None, _) => Ok(reply["result"].take()),
        // From before there was any of this.
        (Some("hello_required" | "unknown_method"), _) => {
            fail("The Termo that is running is too old for this. Work as usual.")
        }
        (_, message) => fail(message.unwrap_or("Termo refused it.")),
    }
}

/// A sandbox may forbid it, or not even show that the socket is there.
fn cannot_connect(socket: &std::path::Path, error: &io::Error) -> Failure {
    let blocked = |why: &str| {
        Failure::Final(format!(
            "The connection to Termo was blocked ({why}), probably by the sandbox of this \
             command. Run it outside of the sandbox."
        ))
    };
    match error.kind() {
        ErrorKind::PermissionDenied => blocked(&error.to_string()),
        ErrorKind::ConnectionRefused => Failure::Final("Termo is not running.".into()),
        ErrorKind::NotFound if socket.parent().is_some_and(|dir| !dir.exists()) => {
            blocked("its folder is not visible")
        }
        ErrorKind::NotFound => Failure::Final("Termo is not running.".into()),
        ErrorKind::WouldBlock => Failure::Lost("Termo is too busy to answer.".into()),
        // Such as a kind of socket that is not allowed.
        _ => blocked(&error.to_string()),
    }
}
