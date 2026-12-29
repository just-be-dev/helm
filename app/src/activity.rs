//! Live activity of running threads (helmd's `activity.*`, `src/protocol/activity.ts`): the
//! strip above the Orchestrator composer and the "Now" block of the thread inspector.
//!
//! helmd pushes the whole picture (at most once a second) as `activity` notifications after
//! `activity.subscribe`; the app keeps the latest list and formats it here. Pure functions, so
//! the formatting is tested without a window.

use serde::Deserialize;

/// One thing a thread did (a tool call, or a phase like "compacting its context").
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ActivityStep {
    pub at: String,
    pub text: String,
    pub tool: Option<String>,
    /// Its tool call, for `thread.cancelTool` (absent from an older helmd).
    pub tool_call_id: Option<String>,
    pub duration_ms: Option<u64>,
    pub error: bool,
}

/// What one running thread is doing now.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadActivity {
    pub thread_id: String,
    pub agent_id: String,
    pub role: String,
    pub name: String,
    pub state: String,
    pub run_started_at: Option<String>,
    pub run_ended_at: Option<String>,
    pub doing: String,
    pub doing_since: String,
    pub tool_calls: u64,
    pub cost_usd: f64,
    pub recent: Vec<ActivityStep>,
    /// The thread's progress line of this run (`thread.progress`).
    pub progress: Option<crate::protocol::ThreadProgress>,
    /// A cheap model's few words on what it is doing (`models.activity`), from this run.
    pub summary: Option<ActivitySummary>,
    /// Its background commands (`Thread.background`): idle with one, it waits on it.
    pub background: Vec<crate::protocol::ThreadBackground>,
}

/// A model-written summary of what a thread is doing (`ThreadActivity.summary`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ActivitySummary {
    pub text: String,
    pub at: String,
}

/// A summary older than this no longer stands in for the live step (helmd's `ACTIVITY_SUMMARY_FRESH_MS`).
pub const SUMMARY_FRESH_MS: i64 = 120_000;

/// What the running box says a thread is doing now.
#[derive(Clone, Debug, PartialEq)]
pub enum NowLine {
    /// The thread's own progress line.
    Progress(String),
    /// A fresh model summary.
    Summary(String),
    /// The raw live step.
    Step(String),
}

/// `activity.subscribe`'s result and the `activity` notification's params.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ActivityPicture {
    pub subscription_id: String,
    pub threads: Vec<ThreadActivity>,
}

impl ThreadActivity {
    /// The agent's name, or the thread's id and name.
    pub fn label(&self) -> String {
        if self.role == "agent" {
            return if self.name.is_empty() { self.agent_id.clone() } else { self.name.clone() };
        }
        if self.name.is_empty() || self.name == self.thread_id { self.thread_id.clone() } else { format!("{} {}", self.thread_id, self.name) }
    }

    /// The line for the running box: the progress line, else a fresh summary, else the live step.
    pub fn now_line(&self, now_ms: i64) -> NowLine {
        if self.paused() {
            return NowLine::Step(String::new());
        }
        if self.waits() {
            return NowLine::Step(format!("Waiting on {}", crate::waiting::what(&self.background)));
        }
        if self.left_on() {
            return NowLine::Step(format!("Background: {}", crate::waiting::what(&self.background)));
        }
        if let Some(p) = &self.progress {
            return NowLine::Progress(p.text.clone());
        }
        if let Some(s) = &self.summary
            && !s.text.is_empty()
            && parse_iso_ms(&s.at).is_some_and(|at| now_ms - at < SUMMARY_FRESH_MS)
        {
            return NowLine::Summary(s.text.clone());
        }
        NowLine::Step(self.doing.clone())
    }

    /// Waiting for a free slot (`limits.maxRunningThreads`), not running yet.
    pub fn queued(&self) -> bool {
        self.run_started_at.is_none() && self.doing == "waiting for a free slot"
    }

    /// Paused at a step boundary (`thread.pause`, or a restart); the resume continues the run.
    pub fn paused(&self) -> bool {
        self.state == "paused"
    }

    /// Its worktree is still being made; its first turn starts after that.
    pub fn starting(&self) -> bool {
        self.state == "idle" && self.doing == "making its worktree"
    }

    /// Its turn is over with a background command on: it goes on when that ends.
    pub fn waits(&self) -> bool {
        self.state == "idle" && !self.background.is_empty() && !self.queued() && !self.starting()
    }

    /// Stopped, failed or asking you something, with a background command still on.
    pub fn left_on(&self) -> bool {
        !self.background.is_empty() && !matches!(self.state.as_str(), "running" | "idle" | "paused") && !self.queued()
    }

    /// In a turn now: not waiting for anything first.
    pub fn working(&self) -> bool {
        !(self.queued() || self.paused() || self.starting() || self.waits() || self.left_on())
    }

    /// The model working rather than a tool: drawn quieter.
    pub fn quiet(&self) -> bool {
        !self.working() || matches!(self.doing.as_str(), "thinking" | "writing" | "starting")
    }

    /// How long the current tool step has run ("21m"), and whether that is long (20 minutes or
    /// more, when helmd reports the call to its agent). `None` while the model works or queued.
    pub fn step_for(&self, now_ms: i64) -> Option<(String, bool)> {
        if self.quiet() || self.run_ended_at.is_some() {
            return None;
        }
        let start = parse_iso_ms(&self.doing_since)?;
        let text = elapsed(Some(&self.doing_since), now_ms);
        if text.is_empty() || text == "now" {
            return None;
        }
        Some((text, now_ms - start >= LONG_STEP_MS))
    }

    /// Right column: "12m · $1.84", "queued 1m", or how long the command it waits on has run.
    pub fn info(&self, now_ms: i64) -> String {
        if self.waits() || self.left_on() {
            return crate::waiting::since(&self.background, now_ms);
        }
        if self.starting() {
            return format!("starting {}", elapsed(Some(&self.doing_since), now_ms));
        }
        if self.queued() {
            return format!("queued {}", elapsed(Some(&self.doing_since), now_ms));
        }
        if self.paused() {
            return format!("paused {}", elapsed(Some(&self.doing_since), now_ms));
        }
        let since = self.run_started_at.as_deref().unwrap_or(&self.doing_since);
        [elapsed(Some(since), now_ms), cost(self.cost_usd)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ")
    }
}

/// A tool step this long is drawn as a warning (helmd's default `limits.toolCallAlertMinutes`).
pub const LONG_STEP_MS: i64 = 20 * 60 * 1000;

/// Milliseconds since the epoch for helmd's timestamps (`Date.toISOString()`:
/// `YYYY-MM-DDTHH:MM:SS(.mmm)Z`). `None` for anything else.
pub fn parse_iso_ms(iso: &str) -> Option<i64> {
    let b = iso.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' || !iso.ends_with('Z') {
        return None;
    }
    let num = |r: std::ops::Range<usize>| iso.get(r)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, s) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let frac = &iso[19..iso.len() - 1];
    let ms = match frac.strip_prefix('.') {
        Some(f) if !f.is_empty() && f.bytes().all(|c| c.is_ascii_digit()) => {
            let three: String = f.chars().chain("000".chars()).take(3).collect();
            three.parse::<i64>().ok()?
        }
        None if frac.is_empty() => 0,
        _ => return None,
    };
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || s > 60 {
        return None;
    }
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if mo <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + h) * 60 + mi) * 60_000 + s * 1000 + ms)
}

/// `Date.toISOString()` for milliseconds since the epoch (the inverse of `parse_iso_ms`).
pub fn format_iso_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    // Civil date from days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    let (h, mi, s, milli) = (rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
}

/// Now, in milliseconds since the epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// "now", "42s", "4m", "1h 05m": how long since `from`. "" when unknown.
pub fn elapsed(from: Option<&str>, now_ms: i64) -> String {
    let Some(start) = from.and_then(parse_iso_ms) else { return String::new() };
    let s = ((now_ms - start) / 1000).max(0);
    if s < 5 {
        "now".into()
    } else if s < 60 {
        format!("{s}s")
    } else if s < 3600 {
        format!("{}m", s / 60)
    } else {
        format!("{}h {:02}m", s / 3600, (s % 3600) / 60)
    }
}

/// How long something has waited, coarse: "just now", "12m", "2h 20m", "2d 2h".
pub fn waited(secs: i64) -> String {
    let (d, h, m) = (secs / 86_400, secs % 86_400 / 3600, secs % 3600 / 60);
    if secs < 60 {
        "just now".into()
    } else if d > 0 {
        format!("{d}d {h}h")
    } else if h > 0 {
        format!("{h}h {m:02}m")
    } else {
        format!("{m}m")
    }
}

/// Seconds from `iso` until `now_ms`, none when it does not parse.
pub fn secs_since(iso: Option<&str>, now_ms: i64) -> Option<i64> {
    Some(((now_ms - parse_iso_ms(iso?)?) / 1000).max(0))
}

/// "$0.42", "$12", "<$0.01"; "" before anything was spent.
pub fn cost(usd: f64) -> String {
    if !usd.is_finite() || usd <= 0.0 {
        String::new()
    } else if usd < 0.01 {
        "<$0.01".into()
    } else if usd >= 10.0 {
        format!("${usd:.0}")
    } else {
        format!("${usd:.2}")
    }
}

/// A step as one line for the inspector: "editing src/a.ts · 2s · 40s ago".
#[cfg(test)]
pub fn step_line(step: &ActivityStep, now_ms: i64) -> String {
    let mut parts = vec![step.text.clone()];
    match step.duration_ms {
        None => parts.push("running".into()),
        Some(ms) if ms < 1000 => parts.push(format!("{ms}ms")),
        Some(ms) => parts.push(format!("{}s", (ms + 500) / 1000)),
    }
    let when = elapsed(Some(&step.at), now_ms);
    if !when.is_empty() && when != "now" {
        parts.push(format!("{when} ago"));
    }
    parts.join(" · ")
}

/// The strip's title: "2 running", "1 running · 1 queued · 1 paused".
pub fn strip_title(threads: &[ThreadActivity]) -> String {
    let queued = threads.iter().filter(|t| t.queued()).count();
    let paused = threads.iter().filter(|t| t.paused()).count();
    let starting = threads.iter().filter(|t| t.starting()).count();
    let waiting = threads.iter().filter(|t| t.waits()).count();
    let left_on = threads.iter().filter(|t| t.left_on()).count();
    let running = threads.iter().filter(|t| t.working()).count();
    let mut parts = Vec::new();
    if running > 0 {
        parts.push(format!("{running} running"));
    }
    if starting > 0 {
        parts.push(format!("{starting} starting"));
    }
    if waiting > 0 {
        parts.push(format!("{waiting} waiting"));
    }
    if left_on > 0 {
        parts.push(format!("{left_on} with a command in the background"));
    }
    if queued > 0 {
        parts.push(format!("{queued} queued"));
    }
    if paused > 0 {
        parts.push(format!("{paused} paused"));
    }
    parts.join(" · ")
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-03-01T12:00:00.000Z";

    fn at(secs_ago: i64) -> String {
        // Only for small offsets within the same hour, which is all the tests need.
        let total = 12 * 3600 - secs_ago;
        format!("2026-03-01T{:02}:{:02}:{:02}.000Z", total / 3600, (total % 3600) / 60, total % 60)
    }

    fn act(id: &str) -> ThreadActivity {
        ThreadActivity {
            thread_id: id.into(),
            agent_id: "board".into(),
            role: if id.ends_with("-agent") { "agent" } else { "thread" }.into(),
            name: if id.ends_with("-agent") { "Board" } else { "Fix login" }.into(),
            state: "running".into(),
            run_started_at: Some(at(725)),
            doing: "running mise run check".into(),
            doing_since: at(5),
            cost_usd: 1.841,
            ..Default::default()
        }
    }

    #[test]
    fn waited_is_coarse() {
        assert_eq!(waited(30), "just now");
        assert_eq!(waited(12 * 60), "12m");
        assert_eq!(waited(2 * 3600 + 5 * 60), "2h 05m");
        assert_eq!(waited(2 * 86_400 + 2 * 3600 + 59), "2d 2h");
        let now = parse_iso_ms(NOW).unwrap();
        assert_eq!(secs_since(Some(&at(90)), now), Some(90));
        assert_eq!(secs_since(Some("nope"), now), None);
    }

    #[test]
    fn step_time_shows_for_tools_and_warns_when_long() {
        let now = parse_iso_ms(NOW).unwrap();
        let mut a = act("helm-1");
        a.doing_since = at(240);
        assert_eq!(a.step_for(now), Some(("4m".into(), false)));
        a.doing_since = at(25 * 60);
        assert_eq!(a.step_for(now), Some(("25m".into(), true)));
        a.doing_since = at(2);
        assert_eq!(a.step_for(now), None);
        a.doing = "thinking".into();
        a.doing_since = at(600);
        assert_eq!(a.step_for(now), None);
    }

    #[test]
    fn parses_helmd_timestamps() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-03-01T12:00:00.000Z"), Some(1_772_366_400_000));
        assert_eq!(parse_iso_ms("2026-03-01T12:00:01Z"), Some(1_772_366_401_000));
        assert_eq!(parse_iso_ms("2000-02-29T00:00:00.5Z"), Some(951_782_400_500));
        assert_eq!(parse_iso_ms("2026-03-01 12:00:00"), None);
        assert_eq!(parse_iso_ms(""), None);
        for iso in ["1970-01-01T00:00:00.000Z", "2026-03-01T12:00:00.000Z", "2000-02-29T23:59:59.999Z", "2100-12-31T01:02:03.004Z"] {
            assert_eq!(format_iso_ms(parse_iso_ms(iso).unwrap()), iso);
        }
    }

    #[test]
    fn formats_elapsed_and_cost() {
        let now = parse_iso_ms(NOW).unwrap();
        assert_eq!(elapsed(Some(&at(2)), now), "now");
        assert_eq!(elapsed(Some(&at(42)), now), "42s");
        assert_eq!(elapsed(Some(&at(299)), now), "4m");
        assert_eq!(elapsed(Some("2026-03-01T10:55:00.000Z"), now), "1h 05m");
        assert_eq!(elapsed(None, now), "");
        assert_eq!(cost(0.0), "");
        assert_eq!(cost(0.004), "<$0.01");
        assert_eq!(cost(0.42), "$0.42");
        assert_eq!(cost(12.4), "$12");
    }

    #[test]
    fn rows_say_who_what_how_long_and_how_much() {
        let now = parse_iso_ms(NOW).unwrap();
        let work_thread = act("board-3");
        assert_eq!(work_thread.label(), "board-3 Fix login");
        assert_eq!(work_thread.info(now), "12m · $1.84");
        assert!(!work_thread.quiet());
        let agent = ThreadActivity { doing: "thinking".into(), cost_usd: 0.0, ..act("board-agent") };
        assert_eq!(agent.label(), "Board");
        assert_eq!(agent.info(now), "12m");
        assert!(agent.quiet());
        let queued = ThreadActivity { run_started_at: None, doing: "waiting for a free slot".into(), doing_since: at(70), ..act("board-4") };
        assert!(queued.queued());
        assert_eq!(queued.info(now), "queued 1m");
        assert_eq!(strip_title(&[work_thread.clone(), agent, queued]), "2 running · 1 queued");
        let paused = ThreadActivity { state: "paused".into(), doing: "paused".into(), doing_since: at(120), ..work_thread.clone() };
        assert!(paused.paused() && paused.quiet());
        assert_eq!(paused.info(now), "paused 2m");
        assert_eq!(strip_title(&[work_thread, paused]), "1 running · 1 paused");
    }

    #[test]
    fn steps_read_as_one_line() {
        let now = parse_iso_ms(NOW).unwrap();
        let step = |d: Option<u64>| ActivityStep { at: at(40), text: "editing src/a.ts".into(), duration_ms: d, ..Default::default() };
        assert_eq!(step_line(&step(Some(2000)), now), "editing src/a.ts · 2s · 40s ago");
        assert_eq!(step_line(&step(Some(12)), now), "editing src/a.ts · 12ms · 40s ago");
        assert_eq!(step_line(&step(None), now), "editing src/a.ts · running · 40s ago");
    }

    #[test]
    fn parses_a_notification_and_ignores_unknown_fields() {
        let raw = serde_json::json!({
            "subscriptionId": "act-1",
            "threads": [{
                "threadId": "board-3", "agentId": "board", "role": "thread", "name": "Fix", "state": "running",
                "runStartedAt": NOW, "doing": "editing a.ts", "doingSince": NOW, "toolCalls": 2, "costUsd": 0.5,
                "recent": [{ "at": NOW, "text": "editing a.ts", "tool": "edit", "durationMs": 10, "future": true }],
                "somethingNew": 1
            }]
        });
        let p: ActivityPicture = serde_json::from_value(raw).unwrap();
        assert_eq!(p.subscription_id, "act-1");
        assert_eq!(p.threads[0].recent[0].duration_ms, Some(10));
        assert_eq!(p.threads[0].tool_calls, 2);
    }
}
