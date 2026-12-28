//! Follows the terminal modes that a program sets in its output.

use std::fmt::Write;

use serde::{Deserialize, Serialize};

const ESC: u8 = 0x1b;

/// As many as xterm.js takes in one sequence.
const MAX_PARAMS: usize = 32;

/// Tells the program when the terminal gains or loses the focus.
const FOCUS: u16 = 1004;

/// Private modes that are only on or off, with their value in a new terminal. An
/// engine hands their state over by position: a change needs a new
/// `handoff::FORMAT`.
const FLAGS: [(u16, bool); 7] = [
    (1, false),  // application cursor keys
    (6, false),  // origin
    (7, true),   // wraparound
    (25, true),  // visible cursor
    (45, false), // reverse wraparound
    (FOCUS, false),
    (2004, false), // bracketed paste
];

/// Left out on purpose, since setting them does more than change a mode: 3
/// resizes, 1048 moves the cursor and 2026 stops it from drawing. 1004 also makes
/// the terminal report the focus at once, which the client has to hold back
/// until the replay is over.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Modes {
    flags: [bool; FLAGS.len()],
    /// DECKPAM, which is also the private mode 66.
    keypad: bool,
    /// The mode that turned the mouse on, or 0: each replaces the other.
    mouse: u16,
    /// Likewise, for how the mouse is reported.
    mouse_encoding: u16,
    /// The mode that switched to the alternate screen, or 0. Any of them leaves
    /// it, but only 1049 also saves the cursor.
    alternate: u16,
}

impl Default for Modes {
    fn default() -> Self {
        Self {
            flags: FLAGS.map(|(_, initial)| initial),
            keypad: false,
            mouse: 0,
            mouse_encoding: 0,
            alternate: 0,
        }
    }
}

impl Modes {
    fn set(&mut self, mode: u16, on: bool) {
        let exclusive = if on { mode } else { 0 };
        match mode {
            9 | 1000 | 1002 | 1003 => self.mouse = exclusive,
            1006 | 1016 => self.mouse_encoding = exclusive,
            // Switching to the screen that is already there does nothing.
            47 | 1047 | 1049 if on && self.alternate != 0 => {}
            47 | 1047 | 1049 => self.alternate = exclusive,
            66 => self.keypad = on,
            _ => {
                if let Some(at) = FLAGS.iter().position(|(flag, _)| *flag == mode) {
                    self.flags[at] = on;
                }
            }
        }
    }

    /// DECSTR, which keeps the mouse and the screen.
    fn soft_reset(&mut self) {
        *self = Self {
            mouse: self.mouse,
            mouse_encoding: self.mouse_encoding,
            alternate: self.alternate,
            ..Self::default()
        };
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum State {
    /// Between sequences.
    Ground,
    Escape,
    EscapeIntermediate,
    CsiEntry,
    CsiParam,
    CsiIntermediate,
    CsiIgnore,
    /// Text up to a BEL or an escape.
    Osc,
    /// DCS, SOS, PM or APC: text up to an escape.
    Text,
}

/// Reads the output like the parser of xterm.js, so that both agree on where a
/// sequence ends. Takes it in pieces of any size.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModeTracker {
    modes: Modes,
    state: State,
    /// Of the CSI being read. Further parameters are counted and dropped.
    params: [u16; MAX_PARAMS],
    last_param: usize,
    /// After a colon come details of the parameter, not its value.
    in_details: bool,
    /// The `?` or similar, or 0.
    prefix: u8,
    /// 0 if there is none, `u8::MAX` if there are several.
    intermediate: u8,
}

impl Default for ModeTracker {
    fn default() -> Self {
        Self {
            modes: Modes::default(),
            state: State::Ground,
            params: [0; MAX_PARAMS],
            last_param: 0,
            in_details: false,
            prefix: 0,
            intermediate: 0,
        }
    }
}

impl ModeTracker {
    pub fn feed(&mut self, mut bytes: &[u8]) {
        loop {
            // Nearly all of the output is plain text.
            if self.state == State::Ground {
                let Some(escape) = memchr::memchr(ESC, bytes) else {
                    return;
                };
                bytes = &bytes[escape..];
            }
            let Some((byte, rest)) = bytes.split_first() else {
                return;
            };
            self.step(*byte);
            bytes = rest;
        }
    }

    fn step(&mut self, byte: u8) {
        self.state = match (self.state, byte) {
            (_, ESC) => State::Escape,
            // CAN and SUB cancel any sequence.
            (_, 0x18 | 0x1a) => State::Ground,
            (State::Ground, _) => State::Ground,

            (State::Osc, 0x07) => State::Ground,
            (State::Osc | State::Text, _) => self.state,

            // Other controls are obeyed without interrupting the sequence.
            (_, ..0x20 | 0x7f) => self.state,
            (State::CsiIgnore, 0x80..) => State::CsiIgnore,
            (_, 0x80..) => State::Ground,

            (State::Escape, b'[') => {
                self.params[0] = 0;
                self.last_param = 0;
                self.in_details = false;
                self.prefix = 0;
                self.intermediate = 0;
                State::CsiEntry
            }
            (State::Escape, b']') => State::Osc,
            (State::Escape, b'P' | b'X' | b'^' | b'_') => State::Text,
            (State::Escape | State::EscapeIntermediate, 0x20..=0x2f) => State::EscapeIntermediate,
            (State::Escape, _) => {
                match byte {
                    b'c' => self.modes = Modes::default(),
                    b'=' => self.modes.keypad = true,
                    b'>' => self.modes.keypad = false,
                    _ => {}
                }
                State::Ground
            }
            (State::EscapeIntermediate, _) => State::Ground,

            (State::CsiIgnore, 0x40..) => State::Ground,
            (State::CsiIgnore, _) => State::CsiIgnore,
            (_, 0x40..) => {
                self.dispatch(byte);
                State::Ground
            }
            (_, 0x20..=0x2f) => {
                self.intermediate = if self.intermediate == 0 {
                    byte
                } else {
                    u8::MAX
                };
                State::CsiIntermediate
            }
            (State::CsiEntry, b'<'..=b'?') => {
                self.prefix = byte;
                State::CsiParam
            }
            (State::CsiEntry | State::CsiParam, b'0'..=b';') => {
                self.param(byte);
                State::CsiParam
            }
            _ => State::CsiIgnore,
        };
    }

    fn param(&mut self, byte: u8) {
        match byte {
            b';' => {
                self.last_param = (self.last_param + 1).min(MAX_PARAMS);
                self.in_details = false;
                if let Some(param) = self.params.get_mut(self.last_param) {
                    *param = 0;
                }
            }
            b':' => self.in_details = true,
            digit if !self.in_details => {
                if let Some(param) = self.params.get_mut(self.last_param) {
                    *param = param
                        .saturating_mul(10)
                        .saturating_add(u16::from(digit - b'0'));
                }
            }
            _ => {}
        }
    }

    fn dispatch(&mut self, last: u8) {
        match (self.prefix, self.intermediate, last) {
            (b'?', 0, b'h' | b'l') => {
                let count = (self.last_param + 1).min(MAX_PARAMS);
                for mode in &self.params[..count] {
                    self.modes.set(*mode, last == b'h');
                }
            }
            (0, b'!', b'p') => self.modes.soft_reset(),
            _ => {}
        }
    }

    /// Whether what comes next does not belong to a sequence.
    pub fn is_between_sequences(&self) -> bool {
        self.state == State::Ground
    }

    /// Whether the program wants to know about the focus.
    pub fn reports_focus(&self) -> bool {
        let mut flags = FLAGS.iter().zip(self.modes.flags);
        flags.any(|((mode, _), on)| *mode == FOCUS && on)
    }

    /// The sequences that take a new terminal to these modes. The terminal
    /// shows nothing for them, and answers only the one for the focus.
    pub fn prelude(&self) -> String {
        let modes = &self.modes;
        let changed = FLAGS
            .iter()
            .zip(modes.flags)
            .filter(|((_, initial), on)| initial != on)
            .map(|((mode, _), on)| (*mode, on));
        let mut prelude = String::new();
        // The screen first, for the others to apply to it.
        for (mode, on) in std::iter::once((modes.alternate, true))
            .chain(changed)
            .chain([(modes.mouse, true), (modes.mouse_encoding, true)])
        {
            if mode != 0 {
                // Writing to a string cannot fail.
                let _ = write!(prelude, "\x1b[?{mode}{}", if on { 'h' } else { 'l' });
            }
        }
        if modes.keypad {
            prelude.push_str("\x1b=");
        }
        prelude
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after(chunks: &[&[u8]]) -> String {
        let mut tracker = ModeTracker::default();
        for chunk in chunks {
            tracker.feed(chunk);
        }
        tracker.prelude()
    }

    fn prelude(output: &str) -> String {
        after(&[output.as_bytes()])
    }

    #[test]
    fn a_new_terminal_needs_nothing() {
        assert_eq!(prelude(""), "");
        assert_eq!(prelude("olá\r\n\x1b[1;31mred\x1b[m\x1b[4h\x1b[2J"), "");
    }

    #[test]
    fn follows_modes_set_and_reset() {
        assert_eq!(prelude("a\x1b[?2004hb"), "\x1b[?2004h");
        assert_eq!(prelude("\x1b[?2004h\x1b[?2004l"), "");
        // On in a new terminal.
        assert_eq!(prelude("\x1b[?25l"), "\x1b[?25l");
        assert_eq!(prelude("\x1b[?25l\x1b[?25h"), "");
        assert_eq!(prelude("\x1b[?7l"), "\x1b[?7l");
        assert_eq!(prelude("\x1b="), "\x1b=");
        assert_eq!(prelude("\x1b[?66h"), "\x1b=");
        assert_eq!(prelude("\x1b=\x1b>"), "");
    }

    #[test]
    fn takes_several_modes_in_a_sequence() {
        assert_eq!(
            prelude("\x1b[?1;1049;25;2004h\x1b[?25;7l"),
            "\x1b[?1049h\x1b[?1h\x1b[?7l\x1b[?25l\x1b[?2004h"
        );
        // Empty ones, details after a colon, and more than the terminal takes.
        assert_eq!(prelude("\x1b[?;2004:1;h"), "\x1b[?2004h");
        assert_eq!(prelude("\x1b[?1:2004h"), "\x1b[?1h");
        let many = ";".repeat(MAX_PARAMS);
        assert_eq!(prelude(&format!("\x1b[?1{many}2004h")), "\x1b[?1h");
        assert_eq!(prelude("\x1b[?65537;4294967297h"), "");
    }

    #[test]
    fn finds_sequences_split_anywhere() {
        let output = "é\x1b[?1049;1h\x1b]0;título\x07\x1b[?25l\x1b=\x1b[?1002;1006h🚀\x1b[?2004h";
        let expected =
            "\x1b[?1049h\x1b[?1h\x1b[?25l\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b=".to_owned();
        let bytes = output.as_bytes();
        assert_eq!(after(&[bytes]), expected);
        for at in 0..=bytes.len() {
            let (start, end) = bytes.split_at(at);
            assert_eq!(after(&[start, end]), expected, "split at {at}");
        }
        let single: Vec<&[u8]> = bytes.chunks(1).collect();
        assert_eq!(after(&single), expected);
    }

    #[test]
    fn a_mouse_mode_takes_the_place_of_another() {
        assert_eq!(
            prelude("\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h"),
            "\x1b[?1003h\x1b[?1006h"
        );
        // Any of them turns it off.
        assert_eq!(prelude("\x1b[?1003h\x1b[?1000l"), "");
        assert_eq!(prelude("\x1b[?1016h\x1b[?1006l"), "");
    }

    #[test]
    fn the_alternate_screen_keeps_how_it_was_entered() {
        for mode in [47, 1047, 1049] {
            let enter = format!("\x1b[?{mode}h");
            assert_eq!(prelude(&enter), enter);
            for leave in [47, 1047, 1049] {
                assert_eq!(prelude(&format!("{enter}\x1b[?{leave}l")), "");
            }
        }
        assert_eq!(prelude("\x1b[?47h\x1b[?1049h"), "\x1b[?47h");
        assert_eq!(prelude("\x1b[?1049h\x1b[?1049l\x1b[?47h"), "\x1b[?47h");
    }

    #[test]
    fn resets_undo_modes() {
        let all = "\x1b[?1049h\x1b[?1;6;45;1004;2004h\x1b[?7;25l\x1b[?1003;1006h\x1b=";
        assert_eq!(prelude(&format!("{all}\x1bc")), "");
        assert_eq!(
            prelude(&format!("{all}\x1b[!p")),
            "\x1b[?1049h\x1b[?1003h\x1b[?1006h"
        );
    }

    #[test]
    fn leaves_out_what_makes_the_terminal_act() {
        assert_eq!(
            prelude("\x1b[?3h\x1b[?1048h\x1b[?2026h\x1b[c\x1b[6n\x1b[?2004$p\x1b[5n"),
            ""
        );
    }

    #[test]
    fn brings_the_focus_reports_back() {
        assert_eq!(prelude("\x1b[?1004h"), "\x1b[?1004h");
        assert_eq!(
            prelude("\x1b[?2004;1004h\x1b[?1003h"),
            "\x1b[?1004h\x1b[?2004h\x1b[?1003h"
        );
        for off in ["\x1b[?1004l", "\x1b[!p", "\x1bc"] {
            assert_eq!(prelude(&format!("\x1b[?1004h{off}")), "", "{off:?}");
        }
    }

    #[test]
    fn is_not_misled_by_what_only_looks_like_a_mode() {
        for output in [
            "[?2004h",
            "\x1b[2004h",
            "\x1b[>2004h",
            "\x1b[2004?h",
            "\x1b[?2004 h",
            "\x1b[? 2004h",
            // Cancelled, or interrupted by another sequence.
            "\x1b[?2004\x18h",
            "\x1b[?2004\x1b[mh",
            // Texts within sequences.
            "\x1b]0;=\x07",
            "\x1b]0;[?2004h\x1b\\",
            "\x1bP[?2004h\x07[?2004h\x1b\\",
            "\x1b_[?2004h\x1b\\",
            "\x1b(=",
            "\x1b[?!p",
        ] {
            assert_eq!(prelude(output), "", "{output:?}");
        }
        assert_eq!(prelude("\x1b[?2004h\x1b[?!p"), "\x1b[?2004h");
        // Controls do not interrupt a sequence.
        assert_eq!(prelude("\x1b[?20\r\n04h"), "\x1b[?2004h");
        // What follows a text counts again.
        assert_eq!(prelude("\x1b]0;x\x07\x1b[?1h"), "\x1b[?1h");
        assert_eq!(prelude("\x1b]0;x\x1b[?1h"), "\x1b[?1h");
        assert_eq!(prelude("\x1bPx\x18\x1b[?1h"), "\x1b[?1h");
    }

    #[test]
    fn tells_whether_a_sequence_is_open() {
        let mut tracker = ModeTracker::default();
        for (chunk, between) in [
            ("a\n", true),
            ("\x1b", false),
            ("[?25", false),
            ("\n", false),
            ("l", true),
            ("\x1b]0;a\n", false),
            ("\x07", true),
            ("\x1b(", false),
            ("B", true),
            ("\x1b[1\u{e9}", true),
        ] {
            tracker.feed(chunk.as_bytes());
            assert_eq!(tracker.is_between_sequences(), between, "{chunk:?}");
        }
    }
}
