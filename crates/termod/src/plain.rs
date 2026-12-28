//! What a program printed in a terminal, as text to read.

/// Only the last `lines`, and at most `max` bytes of them.
pub fn tail(output: &[u8], lines: usize, max: usize) -> String {
    let text = strip(output);
    let text = text.trim_end_matches('\n');
    let start = text.rmatch_indices('\n').nth(lines - 1);
    let text = &text[start.map_or(0, |(at, _)| at + 1)..];
    if text.len() <= max {
        return text.into();
    }
    let mut cut = text.len() - max;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    // From the start of a line, unless it is a single one.
    let line = text[cut..].find('\n').map_or(cut, |end| cut + end + 1);
    format!("[...]\n{}", &text[line..])
}

/// Without what moves the cursor, colors the text or asks the terminal
/// something. A line that was written over shows as it was left.
fn strip(output: &[u8]) -> String {
    let output = String::from_utf8_lossy(output);
    let mut text = String::with_capacity(output.len());
    let mut chars = output.chars().peekable();
    // Where the line begins, and whether the next character writes over it.
    let (mut line, mut returned) = (0, false);
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    // Parameters, and then the one that ends it.
                    while chars.next_if(|c| matches!(c, ' '..='?')).is_some() {}
                    chars.next_if(|c| matches!(c, '@'..='~'));
                }
                Some(']' | 'P' | 'X' | '^' | '_') => {
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' || (c == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                Some(' '..='/') => {
                    while chars.next_if(|c| matches!(c, ' '..='/')).is_some() {}
                    chars.next();
                }
                _ => {}
            },
            '\n' => {
                text.push('\n');
                (line, returned) = (text.len(), false);
            }
            '\r' => returned = true,
            '\u{8}' => {
                if text.len() > line {
                    text.pop();
                }
            }
            '\t' => text.push('\t'),
            c if c.is_control() => {}
            c => {
                if std::mem::take(&mut returned) {
                    text.truncate(line);
                }
                text.push(c);
            }
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sequences_are_left_out() {
        for (output, expected) in [
            ("a\r\nb\r\n", "a\nb"),
            ("\x1b[1;31mred\x1b[0m \x1b[?25lx", "red x"),
            ("\x1b]0;title\x07a\x1b]8;;http://b\x1b\\c", "ac"),
            ("\x1bPq#0\x1b\\a\x1b(Bb\x1b=c", "abc"),
            ("10%\r50%\r100%\ndone", "100%\ndone"),
            ("ab\x08c\x07", "ac"),
            ("a\tb", "a\tb"),
            // Cut in the middle.
            ("a\x1b[3", "a"),
            ("a\x1b]0;t", "a"),
            ("", ""),
        ] {
            assert_eq!(tail(output.as_bytes(), 200, 1000), expected, "{output:?}");
        }
        assert_eq!(tail(b"a\xffb", 200, 1000), "a\u{fffd}b");
    }

    #[test]
    fn only_the_end_is_kept() {
        assert_eq!(tail(b"1\n2\n3\n", 2, 1000), "2\n3");
        assert_eq!(tail(b"1\n2\n3\n", 3, 1000), "1\n2\n3");
        assert_eq!(tail(b"111\n222\n333\n", 9, 8), "[...]\n222\n333");
        assert_eq!(tail(b"111\n222\n333\n", 9, 6), "[...]\n333");
        assert_eq!(tail("ééé".as_bytes(), 9, 3), "[...]\né");
    }
}
