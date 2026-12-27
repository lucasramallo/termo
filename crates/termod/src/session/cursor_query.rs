//! The question a Windows pseudo console asks when it starts.

use std::borrow::Cow;

const QUERY: &[u8] = b"\x1b[6n";

/// "The cursor is at the first row and column", as in a new terminal.
const REPLY: &[u8] = b"\x1b[1;1R";

/// Takes the first cursor position query out of the output. Were it left there,
/// a window showing the session live would answer it a second time.
#[derive(Debug, Default)]
pub struct CursorQuery {
    /// How much of the query the output seen so far ends with.
    matched: usize,
    found: bool,
}

impl CursorQuery {
    /// Returns the output to show and, if the query ended in `chunk`, the reply
    /// to it. The beginning of a possible query is held back until the next call.
    pub fn filter<'a>(&mut self, chunk: &'a [u8]) -> (Cow<'a, [u8]>, Option<&'static [u8]>) {
        if self.found {
            return (Cow::Borrowed(chunk), None);
        }
        let mut data = QUERY[..self.matched].to_vec();
        data.extend_from_slice(chunk);
        if let Some(at) = data.windows(QUERY.len()).position(|part| part == QUERY) {
            self.found = true;
            data.drain(at..at + QUERY.len());
            return (Cow::Owned(data), Some(REPLY));
        }
        self.matched = (1..QUERY.len())
            .rev()
            .find(|len| data.ends_with(&QUERY[..*len]))
            .unwrap_or(0);
        data.truncate(data.len() - self.matched);
        (Cow::Owned(data), None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(chunks: &[&[u8]]) -> (Vec<u8>, usize) {
        let mut query = CursorQuery::default();
        let mut shown = Vec::new();
        let mut asked = 0;
        for chunk in chunks {
            let (visible, reply) = query.filter(chunk);
            shown.extend_from_slice(&visible);
            asked += usize::from(reply.is_some());
        }
        (shown, asked)
    }

    #[test]
    fn removes_and_reports_only_the_first_query() {
        assert_eq!(
            run(&[b"a\x1b[6nb\x1b[6n", b"\x1b[6nc"]),
            (b"ab\x1b[6n\x1b[6nc".to_vec(), 1)
        );
    }

    #[test]
    fn finds_a_query_split_between_reads() {
        assert_eq!(run(&[b"a\x1b", b"[", b"6", b"nb"]), (b"ab".to_vec(), 1));
        assert_eq!(run(&[b"\x1b\x1b[", b"6n"]), (b"\x1b".to_vec(), 1));
    }

    #[test]
    fn keeps_everything_else() {
        assert_eq!(
            run(&[b"\x1b[", b"6m\x1b[6", b";1H", b"x"]),
            (b"\x1b[6m\x1b[6;1Hx".to_vec(), 0)
        );
    }
}
