//! What the agent of a session is doing, worked out from what its hooks tell.
//! Rules only: nothing here reads or writes.

// Nobody reports there yet.
#![cfg_attr(windows, allow(dead_code))]

use serde::{Deserialize, Serialize};

use crate::protocol::{AgentName, AgentStatus};

/// Characters of a detail, all in one line.
pub const MAX_DETAIL: usize = 200;

/// Bytes of any other text in an event. Real ones are much shorter.
const MAX_ID: usize = 512;

/// More than an agent ever asks at once. Only bounds the memory.
const MAX_REQUESTS: usize = 64;

const EXIT_PLAN: &str = "ExitPlanMode";

/// One run of a hook, already reduced by `termod hook`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvent {
    /// Of the hook.
    pub name: String,
    /// The `session_id` of the agent.
    pub conversation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent: Option<String>,
    /// For an elicitation, the server that asks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_use: Option<String>,
    /// Hash of the input of the tool, to match a request with its outcome.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notification: Option<String>,
    /// Still running when the answer ended.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagents: Option<u32>,
    /// Other tasks still running when the answer ended.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background: Option<u32>,
}

impl AgentEvent {
    /// Whether the texts, other than the detail, have a sensible size.
    pub fn is_valid(&self) -> bool {
        let optional = [
            &self.subagent,
            &self.tool,
            &self.tool_use,
            &self.input,
            &self.notification,
        ];
        [&self.name, &self.conversation]
            .into_iter()
            .chain(optional.into_iter().flatten())
            .all(|text| text.len() <= MAX_ID)
    }

    /// Whether an agent that was not known yet may be introduced by this. The
    /// others are about something that is over, or mean nothing here.
    fn introduces(&self) -> bool {
        match self.name.as_str() {
            "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse"
            | "PostToolUseFailure" | "PermissionRequest" | "PermissionDenied" | "Elicitation"
            | "ElicitationResult" | "Stop" | "StopFailure" | "Interrupt" => true,
            "Notification" => self.is_permission_prompt(),
            _ => false,
        }
    }

    fn is_permission_prompt(&self) -> bool {
        self.notification.as_deref() == Some("permission_prompt")
    }

    /// Whether the tool is a question to the person. It has notices of its own
    /// for the answer, unlike a permission.
    pub fn is_question(&self) -> bool {
        matches!(
            self.tool.as_deref(),
            Some("AskUserQuestion" | EXIT_PLAN | "request_user_input")
        )
    }
}

/// Text from an agent as it can be shown: one line, limited, and without
/// characters that would hide or reorder a part of it.
pub fn one_line(text: &str) -> Option<String> {
    let mut line = String::new();
    let mut len = 0;
    for word in text
        .split(|c: char| c.is_whitespace() || c.is_control())
        .map(|word| word.chars().filter(|c| !is_invisible(*c)))
    {
        let mut word = word.peekable();
        if word.peek().is_none() {
            continue;
        }
        let space = (len > 0).then_some(' ');
        for c in space.into_iter().chain(word) {
            if len == MAX_DETAIL {
                line.pop();
                line.push('…');
                return Some(line);
            }
            line.push(c);
            len += 1;
        }
    }
    (len > 0).then_some(line)
}

/// Whether a person who reads a text may miss the character, or take it for
/// another one. Stricter than what is only shown: an emoji may have some of these.
pub fn is_hidden(c: char) -> bool {
    c.is_control()
        || (c.is_whitespace() && c != ' ')
        || is_invisible(c)
        || matches!(c, '\u{34f}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}'
            | '\u{180b}'..='\u{180f}' | '\u{200c}' | '\u{200d}' | '\u{2800}' | '\u{3164}'
            | '\u{fe00}'..='\u{fe0f}' | '\u{ffa0}' | '\u{fff9}'..='\u{fffb}'
            | '\u{1d173}'..='\u{1d17a}' | '\u{e0000}'..='\u{e0fff}')
}

/// Also those that change the order of the others.
pub fn is_invisible(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}' | '\u{200e}' | '\u{200f}'
        | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}'
        | '\u{e0000}'..='\u{e007f}')
}

/// Whether what was typed is a key that answers a permission.
fn is_answer(agent: AgentName, input: &[u8]) -> bool {
    match input {
        [b'\r' | 0x1b | b'0'..=b'9'] => true,
        // The shortcuts of its options, unless the person changed them.
        [b'y' | b'a' | b'p' | b'd' | b'n' | b'c' | b'r'] => agent == AgentName::Codex,
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum Kind {
    Permission,
    Question,
    Elicitation,
}

/// Something the agent asked and that was not resolved yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Request {
    kind: Kind,
    subagent: Option<String>,
    tool: Option<String>,
    tool_use: Option<String>,
    input: Option<String>,
    detail: Option<String>,
    /// Only for permissions: the person pressed a key that answers it. Kept,
    /// because the key may have done something else.
    answered: bool,
}

impl Request {
    fn new(kind: Kind, event: &AgentEvent) -> Self {
        Self {
            kind,
            subagent: event.subagent.clone(),
            tool: event.tool.clone(),
            tool_use: event.tool_use.clone(),
            input: event.input.clone(),
            detail: event.detail.as_deref().and_then(one_line),
            answered: false,
        }
    }

    /// Whether `event` is about this request.
    fn matches(&self, event: &AgentEvent) -> bool {
        let same_tool = self.subagent == event.subagent && self.tool == event.tool;
        match self.kind {
            // The request does not say which use of the tool it is about.
            Kind::Permission => same_tool && self.input == event.input,
            // Without an id if only its permission was noticed.
            Kind::Question => {
                same_tool && (self.tool_use == event.tool_use || self.tool_use.is_none())
            }
            // Only some have an id.
            Kind::Elicitation => {
                same_tool
                    && (self.tool_use == event.tool_use
                        || self.tool_use.is_none()
                        || event.tool_use.is_none())
            }
        }
    }
}

/// The agent that owns a session. The next engine gets it as it is.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Activity {
    name: AgentName,
    conversation: String,
    /// The one before, whose last events may still come.
    previous: Option<String>,
    /// The conversation is over, and the process may start another.
    ended: bool,
    /// What it would be doing without the requests.
    status: AgentStatus,
    detail: Option<String>,
    /// The use of a tool that `detail` is about.
    detail_of: Option<String>,
    /// From the oldest to the newest.
    requests: Vec<Request>,
    /// Tasks that it left running when its answer ended, and `status` is only
    /// about them.
    #[serde(default)]
    left: u32,
    /// All of those are servers, which are not to be waited for.
    #[serde(default)]
    only_servers: bool,
}

impl Activity {
    /// `None` if an agent cannot begin with this event. It still has to be
    /// [applied](Self::apply).
    pub fn new(name: AgentName, event: &AgentEvent) -> Option<Self> {
        event.introduces().then(|| Self {
            name,
            conversation: event.conversation.clone(),
            previous: None,
            ended: false,
            status: AgentStatus::Working,
            detail: None,
            detail_of: None,
            requests: Vec::new(),
            left: 0,
            only_servers: false,
        })
    }

    /// What to show, if anything.
    pub fn current(&self) -> Option<(AgentName, AgentStatus, Option<String>)> {
        if self.ended {
            return None;
        }
        // The oldest one is what the agent has on screen.
        Some(match self.open_requests().next() {
            Some(request) => (self.name, AgentStatus::Needs, request.detail.clone()),
            None if self.left > 0 && self.only_servers => (self.name, AgentStatus::Done, None),
            None => (self.name, self.status, self.detail.clone()),
        })
    }

    pub fn name(&self) -> AgentName {
        self.name
    }

    /// The one that is open, if any.
    pub fn conversation(&self) -> Option<&str> {
        (!self.ended).then_some(self.conversation.as_str())
    }

    /// Tasks that keep it from being done.
    pub fn left(&self) -> u32 {
        self.left
    }

    /// Tells whether all that it left running are servers.
    pub fn set_only_servers(&mut self, only: bool) {
        self.only_servers = only && self.left > 0;
    }

    /// Returns whether the agent asked for something new.
    pub fn apply(&mut self, event: &AgentEvent) -> bool {
        if !self.follows(event) {
            return false;
        }
        match event.name.as_str() {
            "SessionStart" => {
                self.requests.clear();
                self.set(AgentStatus::Idle, None);
            }
            "UserPromptSubmit" => {
                self.finish_requests(event);
                self.set(AgentStatus::Working, None);
            }
            "PreToolUse" => return self.tool_started(event),
            "PostToolUse" | "PostToolUseFailure" | "PermissionDenied" | "ElicitationResult" => {
                self.requests.retain(|request| !request.matches(event));
                // Hooks run at the same time, so this may come after the end of
                // the turn. In another turn, the start of the tool came before.
                if self.status != AgentStatus::Working && event.subagent.is_none() {
                    return false;
                }
                // Other tools may still be running.
                let detail = self.detail.take();
                let detail =
                    detail.filter(|_| self.detail_of.is_some() && self.detail_of != event.tool_use);
                let detail_of = self.detail_of.take().filter(|_| detail.is_some());
                self.set(AgentStatus::Working, detail.as_deref());
                self.detail_of = detail_of;
            }
            // The question itself was already noticed, unless that was lost.
            "PermissionRequest" if event.is_question() => {
                let noticed = self.requests.iter().any(|request| {
                    request.kind == Kind::Question
                        && request.subagent == event.subagent
                        && request.tool == event.tool
                });
                self.status = AgentStatus::Working;
                return !noticed && self.ask(Request::new(Kind::Question, event));
            }
            "PermissionRequest" => {
                self.status = AgentStatus::Working;
                return self.ask(Request::new(Kind::Permission, event));
            }
            "Elicitation" => {
                self.status = AgentStatus::Working;
                return self.ask(Request::new(Kind::Elicitation, event));
            }
            "Notification" if event.is_permission_prompt() => return self.still_waiting(event),
            "SubagentStop" => self.finish_requests_of(event.subagent.as_ref()),
            "Stop" => self.stopped(event),
            "StopFailure" => {
                self.finish_requests(event);
                if event.subagent.is_none() {
                    self.set(AgentStatus::Failed, event.detail.as_deref());
                }
            }
            "Interrupt" => {
                self.finish_requests(event);
                self.set(AgentStatus::Idle, None);
            }
            "SessionEnd" => {
                self.requests.clear();
                self.ended = true;
            }
            _ => {}
        }
        false
    }

    /// The person typed something, which may answer what the agent has on
    /// screen, if that is a permission: the questions tell when it happens.
    /// Agents do not tell when that happens, only when the tool is done.
    pub fn answer(&mut self, input: &[u8]) {
        if !is_answer(self.name, input) {
            return;
        }
        let oldest = self.requests.iter_mut().find(|request| !request.answered);
        if let Some(request) = oldest.filter(|request| request.kind == Kind::Permission) {
            request.answered = true;
            self.set(AgentStatus::Working, Some("Respondido"));
        }
    }

    /// Whether the event is of the current conversation, which may have changed
    /// without the process doing so.
    fn follows(&mut self, event: &AgentEvent) -> bool {
        // Something of a conversation that is over may come late.
        let resumes = matches!(event.name.as_str(), "SessionStart" | "UserPromptSubmit");
        if self.conversation == event.conversation {
            if self.ended && !resumes {
                return false;
            }
        } else {
            let left = self.previous.as_ref() == Some(&event.conversation);
            if !event.introduces() || (left && !resumes) {
                return false;
            }
            let old = std::mem::replace(&mut self.conversation, event.conversation.clone());
            self.previous = Some(old);
            self.requests.clear();
            self.set(AgentStatus::Working, None);
        }
        self.ended = false;
        true
    }

    fn set(&mut self, status: AgentStatus, detail: Option<&str>) {
        self.status = status;
        self.detail = detail.and_then(one_line);
        self.detail_of = None;
        (self.left, self.only_servers) = (0, false);
    }

    fn open_requests(&self) -> impl Iterator<Item = &Request> {
        self.requests.iter().filter(|request| !request.answered)
    }

    fn ask(&mut self, request: Request) -> bool {
        let same = |other: &Request| {
            other.kind == request.kind
                && other.subagent == request.subagent
                && other.tool == request.tool
                && other.tool_use == request.tool_use
                && other.input == request.input
        };
        if let Some(at) = self.requests.iter().position(same) {
            if !self.requests[at].answered {
                return false;
            }
            // Asked again, so now it is the newest.
            self.requests.remove(at);
        }
        if self.requests.len() == MAX_REQUESTS {
            self.requests.remove(0);
        }
        self.requests.push(request);
        true
    }

    fn tool_started(&mut self, event: &AgentEvent) -> bool {
        // No hook tells that a plan was refused. While the agent waits for the
        // answer it does nothing else, so this is what tells.
        self.requests.retain(|request| {
            request.tool.as_deref() != Some(EXIT_PLAN)
                || request.subagent != event.subagent
                || request.tool_use == event.tool_use
        });
        if event.is_question() {
            self.set(AgentStatus::Working, None);
            return self.ask(Request::new(Kind::Question, event));
        }
        self.set(AgentStatus::Working, event.detail.as_deref());
        self.detail_of.clone_from(&event.tool_use);
        false
    }

    /// The agent says that a permission has been waiting for a while.
    fn still_waiting(&mut self, event: &AgentEvent) -> bool {
        if self.open_requests().next().is_some() {
            return false;
        }
        self.status = AgentStatus::Working;
        let permission = |request: &Request| request.kind == Kind::Permission;
        if let Some(at) = self.requests.iter().rposition(permission) {
            // The key did not answer it.
            self.requests[at].answered = false;
            return true;
        }
        // Some permissions have no other notice, like those to use the network.
        let mut request = Request::new(Kind::Permission, event);
        request.detail = Some("Pedido de permissão".into());
        self.ask(request)
    }

    fn stopped(&mut self, event: &AgentEvent) {
        let subagents = event.subagents.unwrap_or(0);
        if event.subagent.is_some() {
            return self.finish_requests(event);
        }
        if subagents > 0 {
            // They go on by themselves, and so do their requests.
            self.requests.retain(|request| request.subagent.is_some());
            let detail: String = match subagents {
                1 => "1 subagent em andamento".into(),
                count => format!("{count} subagents em andamento"),
            };
            return self.set(AgentStatus::Working, Some(&detail));
        }
        self.requests.clear();
        // The agent goes on by itself when they end, and stops again.
        let left = event.background.unwrap_or(0);
        let detail: String = match left {
            0 => return self.set(AgentStatus::Done, None),
            1 => "1 tarefa em segundo plano".into(),
            count => format!("{count} tarefas em segundo plano"),
        };
        self.set(AgentStatus::Working, Some(&detail));
        self.left = left;
    }

    /// Those of everybody, unless the event is about a subagent.
    fn finish_requests(&mut self, event: &AgentEvent) {
        match &event.subagent {
            Some(_) => self.finish_requests_of(event.subagent.as_ref()),
            None => self.requests.clear(),
        }
    }

    fn finish_requests_of(&mut self, subagent: Option<&String>) {
        if subagent.is_some() {
            self.requests
                .retain(|request| request.subagent.as_ref() != subagent);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AgentStatus::{Done, Failed, Idle, Needs, Working};

    /// An event of the conversation `c`, with fields given as `name=value`.
    fn event(name: &str, fields: &[&str]) -> AgentEvent {
        let mut event = AgentEvent {
            name: name.into(),
            conversation: "c".into(),
            ..AgentEvent::default()
        };
        for field in fields {
            let (name, value) = field.split_once('=').unwrap();
            let text = Some(value.to_owned());
            match name {
                "conversation" => event.conversation = value.into(),
                "subagent" => event.subagent = text,
                "tool" => event.tool = text,
                "use" => event.tool_use = text,
                "input" => event.input = text,
                "detail" => event.detail = text,
                "notification" => event.notification = text,
                "subagents" => event.subagents = value.parse().ok(),
                "background" => event.background = value.parse().ok(),
                _ => panic!("{name}"),
            }
        }
        event
    }

    fn working() -> Activity {
        let event = event("UserPromptSubmit", &[]);
        let mut activity = Activity::new(AgentName::Claude, &event).unwrap();
        assert!(!activity.apply(&event));
        activity
    }

    #[track_caller]
    fn shows(activity: &Activity, status: AgentStatus, detail: impl Into<Option<&'static str>>) {
        let detail = detail.into().map(str::to_owned);
        assert_eq!(
            activity.current(),
            Some((AgentName::Claude, status, detail))
        );
    }

    fn permission(activity: &mut Activity, subagent: &str, input: &str) -> bool {
        let mut request = event(
            "PermissionRequest",
            &[
                "tool=Bash",
                &format!("input={input}"),
                &format!("detail={input}"),
            ],
        );
        request.subagent = (!subagent.is_empty()).then(|| subagent.into());
        activity.apply(&request)
    }

    #[test]
    fn events_set_the_documented_status() {
        for (name, status) in [
            ("SessionStart", Idle),
            ("UserPromptSubmit", Working),
            ("PreToolUse", Working),
            ("PostToolUse", Working),
            ("PostToolUseFailure", Working),
            ("PermissionDenied", Working),
            ("ElicitationResult", Working),
            ("PermissionRequest", Needs),
            ("Elicitation", Needs),
            ("Stop", Done),
            ("StopFailure", Failed),
            ("Interrupt", Idle),
        ] {
            let event = event(name, &[]);
            // Both as the first event of an agent and as a later one.
            let mut first = Activity::new(AgentName::Claude, &event).unwrap();
            let mut later = working();
            for activity in [&mut first, &mut later] {
                assert_eq!(activity.apply(&event), status == Needs, "{name}");
                assert_eq!(activity.current().unwrap().1, status, "{name}");
            }
        }
    }

    #[test]
    fn servers_left_behind_are_not_waited_for() {
        let mut activity = working();
        activity.set_only_servers(true);
        shows(&activity, Working, None);
        activity.apply(&event("Stop", &["background=2"]));
        shows(&activity, Working, "2 tarefas em segundo plano");
        activity.set_only_servers(true);
        shows(&activity, Done, None);
        activity.set_only_servers(false);
        shows(&activity, Working, "2 tarefas em segundo plano");
        activity.set_only_servers(true);
        activity.apply(&event("PreToolUse", &["tool=Bash", "detail=ls"]));
        shows(&activity, Working, "ls");
        // Each answer is looked at again.
        activity.apply(&event("Stop", &["background=1"]));
        shows(&activity, Working, "1 tarefa em segundo plano");
        // Its subagents are something else.
        activity.apply(&event("Stop", &["background=1", "subagents=1"]));
        activity.set_only_servers(true);
        shows(&activity, Working, "1 subagent em andamento");
    }

    #[test]
    fn some_events_do_not_introduce_an_agent() {
        for event in [
            event("SessionEnd", &[]),
            event("SubagentStop", &["subagent=a"]),
            event("Notification", &["notification=idle_prompt"]),
            event("Whatever", &[]),
        ] {
            assert!(Activity::new(AgentName::Codex, &event).is_none());
            // Nor do they change what a known one is doing.
            if event.name != "SessionEnd" {
                let mut activity = working();
                assert!(!activity.apply(&event));
                shows(&activity, Working, None);
            }
        }
    }

    #[test]
    fn the_detail_is_the_tool_in_progress() {
        let mut activity = working();
        activity.apply(&event(
            "PreToolUse",
            &["tool=Bash", "use=1", "detail=ls\n -l"],
        ));
        shows(&activity, Working, "ls -l");
        activity.apply(&event(
            "PreToolUse",
            &["tool=Read", "use=2", "detail=Ler x"],
        ));
        activity.apply(&event("PostToolUse", &["tool=Bash", "use=1"]));
        shows(&activity, Working, "Ler x");
        activity.apply(&event("PostToolUse", &["tool=Read", "use=2"]));
        shows(&activity, Working, None);
    }

    #[test]
    fn requests_of_two_subagents_are_independent() {
        let mut activity = working();
        assert!(permission(&mut activity, "a", "one"));
        assert!(permission(&mut activity, "b", "one"));
        assert!(permission(&mut activity, "b", "two"));
        assert!(!permission(&mut activity, "b", "two"), "it is the same one");
        shows(&activity, Needs, "one");

        // Neither of these is about what was asked.
        activity.apply(&event("PreToolUse", &["subagent=a", "tool=Read"]));
        activity.apply(&event(
            "PostToolUse",
            &["subagent=a", "tool=Bash", "input=x"],
        ));
        activity.apply(&event("PostToolUse", &["tool=Bash", "input=one"]));
        assert_eq!(activity.requests.len(), 3);

        activity.apply(&event(
            "PostToolUse",
            &["subagent=b", "tool=Bash", "input=one"],
        ));
        shows(&activity, Needs, "one");
        activity.apply(&event("SubagentStop", &["subagent=a"]));
        shows(&activity, Needs, "two");
        activity.apply(&event(
            "PostToolUseFailure",
            &["subagent=b", "tool=Bash", "input=two"],
        ));
        shows(&activity, Working, None);
    }

    #[test]
    fn the_end_of_the_turn_resolves_every_request() {
        for (name, status) in [
            ("UserPromptSubmit", Working),
            ("Stop", Done),
            ("StopFailure", Failed),
            ("Interrupt", Idle),
        ] {
            let mut activity = working();
            permission(&mut activity, "", "one");
            permission(&mut activity, "a", "two");
            activity.apply(&event("Elicitation", &["tool=server"]));
            activity.apply(&event(name, &[]));
            shows(&activity, status, None);
        }
    }

    #[test]
    fn a_denied_permission_is_resolved() {
        let mut activity = working();
        permission(&mut activity, "", "one");
        activity.apply(&event("PermissionDenied", &["tool=Bash", "input=one"]));
        shows(&activity, Working, None);
    }

    #[test]
    fn questions_are_noticed_once_and_resolved_by_their_use() {
        for tool in ["AskUserQuestion", "ExitPlanMode", "request_user_input"] {
            let tool = &*format!("tool={tool}");
            let mut activity = working();
            let ask = event("PreToolUse", &[tool, "use=1", "detail=Qual?"]);
            assert!(activity.apply(&ask));
            assert!(!activity.apply(&event("PermissionRequest", &[tool, "input=x"])));
            shows(&activity, Needs, "Qual?");

            // Keys do not answer it, nor do other tools.
            activity.answer(b"\r");
            activity.apply(&event("PostToolUse", &["tool=Bash", "use=2"]));
            shows(&activity, Needs, "Qual?");
            activity.apply(&event("PostToolUse", &[tool, "use=1"]));
            shows(&activity, Working, None);
        }
    }

    #[test]
    fn a_refused_plan_is_noticed_by_the_next_tool() {
        let mut activity = working();
        activity.apply(&event("PreToolUse", &["tool=ExitPlanMode", "use=1"]));
        activity.apply(&event("PreToolUse", &["subagent=a", "tool=Read", "use=2"]));
        shows(&activity, Needs, None);
        activity.apply(&event(
            "PreToolUse",
            &["tool=Read", "use=3", "detail=Ler x"],
        ));
        shows(&activity, Working, "Ler x");
    }

    #[test]
    fn elicitations_are_resolved_by_server() {
        let mut activity = working();
        activity.apply(&event("Elicitation", &["tool=a", "detail=Nome?"]));
        activity.apply(&event("Elicitation", &["tool=b", "use=1", "detail=Entre"]));
        activity.answer(b"\r");
        activity.apply(&event("ElicitationResult", &["tool=b", "use=2"]));
        assert_eq!(activity.requests.len(), 2);
        activity.apply(&event("ElicitationResult", &["tool=a", "use=9"]));
        shows(&activity, Needs, "Entre");
        activity.apply(&event("ElicitationResult", &["tool=b", "use=1"]));
        shows(&activity, Working, None);
    }

    #[test]
    fn keys_answer_the_oldest_permission() {
        let mut activity = working();
        activity.answer(b"\r");
        shows(&activity, Working, None);
        permission(&mut activity, "a", "one");
        permission(&mut activity, "b", "two");
        activity.answer(b"\r");
        shows(&activity, Needs, "two");
        activity.answer(b"\r");
        shows(&activity, Working, "Respondido");
        activity.apply(&event("PreToolUse", &["tool=Read", "detail=Ler x"]));
        shows(&activity, Working, "Ler x");
    }

    #[test]
    fn a_permission_still_waiting_is_open_again() {
        let waiting = event("Notification", &["notification=permission_prompt"]);
        let mut activity = working();
        permission(&mut activity, "", "one");
        assert!(!activity.apply(&waiting), "already open");
        permission(&mut activity, "", "two");
        activity.answer(b"\r");
        activity.answer(b"\r");
        assert!(activity.apply(&waiting));
        shows(&activity, Needs, "two");

        // Asked again after an answer.
        activity.answer(b"\r");
        assert!(permission(&mut activity, "", "two"));

        // One that had no other notice.
        let mut activity = working();
        assert!(activity.apply(&waiting));
        shows(&activity, Needs, "Pedido de permissão");
        activity.answer(b"\r");
        shows(&activity, Working, "Respondido");
    }

    #[test]
    fn stopping_with_something_running() {
        for (fields, status, detail) in [
            (&["subagents=0", "background=0"], Done, None),
            (
                &["subagents=0", "background=1"],
                Working,
                Some("1 tarefa em segundo plano"),
            ),
            (
                &["subagents=0", "background=2"],
                Working,
                Some("2 tarefas em segundo plano"),
            ),
            (
                &["subagents=1", "background=1"],
                Working,
                Some("1 subagent em andamento"),
            ),
            (
                &["subagents=3", "background=0"],
                Working,
                Some("3 subagents em andamento"),
            ),
        ] {
            let mut activity = working();
            activity.apply(&event("Stop", fields));
            shows(&activity, status, detail);
        }
        // Once the task ends, the agent answers again.
        let mut activity = working();
        activity.apply(&event("Stop", &["background=1"]));
        activity.apply(&event("Stop", &["background=0"]));
        shows(&activity, Done, None);
        // The main agent does not answer for a subagent that goes on.
        let mut activity = working();
        permission(&mut activity, "", "one");
        permission(&mut activity, "a", "two");
        activity.apply(&event("Stop", &["subagents=1"]));
        shows(&activity, Needs, "two");
    }

    #[test]
    fn a_new_conversation_starts_over() {
        let mut activity = working();
        permission(&mut activity, "", "one");
        activity.apply(&event("SessionEnd", &[]));
        assert_eq!(activity.current(), None);
        // Late, and of the conversation that ended.
        activity.apply(&event("PostToolUse", &["tool=Bash", "input=one"]));
        assert_eq!(activity.current(), None);
        activity.apply(&event("SessionStart", &["conversation=d"]));
        shows(&activity, Idle, None);
        activity.apply(&event("SessionEnd", &[]));
        shows(&activity, Idle, None);

        activity.apply(&event("SessionEnd", &["conversation=d"]));
        assert_eq!(activity.current(), None);
        activity.apply(&event("SessionStart", &["conversation=d"]));
        shows(&activity, Idle, None);
    }

    #[test]
    fn the_number_of_requests_is_limited() {
        let mut activity = working();
        for i in 0..MAX_REQUESTS + 5 {
            assert!(permission(&mut activity, "", &i.to_string()));
        }
        assert_eq!(activity.requests.len(), MAX_REQUESTS);
        shows(&activity, Needs, "5");
    }

    #[test]
    fn details_are_one_short_line() {
        for (text, expected) in [
            ("", None),
            (" \n\t\u{7} \u{200b}", None),
            ("  a\r\n\tb\u{1b}[31m  c ", Some("a b [31m c")),
            ("ls \u{202e}fdp.exe", Some("ls fdp.exe")),
            ("a\u{61c}b\u{ad}c\u{180e}d\u{e0041}", Some("abcd")),
            ("ação", Some("ação")),
        ] {
            assert_eq!(one_line(text).as_deref(), expected, "{text:?}");
        }
        assert_eq!(one_line(&"é".repeat(200)), Some("é".repeat(200)));
        let cut = one_line(&"é ".repeat(200)).unwrap();
        assert_eq!(cut.chars().count(), MAX_DETAIL);
        assert!(cut.ends_with('…'));
    }

    #[test]
    fn a_question_shows_even_if_its_first_notice_was_lost() {
        let mut activity = working();
        let tool = "tool=AskUserQuestion";
        let request = event("PermissionRequest", &[tool, "detail=Qual?"]);
        assert!(activity.apply(&request));
        assert!(!activity.apply(&request));
        activity.answer(b"\r");
        shows(&activity, Needs, "Qual?");
        activity.apply(&event("PostToolUse", &["tool=Bash", "use=2"]));
        shows(&activity, Needs, "Qual?");
        activity.apply(&event("PostToolUse", &[tool, "use=1"]));
        shows(&activity, Working, None);
    }

    #[test]
    fn only_single_keys_are_answers() {
        for agent in [AgentName::Claude, AgentName::Codex] {
            for input in ["\r", "\x1b", "1", "9"] {
                assert!(is_answer(agent, input.as_bytes()), "{input:?}");
            }
            for input in ["", "\n", "x", "12", "yy", "\x1b[A", "\x1b[<0;1;1M", "1\r"] {
                assert!(!is_answer(agent, input.as_bytes()), "{input:?}");
            }
            for letter in ["y", "a", "p", "d", "n", "c", "r"] {
                let answers = is_answer(agent, letter.as_bytes());
                assert_eq!(answers, agent == AgentName::Codex, "{letter:?}");
            }
        }
    }

    #[test]
    fn an_outcome_that_comes_late_does_not_start_the_turn_again() {
        for (end, status) in [("Interrupt", Idle), ("Stop", Done), ("StopFailure", Failed)] {
            let mut activity = working();
            activity.apply(&event("PreToolUse", &["tool=Bash", "use=1"]));
            activity.apply(&event(end, &[]));
            for late in ["PostToolUse", "PostToolUseFailure", "PermissionDenied"] {
                activity.apply(&event(late, &["tool=Bash", "use=1"]));
                shows(&activity, status, None);
            }
            activity.apply(&event("PreToolUse", &["tool=Bash", "use=2"]));
            shows(&activity, Working, None);
        }
    }

    #[test]
    fn the_previous_conversation_does_not_come_back_by_itself() {
        let mut activity = working();
        activity.apply(&event("SessionEnd", &[]));
        activity.apply(&event("SessionStart", &["conversation=d"]));
        for late in ["PostToolUse", "PermissionRequest", "Stop"] {
            assert!(!activity.apply(&event(late, &["tool=Bash"])));
            shows(&activity, Idle, None);
        }
        // Unless the person resumes it.
        activity.apply(&event("SessionStart", &[]));
        activity.apply(&event("PreToolUse", &["tool=Bash"]));
        shows(&activity, Working, None);
        // One whose start was lost is followed all the same.
        activity.apply(&event("Stop", &[]));
        activity.apply(&event("PostToolUse", &["conversation=e", "tool=Bash"]));
        shows(&activity, Working, None);
    }

    #[test]
    fn a_key_for_a_question_does_not_answer_a_permission_behind_it() {
        let mut activity = working();
        let question = ["tool=AskUserQuestion", "use=1", "detail=Qual?"];
        activity.apply(&event("PreToolUse", &question));
        permission(&mut activity, "a", "one");
        activity.answer(b"1");
        activity.apply(&event("PostToolUse", &question));
        shows(&activity, Needs, "one");
        activity.answer(b"1");
        shows(&activity, Working, "Respondido");
    }
}
