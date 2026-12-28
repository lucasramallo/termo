//! Bounded buffer with the most recent output of a session.

use std::collections::VecDeque;

use bytes::{Bytes, BytesMut};

use crate::modes::ModeTracker;

/// How far a replay looks for the start of a line.
const LINE_SEARCH: usize = 16 * 1024;

/// Raw bytes addressed by their offset since the session started. Nothing is
/// decoded, so characters split between two reads stay intact.
#[derive(Debug)]
pub struct History {
    cap: usize,
    data: VecDeque<u8>,
    end: u64,
    /// Has read exactly what was dropped, so it knows the modes at `start()`.
    dropped: ModeTracker,
    /// Has read everything, so it knows the modes at `end()`.
    newest: ModeTracker,
}

/// Where to start showing the history in a new terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Replay {
    pub start: u64,
    /// Sequences that set the modes in force at `start`. Not part of the output.
    pub prelude: String,
}

impl History {
    pub fn new(cap: usize) -> Self {
        Self {
            cap,
            data: VecDeque::new(),
            end: 0,
            dropped: ModeTracker::default(),
            newest: ModeTracker::default(),
        }
    }

    /// The history that another one with these [`parts`](Self::parts) was.
    /// `None` if they make no sense together.
    pub fn from_parts(cap: usize, dropped: ModeTracker, data: &[u8], end: u64) -> Option<Self> {
        let mut history = Self {
            cap,
            data: VecDeque::new(),
            end: end.checked_sub(data.len() as u64)?,
            newest: dropped.clone(),
            dropped,
        };
        history.push(data);
        Some(history)
    }

    /// The modes at `start()` and the bytes stored, in two pieces.
    pub fn parts(&self) -> (&ModeTracker, [&[u8]; 2]) {
        let (front, back) = self.data.as_slices();
        (&self.dropped, [front, back])
    }

    /// Appends `bytes`, dropping the oldest ones beyond the capacity.
    pub fn push(&mut self, bytes: &[u8]) {
        let excess = (self.data.len() + bytes.len()).saturating_sub(self.cap);
        let old = excess.min(self.data.len());
        let (skipped, kept) = bytes.split_at(excess - old);
        let (front, back) = self.data.as_slices();
        let split = old.min(front.len());
        self.dropped.feed(&front[..split]);
        self.dropped.feed(&back[..old - split]);
        self.dropped.feed(skipped);
        // Make room first, so the buffer never grows past the capacity.
        self.data.drain(..old);
        self.data.extend(kept);
        self.end += bytes.len() as u64;
        self.newest.feed(bytes);
    }

    /// Everything stored or, if the beginning was dropped, from the next line
    /// on. Without one near, from the next whole character or sequence.
    pub fn replay(&self) -> Replay {
        let at = |index: usize, modes: &ModeTracker| Replay {
            start: self.start() + index as u64,
            prelude: modes.prelude(),
        };
        if self.start() == 0 {
            return at(0, &self.dropped);
        }
        let mut modes = self.dropped.clone();
        let mut whole = None;
        for (index, byte) in self.data.iter().take(LINE_SEARCH).enumerate() {
            let is_continuation = byte & 0xc0 == 0x80;
            if whole.is_none() && modes.is_between_sequences() && !is_continuation {
                whole = Some(at(index, &modes));
            }
            modes.feed(&[*byte]);
            if *byte == b'\n' && modes.is_between_sequences() {
                return at(index + 1, &modes);
            }
        }
        whole.unwrap_or_else(|| at(0, &self.dropped))
    }

    /// Whether the program wants to know about the focus, as of now.
    pub fn reports_focus(&self) -> bool {
        self.newest.reports_focus()
    }

    /// Offset of the oldest byte still stored.
    pub fn start(&self) -> u64 {
        self.end - self.data.len() as u64
    }

    /// Offset right after the newest byte.
    pub fn end(&self) -> u64 {
        self.end
    }

    /// Copies up to `max` bytes and returns them with the offset of the first
    /// one, which is `offset` clamped to `start()..=end()`.
    pub fn read_from(&self, offset: u64, max: usize) -> (u64, Bytes) {
        let offset = offset.clamp(self.start(), self.end);
        let from = (offset - self.start()) as usize;
        let len = max.min(self.data.len() - from);

        let mut copy = BytesMut::with_capacity(len);
        let (front, back) = self.data.as_slices();
        let split = front.len();
        copy.extend_from_slice(&front[from.min(split)..(from + len).min(split)]);
        copy.extend_from_slice(
            &back[from.saturating_sub(split)..(from + len).saturating_sub(split)],
        );
        (offset, copy.freeze())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drops_the_oldest_bytes_beyond_the_capacity() {
        let mut history = History::new(5);
        history.push(b"abc");
        assert_eq!((history.start(), history.end()), (0, 3));
        history.push(b"defg");
        assert_eq!((history.start(), history.end()), (2, 7));
        assert_eq!(history.read_from(2, 99), (2, Bytes::from_static(b"cdefg")));
    }

    #[test]
    fn keeps_the_tail_of_a_push_larger_than_the_capacity() {
        let mut history = History::new(3);
        history.push(b"xy");
        history.push(b"abcdefgh");
        assert_eq!((history.start(), history.end()), (7, 10));
        assert_eq!(history.read_from(0, 99), (7, Bytes::from_static(b"fgh")));
    }

    #[test]
    fn parts_make_the_same_history() {
        let mut history = History::new(8);
        // Ends, and drops, in the middle of a sequence.
        history.push(b"\x1b[?1004h\x1b[?2004");
        history.push(b"h\x1b[?10");
        let (dropped, data) = history.parts();
        let mut copy =
            History::from_parts(8, dropped.clone(), &data.concat(), history.end()).unwrap();
        for history in [&mut history, &mut copy] {
            history.push(b"04l");
            assert!(!history.reports_focus());
        }
        assert_eq!((copy.start(), copy.end()), (history.start(), history.end()));
        assert_eq!(copy.replay(), history.replay());
        assert_eq!(copy.read_from(0, 99), history.read_from(0, 99));

        assert!(History::from_parts(8, ModeTracker::default(), b"abc", 2).is_none());
    }

    #[test]
    fn offsets_never_go_back() {
        let mut history = History::new(7);
        let (mut start, mut end) = (0, 0);
        for len in [0, 1, 6, 7, 8, 0, 20, 3] {
            history.push(&vec![b'x'; len]);
            assert!(history.start() >= start);
            assert_eq!(history.end(), end + len as u64);
            assert!(history.end() - history.start() <= 7);
            (start, end) = (history.start(), history.end());
        }
    }

    #[test]
    fn reads_from_the_start_when_the_offset_was_dropped() {
        let mut history = History::new(4);
        history.push(b"abcdef");
        assert_eq!(history.read_from(0, 2), (2, Bytes::from_static(b"cd")));
    }

    fn replay_of(cap: usize, pushes: &[&str]) -> (u64, String) {
        let mut history = History::new(cap);
        for push in pushes {
            history.push(push.as_bytes());
        }
        let Replay { start, prelude } = history.replay();
        (start, prelude)
    }

    #[test]
    fn a_complete_history_is_replayed_as_it_is() {
        assert_eq!(replay_of(20, &["\x1b[?2004hab\nc"]), (0, String::new()));
        assert_eq!(replay_of(20, &[]), (0, String::new()));
    }

    #[test]
    fn a_replay_brings_the_modes_that_were_dropped() {
        // In the same push, in an earlier one, or half in each.
        let expected = (12, "\x1b[?2004h".to_owned());
        assert_eq!(replay_of(4, &["\x1b[?2004habc\nxyz"]), expected);
        assert_eq!(replay_of(5, &["\x1b[?2004h", "abc\nwxyz"]), expected);
        assert_eq!(replay_of(5, &["\x1b[?2", "004habc\nwxyz"]), expected);
    }

    #[test]
    fn a_replay_has_the_modes_of_its_start_and_not_of_the_end() {
        // Stored: "5l\nab\x1b[?25h".
        let output = "\x1b[?1h\x1b[?25l\nab\x1b[?25h";
        assert_eq!(
            replay_of(11, &[output]),
            (12, "\x1b[?1h\x1b[?25l".to_owned())
        );
    }

    #[test]
    fn focus_reports_follow_the_end_of_the_output() {
        let mut history = History::new(4);
        assert!(!history.reports_focus());
        for (push, on) in [
            // Stored, dropped, and in two halves.
            ("\x1b[?1004h", true),
            ("abcdefgh", true),
            ("\x1b[?10", true),
            ("04l", false),
            ("\x1b[?1004h\x1b[!p", false),
        ] {
            history.push(push.as_bytes());
            assert_eq!(history.reports_focus(), on, "{push:?}");
        }
    }

    #[test]
    fn a_replay_starts_after_a_line_that_ends_near() {
        assert_eq!(replay_of(6, &["abcdef\nxy"]).0, 7);
        // Not at a line break within a sequence, which goes on after it.
        assert_eq!(replay_of(9, &["ab\x1b[1\nmcd\nx"]).0, 10);
        // Too far.
        let far = "x".repeat(LINE_SEARCH) + "\nabc";
        assert_eq!(replay_of(far.len(), &["ab", &far]).0, 2);
    }

    #[test]
    fn a_replay_without_lines_starts_at_a_whole_character_or_sequence() {
        assert_eq!(replay_of(5, &["a🚀bc"]).0, 5);
        assert_eq!(replay_of(5, &["\x1b[1;31mab"]).0, 7);
        assert_eq!(replay_of(6, &["\x1b[1;31mab"]).0, 7);
        assert_eq!(replay_of(9, &["a\x1b[1;31mab"]).0, 1);
        // Nothing else to do in a text that does not end.
        assert_eq!(replay_of(4, &["\x1b]0;abcdef"]).0, 6);
    }

    #[test]
    fn reads_are_limited_and_can_continue_by_offset() {
        let mut history = History::new(4);
        history.push(b"abc");
        history.push(b"def");
        assert_eq!(history.read_from(3, 2), (3, Bytes::from_static(b"de")));
        assert_eq!(history.read_from(5, 2), (5, Bytes::from_static(b"f")));
        assert_eq!(history.read_from(6, 2), (6, Bytes::new()));
        assert_eq!(history.read_from(100, 2), (6, Bytes::new()));
    }
}
