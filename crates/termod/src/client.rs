//! What the engine sends to one client: a queue of messages and, for every
//! attached session, a position in its output.
//!
//! Output is never queued. The writer copies the next piece from the history
//! only when the previous one is on its way, so a slow client costs little
//! memory and holds up nobody but the sessions it is attached to.
//!
//! Locks are taken in this order: registry, outbox, watchers of a terminal.

use std::collections::{BTreeMap, VecDeque};
use std::ops::{Bound, Range};
use std::sync::{Arc, Mutex};

use bytes::{Bytes, BytesMut};
use serde_json::{Value, json};
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::Notify;
use tokio_util::codec::Encoder;
use tokio_util::sync::CancellationToken;

use crate::protocol::{Frame, FrameCodec, FrameError};
use crate::session::PtySession;
use crate::{lock, log};

/// Most output sent to a client, per session, that it did not acknowledge.
pub const WINDOW: u64 = 1024 * 1024;

const OUTPUT_CHUNK: u64 = 64 * 1024;

/// Requests of a client wait while more than this is queued for it.
const REPLY_BACKLOG: usize = 256 * 1024;

/// Events cannot wait: a client that lets this much pile up is disconnected.
const EVENT_BACKLOG: usize = 4 * 1024 * 1024;

pub type ClientId = u64;

/// Output that was sent and not acknowledged.
#[derive(Debug, Default)]
struct Window {
    /// In order. There is more than one only if the history dropped output
    /// before it could be sent, and those bytes do not count.
    unacked: VecDeque<Range<u64>>,
    len: u64,
}

impl Window {
    fn room(&self) -> u64 {
        WINDOW - self.len
    }

    fn sent(&mut self, start: u64, end: u64) {
        self.len += end - start;
        match self.unacked.back_mut() {
            Some(last) if last.end == start => last.end = end,
            _ => self.unacked.push_back(start..end),
        }
    }

    /// Everything before `offset` was processed. Ignored if it was never sent;
    /// going backwards changes nothing.
    fn ack(&mut self, offset: u64) {
        if self.unacked.back().is_none_or(|last| offset > last.end) {
            return;
        }
        while let Some(first) = self.unacked.front_mut() {
            if offset < first.end {
                let start = offset.max(first.start);
                self.len -= start - first.start;
                first.start = start;
                break;
            }
            self.len -= first.end - first.start;
            self.unacked.pop_front();
        }
    }
}

/// A session process and the clients attached to it.
pub struct Terminal {
    pub id: u32,
    pub pty: Arc<PtySession>,
    watchers: Mutex<Watchers>,
}

#[derive(Default)]
struct Watchers {
    clients: BTreeMap<ClientId, Watcher>,
    paused: bool,
}

struct Watcher {
    wake: Arc<Notify>,
    /// Its window is full.
    full: bool,
}

impl Terminal {
    pub fn new(id: u32, pty: Arc<PtySession>) -> Self {
        Self {
            id,
            pty,
            watchers: Mutex::default(),
        }
    }

    /// Tells the attached clients that there is more output.
    pub fn wake(&self) {
        for watcher in lock(&self.watchers).clients.values() {
            watcher.wake.notify_one();
        }
    }

    /// Whether any client is attached.
    #[cfg(unix)]
    pub fn is_watched(&self) -> bool {
        !lock(&self.watchers).clients.is_empty()
    }

    /// Changes the watchers and pauses the output while any of them is full.
    fn update(&self, change: impl FnOnce(&mut BTreeMap<ClientId, Watcher>)) {
        let mut watchers = lock(&self.watchers);
        change(&mut watchers.clients);
        let paused = watchers.clients.values().any(|watcher| watcher.full);
        if paused != watchers.paused {
            watchers.paused = paused;
            self.pty.set_paused(paused);
        }
    }

    fn set_full(&self, client: ClientId, full: bool) {
        self.update(|clients| {
            if let Some(watcher) = clients.get_mut(&client) {
                watcher.full = full;
            }
        });
    }
}

struct Attachment {
    terminal: Arc<Terminal>,
    /// Offset of the next byte to send.
    next: u64,
    window: Window,
}

#[derive(Default)]
struct Outbox {
    /// Encoded messages, always sent before any output.
    messages: VecDeque<Bytes>,
    messages_len: usize,
    attached: BTreeMap<u32, Attachment>,
    /// Session that sent output last: the others go first.
    last: u32,
}

pub struct Client {
    pub id: ClientId,
    outbox: Mutex<Outbox>,
    /// There is something to send.
    wake: Arc<Notify>,
    /// The queue of messages was emptied.
    drained: Notify,
    closed: CancellationToken,
}

impl Client {
    pub fn new(id: ClientId) -> Self {
        Self {
            id,
            outbox: Mutex::default(),
            wake: Arc::default(),
            drained: Notify::new(),
            closed: CancellationToken::new(),
        }
    }

    pub fn close(&self) {
        self.closed.cancel();
    }

    pub async fn closed(&self) {
        self.closed.cancelled().await;
    }

    /// Queues an event, already encoded.
    pub fn send_event(&self, event: Bytes) {
        let mut outbox = lock(&self.outbox);
        if outbox.messages_len + event.len() > EVENT_BACKLOG {
            if !self.closed.is_cancelled() {
                log::write(format_args!("client {}: does not read events", self.id));
            }
            self.close();
            return;
        }
        self.push(&mut outbox, event);
    }

    /// Queues the answer to a request.
    pub fn send_reply(&self, reply: Value) {
        self.push_reply(&mut lock(&self.outbox), reply);
    }

    fn push_reply(&self, outbox: &mut Outbox, reply: Value) {
        match encode(reply) {
            Ok(message) => self.push(outbox, message),
            Err(error) => {
                log::write(format_args!("client {}: reply: {error}", self.id));
                self.close();
            }
        }
    }

    fn push(&self, outbox: &mut Outbox, message: Bytes) {
        outbox.messages_len += message.len();
        outbox.messages.push_back(message);
        self.wake.notify_one();
    }

    /// Waits until the client has read enough of the previous replies.
    pub async fn ready_for_request(&self) {
        while lock(&self.outbox).messages_len > REPLY_BACKLOG {
            self.drained.notified().await;
        }
    }

    /// Starts sending the output of `terminal` from the oldest line stored,
    /// right after replying to request `id`. Attaching again starts over.
    pub fn attach(&self, id: &Value, terminal: &Arc<Terminal>) {
        let mut outbox = lock(&self.outbox);
        // Replay and live output are the same thing, a position that advances
        // through the history, so nothing can be lost or repeated in between.
        let (replay, end) = terminal.pty.replay();
        self.push_reply(
            &mut outbox,
            json!({"id": id, "result": {
                "replayStart": replay.start,
                "replayEnd": end,
                "prelude": replay.prelude,
            }}),
        );
        let attachment = Attachment {
            terminal: terminal.clone(),
            next: replay.start,
            window: Window::default(),
        };
        outbox.attached.insert(terminal.id, attachment);
        let watcher = Watcher {
            wake: self.wake.clone(),
            full: false,
        };
        terminal.update(|clients| {
            clients.insert(self.id, watcher);
        });
    }

    /// Returns the terminal if this was the last client attached to it.
    pub fn detach(&self, session: u32) -> Option<Arc<Terminal>> {
        let detached = lock(&self.outbox).attached.remove(&session);
        detached.and_then(|attachment| self.unwatch(attachment))
    }

    /// Returns the terminals that no client is attached to anymore.
    pub fn detach_all(&self) -> Vec<Arc<Terminal>> {
        let detached = std::mem::take(&mut lock(&self.outbox).attached);
        let detached = detached.into_values();
        detached.filter_map(|each| self.unwatch(each)).collect()
    }

    fn unwatch(&self, Attachment { terminal, .. }: Attachment) -> Option<Arc<Terminal>> {
        let mut was_last = false;
        terminal.update(|clients| {
            clients.remove(&self.id);
            was_last = clients.is_empty();
        });
        was_last.then_some(terminal)
    }

    pub fn ack(&self, session: u32, offset: u64) {
        let mut outbox = lock(&self.outbox);
        let Some(attachment) = outbox.attached.get_mut(&session) else {
            return;
        };
        let was_full = attachment.window.room() == 0;
        attachment.window.ack(offset);
        if was_full && attachment.window.room() > 0 {
            attachment.terminal.set_full(self.id, false);
        }
        self.wake.notify_one();
    }

    /// Sends everything until the client is closed or fails, and closes it.
    pub async fn write_to(&self, mut stream: impl AsyncWrite + Unpin) {
        loop {
            let batch = self.next_batch();
            let send = async {
                if batch.is_empty() {
                    self.wake.notified().await;
                    return Ok(());
                }
                stream.write_all(&batch).await
            };
            tokio::select! {
                biased;
                () = self.closed() => break,
                sent = send => if sent.is_err() {
                    break;
                },
            }
        }
        self.close();
    }

    /// All the messages and then at most one piece of output, so that neither
    /// a busy session nor many of them delay the messages.
    fn next_batch(&self) -> BytesMut {
        let mut batch = BytesMut::new();
        let mut outbox = lock(&self.outbox);
        if !outbox.messages.is_empty() {
            batch.reserve(outbox.messages_len);
            for message in std::mem::take(&mut outbox.messages) {
                batch.extend_from_slice(&message);
            }
            outbox.messages_len = 0;
            self.drained.notify_one();
        }

        let after = (Bound::Excluded(outbox.last), Bound::Unbounded);
        let sessions: Vec<u32> = outbox
            .attached
            .range(after)
            .chain(outbox.attached.range(..=outbox.last))
            .map(|(session, _)| *session)
            .collect();
        for session in sessions {
            let Some(attachment) = outbox.attached.get_mut(&session) else {
                continue;
            };
            let max = attachment.window.room().min(OUTPUT_CHUNK);
            if max == 0 {
                continue;
            }
            let pty = &attachment.terminal.pty;
            let (skipped, offset, data) = pty.read_or_replay(attachment.next, max as usize);
            if data.is_empty() {
                continue;
            }
            if let Some(replay) = skipped {
                // Right before the output it is about.
                let event = json!({"event": "session.skipped", "data": {
                    "id": session,
                    "offset": offset,
                    "prelude": replay.prelude,
                }});
                FrameCodec
                    .encode(Frame::Json(event), &mut batch)
                    .expect("a small message fits in a frame");
            }
            let end = offset + data.len() as u64;
            attachment.next = end;
            attachment.window.sent(offset, end);
            if attachment.window.room() == 0 {
                attachment.terminal.set_full(self.id, true);
            }
            FrameCodec
                .encode(
                    Frame::Output {
                        session,
                        offset,
                        data,
                    },
                    &mut batch,
                )
                .expect("a piece of output fits in a frame");
            outbox.last = session;
            break;
        }
        batch
    }
}

pub fn encode(message: Value) -> Result<Bytes, FrameError> {
    let mut wire = BytesMut::new();
    FrameCodec.encode(Frame::Json(message), &mut wire)?;
    Ok(wire.freeze())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_window_frees_what_was_acknowledged() {
        let mut window = Window::default();
        window.sent(10, 30);
        window.sent(30, 50);
        assert_eq!(window.unacked.len(), 1);
        window.ack(25);
        assert_eq!(window.room(), WINDOW - 25);
        // Backwards, and beyond what was sent.
        window.ack(5);
        window.ack(51);
        assert_eq!(window.room(), WINDOW - 25);
        window.ack(50);
        assert_eq!(window.room(), WINDOW);
        window.ack(50);
        assert_eq!(window.room(), WINDOW);
    }

    #[test]
    fn output_that_was_never_sent_does_not_fill_the_window() {
        let mut window = Window::default();
        window.sent(0, 10);
        window.sent(5 * WINDOW, 5 * WINDOW + 10);
        assert_eq!(window.room(), WINDOW - 20);
        window.ack(WINDOW);
        assert_eq!(window.room(), WINDOW - 10);
        window.ack(5 * WINDOW + 4);
        assert_eq!(window.room(), WINDOW - 6);
    }
}
