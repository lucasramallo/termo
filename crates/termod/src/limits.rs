//! The limits of the plan of an agent, as its sessions tell them. Rules only:
//! nothing here reads or writes.

// Nobody reports there yet.
#![cfg_attr(windows, allow(dead_code))]

use serde_json::Value;

use crate::protocol::{AgentLimits, AgentName, LimitWindow};

/// Agents have two or three. Only bounds the memory.
pub const MAX_WINDOWS: usize = 16;

/// Bytes of the name of a window.
const MAX_KIND: usize = 64;

const MAX_PERCENT: f64 = 10_000.0;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;

/// No window is this long. The one that is renewed last wins, so a wrong time
/// far away would never leave.
const MAX_AHEAD_MS: u64 = 400 * DAY_MS;

/// Two times closer than this are the same renewal: the fraction of a second
/// changes from one answer to the next.
const SAME_RENEWAL_MS: u64 = 60 * 1000;

/// The windows that Claude Code tells, without those that make no sense: one of
/// them would make the engine refuse the others too.
pub fn from_claude(windows: &Value, now: u64) -> Vec<LimitWindow> {
    let mut good: Vec<LimitWindow> = Vec::new();
    for window in windows.as_array().into_iter().flatten().filter_map(window) {
        let repeated = good.iter().any(|other| other.kind == window.kind);
        if !repeated && has_sense(&window, now) && good.len() < MAX_WINDOWS {
            good.push(window);
        }
    }
    good
}

fn window(value: &Value) -> Option<LimitWindow> {
    let kind = value["kind"].as_str()?;
    let resets_at = match &value["resetsAt"] {
        Value::Null => None,
        time => Some(parse_time(time.as_str()?)?),
    };
    Some(LimitWindow {
        minutes: match kind {
            "five_hour" => Some(5 * 60),
            "seven_day" => Some(7 * 24 * 60),
            _ => None,
        },
        kind: kind.into(),
        percent_used: value["percentUsed"].as_f64()?,
        resets_at,
    })
}

fn has_sense(window: &LimitWindow, now: u64) -> bool {
    (1..=MAX_KIND).contains(&window.kind.len())
        && !window.kind.contains(char::is_control)
        && (0.0..=MAX_PERCENT).contains(&window.percent_used)
        && window.resets_at.is_none_or(|at| at <= now + MAX_AHEAD_MS)
}

/// Whether a report can be used, as a whole.
pub fn is_valid(windows: &[LimitWindow], now: u64) -> bool {
    let kinds = || windows.iter().map(|window| &window.kind);
    (1..=MAX_WINDOWS).contains(&windows.len())
        && windows.iter().all(|window| has_sense(window, now))
        && kinds()
            .enumerate()
            .all(|(at, kind)| kinds().take(at).all(|other| other != kind))
}

/// Adds a valid report. The sessions of an agent have the same limits, and each
/// one knows only what its last answer said. Returns whether it told anything.
pub fn merge(
    limits: &mut Vec<AgentLimits>,
    agent: AgentName,
    windows: Vec<LimitWindow>,
    now: u64,
) -> bool {
    let known = limits.iter().position(|limits| limits.agent == agent);
    let mut merged = known.map_or_else(Vec::new, |at| limits[at].windows.clone());
    // Without a renewal nobody could tell that these are old.
    merged.retain(|old| {
        old.resets_at.is_some() || windows.iter().any(|window| window.kind == old.kind)
    });
    let reported: Vec<String> = windows.iter().map(|window| window.kind.clone()).collect();
    let mut news = false;
    for window in windows {
        match merged.iter_mut().find(|old| old.kind == window.kind) {
            None => {
                merged.push(window);
                news = true;
            }
            Some(old) => {
                if let Some(window) = newer(old, window, now) {
                    *old = window;
                    news = true;
                }
            }
        }
    }
    if !news {
        return false;
    }
    if merged.len() > MAX_WINDOWS {
        merged.retain(|window| reported.contains(&window.kind));
    }
    merged.sort_by_key(|window| (window.minutes.unwrap_or(u32::MAX), window.kind.clone()));
    let merged = AgentLimits {
        agent,
        windows: merged,
        read_at: now,
    };
    match known {
        Some(at) => limits[at] = merged,
        None => limits.push(merged),
    }
    true
}

/// What is known after another report about the same window. `None` if that is
/// from before the last renewal.
fn newer(old: &LimitWindow, new: LimitWindow, now: u64) -> Option<LimitWindow> {
    let resets_at = match (old.resets_at, new.resets_at) {
        (Some(before), Some(after)) if after > before.saturating_add(SAME_RENEWAL_MS) => {
            return Some(new);
        }
        (Some(before), Some(after)) if before > after.saturating_add(SAME_RENEWAL_MS) => {
            return None;
        }
        (Some(before), Some(after)) => before.max(after),
        (Some(before), None) if before > now => before,
        // Nothing tells whether it is the same one.
        _ => return Some(new),
    };
    Some(LimitWindow {
        percent_used: old.percent_used.max(new.percent_used),
        resets_at: Some(resets_at),
        ..new
    })
}

/// Milliseconds since the Unix epoch of a time such as
/// `2026-12-28T18:00:00.123Z` or `2026-12-28T15:00:00-03:00`. `None` if it is
/// another thing, has no offset or is before 1970.
fn parse_time(text: &str) -> Option<u64> {
    let bytes = text.as_bytes();
    let (date_time, rest) = bytes.split_at_checked(19)?;
    let marks = [(4, b'-'), (7, b'-'), (13, b':'), (16, b':')];
    let separated = matches!(date_time[10], b'T' | b't' | b' ');
    if !separated || marks.iter().any(|(at, mark)| date_time[*at] != *mark) {
        return None;
    }
    let year = number(&date_time[..4])?;
    let month = number(&date_time[5..7])?;
    let day = number(&date_time[8..10])?;
    let hour = number(&date_time[11..13])?;
    let minute = number(&date_time[14..16])?;
    let second = number(&date_time[17..19])?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + i64::from(leap),
        _ => return None,
    };
    // A second 60 is a leap one.
    if !(1..=days_in_month).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    let (millis, zone) = match rest.split_first() {
        Some((b'.' | b',', rest)) => {
            let len = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
            let (fraction, zone) = rest.split_at(len);
            if fraction.is_empty() {
                return None;
            }
            let digits = fraction.iter().chain(b"00").take(3);
            let millis = digits.fold(0, |sum, digit| sum * 10 + i64::from(digit - b'0'));
            (millis, zone)
        }
        _ => (0, rest),
    };
    let offset = match zone {
        b"Z" | b"z" => 0,
        [sign @ (b'+' | b'-'), zone @ ..] => {
            let (hours, minutes) = match zone {
                [_, _] => (number(zone)?, 0),
                [_, _, b':', _, _] => (number(&zone[..2])?, number(&zone[3..])?),
                [_, _, _, _] => (number(&zone[..2])?, number(&zone[2..])?),
                _ => return None,
            };
            if hours > 23 || minutes > 59 {
                return None;
            }
            let offset = hours * 60 + minutes;
            if *sign == b'-' { -offset } else { offset }
        }
        _ => return None,
    };

    let minutes = (days_since_epoch(year, month, day) * 24 + hour) * 60 + minute - offset;
    u64::try_from((minutes * 60 + second) * 1000 + millis).ok()
}

fn number(digits: &[u8]) -> Option<i64> {
    digits.iter().try_fold(0, |sum, digit| {
        digit
            .is_ascii_digit()
            .then(|| sum * 10 + i64::from(digit - b'0'))
    })
}

/// Of the Gregorian calendar. Years start in March, so that the leap day is the
/// last one.
fn days_since_epoch(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let leap_days = year.div_euclid(4) - year.div_euclid(100) + year.div_euclid(400);
    // From 0000-03-01 to 1970-01-01.
    year * 365 + leap_days + day_of_year - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HOUR: u64 = 60 * 60 * 1000;
    const NOW: u64 = 1_798_480_800_000;

    fn window(kind: &str, percent_used: f64, resets_at: Option<u64>) -> LimitWindow {
        LimitWindow {
            minutes: None,
            kind: kind.into(),
            percent_used,
            resets_at,
        }
    }

    #[test]
    fn times_are_parsed() {
        for (text, expected) in [
            ("1970-01-01T00:00:00Z", 0),
            ("2000-02-29T12:00:00Z", 951_825_600_000),
            ("2026-12-28T18:00:00Z", NOW),
            ("2026-12-28t18:00:00z", NOW),
            ("2026-12-28 18:00:00+00:00", NOW),
            ("2026-12-28T15:00:00-03:00", NOW),
            ("2026-12-28T23:30:00+0530", NOW),
            ("2026-12-29T03:00:00+09", NOW),
            ("2026-12-28T18:00:00.5Z", NOW + 500),
            ("2026-12-28T18:00:00.123987Z", NOW + 123),
            ("2026-12-31T23:59:60Z", 1_798_761_600_000),
        ] {
            assert_eq!(parse_time(text), Some(expected), "{text}");
        }
        for text in [
            "",
            "2026-12-28",
            "2026-12-28T18:00:00",
            "2026-12-28T18:00Z",
            "2026-13-28T18:00:00Z",
            "2026-00-28T18:00:00Z",
            "2026-02-29T18:00:00Z",
            "2100-02-29T18:00:00Z",
            "2026-12-28T24:00:00Z",
            "2026-12-28T18:60:00Z",
            "2026-12-28T18:00:00.Z",
            "2026-12-28T18:00:00Zx",
            "2026-12-28T18:00:00+3",
            "2026-12-28T18:00:00+03:0",
            "2026-12-28T18:00:00+99:00",
            "+026-12-28T18:00:00Z",
            "2026-12-28T18:00:0éZ",
            "1969-12-31T23:59:59Z",
        ] {
            assert_eq!(parse_time(text), None, "{text}");
        }
    }

    #[test]
    fn the_list_of_claude_code_is_normalised() {
        let list = json!([
            {"kind": "five_hour", "percentUsed": 23.5, "resetsAt": "2026-12-28T18:00:00Z"},
            {"kind": "seven_day", "percentUsed": 101, "more": 1},
            {"kind": "seven_day_opus", "percentUsed": 0, "resetsAt": null},
            {"kind": "bad_time", "percentUsed": 1, "resetsAt": "tomorrow"},
            {"kind": "bad_type", "percentUsed": 1, "resetsAt": 5},
            {"kind": "no_percent"},
            {"kind": "five_hour", "percentUsed": 99, "resetsAt": "2026-12-28T18:00:00Z"},
            {"kind": "far", "percentUsed": 1, "resetsAt": "2099-01-01T00:00:00Z"},
            {"kind": "negative", "percentUsed": -1},
            {"kind": "x".repeat(65), "percentUsed": 1},
            {"kind": "", "percentUsed": 1},
            {"percentUsed": 1},
            7,
        ]);
        assert_eq!(
            json!(from_claude(&list, NOW)),
            json!([
                {"minutes": 300, "kind": "five_hour", "percentUsed": 23.5, "resetsAt": NOW},
                {"minutes": 10080, "kind": "seven_day", "percentUsed": 101.0, "resetsAt": null},
                {"minutes": null, "kind": "seven_day_opus", "percentUsed": 0.0, "resetsAt": null},
            ])
        );
        for other in [json!(null), json!({}), json!([]), json!("x")] {
            assert_eq!(from_claude(&other, NOW), []);
        }
        let many = (0..1000).map(|at| json!({"kind": at.to_string(), "percentUsed": 1}));
        let many = from_claude(&many.collect(), NOW);
        assert_eq!(many.len(), MAX_WINDOWS);
        assert!(is_valid(&many, NOW));
    }

    #[test]
    fn reports_that_make_no_sense_are_not_valid() {
        let good = window("a", 1.0, Some(NOW));
        assert!(is_valid(&[good.clone(), window("b", 1.0, None)], NOW));
        let many: Vec<_> = (0..=MAX_WINDOWS)
            .map(|at| window(&at.to_string(), 1.0, None))
            .collect();
        for bad in [
            &[][..],
            &many,
            &[good.clone(), good.clone()],
            &[window("a", f64::NAN, None)],
            &[window("a\n", 1.0, None)],
            &[window("a", 1.0, Some(u64::MAX))],
        ] {
            assert!(!is_valid(bad, NOW), "{bad:?}");
        }
    }

    #[test]
    fn sessions_are_merged() {
        let later = NOW + HOUR;
        // What was known, what comes and what is known then, if it changed.
        let cases = [
            // The same renewal, give or take what changes between answers.
            (
                (40.0, Some(later)),
                (30.0, Some(later)),
                Some((40.0, Some(later))),
            ),
            (
                (40.0, Some(later)),
                (50.0, Some(later)),
                Some((50.0, Some(later))),
            ),
            (
                (40.0, Some(later)),
                (30.0, Some(later + 900)),
                Some((40.0, Some(later + 900))),
            ),
            // The next one, and one from before.
            (
                (90.0, Some(later)),
                (2.0, Some(later + HOUR)),
                Some((2.0, Some(later + HOUR))),
            ),
            ((2.0, Some(later + HOUR)), (90.0, Some(later)), None),
            // Unknown renewals.
            ((40.0, Some(later)), (30.0, None), Some((40.0, Some(later)))),
            ((40.0, Some(NOW - 1)), (0.0, None), Some((0.0, None))),
            ((40.0, None), (30.0, Some(later)), Some((30.0, Some(later)))),
            ((40.0, None), (30.0, None), Some((30.0, None))),
        ];
        for (old, new, expected) in cases {
            let mut limits = Vec::new();
            let first = vec![window("a", old.0, old.1)];
            assert!(merge(&mut limits, AgentName::Claude, first, 1));
            let second = vec![window("a", new.0, new.1)];
            let news = merge(&mut limits, AgentName::Claude, second, NOW);
            assert_eq!(news, expected.is_some(), "{old:?} {new:?}");
            let (percent, resets) = expected.unwrap_or(old);
            assert_eq!(limits.len(), 1);
            assert_eq!(limits[0].windows, [window("a", percent, resets)]);
            assert_eq!(limits[0].read_at, if news { NOW } else { 1 });
        }
    }

    #[test]
    fn windows_that_are_not_told_again_stay_while_they_can_be_dated() {
        let mut limits = Vec::new();
        let dated = window("dated", 1.0, Some(NOW - 1));
        let undated = window("undated", 1.0, None);
        merge(
            &mut limits,
            AgentName::Claude,
            vec![undated, dated.clone()],
            1,
        );
        let new = window("new", 1.0, None);
        merge(&mut limits, AgentName::Claude, vec![new.clone()], NOW);
        assert_eq!(limits[0].windows, [dated, new]);

        for turn in 0..10 {
            let many = (0..MAX_WINDOWS).map(|at| window(&format!("{turn}-{at}"), 1.0, Some(NOW)));
            merge(&mut limits, AgentName::Claude, many.collect(), NOW);
            assert!(limits[0].windows.len() <= MAX_WINDOWS);
        }
    }
}
