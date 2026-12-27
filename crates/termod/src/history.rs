//! Bounded buffer with the most recent output of a session.

use std::collections::VecDeque;

use bytes::{Bytes, BytesMut};

/// Raw bytes addressed by their offset since the session started. Nothing is
/// decoded, so characters split between two reads stay intact.
#[derive(Debug)]
pub struct History {
    cap: usize,
    data: VecDeque<u8>,
    end: u64,
}

impl History {
    pub fn new(cap: usize) -> Self {
        Self {
            cap,
            data: VecDeque::new(),
            end: 0,
        }
    }

    /// Appends `bytes`, dropping the oldest ones beyond the capacity.
    pub fn push(&mut self, bytes: &[u8]) {
        let kept = &bytes[bytes.len().saturating_sub(self.cap)..];
        // Make room first, so the buffer never grows past the capacity.
        let excess = (self.data.len() + kept.len()).saturating_sub(self.cap);
        self.data.drain(..excess);
        self.data.extend(kept);
        self.end += bytes.len() as u64;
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
