//! The parts of helmd's protocol (src/protocol/*.ts) the app reads. The structs that mirror a
//! protocol schema are generated into `protocol_gen.rs` (`mise run protocol:gen`) and re-exported
//! here; this file adds the app's helpers on them and the few shapes that stay hand-written: the
//! event unions (`HelmEvent`, `DispatchEvent`, read loosely as one struct / a tagged enum) and the
//! details of Helm items in the Orchestrator thread (src/extension/shared/messages.ts, not protocol).

use serde::Deserialize;

pub use crate::protocol_gen::*;

pub const PROTOCOL_VERSION: u32 = 2;

impl ModelRef {
    /// "provider/id" (what `pi --model` takes); empty when unset.
    pub fn full(&self) -> String {
        if self.id.is_empty() { String::new() } else { format!("{}/{}", self.provider, self.id) }
    }

    pub fn short(&self) -> String {
        if self.id.is_empty() { String::new() } else { self.id.clone() }
    }
}

impl NetworkStatus {
    pub fn offline(&self) -> bool {
        self.state == "offline"
    }
}

impl PendingRestart {
    /// One short line, as the terminal Orchestrator's footer has it (src/extension/dispatch/restart.ts):
    /// "Restarting helmd: pausing 2 threads". `now` is epoch ms (a scheduled restart counts down).
    pub fn line(&self, now: i64) -> String {
        let n = self.waiting_for.len();
        let threads = format!("{n} thread{}", if n == 1 { "" } else { "s" });
        match self.phase.as_deref() {
            Some("scheduled") => format!("helmd restart scheduled {}", until(self.at.as_deref(), now)),
            Some("pausing") if n > 0 => format!("Restarting helmd: pausing {threads}"),
            Some("pausing") => "Restarting helmd".into(),
            // A helmd from before first-class pauses (`waiting`, `draining`).
            _ if n > 0 => format!("helmd restarts once idle (waiting for {threads})"),
            _ => "helmd restarts once idle".into(),
        }
    }

    /// The footer row's hover: the commits and helmd files the restart waits to load (live
    /// reload's `changes`), and what it waits for.
    pub fn help(&self) -> String {
        let mut out = Vec::new();
        if let Some(c) = &self.changes {
            let n = c.commits.len() + c.more_commits.unwrap_or(0.0) as usize;
            let mut s = format!("Waiting to load: {n} commit{}", if n == 1 { "" } else { "s" });
            for commit in &c.commits {
                s.push_str(&format!("\n- {} {}", commit.hash, commit.subject));
            }
            if let Some(more) = c.more_commits.filter(|m| *m > 0.0) {
                s.push_str(&format!("\n+{more} more"));
            }
            out.push(s);
            if !c.files.is_empty() {
                let mut f = format!("helmd files changed: {}", c.files.join(", "));
                if let Some(more) = c.more_files.filter(|m| *m > 0.0) {
                    f.push_str(&format!(", +{more} more"));
                }
                out.push(f);
            }
        } else {
            out.push(self.reason.clone());
        }
        if !self.waiting_for.is_empty() {
            let who = self.waiting_for.iter().map(|w| w.replace(" (tool call)", " (in a tool call)")).collect::<Vec<_>>();
            out.push(format!("Waiting for: {}", who.join(", ")));
        }
        out.push("helm daemon restart --cancel cancels it".into());
        out.join("\n\n")
    }
}

/// "in 3m", "in 1h 5m", "in 40s", "now" until an ISO time.
fn until(iso: Option<&str>, now: i64) -> String {
    let Some(at) = iso.and_then(crate::activity::parse_iso_ms) else { return "soon".into() };
    let ms = at - now;
    if ms <= 0 {
        return "now".into();
    }
    if ms < 60_000 {
        return format!("in {}s", ((ms + 500) / 1000).max(1));
    }
    let minutes = (ms + 30_000) / 60_000;
    if minutes < 60 {
        return format!("in {minutes}m");
    }
    let rest = minutes % 60;
    if rest == 0 { format!("in {}h", minutes / 60) } else { format!("in {}h {rest}m", minutes / 60) }
}

impl Task {
    /// "claude-sonnet-5-5 · thinking low" when the agent chose a model or thinking level.
    pub fn effort(&self) -> Option<String> {
        let mut bits = Vec::new();
        if let Some(m) = self.model.as_ref().filter(|m| !m.id.is_empty()) {
            bits.push(m.short());
        }
        if let Some(t) = &self.thinking {
            bits.push(format!("thinking {t}"));
        }
        if bits.is_empty() { None } else { Some(bits.join(" · ")) }
    }
}

impl Thread {
    /// Its turn is over with a background command on: it goes on when that ends.
    pub fn waits(&self) -> bool {
        self.state == "idle" && !self.background.is_empty() && self.queued_since.is_none() && self.worktree_pending.is_none()
    }

    /// The state for people: "needs input", "waiting" (on a command), "paused for restart", "running (resumed)", …
    pub fn state_label(&self) -> String {
        match self.state.as_str() {
            "paused" if self.pause.as_ref().is_some_and(|p| p.reason == "restart") => "paused for restart".into(),
            "interrupted" if self.paused_for_restart.is_some() => "paused for restart".into(),
            "idle" if self.worktree_pending.is_some() => "starting".into(),
            "idle" if self.waits() => "waiting".into(),
            "interrupted" if self.waiting_for_network.is_some() => "waiting for network".into(),
            "running" if self.resumed_after_restart.is_some() => "running (resumed after restart)".into(),
            s => s.replace('_', " "),
        }
    }
}

// ---------------------------------------------------------------- Orchestrator host (src/protocol/dispatch.ts)

impl DispatchItem {
    /// An assistant message that only failed on the network (no words, no tool calls).
    pub fn network_failure(&self) -> bool {
        self.role == "assistant" && self.network && self.text.is_empty() && self.tool_calls.as_ref().is_none_or(|t| t.is_empty())
    }
}

impl ImageRef {
    pub fn size(&self) -> Option<(u32, u32)> {
        Some((self.width?, self.height?))
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DispatchEvent {
    State {
        state: DispatchHostState,
    },
    Changed {},
    Stream {
        text: String,
        #[serde(default)]
        thinking: Option<String>,
        #[serde(default)]
        done: bool,
    },
    Tool {
        name: String,
        phase: String,
    },
    Notice {
        notice: DispatchNotice,
    },
    Status {
        key: String,
        #[serde(default)]
        text: Option<String>,
    },
    Dialog {
        dialog: DispatchDialog,
    },
    DialogClosed {
        id: String,
    },
    #[serde(other)]
    Unknown,
}

/// A helmd event (src/protocol/events.ts); the app only looks at its type and agent, and at
/// the live-reload fields of `dev.reload`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HelmEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub seq: u64,
    pub time: String,
    pub agent_id: Option<String>,
    pub thread_id: Option<String>,
    /// `agent.changed`: created, updated, archived, unarchived or deleted.
    pub change: Option<String>,
    /// `dev.reload`: how far applying new code got.
    pub phase: Option<String>,
    /// `dev.reload`: one line for people.
    pub text: Option<String>,
    /// `dev.reload`, `thread.state`: what failed (the end of the command's output).
    pub error: Option<String>,
    /// `thread.state`: the thread's new state.
    pub state: Option<String>,
    /// `digest.changed`: needs-you items that left the open list, as helmd recorded them.
    pub resolved: Vec<NeedsYouRecord>,
    /// `network.changed`: helmd's connectivity check.
    pub network: Option<NetworkStatus>,
    /// `artifact.published`: the artifact, at its new version.
    pub artifact: Option<Artifact>,
    /// `artifact.preview`: whose preview is ready (or failed).
    pub artifact_id: Option<String>,
    /// `artifact.preview`: the version number (`artifact.published` has the version object).
    pub version: Option<serde_json::Value>,
    /// `artifact.preview`: the PNG's path.
    pub preview: Option<String>,
    /// `artifact.preview`: rendering failed.
    pub failed: bool,
    /// `artifact.comment`: a question on `artifact_id`, as stored, with its replies.
    pub comment: Option<ArtifactComment>,
    /// `thread.progress`: the thread's new progress line.
    pub progress: Option<crate::protocol::ThreadProgress>,
    /// `transfer.changed`: `in` (an offer to this machine) or `out`.
    pub direction: Option<String>,
    /// `transfer.changed`: the offer (`TransferOffer`); the app reads its id and status.
    pub offer: Option<serde_json::Value>,
}

// ---------------------------------------------------------------- artifacts (src/protocol/artifacts.ts)

impl ArtifactComment {
    pub fn is_question(&self) -> bool {
        self.kind.as_deref() == Some("question")
    }
}

/// The user's author id on a reply (`ARTIFACT_REPLY_USER`); otherwise the answering thread's id.
pub const ARTIFACT_REPLY_USER: &str = "user";

impl ArtifactCommentReply {
    pub fn by_user(&self) -> bool {
        self.author == ARTIFACT_REPLY_USER
    }
}

impl ArtifactReplyProposal {
    pub fn is_open(&self) -> bool {
        self.state.is_none()
    }
}

// ---------------------------------------------------------------- Helm items in the Orchestrator thread
// (src/extension/shared/messages.ts)

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RoutedDetails {
    pub message_id: String,
    /// Images that went with the message.
    pub images: Vec<ImageRef>,
    pub text: String,
    pub agent_id: String,
    pub agent_name: String,
    pub step: String,
    pub classifier: Option<String>,
    pub confidence: Option<f64>,
    pub delivery: String,
    pub rerouted_from: Option<String>,
    pub rerouted: bool,
    pub reworded: bool,
    /// Step "router": no model answer, so it went to the agent you last wrote to.
    pub guessed: bool,
    /// One part of a message split across agents; `text` is then that part.
    pub split: Option<RoutedSplit>,
    /// The message replies to an earlier feed card (Reply): "↩ reply to …" on its card.
    pub reply_to: Option<RoutedReplyTo>,
}

/// The card a message replied to (`HelmRoutedDetails.replyTo`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RoutedReplyTo {
    pub agent_id: String,
    pub message_id: Option<String>,
    pub reply_id: Option<String>,
    pub quote: String,
}

/// `HelmRoutedDetails.split`: which part of a split message this routing line is.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RoutedSplit {
    /// 1-based.
    pub index: u32,
    pub count: u32,
    /// The whole message, on the first part's item only (the thread shows it once).
    pub message: Option<String>,
}

/// `HelmReplyDetails.split`: a reply to one part of a split message.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplySplit {
    pub index: u32,
    pub count: u32,
    /// How many agents of the split have replied, this one included.
    pub replied: u32,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplyDetails {
    pub agent_id: String,
    pub agent_name: String,
    pub thread_id: String,
    pub text: String,
    /// The `helm-routed` message id this reply answers (absent in older sessions).
    pub in_reply_to: Option<String>,
    /// Event seq of the `agent.reply` (what `NeedsYouSource.reply_seq` names).
    pub seq: Option<i64>,
    pub catch_up: bool,
    pub error: Option<String>,
    /// The agent's run was stopped (or timed out) before it answered: the wait is over.
    pub stopped: bool,
    pub split: Option<ReplySplit>,
    /// An open question (`agent.reply.question`): `open` on the reply that deferred to its threads,
    /// `answered` on the later reply that answers the message `message_id`.
    pub question: Option<ReplyQuestion>,
}

impl ReplyQuestion {
    pub fn answered(&self) -> bool {
        self.status == "answered"
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedsYouDetails {
    pub agent_id: String,
    pub agent_name: String,
    pub items: Vec<DigestItem>,
    pub added: Vec<String>,
    pub changed: Vec<String>,
}

/// `helm-answer`: the user answered a needs-you item (here, in the terminal Orchestrator, or with `helm answer`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AnswerDetails {
    pub agent_id: String,
    pub agent_name: String,
    pub item_id: String,
    pub item_text: String,
    pub option: Option<String>,
    pub text: Option<String>,
    pub by: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NoticeDetails {
    pub level: String,
    pub text: String,
    pub agent_id: Option<String>,
    pub thread_id: Option<String>,
    /// A thread's lifecycle notice: "started", "finished", "failed" or "asking".
    pub lifecycle: Option<String>,
}

/// `helm-handoff`: one agent handed information to another (DESIGN.md "Handoffs").
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HandoffDetails {
    pub from_agent_id: String,
    pub from_name: String,
    pub to_agent_id: String,
    pub to_name: String,
    pub title: String,
    /// The handoff file in the receiving agent's Drive.
    pub path: String,
}

// ---------------------------------------------------------------- reading Orchestrator item details

/// Parse an item's details into its type, if it has them.
pub fn details<T: for<'de> Deserialize<'de>>(item: &DispatchItem) -> Option<T> {
    item.details.clone().and_then(|v| serde_json::from_value(v).ok())
}

// ---------------------------------------------------------------- usage.summary (src/protocol/usage.ts)

impl UsageSummaryResult {
    /// The totals of one billing mode, when helmd split them.
    pub fn billing(&self, mode: &str) -> Option<&UsageTotals> {
        self.by_billing.iter().find(|b| b.billing == mode).map(|b| &b.totals)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every record in test/fixtures/protocol (real `~/.helm` records, scrubbed) deserializes into
    /// the app's mirror. With test/protocol/schema.test.ts (field names against the schemas) this
    /// keeps this file in step with src/protocol.
    fn each_fixture<T: for<'de> Deserialize<'de>>(kind: &str) -> usize {
        let path = format!("{}/../test/fixtures/protocol/{kind}.jsonl", env!("CARGO_MANIFEST_DIR"));
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
        let mut n = 0;
        for (i, line) in text.lines().filter(|l| !l.trim().is_empty()).enumerate() {
            if let Err(e) = serde_json::from_str::<T>(line) {
                panic!("{kind}.jsonl:{}: {e}", i + 1);
            }
            n += 1;
        }
        n
    }

    #[test]
    fn the_protocol_fixtures_deserialize() {
        assert!(each_fixture::<HelmEvent>("event") > 0);
        assert!(each_fixture::<Agent>("agent") > 0);
        assert!(each_fixture::<Thread>("thread") > 0);
        assert!(each_fixture::<Task>("task") > 0);
        assert!(each_fixture::<Digest>("digest") > 0);
        assert!(each_fixture::<NeedsYouRecord>("needs-you") > 0);
        assert!(each_fixture::<Artifact>("artifact") > 0);
        assert!(each_fixture::<ArtifactComment>("artifact-comment") > 0);
        assert!(each_fixture::<OutputFile>("output") > 0);
        assert!(each_fixture::<WorkSummary>("work-summary") > 0);
    }

    #[test]
    fn a_pending_restart_reads_like_the_terminal_footer() {
        let now = crate::activity::parse_iso_ms("2026-11-24T17:30:00Z").unwrap();
        let p: PendingRestart = serde_json::from_str(
            r#"{"reason":"new code","since":"2026-11-24T17:29:00Z","waitingFor":["a","b"],"phase":"pausing","deadline":"2026-11-24T17:33:00Z"}"#,
        )
        .unwrap();
        assert_eq!(p.line(now), "Restarting helmd: pausing 2 threads");
        let at: PendingRestart =
            serde_json::from_str(r#"{"reason":"x","since":"","waitingFor":[],"phase":"scheduled","at":"2026-11-24T17:40:00Z"}"#).unwrap();
        assert_eq!(at.line(now), "helmd restart scheduled in 10m");
        // A helmd from before draining restarts: a when-idle one.
        let old: PendingRestart = serde_json::from_str(r#"{"reason":"x","since":"","waitingFor":["a"]}"#).unwrap();
        assert_eq!(old.line(now), "helmd restarts once idle (waiting for 1 thread)");
        let live: PendingRestart = serde_json::from_str(
            r#"{"reason":"new code","since":"","waitingFor":["helm-168 (tool call)","helm (turn running)"],"phase":"waiting",
            "changes":{"from":"a","to":"b","commits":[{"hash":"de7ac87","subject":"Activity summaries via Haiku"},{"hash":"b810d8e","subject":"Video spike"}],
            "moreCommits":1,"files":["src/daemon/supervisor/index.ts"]}}"#,
        )
        .unwrap();
        assert_eq!(
            live.help(),
            "Waiting to load: 3 commits\n- de7ac87 Activity summaries via Haiku\n- b810d8e Video spike\n+1 more\n\n\
             helmd files changed: src/daemon/supervisor/index.ts\n\n\
             Waiting for: helm-168 (in a tool call), helm (turn running)\n\n\
             helm daemon restart --cancel cancels it"
        );
        let t: Thread = serde_json::from_str(r#"{"state":"interrupted","pausedForRestart":"2026-11-24T17:33:00Z"}"#).unwrap();
        assert_eq!(t.state_label(), "paused for restart");
        let t: Thread = serde_json::from_str(r#"{"state":"paused","pause":{"reason":"restart","since":"","midRun":true}}"#).unwrap();
        assert_eq!(t.state_label(), "paused for restart");
        let t: Thread = serde_json::from_str(r#"{"state":"paused","pause":{"reason":"user","since":""}}"#).unwrap();
        assert_eq!(t.state_label(), "paused");
        let t: Thread = serde_json::from_str(r#"{"state":"needs_input"}"#).unwrap();
        assert_eq!(t.state_label(), "needs input");
    }

    #[test]
    fn dispatch_events_parse_and_unknown_types_do_not_fail() {
        let e: DispatchEvent = serde_json::from_str(r#"{"type":"stream","text":"Hel"}"#).unwrap();
        assert!(matches!(e, DispatchEvent::Stream { ref text, done: false, .. } if text == "Hel"));
        let e: DispatchEvent = serde_json::from_str(r#"{"type":"dialogClosed","id":"d1"}"#).unwrap();
        assert!(matches!(e, DispatchEvent::DialogClosed { ref id } if id == "d1"));
        let e: DispatchEvent = serde_json::from_str(r#"{"type":"somethingNew","x":1}"#).unwrap();
        assert!(matches!(e, DispatchEvent::Unknown));
    }

    #[test]
    fn needs_you_items_parse_options_and_answers() {
        let item: DigestItem = serde_json::from_str(
            r#"{"id":"db","text":"Which migration?","askedAt":"2026-01-01T00:00:00Z","allowText":false,
                "options":[{"label":"Blue/green","description":"no downtime"},{"label":"In place"}],
                "answer":{"option":"Blue/green","answeredAt":"2026-01-01T00:01:00Z","messageId":"a1","by":"helm-app"},"future":1}"#,
        )
        .unwrap();
        assert_eq!(item.options.len(), 2);
        assert_eq!(item.options[0].description.as_deref(), Some("no downtime"));
        assert_eq!(item.allow_text, Some(false));
        assert_eq!(item.answer.as_ref().and_then(|a| a.option.as_deref()), Some("Blue/green"));
        let old: DigestItem = serde_json::from_str(r#"{"id":"x","text":"Approve?"}"#).unwrap();
        assert!(old.options.is_empty() && old.answer.is_none() && old.allow_text.is_none());
    }

    #[test]
    fn items_parse_with_details() {
        let item: DispatchItem = serde_json::from_str(
            r#"{"entryId":"e5","timestamp":"t","role":"helm","text":"→ Board","customType":"helm-routed",
                "details":{"messageId":"m","text":"fix it","agentId":"board","agentName":"Board","step":"classifier","classifier":"clef","confidence":0.93,"delivery":"queue"}}"#,
        )
        .unwrap();
        let d: RoutedDetails = details(&item).unwrap();
        assert_eq!(d.agent_name, "Board");
        assert_eq!(d.confidence, Some(0.93));
        assert!(d.split.is_none());
    }

    #[test]
    fn split_details_parse() {
        let item: DispatchItem = serde_json::from_str(
            r#"{"entryId":"e6","timestamp":"t","role":"helm","text":"→ Board","customType":"helm-routed",
                "details":{"messageId":"m","text":"fix it.","agentId":"board","agentName":"Board","step":"address","delivery":"queue",
                "split":{"index":1,"count":2,"message":"@board fix it. @docs note it."}}}"#,
        )
        .unwrap();
        let d: RoutedDetails = details(&item).unwrap();
        let split = d.split.unwrap();
        assert_eq!((split.index, split.count), (1, 2));
        assert_eq!(split.message.as_deref(), Some("@board fix it. @docs note it."));
        let reply: DispatchItem = serde_json::from_str(
            r#"{"entryId":"e7","timestamp":"t","role":"helm","text":"Docs: ok","customType":"helm-reply",
                "details":{"agentId":"docs","agentName":"Docs","threadId":"t","text":"ok","split":{"index":2,"count":2,"replied":1}}}"#,
        )
        .unwrap();
        let r: ReplyDetails = details(&reply).unwrap();
        let split = r.split.unwrap();
        assert_eq!((split.index, split.count, split.replied), (2, 2, 1));
    }
}
