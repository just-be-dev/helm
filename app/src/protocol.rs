//! The parts of helmd's protocol (src/protocol/*.ts) the app reads. Field names follow the
//! TypeScript types; every field the app does not need is left out, and optional fields default,
//! so a newer helmd that adds fields still parses.

use serde::Deserialize;
use serde_json::Value;

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelRef {
    pub provider: String,
    pub id: String,
}

impl ModelRef {
    /// "provider/id" (what `pi --model` takes); empty when unset.
    pub fn full(&self) -> String {
        if self.id.is_empty() { String::new() } else { format!("{}/{}", self.provider, self.id) }
    }

    pub fn short(&self) -> String {
        if self.id.is_empty() { String::new() } else { self.id.clone() }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DaemonInfo {
    pub pid: u32,
    pub version: String,
    pub home: String,
    /// A restart helmd was asked for and has not done yet (scheduled, waiting, draining, pausing).
    pub pending_restart: Option<PendingRestart>,
    /// Whether helmd reaches the network (src/protocol/network.ts); absent from an older helmd.
    pub network: Option<NetworkStatus>,
}

/// `NetworkStatus` in src/protocol/network.ts: helmd's connectivity check.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct NetworkStatus {
    /// "online" or "offline".
    pub state: String,
    pub since: String,
    /// The last network error, one line.
    pub error: Option<String>,
    /// While offline: when helmd checks again.
    pub next_check_at: Option<String>,
}

impl NetworkStatus {
    pub fn offline(&self) -> bool {
        self.state == "offline"
    }
}

/// `PendingRestart` in src/protocol/methods.ts. `phase`/`mode`/`deadline` are absent from a helmd
/// before draining restarts (then it is a when-idle one).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PendingRestart {
    pub reason: String,
    pub since: String,
    pub waiting_for: Vec<String>,
    pub mode: Option<String>,
    pub phase: Option<String>,
    pub at: Option<String>,
    pub deadline: Option<String>,
}

impl PendingRestart {
    /// One short line, as the terminal Dispatch's footer has it (src/extension/dispatch/restart.ts):
    /// "helmd restarting in 3m (draining 2 threads)". `now` is epoch ms.
    pub fn line(&self, now: i64) -> String {
        let n = self.waiting_for.len();
        let threads = format!("{n} thread{}", if n == 1 { "" } else { "s" });
        match self.phase.as_deref() {
            Some("scheduled") => format!("helmd restart scheduled {}", until(self.at.as_deref(), now)),
            Some("draining") if n > 0 => format!("helmd restarting {} (draining {threads})", until(self.deadline.as_deref(), now)),
            Some("draining") => "helmd restarting now (drained)".into(),
            Some("pausing") if n > 0 => format!("helmd restarting: pausing {threads} at a tool boundary"),
            Some("pausing") => "helmd restarting now".into(),
            _ if n > 0 => format!("helmd restarts once idle (waiting for {threads})"),
            _ => "helmd restarts once idle".into(),
        }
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

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Usage {
    pub turns: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// At API prices: real spend plus the API-equivalent of calls on a subscription login.
    pub cost_usd: f64,
    /// Part of `cost_usd` covered by a subscription login (not billed). 0 from an older helmd.
    pub subscription_usd: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DigestItem {
    pub id: String,
    pub text: String,
    pub thread_id: Option<String>,
    pub link: Option<String>,
    /// Needs-you items: choices the captain offers.
    pub options: Vec<NeedsYouOption>,
    /// Needs-you items: false when the user must pick an option (absent means true).
    pub allow_text: Option<bool>,
    /// Needs-you items: when it was first asked.
    pub asked_at: Option<String>,
    /// Needs-you items: the user's answer; the item waits for its captain to resolve it.
    pub answer: Option<NeedsYouAnswer>,
    /// Needs-you items: a proposed command (a command card with Run, Copy, Decline; `command.rs`).
    pub command: Option<CommandProposal>,
    /// Needs-you items: Markdown on why it is asked and what each choice changes.
    pub context: Option<String>,
    /// Needs-you items: the conversation (and entry) where it was asked.
    pub source: Option<NeedsYouSource>,
}

/// Where a needs-you item was asked: a thread, and the transcript entry of the turn that asked.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedsYouSource {
    pub thread_id: String,
    pub entry_id: Option<String>,
}

/// A command a captain or crew thread proposes for the user to run (src/protocol/model.ts).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandProposal {
    /// Exactly what runs, shown verbatim.
    pub command: String,
    pub why: String,
    /// "zsh", "bash" or "sh".
    pub shell: String,
    /// The absolute directory it runs in.
    pub cwd: String,
    /// Set when the proposed directory did not exist and `cwd` fell back to home.
    pub cwd_note: Option<String>,
    /// Whether the end of the output goes back to the proposer (absent: true).
    pub share_output: Option<bool>,
    /// The proposing thread's id.
    pub proposed_by: String,
    pub proposed_at: String,
    pub run: Option<CommandRun>,
    pub declined: Option<CommandDeclined>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandRun {
    pub started_at: String,
    pub by: Option<String>,
    /// The directory it actually runs in.
    pub cwd: String,
    /// Where the runner (the inline terminal, or the terminal's wrapper) writes `pid`, `exit` and
    /// `output.log` for helmd.
    pub result_dir: String,
    pub exit_code: Option<i64>,
    pub ended_at: Option<String>,
    pub output_tail: Option<String>,
    /// The result directory vanished (or the process in its `pid` file died) before an exit
    /// status was written.
    pub lost: bool,
    /// It runs in the app's own terminal, inline in the command card (`command.run`'s `inline`).
    pub inline: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandDeclined {
    pub at: String,
    pub by: Option<String>,
    pub text: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedsYouOption {
    pub label: String,
    pub description: Option<String>,
    /// The option the captain recommends (at most one per item).
    pub recommended: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedsYouAnswer {
    pub option: Option<String>,
    pub text: Option<String>,
    pub answered_at: String,
    pub message_id: String,
    pub by: Option<String>,
}

/// `NeedsYouRecord`: how a needs-you item that left the open list ended (`needsYou.history`,
/// `digest.changed`'s `resolved`), so cards shown earlier keep their outcome.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedsYouRecord {
    pub captain_id: String,
    pub item_id: String,
    pub text: String,
    /// "resolved" or "dropped".
    pub outcome: String,
    /// "needsYou" or "digest".
    pub via: String,
    pub answer: Option<NeedsYouAnswer>,
    /// A proposed command's last state (how it ran, or that it was declined).
    pub command: Option<CommandProposal>,
    pub resolved_at: String,
}

/// `needsYou.history`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedsYouHistoryResult {
    pub records: Vec<NeedsYouRecord>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Digest {
    pub headline: String,
    pub needs_you: Vec<DigestItem>,
    pub in_progress: Vec<DigestItem>,
    pub done: Vec<DigestItem>,
    pub updated_at: String,
    /// Where the captain's project is live (helmd's `digest.deployment`).
    pub deployments: Vec<Deployment>,
}

/// One place a captain's project is deployed (`Deployment` in src/protocol/model.ts).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Deployment {
    pub url: String,
    pub label: Option<String>,
    pub env: Option<String>,
    pub note: Option<String>,
    pub updated_at: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CaptainDigest {
    pub captain_id: String,
    pub name: String,
    pub alias: Option<String>,
    pub state: String,
    pub digest: Digest,
    pub running: u32,
    pub needs_input: u32,
    pub captain_thread_state: String,
    /// Open tasks by phase ("running", "ready", "blocked", …); empty without tasks.
    pub task_counts: std::collections::HashMap<String, u32>,
}

/// A task (src/protocol/tasks.ts): crew work under the id its thread gets (`helm-34`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
    pub id: String,
    pub captain_id: String,
    pub title: String,
    /// The full text its thread gets as the first message.
    pub brief: String,
    /// Stored: "pending", "active", "done" or "cancelled" (people see `TaskInfo::phase`).
    pub status: String,
    pub blocked_by: Vec<String>,
    pub parent: Option<String>,
    pub kind: Option<String>,
    /// The model and thinking level its thread is to run on (chosen by the captain).
    pub model: Option<ModelRef>,
    pub thinking: Option<String>,
    pub outcome: Option<String>,
    /// What its thread ran on and spent, recorded when the task ended.
    pub run: Option<TaskRun>,
    /// "captain", "user" or "migration".
    pub created_by: String,
    pub created_at: String,
    pub updated_at: String,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
}

/// A finished task's run (`Task::run`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskRun {
    pub model: ModelRef,
    pub thinking: String,
    pub turns: u64,
    pub cost_usd: f64,
    pub status: String,
}

impl Task {
    /// "claude-sonnet-5-5 · thinking low" when the captain chose a model or thinking level.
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

/// The part of a task's thread that task views show.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskThreadInfo {
    pub state: String,
    pub branch: Option<String>,
    pub needs: Option<String>,
    pub error: Option<String>,
}

/// A task with what helmd derives for it (`task.list`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskInfo {
    pub task: Task,
    /// needs_input, failed, reported, stopped, running, ready, blocked, done, cancelled.
    pub phase: String,
    /// Blockers not done yet.
    pub waiting_on: Vec<String>,
    /// Tasks that wait on this one.
    pub dependents: Vec<String>,
    pub thread: Option<TaskThreadInfo>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskListResult {
    pub tasks: Vec<TaskInfo>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Counts {
    pub captains: u32,
    pub threads: u32,
    pub running: u32,
    pub needs_input: u32,
    pub waiting: u32,
    pub processes: u32,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StatusResult {
    pub daemon: DaemonInfo,
    pub head_seq: u64,
    pub counts: Counts,
    pub usage: Usage,
    pub captains: Vec<CaptainDigest>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Captain {
    pub id: String,
    pub name: String,
    pub alias: Option<String>,
    /// Names and aliases from before a rename: hidden handles that still route an exact `@old`.
    pub former_aliases: Vec<String>,
    pub purpose: String,
    pub project_dir: Option<String>,
    pub model: ModelRef,
    pub thinking: Option<String>,
    pub crew_models: CrewModels,
    pub thread_id: String,
    pub state: String,
    /// The profile it uses (`src/protocol/profiles.ts`); `None`: main, Pi's own login.
    pub profile: Option<String>,
    pub profile_choice: Option<ProfileChoice>,
}

/// Which model each kind of crew work uses.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CrewModels {
    pub coding: ModelRef,
    pub simple: ModelRef,
    pub trivial: ModelRef,
}

/// How a captain's profile was chosen.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileChoice {
    /// "user", "classifier" or "default".
    pub by: String,
    pub reason: String,
}

/// One stored credential of a profile, without its value.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileCredential {
    pub provider: String,
    /// "api_key", "oauth" (a subscription login) or "other".
    pub kind: String,
    pub expires_at: Option<String>,
    /// For a key: its last 4 characters (helmd sends them for keys of 16+ characters).
    pub key_hint: Option<String>,
}

/// A profile (`profile.list`): a named set of Pi credentials. Never carries secret values.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileInfo {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub default: bool,
    pub builtin: bool,
    pub agent_dir: String,
    pub credentials: Vec<ProfileCredential>,
    pub captains: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileListResult {
    pub profiles: Vec<ProfileInfo>,
    pub default_id: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorktreeInfo {
    pub path: String,
    pub branch: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Thread {
    pub id: String,
    pub captain_id: String,
    pub role: String,
    pub name: String,
    pub task: Option<String>,
    pub kind: Option<String>,
    pub cwd: String,
    pub worktree: Option<WorktreeInfo>,
    pub model: ModelRef,
    pub state: String,
    pub last_reply: Option<String>,
    pub needs: Option<String>,
    pub error: Option<String>,
    pub queued_since: Option<String>,
    pub held_by: Option<String>,
    /// A draining restart paused its turn (state `interrupted`); it resumes after the restart.
    pub paused_for_restart: Option<String>,
    /// Its latest run began as the resume after such a pause.
    pub resumed_after_restart: Option<String>,
    /// The last run failed on a network error; helmd resumes it once the network is back.
    pub waiting_for_network: Option<String>,
    /// That error, one line.
    pub network_error: Option<String>,
    pub usage: Usage,
    pub updated_at: String,
}

impl Thread {
    /// The state for people: "needs input", "paused for restart", "running (resumed)", …
    pub fn state_label(&self) -> String {
        match self.state.as_str() {
            "interrupted" if self.paused_for_restart.is_some() => "paused for restart".into(),
            "interrupted" if self.waiting_for_network.is_some() => "waiting for network".into(),
            "running" if self.resumed_after_restart.is_some() => "running (resumed after restart)".into(),
            s => s.replace('_', " "),
        }
    }
}

/// `captain.list`: each captain with its digest (the mention list's purposes and aliases).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CaptainListResult {
    pub captains: Vec<CaptainInfo>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CaptainInfo {
    pub captain: Captain,
    pub digest: Digest,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CaptainGetResult {
    pub captain: Captain,
    pub thread: Thread,
    pub digest: Digest,
    pub crew_threads: Vec<Thread>,
    pub drive_path: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TranscriptItem {
    pub entry_id: String,
    pub timestamp: String,
    pub role: String,
    pub text: String,
    pub tool_name: Option<String>,
    pub is_error: bool,
    /// Custom messages: Pi's `customType`.
    pub custom_type: Option<String>,
    /// Tool results: the call it answers.
    pub tool_call_id: Option<String>,
    /// Tool results: how long the tool ran. Assistant messages: how long the model took.
    pub duration_ms: Option<u64>,
    /// Tool results of `edit`: the unified diff.
    pub diff: Option<String>,
    /// Assistant messages: thinking text, tool calls with arguments, usage of that call.
    pub thinking: Option<String>,
    pub tool_calls: Vec<ToolCall>,
    pub model: Option<String>,
    pub usage: Option<TurnUsage>,
    pub stop_reason: Option<String>,
    pub error_message: Option<String>,
    /// Compaction summaries: the context size before compacting.
    pub tokens_before: Option<u64>,
}

/// A tool call of an assistant message (`TranscriptToolCall`, `src/protocol/model.ts`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub args: Value,
}

/// Tokens and cost of one model call (`TranscriptUsage`).
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cost_usd: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Transcript {
    pub items: Vec<TranscriptItem>,
    pub last_entry_id: Option<String>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadReadResult {
    pub thread: Thread,
    pub transcript: Option<Transcript>,
}

// ---------------------------------------------------------------- Dispatch host (src/protocol/dispatch.ts)

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DispatchDialog {
    pub id: String,
    pub method: String,
    pub title: String,
    pub message: Option<String>,
    pub options: Option<Vec<String>>,
    pub placeholder: Option<String>,
    pub prefill: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DispatchNotice {
    pub id: String,
    pub level: String,
    pub text: String,
    pub time: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DispatchHostState {
    pub status: String,
    pub busy: bool,
    pub session_file: Option<String>,
    pub model: Option<ModelRef>,
    pub thinking_level: Option<String>,
    pub pid: Option<u32>,
    pub error: Option<String>,
    pub dialogs: Vec<DispatchDialog>,
    pub notices: Vec<DispatchNotice>,
    pub status_lines: std::collections::BTreeMap<String, String>,
    pub subscribers: u32,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DispatchItem {
    pub entry_id: String,
    pub timestamp: String,
    pub role: String,
    pub text: String,
    pub tool_calls: Option<Vec<String>>,
    pub tool_name: Option<String>,
    pub is_error: bool,
    pub stop_reason: Option<String>,
    pub error_message: Option<String>,
    /// Assistant messages: the error was a network error (Dispatch retries it when the network is back).
    pub network: bool,
    pub custom_type: Option<String>,
    pub details: Option<Value>,
    /// User messages: their images (references into helmd's attachment store).
    pub images: Vec<ImageRef>,
}

impl DispatchItem {
    /// An assistant message that only failed on the network (no words, no tool calls).
    pub fn network_failure(&self) -> bool {
        self.role == "assistant" && self.network && self.text.is_empty() && self.tool_calls.as_ref().is_none_or(|t| t.is_empty())
    }
}

/// A stored image (src/protocol/attachments.ts `ImageRef`): `<HELM_HOME>/attachments/<id>.<ext>`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ImageRef {
    pub id: String,
    pub mime_type: String,
    pub bytes: u64,
    pub name: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

impl ImageRef {
    pub fn size(&self) -> Option<(u32, u32)> {
        Some((self.width?, self.height?))
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DispatchReadResult {
    pub session_file: Option<String>,
    pub items: Vec<DispatchItem>,
    pub last_entry_id: Option<String>,
    pub truncated: bool,
    pub reset: bool,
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

/// A helmd event (src/protocol/events.ts); the app only looks at its type and captain, and at
/// the live-reload fields of `dev.reload`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HelmEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub seq: u64,
    pub time: String,
    pub captain_id: Option<String>,
    pub thread_id: Option<String>,
    /// `captain.changed`: created, updated, archived, unarchived or deleted.
    pub change: Option<String>,
    /// `dev.reload`: how far applying new code got.
    pub phase: Option<String>,
    /// `dev.reload`: one line for people.
    pub text: Option<String>,
    /// `dev.reload`: what failed (the end of the command's output).
    pub error: Option<String>,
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
}

// ---------------------------------------------------------------- artifacts (src/protocol/artifacts.ts)

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactVersion {
    pub version: u32,
    pub thread_id: String,
    pub title: String,
    /// `markdown`, `html`, `svg`, `mermaid` or `image`.
    pub kind: String,
    /// The file name in the artifact's folder (`v3.md`).
    pub file: String,
    pub bytes: u64,
    pub mime_type: String,
    pub created_at: String,
    pub note: Option<String>,
    /// HTML versions: the rendered preview (a PNG next to the version), once helmd made one.
    pub preview: Option<String>,
    /// HTML versions: helmd could not render a preview; none is coming.
    pub preview_failed: bool,
    /// Markdown versions: the `::decision` blocks, in document order (`decide.rs`).
    pub decisions: Vec<DecisionBlock>,
}

/// One option of a `::decision` block.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DecisionOption {
    pub key: String,
    pub label: String,
    /// Markdown: what picking it means.
    pub why: Option<String>,
    pub recommended: bool,
}

/// A `::decision{#id}` block of a markdown version, as helmd parsed it at publish.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DecisionBlock {
    pub id: String,
    /// Inline markdown.
    pub question: String,
    /// `choose`, `multi` or `text`.
    #[serde(rename = "type")]
    pub kind: String,
    pub options: Vec<DecisionOption>,
    /// `text`: the suggested answer.
    pub default: Option<String>,
    /// The author's final answer: option keys, or the text.
    pub settled: Vec<String>,
    pub optional: bool,
    /// UTF-8 byte range of the block in the version's text.
    pub start: usize,
    pub end: usize,
    pub line: u32,
}

/// What the user answered before a change.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DecisionPrevious {
    pub picks: Vec<String>,
    pub text: Option<String>,
}

/// The user's answer to one block (`decisions.json`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DecisionAnswer {
    pub block_id: String,
    pub version: u32,
    pub picks: Vec<String>,
    pub text: Option<String>,
    /// `draft` or `sent`.
    pub state: String,
    pub answered_at: String,
    pub sent_at: Option<String>,
    pub previous: Option<DecisionPrevious>,
    pub changed: bool,
    /// The latest version no longer fits it: asks to confirm again.
    pub stale: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactDecisionsResult {
    pub version: u32,
    pub blocks: Vec<DecisionBlock>,
    pub answers: Vec<DecisionAnswer>,
    pub open: Vec<String>,
    /// The user cancelled the latest version's decisions (`artifact.cancelDecisions`).
    pub cancelled: Option<DecisionsCancelled>,
}

/// The user cancelled the plan: `version`'s open decisions (`block_ids`) are dropped.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DecisionsCancelled {
    pub version: u32,
    pub at: String,
    pub reason: Option<String>,
    pub block_ids: Vec<String>,
}

/// `artifact.cancelDecisions`'s result (the parts the app reads).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactCancelDecisionsResult {
    pub cancelled: DecisionsCancelled,
    pub discarded: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactDecideResult {
    pub answer: Option<DecisionAnswer>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Artifact {
    pub id: String,
    pub captain_id: String,
    /// The thread that published the first version.
    pub thread_id: String,
    /// Title and kind of the latest version.
    pub title: String,
    pub kind: String,
    /// The latest version.
    pub version: u32,
    pub created_at: String,
    pub updated_at: String,
    /// Oldest first.
    pub versions: Vec<ArtifactVersion>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactListResult {
    pub artifacts: Vec<Artifact>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactGetResult {
    pub artifact: Artifact,
    pub version: ArtifactVersion,
    /// Absolute path of the version's file.
    pub path: String,
    /// The body, for text kinds.
    pub text: Option<String>,
}

/// Where a comment's passage is in its version's markdown source (`ArtifactCommentAnchor`).
#[derive(Clone, Debug, Default, Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactCommentAnchor {
    /// The passage's markdown source, exactly as in the version's text.
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
    /// UTF-8 byte offset of `quote` in the version's text.
    pub start: usize,
    /// 1-based line of `start`.
    pub line: u32,
    /// The headings the passage is under, outermost first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub headings: Vec<String>,
    /// The passage as the panel drew it.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub text: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactCommentTarget {
    pub thread_id: String,
    pub captain_id: String,
    /// The publishing thread it fell back from (archived or gone).
    pub fallback_from: Option<String>,
}

/// The user's comment on a markdown artifact (`ArtifactComment`), kept by helmd in the artifact's
/// `comments.json`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactComment {
    pub id: String,
    pub version: u32,
    /// None: a note on the whole document.
    pub anchor: Option<ArtifactCommentAnchor>,
    pub text: String,
    pub created_at: String,
    pub updated_at: String,
    pub sent_at: Option<String>,
    pub sent_to: Option<ArtifactCommentTarget>,
    /// `comment` (also when absent, in older files) or `question`.
    pub kind: Option<String>,
    /// A question's side thread, oldest first.
    pub replies: Vec<ArtifactCommentReply>,
    /// A comment made by accepting a proposed change: the question and reply it came from.
    pub proposed_in: Option<ArtifactCommentSource>,
}

/// Where an accepted proposal's comment came from (`ArtifactCommentSource`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactCommentSource {
    pub comment_id: String,
    pub reply_id: String,
}

impl ArtifactComment {
    pub fn is_question(&self) -> bool {
        self.kind.as_deref() == Some("question")
    }
}

/// The user's author id on a reply (`ARTIFACT_REPLY_USER`); otherwise the answering thread's id.
pub const ARTIFACT_REPLY_USER: &str = "user";

/// One message of a question's side thread (`ArtifactCommentReply`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactCommentReply {
    pub id: String,
    /// `user`, or the id of the thread that answered.
    pub author: String,
    /// Markdown.
    pub text: String,
    pub at: String,
    /// An agent's answer: the change it proposes (absent in older files).
    pub proposal: Option<ArtifactReplyProposal>,
}

impl ArtifactCommentReply {
    pub fn by_user(&self) -> bool {
        self.author == ARTIFACT_REPLY_USER
    }
}

/// A change an answer proposes (`ArtifactReplyProposal`): Accept makes it a draft comment.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactReplyProposal {
    /// Markdown.
    pub text: String,
    /// `accepted` or `dismissed`; None while open.
    pub state: Option<String>,
    /// `accepted`: the draft comment it became.
    pub comment_id: Option<String>,
    pub resolved_at: Option<String>,
}

impl ArtifactReplyProposal {
    pub fn is_open(&self) -> bool {
        self.state.is_none()
    }
}

/// `artifact.resolveProposal`'s result.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactResolveProposalResult {
    /// The question, its proposal resolved.
    pub comment: ArtifactComment,
    /// Accept: the draft comment it became.
    pub draft: Option<ArtifactComment>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactCommentsResult {
    pub comments: Vec<ArtifactComment>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactSaveCommentResult {
    pub comment: ArtifactComment,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactSendCommentsResult {
    pub sent: Vec<ArtifactComment>,
    /// The decisions sent with them (`includeDecisions`).
    pub decisions: Vec<DecisionAnswer>,
    pub to: ArtifactCommentTarget,
    /// `started`, `queued`, `steered`, `interrupted` or `waiting`.
    pub delivery: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArtifactFollowUpResult {
    pub comment: ArtifactComment,
    pub to: ArtifactCommentTarget,
    pub delivery: String,
}

/// A file a thread produced: a report, an artifact (at its latest version) or a declared file.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct OutputFile {
    pub path: String,
    pub thread_id: String,
    /// `report`, `artifact` or `file`.
    pub kind: String,
    pub title: Option<String>,
    pub artifact_id: Option<String>,
    pub version: Option<u32>,
    pub time: String,
    pub bytes: Option<u64>,
    pub missing: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OutputListResult {
    /// Newest first.
    pub files: Vec<OutputFile>,
}

// ---------------------------------------------------------------- Helm items in the Dispatch thread
// (src/extension/shared/messages.ts)

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RoutedDetails {
    pub message_id: String,
    /// Images that went with the message.
    pub images: Vec<ImageRef>,
    pub text: String,
    pub captain_id: String,
    pub captain_name: String,
    pub step: String,
    pub classifier: Option<String>,
    pub confidence: Option<f64>,
    pub delivery: String,
    pub rerouted_from: Option<String>,
    pub rerouted: bool,
    pub reworded: bool,
    /// Step "router": no model answer, so it went to the captain you last wrote to.
    pub guessed: bool,
    /// One part of a message split across captains; `text` is then that part.
    pub split: Option<RoutedSplit>,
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
    /// How many captains of the split have replied, this one included.
    pub replied: u32,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplyDetails {
    pub captain_id: String,
    pub captain_name: String,
    pub thread_id: String,
    pub text: String,
    /// The `helm-routed` message id this reply answers (absent in older sessions).
    pub in_reply_to: Option<String>,
    pub catch_up: bool,
    pub error: Option<String>,
    pub split: Option<ReplySplit>,
    /// An open question (`captain.reply.question`): `open` on the reply that deferred to crew,
    /// `answered` on the later reply that answers the message `message_id`.
    pub question: Option<ReplyQuestion>,
}

/// `HelmReplyDetails.question` (`ReplyQuestion` in events.ts).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplyQuestion {
    pub message_id: String,
    /// `open` or `answered`.
    pub status: String,
    pub text: String,
    pub asked_at: String,
    pub thread_ids: Vec<String>,
    pub ack: Option<String>,
}

impl ReplyQuestion {
    pub fn answered(&self) -> bool {
        self.status == "answered"
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedsYouDetails {
    pub captain_id: String,
    pub captain_name: String,
    pub items: Vec<DigestItem>,
    pub added: Vec<String>,
    pub changed: Vec<String>,
}

/// `helm-answer`: the user answered a needs-you item (here, in the terminal Dispatch, or with `helm answer`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AnswerDetails {
    pub captain_id: String,
    pub captain_name: String,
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
    pub captain_id: Option<String>,
    pub thread_id: Option<String>,
    /// A crew thread's lifecycle notice: "started", "finished", "failed" or "asking".
    pub lifecycle: Option<String>,
}

// ---------------------------------------------------------------- settings (src/protocol/settings.ts)

/// One classifier credential: whether it is stored, never its value (ids excepted).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CredentialStatus {
    pub field: String,
    pub label: String,
    pub env: String,
    pub secret: bool,
    pub stored: bool,
    /// Non-secret fields only (account and gateway ids).
    pub value: Option<String>,
    /// helmd's environment sets `env`.
    pub environment: bool,
    /// "oauth": signed in with `/login`, not editable here.
    pub stored_kind: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ClassifierCandidateStatus {
    pub model: String,
    pub provider: Option<String>,
    /// ready | no-credentials | unchecked | invalid
    pub status: String,
    pub missing: Vec<String>,
    /// settings | environment | login | oauth (helm cloudflare login)
    pub source: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsGetResult {
    pub credentials: Vec<CredentialStatus>,
    pub classifiers: Vec<ClassifierCandidateStatus>,
    pub auth_file: String,
    pub projects_root: String,
    pub projects_root_effective: String,
}

/// Parse an item's details into its type, if it has them.
pub fn details<T: for<'de> Deserialize<'de>>(item: &DispatchItem) -> Option<T> {
    item.details.clone().and_then(|v| serde_json::from_value(v).ok())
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
        assert!(each_fixture::<Captain>("captain") > 0);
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
            r#"{"reason":"new code","since":"2026-11-24T17:29:00Z","waitingFor":["a","b"],"mode":"drain","phase":"draining","deadline":"2026-11-24T17:33:00Z"}"#,
        )
        .unwrap();
        assert_eq!(p.line(now), "helmd restarting in 3m (draining 2 threads)");
        // A helmd from before draining restarts: a when-idle one.
        let old: PendingRestart = serde_json::from_str(r#"{"reason":"x","since":"","waitingFor":["a"]}"#).unwrap();
        assert_eq!(old.line(now), "helmd restarts once idle (waiting for 1 thread)");
        let t: Thread = serde_json::from_str(r#"{"state":"interrupted","pausedForRestart":"2026-11-24T17:33:00Z"}"#).unwrap();
        assert_eq!(t.state_label(), "paused for restart");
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
                "details":{"messageId":"m","text":"fix it","captainId":"board","captainName":"Board","step":"classifier","classifier":"clef","confidence":0.93,"delivery":"queue"}}"#,
        )
        .unwrap();
        let d: RoutedDetails = details(&item).unwrap();
        assert_eq!(d.captain_name, "Board");
        assert_eq!(d.confidence, Some(0.93));
        assert!(d.split.is_none());
    }

    #[test]
    fn split_details_parse() {
        let item: DispatchItem = serde_json::from_str(
            r#"{"entryId":"e6","timestamp":"t","role":"helm","text":"→ Board","customType":"helm-routed",
                "details":{"messageId":"m","text":"fix it.","captainId":"board","captainName":"Board","step":"address","delivery":"queue",
                "split":{"index":1,"count":2,"message":"@board fix it. @docs note it."}}}"#,
        )
        .unwrap();
        let d: RoutedDetails = details(&item).unwrap();
        let split = d.split.unwrap();
        assert_eq!((split.index, split.count), (1, 2));
        assert_eq!(split.message.as_deref(), Some("@board fix it. @docs note it."));
        let reply: DispatchItem = serde_json::from_str(
            r#"{"entryId":"e7","timestamp":"t","role":"helm","text":"Docs: ok","customType":"helm-reply",
                "details":{"captainId":"docs","captainName":"Docs","threadId":"t","text":"ok","split":{"index":2,"count":2,"replied":1}}}"#,
        )
        .unwrap();
        let r: ReplyDetails = details(&reply).unwrap();
        let split = r.split.unwrap();
        assert_eq!((split.index, split.count, split.replied), (2, 2, 1));
    }
}

// ---------------------------------------------------------------- usage.summary (src/protocol/usage.ts)

/// Token counts and cost of a group of model calls. Each breakdown row flattens these in.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageTotals {
    pub calls: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// At API prices, whatever paid for it.
    pub cost_usd: f64,
    /// Part of `cost_usd` on a subscription login: API-equivalent, not billed. 0 from an older helmd.
    pub subscription_usd: f64,
    /// Part of `cost_usd` on an API key: real spend. 0 from an older helmd.
    pub api_usd: f64,
}

/// One billing mode's share: "subscription", "api" or "other".
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageByBilling {
    pub billing: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageByRole {
    pub role: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageByModel {
    pub model: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageByCaptain {
    pub captain_id: String,
    pub name: Option<String>,
    pub archived: bool,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageByProfile {
    pub profile_id: String,
    pub name: Option<String>,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageByThread {
    pub thread_id: String,
    pub captain_id: String,
    /// "captain" or "crew".
    pub role: String,
    pub name: Option<String>,
    pub kind: Option<String>,
    /// "provider/id".
    pub model: Option<String>,
    pub state: Option<String>,
    pub archived: bool,
    pub compaction_usd: f64,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageTrendPoint {
    /// "YYYY-MM-DD", or "YYYY-MM-DDTHH" for hours.
    pub start: String,
    pub cost_usd: f64,
    /// Part of `cost_usd` covered by a subscription.
    pub subscription_usd: f64,
    pub calls: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageSummary {
    pub range: String,
    pub since: Option<String>,
    pub until: String,
    pub total: UsageTotals,
    pub cache_read_share: f64,
    /// Subscription, API, other, in that order. Empty from an older helmd.
    pub by_billing: Vec<UsageByBilling>,
    pub by_role: Vec<UsageByRole>,
    pub by_model: Vec<UsageByModel>,
    pub by_captain: Vec<UsageByCaptain>,
    /// Absent from an older helmd.
    pub by_profile: Vec<UsageByProfile>,
    pub by_thread: Vec<UsageByThread>,
    pub thread_count: u64,
    /// "hour" or "day".
    pub trend_unit: String,
    pub trend: Vec<UsageTrendPoint>,
    pub first_at: Option<String>,
    pub notes: Vec<String>,
}

impl UsageSummary {
    /// The totals of one billing mode, when helmd split them.
    pub fn billing(&self, mode: &str) -> Option<&UsageTotals> {
        self.by_billing.iter().find(|b| b.billing == mode).map(|b| &b.totals)
    }
}

// ---------------------------------------------------------------- usage.limits (src/protocol/usage.ts)

/// One rate-limit window of a subscription.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SubscriptionWindow {
    pub id: String,
    /// "5-hour", "weekly", "weekly (Opus)".
    pub label: String,
    /// Used, 0–100.
    pub utilization: f64,
    pub resets_at: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExtraUsage {
    pub used_usd: f64,
    pub limit_usd: f64,
    pub utilization: f64,
}

/// The limits of one subscription login.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SubscriptionLimits {
    pub profile_id: String,
    pub profile_name: Option<String>,
    pub provider: String,
    pub service: String,
    pub account: Option<String>,
    /// "ok", "expired" or "error".
    pub status: String,
    pub error: Option<String>,
    pub windows: Vec<SubscriptionWindow>,
    pub extra_usage: Option<ExtraUsage>,
    pub fetched_at: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageLimits {
    pub logins: Vec<SubscriptionLimits>,
}

// ---------------------------------------------------------------- models.list (src/protocol/models.ts)

/// One model a captain's profile can use.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AvailableModel {
    /// "provider/id".
    pub id: String,
    pub provider: String,
    pub name: String,
    /// Highest thinking level; `None`: any. "off": no reasoning.
    pub thinking_cap: Option<String>,
    pub context_window: Option<f64>,
}

/// `models.list`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelsListResult {
    pub models: Vec<AvailableModel>,
    pub profile_id: String,
    pub error: Option<String>,
}

// ---------------------------------------------------------------- recent work (src/protocol/work.ts)

/// `work.recent`: a captain's rolling summary of recent work.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkRecent {
    pub summary: Option<WorkSummary>,
    /// Log entries newer than the summary.
    pub pending: u32,
    /// A summary is being written now.
    pub running: bool,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkSummary {
    pub captain_id: String,
    /// What shipped lately, one short paragraph: all the app shows. Absent in summaries written
    /// before it existed (helmd writes one on the next update). The structured entries behind it
    /// are for the captain and the CLI; the app does not read them.
    pub recap: Option<String>,
    pub updated_at: String,
}
