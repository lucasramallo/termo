//! Wire format shared by the engine and its clients.
//!
//! Every frame is `[u32 BE length of the rest][u8 type][payload]`.

use std::collections::BTreeSet;
use std::io;

use bytes::{Buf, BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};
use tokio_util::codec::{Decoder, Encoder};

/// Largest value accepted in the length prefix (type byte plus payload).
pub const MAX_FRAME_LEN: usize = 8 * 1024 * 1024;

const LEN_PREFIX: usize = 4;
const TYPE_JSON: u8 = 0;
const TYPE_OUTPUT: u8 = 1;
const TYPE_INPUT: u8 = 2;
/// Session id and offset.
const OUTPUT_HEADER: usize = 4 + 8;
/// Session id.
const INPUT_HEADER: usize = 4;

#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    Json(serde_json::Value),
    /// Terminal output; `offset` is the position of the first byte of `data`.
    Output {
        session: u32,
        offset: u64,
        data: Bytes,
    },
    Input {
        session: u32,
        data: Bytes,
    },
}

/// Any of these leaves the stream unusable: the connection must be closed.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("frame of {0} bytes exceeds the {MAX_FRAME_LEN} byte limit")]
    TooLarge(usize),
    #[error("unknown frame type {0}")]
    UnknownType(u8),
    #[error("malformed frame")]
    Malformed,
    #[error("invalid JSON frame: {0}")]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Io(#[from] io::Error),
}

#[derive(Debug, Default, Clone, Copy)]
pub struct FrameCodec;

impl Decoder for FrameCodec {
    type Item = Frame;
    type Error = FrameError;

    fn decode(&mut self, src: &mut BytesMut) -> Result<Option<Frame>, FrameError> {
        let Some(prefix) = src.first_chunk::<LEN_PREFIX>() else {
            return Ok(None);
        };
        // Validate as soon as possible: a bad frame must not be buffered whole.
        let len = u32::from_be_bytes(*prefix) as usize;
        if len > MAX_FRAME_LEN {
            return Err(FrameError::TooLarge(len));
        }
        if len == 0 {
            return Err(FrameError::Malformed);
        }
        let Some(&kind) = src.get(LEN_PREFIX) else {
            return Ok(None);
        };
        let header = match kind {
            TYPE_JSON => 0,
            TYPE_OUTPUT => OUTPUT_HEADER,
            TYPE_INPUT => INPUT_HEADER,
            other => return Err(FrameError::UnknownType(other)),
        };
        if len < 1 + header {
            return Err(FrameError::Malformed);
        }
        let total = LEN_PREFIX + len;
        if src.len() < total {
            src.reserve(total - src.len());
            return Ok(None);
        }

        let mut payload = src.split_to(total).freeze();
        payload.advance(LEN_PREFIX + 1);
        Ok(Some(match kind {
            TYPE_JSON => Frame::Json(serde_json::from_slice(&payload)?),
            TYPE_OUTPUT => Frame::Output {
                session: payload.get_u32(),
                offset: payload.get_u64(),
                data: payload,
            },
            _ => Frame::Input {
                session: payload.get_u32(),
                data: payload,
            },
        }))
    }
}

impl Encoder<Frame> for FrameCodec {
    type Error = FrameError;

    fn encode(&mut self, frame: Frame, dst: &mut BytesMut) -> Result<(), FrameError> {
        match frame {
            Frame::Json(value) => {
                let json = serde_json::to_vec(&value)?;
                put_header(dst, TYPE_JSON, json.len())?;
                dst.put_slice(&json);
            }
            Frame::Output {
                session,
                offset,
                data,
            } => {
                put_header(dst, TYPE_OUTPUT, OUTPUT_HEADER + data.len())?;
                dst.put_u32(session);
                dst.put_u64(offset);
                dst.put_slice(&data);
            }
            Frame::Input { session, data } => {
                put_header(dst, TYPE_INPUT, INPUT_HEADER + data.len())?;
                dst.put_u32(session);
                dst.put_slice(&data);
            }
        }
        Ok(())
    }
}

fn put_header(dst: &mut BytesMut, kind: u8, payload: usize) -> Result<(), FrameError> {
    let len = 1 + payload;
    if len > MAX_FRAME_LEN {
        return Err(FrameError::TooLarge(len));
    }
    dst.reserve(LEN_PREFIX + len);
    dst.put_u32(len as u32);
    dst.put_u8(kind);
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub color: String,
    /// `None` without one, as in the files saved before there were areas.
    #[serde(default)]
    pub area: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionKind {
    Shell,
    Claude,
    Codex,
    Service,
    /// Of a container. Only those who asked for one know about it.
    Logs,
}

/// What the person tells a session or a service apart by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Color {
    Red,
    Orange,
    Yellow,
    Green,
    Blue,
    Purple,
}

/// A command of a project, whether it is running or not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub command: String,
    /// Where it runs, from the folder of the project. Empty for that one.
    #[serde(default)]
    pub folder: String,
    /// Where it takes connections once it is ready, if it does.
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<Color>,
}

/// What starts and stops together.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Environment {
    pub id: String,
    pub name: String,
    pub items: Vec<EnvironmentItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvironmentItem {
    pub key: String,
    /// The keys of those that have to be ready before.
    #[serde(default)]
    pub needs: Vec<String>,
    #[serde(flatten)]
    pub target: ItemTarget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum ItemTarget {
    Service {
        service_id: String,
    },
    /// A service of a Compose file.
    Container {
        folder: String,
        /// From the folder. The default ones of Compose if there are none.
        #[serde(default)]
        files: Vec<String>,
        service: String,
    },
}

/// Something that takes connections, and that an agent left running outside of its
/// terminal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detected {
    pub id: String,
    /// `None` once that is closed.
    pub session_id: Option<u32>,
    pub agent: Option<AgentName>,
    pub project_id: String,
    pub name: String,
    /// What it was started with, each argument quoted if it needs that. `None` if
    /// that is not known, or cannot be shown whole and as it is.
    pub command: Option<String>,
    /// What it says that it is, cut and only to be shown: it may be anything.
    #[serde(default)]
    pub title: String,
    /// An absolute path.
    pub folder: String,
    pub ports: BTreeSet<u16>,
    /// Somebody asked for its end.
    pub stopping: bool,
}

/// Services and containers that an agent wants to run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRequest {
    pub id: String,
    pub session_id: u32,
    pub agent: Option<AgentName>,
    /// The name of what they are to be in, if anything.
    pub environment: Option<String>,
    pub environment_change: Option<Change>,
    pub items: Vec<RequestedItem>,
    /// What else the environment has already, which starts along.
    pub others: Vec<RequestedItem>,
    /// Folders to add as projects.
    pub new_projects: Vec<String>,
    /// Another one whenever any of the rest changes, and in another engine. Goes
    /// back with the answer, to tell what the person was looking at.
    pub revision: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Change {
    New,
    Changed,
    Same,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestedItem {
    #[serde(rename = "type")]
    pub kind: ItemKind,
    pub name: String,
    /// An absolute path, without links.
    pub folder: String,
    /// `None` for a container.
    pub command: Option<String>,
    pub port: Option<u16>,
    /// Of Compose, as absolute paths. The default ones if there are none.
    pub files: Vec<String>,
    /// Names of others, or their keys if two have the same name.
    pub needs: Vec<String>,
    pub change: Change,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous: Option<PreviousItem>,
    /// Accepting ends the one that is running, and starts it again.
    pub restarts: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Service,
    Container,
}

/// What an item is until somebody accepts the change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PreviousItem {
    /// `None` for a container.
    pub command: Option<String>,
    pub folder: String,
    pub port: Option<u16>,
    /// Of a container.
    pub files: Vec<String>,
    /// In the environment of the request. None if it was not there.
    pub needs: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemState {
    Stopped,
    /// For what it needs.
    Waiting,
    Starting,
    Ready,
    Failed,
    /// What it needs did not start.
    Blocked,
}

/// What an environment is doing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    #[default]
    Idle,
    Starting,
    Stopping,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ItemProgress {
    pub key: String,
    pub state: ItemState,
    /// One line, for the person.
    pub detail: Option<String>,
    /// What a program may want to tell apart: why it failed, or `finished` for one
    /// that had only to end, and did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// Only for containers: the id of the one that it is, or `null` while it does
    /// not exist.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Progress {
    pub id: String,
    pub phase: Phase,
    pub items: Vec<ItemProgress>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Running,
    Exited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentName {
    Claude,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentStatus {
    /// Waits for the person.
    Needs,
    Working,
    Done,
    Failed,
    Idle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    pub name: AgentName,
    pub status: AgentStatus,
    /// When it got this status, in milliseconds since the Unix epoch.
    pub since: u64,
    /// One short line.
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Run Codex without the server that all the terminals share.
    pub codex_own_process: bool,
    /// Show what was not started here, such as the containers of Docker.
    #[serde(default)]
    pub auto_services: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            codex_own_process: true,
            auto_services: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContainerState {
    Running,
    Paused,
    Restarting,
    /// Or never started.
    Exited,
}

impl ContainerState {
    pub fn is_active(self) -> bool {
        self != Self::Exited
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Health {
    Starting,
    Healthy,
    Unhealthy,
}

/// One that Docker Compose created.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Container {
    /// The Compose project, the service and the number, which stay the same when
    /// it is created again.
    pub id: String,
    /// The closest project that has its folder.
    pub project_id: Option<String>,
    pub compose_project: String,
    pub service: String,
    /// As Compose was given it, which may be through a link: the name of the
    /// Compose project can come from it.
    pub folder: String,
    pub files: Vec<String>,
    pub state: ContainerState,
    /// `None` without a check.
    pub health: Option<Health>,
    pub exit_code: Option<i32>,
    /// On this computer.
    pub ports: Vec<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: u32,
    pub project_id: String,
    pub kind: SessionKind,
    pub title: String,
    pub cwd: String,
    pub status: SessionStatus,
    pub exit_code: Option<i32>,
    pub cols: u16,
    pub rows: u16,
    /// Milliseconds since the Unix epoch.
    pub created_at: u64,
    /// `None` without an agent, or if nothing is known about it.
    #[serde(default)]
    pub agent: Option<Agent>,
    /// The agent called for attention and nobody looked since.
    #[serde(default)]
    pub unread: bool,
    /// Only of a service.
    #[serde(default)]
    pub service_id: Option<String>,
    /// A service that is still running and will not be for long.
    #[serde(default)]
    pub stopping: bool,
    /// A service that ended without a failure: somebody asked for it, or it
    /// ended well by itself. One that exited without this has failed.
    #[serde(default)]
    pub stopped: bool,
    /// The one of a service is kept with it. Sent even without one: it tells
    /// the window that there are colors.
    #[serde(default)]
    pub color: Option<Color>,
    /// The one that the agent has open, by the id that the agent gives it.
    #[serde(default)]
    pub conversation: Option<String>,
}

/// One of the periods in which an agent limits how much it can be used.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitWindow {
    /// How long it is, if known.
    pub minutes: Option<u32>,
    /// The name that the agent gives it.
    pub kind: String,
    /// May pass 100.
    pub percent_used: f64,
    /// Milliseconds since the Unix epoch.
    pub resets_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLimits {
    pub agent: AgentName,
    pub windows: Vec<LimitWindow>,
    /// When the last of them arrived, in milliseconds since the Unix epoch.
    pub read_at: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn samples() -> Vec<Frame> {
        vec![
            Frame::Json(json!({"id": 1, "method": "hello", "params": {"protocol": 1}})),
            Frame::Output {
                session: 7,
                offset: u64::from(u32::MAX) + 5,
                data: Bytes::from_static(b"ol\xc3"),
            },
            Frame::Input {
                session: 9,
                data: Bytes::from_static(b"\x03\r\n"),
            },
        ]
    }

    fn encode_all(frames: &[Frame]) -> BytesMut {
        let mut wire = BytesMut::new();
        for frame in frames {
            FrameCodec.encode(frame.clone(), &mut wire).unwrap();
        }
        wire
    }

    fn header(len: usize, kind: u8) -> BytesMut {
        let mut wire = BytesMut::new();
        wire.put_u32(len as u32);
        wire.put_u8(kind);
        wire
    }

    #[test]
    fn round_trips_every_frame_type() {
        let mut wire = encode_all(&samples());
        for expected in samples() {
            assert_eq!(FrameCodec.decode(&mut wire).unwrap(), Some(expected));
        }
        assert_eq!(FrameCodec.decode(&mut wire).unwrap(), None);
    }

    #[test]
    fn output_frame_has_the_documented_layout() {
        let wire = encode_all(&[Frame::Output {
            session: 1,
            offset: 2,
            data: Bytes::from_static(b"hi"),
        }]);
        assert_eq!(
            &wire[..],
            b"\0\0\0\x0f\x01\0\0\0\x01\0\0\0\0\0\0\0\x02hi".as_slice()
        );
    }

    #[test]
    fn decodes_frames_received_byte_by_byte() {
        let wire = encode_all(&samples());
        let mut buf = BytesMut::new();
        let mut decoded = Vec::new();
        for byte in wire {
            buf.put_u8(byte);
            decoded.extend(FrameCodec.decode(&mut buf).unwrap());
        }
        assert_eq!(decoded, samples());
    }

    #[test]
    fn rejects_frames_above_the_limit() {
        // Only the prefix is there: the payload must not be buffered first.
        let mut wire = BytesMut::new();
        wire.put_u32(MAX_FRAME_LEN as u32 + 1);
        assert!(matches!(
            FrameCodec.decode(&mut wire),
            Err(FrameError::TooLarge(_))
        ));

        let input = |len| Frame::Input {
            session: 1,
            data: Bytes::from(vec![0; len]),
        };
        let mut wire = BytesMut::new();
        assert!(matches!(
            FrameCodec.encode(input(MAX_FRAME_LEN - 4), &mut wire),
            Err(FrameError::TooLarge(_))
        ));
        assert!(wire.is_empty(), "a rejected frame must not be half written");

        FrameCodec
            .encode(input(MAX_FRAME_LEN - 5), &mut wire)
            .unwrap();
        assert!(FrameCodec.decode(&mut wire).unwrap().is_some());
    }

    #[test]
    fn rejects_unknown_types_before_the_payload_arrives() {
        assert!(matches!(
            FrameCodec.decode(&mut header(1000, 3)),
            Err(FrameError::UnknownType(3))
        ));
    }

    #[test]
    fn rejects_malformed_frames() {
        let mut empty = BytesMut::from(&[0u8; 4][..]);
        assert!(matches!(
            FrameCodec.decode(&mut empty),
            Err(FrameError::Malformed)
        ));

        let mut short_output = header(5, TYPE_OUTPUT);
        short_output.put_u32(1);
        assert!(matches!(
            FrameCodec.decode(&mut short_output),
            Err(FrameError::Malformed)
        ));

        let mut bad_json = header(2, TYPE_JSON);
        bad_json.put_u8(b'{');
        assert!(matches!(
            FrameCodec.decode(&mut bad_json),
            Err(FrameError::Json(_))
        ));
    }

    #[test]
    fn session_uses_the_documented_json_names() {
        let session = Session {
            id: 1,
            project_id: "p".into(),
            kind: SessionKind::Claude,
            title: "t".into(),
            cwd: "/".into(),
            status: SessionStatus::Running,
            exit_code: None,
            cols: 80,
            rows: 24,
            created_at: 5,
            agent: Some(Agent {
                name: AgentName::Codex,
                status: AgentStatus::Needs,
                since: 7,
                detail: None,
            }),
            unread: true,
            service_id: None,
            stopping: false,
            stopped: false,
            color: None,
            conversation: Some("c".into()),
        };
        assert_eq!(
            serde_json::to_value(session).unwrap(),
            json!({
                "id": 1, "projectId": "p", "kind": "claude", "title": "t", "cwd": "/",
                "status": "running", "exitCode": null, "cols": 80, "rows": 24, "createdAt": 5,
                "agent": {"name": "codex", "status": "needs", "since": 7, "detail": null},
                "unread": true, "serviceId": null, "stopping": false, "stopped": false, "color": null,
                "conversation": "c"
            })
        );
    }
}
