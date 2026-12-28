//! Something that both the person and an agent may have to know.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "Kept")]
pub struct Text {
    /// Portuguese, for the person.
    pub pt: String,
    /// English, for an agent.
    pub en: String,
}

/// Engines that had no agents to tell kept only the first one.
#[derive(Deserialize)]
#[serde(untagged)]
enum Kept {
    Old(String),
    Both { pt: String, en: String },
}

impl From<Kept> for Text {
    fn from(kept: Kept) -> Self {
        match kept {
            Kept::Old(text) => text.into(),
            Kept::Both { pt, en } => Self { pt, en },
        }
    }
}

/// What another program said, as it is.
impl From<String> for Text {
    fn from(text: String) -> Self {
        Self {
            pt: text.clone(),
            en: text,
        }
    }
}

pub fn say(pt: impl Into<String>, en: impl Into<String>) -> Text {
    let (pt, en) = (pt.into(), en.into());
    Text { pt, en }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_an_older_engine_kept_is_understood() {
        let old: Text = serde_json::from_str(r#""a""#).unwrap();
        assert_eq!(old, say("a", "a"));
        let new = say("a", "b");
        let kept = serde_json::to_string(&new).unwrap();
        assert_eq!(serde_json::from_str::<Text>(&kept).unwrap(), new);
    }
}
