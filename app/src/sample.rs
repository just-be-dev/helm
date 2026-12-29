//! Sample data for the headless scenes (`--scene dispatch`, `agent`, `dialog`, `stream`, `cards`, …), so the
//! window's look can be checked without helmd: `mise run app:snap`.

use serde_json::json;

use crate::client::Link;
use crate::protocol::{AgentGetResult, DaemonInfo, DispatchHostState, DispatchItem, DispatchNotice, StatusResult, ThreadReadResult};
use crate::state::{App, OpenThread, Stream, View};

fn status() -> StatusResult {
    serde_json::from_value(json!({
        "daemon": { "pid": 4242, "version": "0.1.0", "home": "/Users/you/.helm" },
        "headSeq": 120,
        "counts": { "agents": 3, "threads": 7, "running": 2, "needsInput": 1, "waiting": 0, "processes": 3 },
        "usage": { "turns": 41, "inputTokens": 912000, "outputTokens": 40100, "costUsd": 3.87, "subscriptionUsd": 3.67 },
        "agents": [
            { "agentId": "board", "name": "Board", "alias": "b", "state": "active", "running": 1, "needsInput": 0, "agentThreadState": "idle",
              "digest": { "headline": "Flaky e2e test fixed on a branch; waiting on your merge call",
                          "needsYou": [{ "id": "n1", "text": "Merge board-3 (fix flaky checkout test)? CI is green.", "threadId": "board-3" }],
                          "inProgress": [{ "id": "p1", "text": "Upgrading the date picker", "threadId": "board-4" }],
                          "done": [{ "id": "d1", "text": "Removed the unused feature flag", "link": "https://github.com/acme/shop/pull/412" },
                                   { "id": "d2", "text": "Fixed the flaky checkout test on a branch", "threadId": "board-3" }], "updatedAt": "2026-11-24T17:40:00Z",
                          "deployments": [
                              { "url": "https://shop-storefront-prod-qdsmizkik4otp4l5.acme.workers.dev", "label": "prod", "env": "Cloudflare Workers (acme)",
                                "note": "main at 9d04e77", "updatedAt": "2026-11-24T16:10:00Z" },
                              { "url": "https://staging.shop.acme.dev/checkout", "label": "staging", "updatedAt": "2026-11-23T11:00:00Z" }] } },
            { "agentId": "docs", "name": "Docs", "state": "active", "running": 1, "needsInput": 0, "agentThreadState": "running",
              "digest": { "headline": "Rewriting the install guide for 0.2", "needsYou": [], "inProgress": [{ "id": "p2", "text": "Install guide" }], "done": [], "updatedAt": "2026-11-24T17:41:00Z" } },
            { "agentId": "ops", "name": "Ops", "state": "active", "running": 0, "needsInput": 0, "agentThreadState": "idle",
              "digest": { "headline": "", "needsYou": [], "inProgress": [], "done": [], "updatedAt": "" } }
        ]
    }))
    .unwrap()
}

fn items() -> Vec<DispatchItem> {
    serde_json::from_value(json!([
        { "entryId": "e1", "timestamp": "2026-11-24T17:30:00Z", "role": "helm", "customType": "helm-routed", "text": "→ Board (clef 0.93)",
          "details": { "messageId": "m1", "text": "the checkout e2e test keeps failing on CI, can you look?", "agentId": "board", "agentName": "Board",
                       "step": "classifier", "classifier": "clef", "confidence": 0.93, "delivery": "queue" } },
        { "entryId": "e2", "timestamp": "2026-11-24T17:34:00Z", "role": "helm", "customType": "helm-reply", "text": "Board: …",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "seq": 88,
                       "text": "Found it: the test raced the **payment iframe**. Thread `board-3` fixed it on `helm/board-3`:\n\n- waits for the iframe's `load` event\n- retries the submit once\n\nCI passed three times in a row. Merge it?" } },
        { "entryId": "e3", "timestamp": "2026-11-24T17:34:01Z", "role": "helm", "customType": "helm-needs-you", "text": "Board needs you",
          "details": { "agentId": "board", "agentName": "Board", "seq": 89, "added": ["n1"],
                       "items": [{ "id": "n1", "text": "Merge board-3 (fix flaky checkout test)? CI is green.", "threadId": "board-3" }] } },
        { "entryId": "e4", "timestamp": "2026-11-24T17:36:00Z", "role": "user", "text": "what's everyone working on?" },
        { "entryId": "e5", "timestamp": "2026-11-24T17:36:04Z", "role": "assistant", "text": "", "toolCalls": ["helm_status"] },
        { "entryId": "e6", "timestamp": "2026-11-24T17:36:05Z", "role": "tool", "toolName": "helm_status", "text": "3 agents, 2 running" },
        { "entryId": "e7", "timestamp": "2026-11-24T17:36:09Z", "role": "assistant",
          "text": "Two agents are busy:\n\n| Agent | Doing |\n| --- | --- |\n| Board | upgrading the date picker (board-4) |\n| Docs | rewriting the install guide |\n\nOps is idle. **Board** is waiting on you to merge the e2e fix." },
        { "entryId": "e8", "timestamp": "2026-11-24T17:38:00Z", "role": "helm", "customType": "helm-routed", "text": "→ Docs",
          "details": { "messageId": "m3", "text": "@docs mention the new mise tasks too", "agentId": "docs", "agentName": "Docs", "step": "address", "delivery": "queue" } }
    ]))
    .unwrap()
}

fn connected(s: &mut App) {
    s.link = Link::Connected {
        daemon: Box::new(DaemonInfo { pid: 4242, version: "0.1.0".into(), home: "/Users/you/.helm".into(), ..Default::default() }),
    };
    s.status = Some(status());
    s.reorder_agents(true);
    s.needs_history = Some(Default::default());
    s.dispatch = DispatchHostState { status: "ready".into(), ..Default::default() };
    s.dispatch.status_lines.insert("helm-router".into(), "→ Docs (addressed)".into());
    // The sidebar's usage glance: "45% used · resets <day>" and "$31.92 7d" over the pace bar.
    s.costs.personal_usd = Some(31.92);
    s.costs.limits = serde_json::from_value(json!({ "logins": [{
        "profileId": "main", "profileName": "Main", "provider": "anthropic", "service": "claude", "status": "ok",
        "account": "me@example.com", "fetchedAt": "2026-11-24T17:40:00.000Z",
        "windows": [
            { "id": "five_hour", "label": "5-hour", "utilization": 8,
              "resetsAt": crate::activity::format_iso_ms(crate::activity::now_ms() + 2 * 3_600_000) },
            { "id": "seven_day", "label": "weekly", "utilization": 45,
              "resetsAt": crate::activity::format_iso_ms(crate::activity::now_ms() + 3 * 86_400_000) }
        ]
    }]}))
    .ok();
}

/// Main's weekly window at `used`% with the reset `reset_in` ms away (its 5-hour one at 8%).
fn main_week(s: &mut App, used: f64, reset_in: i64) {
    let now = crate::activity::now_ms();
    s.costs.limits = serde_json::from_value(json!({ "logins": [{
        "profileId": "main", "profileName": "Main", "provider": "anthropic", "service": "claude", "status": "ok",
        "account": "me@example.com", "fetchedAt": crate::activity::format_iso_ms(now),
        "windows": [
            { "id": "five_hour", "label": "5-hour", "utilization": 8, "resetsAt": crate::activity::format_iso_ms(now + 2 * 3_600_000) },
            { "id": "seven_day", "label": "weekly", "utilization": used, "resetsAt": crate::activity::format_iso_ms(now + reset_in) }
        ]
    }]}))
    .ok();
}

/// The sidebar's usage glance, on pace: "38% used · resets <day>", $31.92 of Main's API spend
/// over 7 days; the bar's tick a little past half the week.
pub fn usage_pace(s: &mut App) {
    dispatch(s);
    main_week(s, 38.0, 3 * 86_400_000 + 4 * 3_600_000);
}

/// Running low: Main's week 93% used (red, "Low: 7% left"), and another profile (Warp) nearly
/// spent, the one other profile the footer mentions.
pub fn usage_low(s: &mut App) {
    usage_pace(s);
    main_week(s, 92.6, 2 * 86_400_000 + 9 * 3_600_000);
    if let Some(l) = s.costs.limits.as_mut() {
        let mut warp = l.logins[0].clone();
        warp.profile_id = "warp".into();
        warp.profile_name = Some("Warp".into());
        warp.account = Some("me@warp.dev".into());
        warp.windows[1].utilization = 96.0;
        l.logins.push(warp);
    }
}

/// Lots unused near the reset: 38% used with 28 hours left ("62% unused · 28h left", accent).
pub fn usage_unused(s: &mut App) {
    usage_pace(s);
    main_week(s, 38.0, 28 * 3_600_000);
    s.costs.personal_usd = Some(0.0);
}

/// Main's Claude login expired: no bar, "Claude limits unavailable", the spend still shows.
pub fn usage_unavailable(s: &mut App) {
    usage_pace(s);
    s.costs.limits = serde_json::from_value(json!({ "logins": [{
        "profileId": "main", "profileName": "Main", "provider": "anthropic", "service": "claude", "status": "expired",
        "account": "me@example.com", "fetchedAt": "", "windows": []
    }]}))
    .ok();
}

/// No Claude login on any profile: "No Claude login" and Main's API spend.
pub fn usage_no_login(s: &mut App) {
    usage_pace(s);
    s.costs.limits = Some(Default::default());
    s.costs.personal_usd = Some(1204.5);
}

/// The usage glance hovered: the card over it, Main on pace, spend $0.
pub fn usage_card(s: &mut App) {
    usage_pace(s);
    main_week(s, 25.0, 5 * 86_400_000 + 6 * 3_600_000);
    s.costs.personal_usd = Some(0.0);
    s.usage_hover = true;
}

/// The card with two profiles: Main (weekly ahead of pace, 5-hour nearly spent) and Personal,
/// a ChatGPT login (own colour, as in the footer).
pub fn usage_card_two(s: &mut App) {
    usage_pace(s);
    main_week(s, 82.0, 5 * 86_400_000 + 6 * 3_600_000);
    if let Some(l) = s.costs.limits.as_mut() {
        l.logins[0].windows[0].utilization = 41.0;
        let mut p = l.logins[0].clone();
        p.profile_id = "personal".into();
        p.profile_name = Some("Personal".into());
        p.service = "chatgpt".into();
        p.provider = "openai-codex".into();
        p.windows[0].utilization = 34.0;
        l.logins.push(p);
    }
    s.usage_hover = true;
}

/// Four subscriptions in the Costs view, so the sidebar footer stacks a bar each: Claude on
/// pi-sub-anthropic (weekly 5%), ChatGPT on openai-codex (weekly 3%), Claude on Warp (5-hour 3%,
/// weekly 28%), and an expired login without data, which gets no bar.
pub fn usage_multi(s: &mut App) {
    costs(s);
    let now = crate::activity::now_ms();
    let at = |ms: i64| crate::activity::format_iso_ms(now + ms);
    let week = |used: f64, days: i64| json!({ "id": "seven_day", "label": "weekly", "utilization": used, "resetsAt": at(days * 86_400_000) });
    let hours = |used: f64| json!({ "id": "five_hour", "label": "5-hour", "utilization": used, "resetsAt": at(2 * 3_600_000) });
    s.costs.limits = serde_json::from_value(json!({ "logins": [
        { "profileId": "main", "profileName": "Main", "provider": "pi-sub-anthropic", "service": "claude", "status": "ok",
          "account": "ai@just-be.dev", "fetchedAt": at(0), "windows": [week(5.0, 6)] },
        { "profileId": "main", "profileName": "Main", "provider": "openai-codex", "service": "chatgpt", "status": "ok",
          "fetchedAt": at(0), "windows": [week(3.0, 6)] },
        { "profileId": "warp", "profileName": "Warp", "provider": "anthropic", "service": "claude", "status": "ok",
          "account": "ai@just-be.dev", "fetchedAt": at(0), "windows": [hours(3.0), week(28.0, 4)] },
        { "profileId": "main", "profileName": "Main", "provider": "anthropic", "service": "claude", "status": "expired",
          "account": "me@example.com", "fetchedAt": "", "windows": [] }
    ]}))
    .ok();
    // Main's API spend: $1.20 on Claude (Main's Claude colour) and $0.40 on ChatGPT.
    s.costs.personal_usd = Some(1.6);
    s.costs.personal_split = vec![("claude".into(), 1.2), ("chatgpt".into(), 0.4)];
}

/// `usage_multi` with no API spend: the footer is the bars alone.
pub fn usage_multi_zero(s: &mut App) {
    usage_multi(s);
    s.costs.personal_usd = Some(0.0);
    s.costs.personal_split = Vec::new();
}

/// The sidebar at its narrowest (200): the glance leaves out the reset ("38% used").
pub fn usage_narrow(s: &mut App) {
    usage_pace(s);
    s.sidebar.set_width(200.0);
}

pub fn dispatch(s: &mut App) {
    connected(s);
    s.items = items();
    s.dispatch.notices.push(DispatchNotice {
        id: "n-1".into(),
        level: "info".into(),
        text: "Agents:\n  Board  (@b)  ~/code/shop   Flaky e2e test fixed on a branch\n  Docs         ~/code/site   Rewriting the install guide\n  Ops          —             no digest yet".into(),
        time: "2026-11-24T17:37:00Z".into(),
        actions: Vec::new(),
    });
}

/// Reply on a card: a new card marked "↩ reply to …", and the composer replying to Board's answer.
pub fn reply(s: &mut App) {
    dispatch(s);
    s.items.push(serde_json::from_value(json!({ "entryId": "e9", "timestamp": "2026-11-24T17:39:00Z", "role": "helm", "customType": "helm-routed", "text": "→ Board",
        "details": { "messageId": "m4", "text": "what did the iframe race look like?", "agentId": "board", "agentName": "Board", "step": "address", "delivery": "queue",
                     "replyTo": { "agentId": "board", "messageId": "m1", "replyId": "e2", "quote": "Found it: the test raced the payment iframe." } } })).unwrap());
    let t = crate::feed::ReplyTarget {
        agent_id: "board".into(),
        agent_name: "Board".into(),
        message_id: Some("m1".into()),
        reply_id: Some("e2".into()),
        quote: "Found it: the test raced the payment iframe.".into(),
    };
    s.reply_to(t);
    s.draft = rune::TextEdit::new("@b merge it");
}

/// The `@` popup: "@o" lists Ops and Docs, then offers to create an agent "o".
pub fn mention(s: &mut App) {
    dispatch(s);
    s.draft = rune::TextEdit::new("@o");
    s.draft.focused = true;
    s.draft.set_caret(2);
}

/// A draft with markdown in it: styled as typed, its markers dimmed, the last fence still open.
pub fn composer_markdown(s: &mut App) {
    dispatch(s);
    s.draft = rune::TextEdit::new(
        "Run `mise run check`, **then** *maybe* ~~skip~~ see [docs](https://x.dev)\n- first\n> quoted\n```rust\nlet a = \"**not bold**\"; // `b`\n",
    );
    s.draft.focused = true;
}

/// An ambiguous address: "@doc" fits Docs and Docs Site and no agent is named "doc", so the hint
/// offers `Create agent "doc"` beside Send.
pub fn mention_ambiguous(s: &mut App) {
    dispatch(s);
    s.roster = [("board", "Board"), ("docs", "Docs"), ("docs-site", "Docs Site")]
        .into_iter()
        .map(|(id, name)| {
            let mut info = crate::protocol::AgentInfo::default();
            info.agent.id = id.into();
            info.agent.name = name.into();
            info.agent.purpose = format!("{name} purpose");
            info.agent.state = "active".into();
            info
        })
        .collect();
    s.draft = rune::TextEdit::new("@doc check the install guide");
}

pub fn stream(s: &mut App) {
    dispatch(s);
    s.items.push(serde_json::from_value(json!({ "entryId": "e9", "timestamp": "2026-11-24T17:42:00Z", "role": "user", "text": "set up a agent for the billing service in ~/code/billing" })).unwrap());
    s.dispatch.busy = true;
    s.stream = Some(Stream { text: "I'll create a **Billing** agent for `~/code/billing`. It will".into(), thinking: String::new(), done: false });
}

/// The activity strip: an agent and two threads at work, one waiting for a slot, and threads
/// lifecycle notices in the transcript; the inspector shows one thread's steps.
pub fn activity(s: &mut App) {
    use crate::activity::{ThreadActivity, format_iso_ms, now_ms};
    dispatch(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let picture = json!([
        { "threadId": "board-agent", "agentId": "board", "role": "agent", "name": "Board", "state": "running",
          "runStartedAt": ago(95), "doing": "checking on board-4", "doingSince": ago(3), "toolCalls": 4, "costUsd": 0.21, "recent": [] },
        { "threadId": "board-4", "agentId": "board", "role": "thread", "name": "Upgrade the date picker", "state": "running",
          "runStartedAt": ago(734), "doing": "running npm test -- date-picker", "doingSince": ago(21), "toolCalls": 23, "costUsd": 1.84,
          "progress": { "text": "build green, running the date picker tests", "image": "/tmp/board-4/first-snap.png", "at": ago(60) },
          "recent": [
            { "at": ago(160), "text": "reading src/components/DatePicker.tsx", "tool": "read", "durationMs": 14 },
            { "at": ago(120), "text": "editing src/components/DatePicker.tsx", "tool": "edit", "durationMs": 31 },
            { "at": ago(80), "text": "running npx tsc --noEmit", "tool": "bash", "durationMs": 9200, "error": true },
            { "at": ago(50), "text": "editing src/components/DatePicker.tsx", "tool": "edit", "durationMs": 22 },
            { "at": ago(21), "text": "running npm test -- date-picker", "tool": "bash" }
          ] },
        { "threadId": "docs-agent", "agentId": "docs", "role": "agent", "name": "Docs", "state": "running",
          "runStartedAt": ago(41), "doing": "writing", "doingSince": ago(6), "toolCalls": 2, "costUsd": 0.07, "recent": [] },
        { "threadId": "docs-2", "agentId": "docs", "role": "thread", "name": "Changelog for 0.2", "state": "idle",
          "doing": "waiting for a free slot", "doingSince": ago(70), "toolCalls": 0, "costUsd": 0, "recent": [] }
    ]);
    s.activity = serde_json::from_value::<Vec<ThreadActivity>>(picture).unwrap();
    let notice = |id: &str, t: &str, lifecycle: &str, thread: &str, text: &str| -> DispatchItem {
        serde_json::from_value(json!({ "entryId": id, "timestamp": t, "role": "helm", "customType": "helm-notice", "text": text,
            "details": { "level": "info", "text": text, "agentId": "board", "threadId": thread, "lifecycle": lifecycle } }))
        .unwrap()
    };
    s.items.push(notice(
        "l1",
        "2026-11-24T17:38:30Z",
        "finished",
        "board-3",
        "board-3 \"Fix flaky checkout test\" finished (14m, $0.94): Done: waits for the iframe's load event; CI green 3×.",
    ));
    s.items.push(notice("l2", "2026-11-24T17:39:00Z", "started", "board-4", "Board started board-4 \"Upgrade the date picker\""));
    let read: ThreadReadResult = serde_json::from_value(json!({
        "thread": { "id": "board-4", "agentId": "board", "role": "thread", "name": "Upgrade the date picker", "cwd": "", "state": "running",
                    "worktree": { "path": "~/.helm/worktrees/board/board-4", "branch": "helm/board-4" },
                    "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "usage": { "turns": 3, "costUsd": 0.31 } },
        "transcript": { "items": [
            { "entryId": "t1", "timestamp": "", "role": "user", "text": "Upgrade react-day-picker to v9 and fix the breaking changes." }
        ] }
    }))
    .unwrap();
    s.media.samples.insert("/tmp/board-4/first-snap.png".into(), crate::attach::sample_pixels(320, 200, [40, 70, 120], [180, 90, 140]));
    s.thread = Some(OpenThread { id: "board-4".into(), read: Some(read), ..Default::default() });
    s.inspector.set_open(true);
}

/// A background command for the scenes: started `since` seconds ago, 40 minutes before its deadline.
fn background(id: &str, on: &str, command: &str, since: i64) -> serde_json::Value {
    let now = crate::activity::now_ms();
    json!({ "id": id, "waitingOn": on, "command": command, "once": true,
        "startedAt": crate::activity::format_iso_ms(now - since * 1000), "deadlineAt": crate::activity::format_iso_ms(now + 2400 * 1000) })
}

/// Orchestrator's feed with Board's thread board-4 open in `state`, and these background commands on.
fn waiting_with(s: &mut App, state: &str, commands: Vec<serde_json::Value>) {
    activity(s);
    s.activity.retain(|a| a.thread_id != "board-agent");
    // Nothing asks the user, so Board's row says what it waits on.
    if let Some(st) = s.status.as_mut() {
        st.agents.iter_mut().for_each(|a| a.digest.needs_you.clear());
    }
    let commands: Vec<crate::protocol::ThreadBackground> = serde_json::from_value(json!(commands)).unwrap();
    if let Some(a) = s.activity.iter_mut().find(|a| a.thread_id == "board-4") {
        a.state = state.into();
        a.background = commands.clone();
        if state == "idle" {
            a.doing = String::new();
            a.recent.clear();
            a.progress = None;
        }
    }
    if let Some(t) = s.thread.as_mut().and_then(|t| t.read.as_mut()).map(|r| &mut r.thread) {
        t.state = state.into();
        t.background = commands;
    }
}

fn ci(s: &mut App) -> serde_json::Value {
    s.waiting.last.insert(("board-4".into(), "bg-1".into()), "build (macos-15)  in_progress  4 of 6 checks passed".into());
    background("bg-1", "CI for PR #10", "gh pr checks 10 --watch", 1380)
}

/// A thread whose turn ended waits on CI: the sidebar, the running box and the open thread say so.
pub fn waiting(s: &mut App) {
    let ci = ci(s);
    waiting_with(s, "idle", vec![ci]);
}

/// A thread that works while a command runs in the background.
pub fn waiting_working(s: &mut App) {
    let ci = ci(s);
    waiting_with(s, "running", vec![ci]);
}

/// A thread that waits on several commands at once.
pub fn waiting_several(s: &mut App) {
    let ci = ci(s);
    s.waiting.last.insert(("board-4".into(), "bg-2".into()), "Uploading 212 files to staging".into());
    waiting_with(
        s,
        "idle",
        vec![
            ci,
            background("bg-2", "the staging deploy", "npm run deploy:staging", 140),
            background("bg-3", "a review from Sam", "./wait-for-review 10", 45),
        ],
    );
}

/// Long names and output, with an unbroken word.
pub fn waiting_long(s: &mut App) {
    let on = "the nightly end-to-end suite on macos-15-xlarge-runner-with-a-very-long-label/helm/board-4 for PR #10 to pass";
    s.waiting.last.insert(
        ("board-4".into(), "bg-1".into()),
        "https://github.com/just-be-dev/helm/actions/runs/19283746501/job/55102938475?pr=10#step:14:1022 in_progress, 118 of 240 specs passed".into(),
    );
    waiting_with(s, "idle", vec![background("bg-1", on, "gh run watch 19283746501 --exit-status", 5400)]);
}

/// "Stop waiting" was pressed; helmd has not answered yet.
pub fn waiting_stopping(s: &mut App) {
    waiting(s);
    s.stop_waiting("board-4", "bg-1");
}

/// Nothing works: a thread waits on CI and Docs itself on a build, with a message of yours to it
/// still open, so nothing in the window moves.
pub fn waiting_only(s: &mut App) {
    waiting(s);
    s.activity.retain(|a| a.thread_id != "docs-2");
    if let Some(a) = s.activity.iter_mut().find(|a| a.thread_id == "docs-agent") {
        a.state = "idle".into();
        a.doing = String::new();
        a.background = serde_json::from_value(json!([background("bg-4", "the docs preview build", "gh run watch 88", 260)])).unwrap();
    }
    if let Some(st) = s.status.as_mut() {
        for a in &mut st.agents {
            a.running = 0;
            a.agent_thread_state = "idle".into();
        }
    }
}

/// A thread whose worktree is still being made.
pub fn thread_starting(s: &mut App) {
    waiting_with(s, "idle", vec![]);
    let now = crate::activity::now_ms();
    s.activity.retain(|a| a.agent_id != "docs");
    if let Some(a) = s.activity.iter_mut().find(|a| a.thread_id == "board-4") {
        a.doing = "making its worktree".into();
        a.doing_since = crate::activity::format_iso_ms(now - 12_000);
        a.tool_calls = 0;
        a.cost_usd = 0.0;
    }
    if let Some(t) = s.thread.as_mut().and_then(|t| t.read.as_mut()).map(|r| &mut r.thread) {
        t.worktree = None;
        t.usage = Default::default();
        t.worktree_pending = Some(crate::activity::format_iso_ms(now - 12_000));
    }
}

pub fn dialog(s: &mut App) {
    dispatch(s);
    s.dispatch.dialogs.push(
        serde_json::from_value(
            json!({ "id": "d1", "method": "confirm", "title": "Run the migration?", "message": "It rewrites Board's thread files." }),
        )
        .unwrap(),
    );
}

fn pick_dialog() -> crate::protocol::DispatchDialog {
    serde_json::from_value(json!({
        "id": "p1", "method": "select", "time": "2026-11-24T17:44:00Z",
        "title": "Which agent is this for?\n“@doc check the install guide”",
        "options": ["Docs (docs)", "Docs Site (docs-site)", "Create agent “doc”"] }))
    .unwrap()
}

/// An ambiguous address asked as a card in the feed: both matches and `Create agent “doc”`.
pub fn pick_agent(s: &mut App) {
    dispatch(s);
    s.items.truncate(3);
    s.dispatch.dialogs.push(pick_dialog());
}

/// The same card once answered: a line with the choice, and the routing line after it.
pub fn pick_agent_done(s: &mut App) {
    dispatch(s);
    s.items.truncate(3);
    s.dialogs_picked.push((pick_dialog(), "Create agent “doc”".into()));
}

pub fn agent(s: &mut App) {
    connected(s);
    s.items = items();
    let detail: AgentGetResult = serde_json::from_value(json!({
        "agent": { "id": "board", "name": "Board", "alias": "b", "purpose": "The shop's storefront: checkout, cart and the e2e suite.", "projectDir": "~/code/shop",
                     "model": { "provider": "anthropic", "id": "claude-opus-5-5" }, "thinking": "high",
                     "threadModels": { "coding": { "provider": "anthropic", "id": "claude-opus-5-5" }, "simple": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "trivial": { "provider": "anthropic", "id": "claude-haiku-4-5" } },
                     "threadId": "board-agent", "state": "active",
                     "profile": "work", "profileChoice": { "by": "classifier", "reason": "classifier: Work 0.88" } },
        "thread": { "id": "board-agent", "agentId": "board", "role": "agent", "name": "Board", "cwd": "", "model": { "provider": "anthropic", "id": "claude-opus-5-5" },
                    "state": "idle", "lastReply": "Found it: the test raced the payment iframe.", "usage": { "turns": 9, "costUsd": 1.12 } },
        "digest": { "headline": "", "needsYou": [], "inProgress": [], "done": [] },
        "workThreads": [
            { "id": "board-3", "agentId": "board", "role": "thread", "name": "Fix flaky checkout test", "kind": "coding", "cwd": "",
              "worktree": { "path": "~/.helm/worktrees/board/board-3", "branch": "helm/board-3" }, "model": { "provider": "anthropic", "id": "claude-opus-5-5" },
              "state": "idle", "lastReply": "Done: waits for the iframe's load event; CI green 3×.", "usage": { "turns": 6, "costUsd": 0.94 } },
            { "id": "board-4", "agentId": "board", "role": "thread", "name": "Upgrade the date picker", "kind": "coding", "cwd": "",
              "worktree": { "path": "~/.helm/worktrees/board/board-4", "branch": "helm/board-4" }, "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" },
              "state": "running", "task": "Upgrade react-day-picker to v9 and fix the breaking changes", "usage": { "turns": 3, "costUsd": 0.31 } }
        ],
        "drivePath": "~/.helm/agents/board/drive"
    }))
    .unwrap();
    s.agents.insert("board".into(), detail);
    s.apply_profiles(sample_profiles());
    s.view = View::Agent("board".into());
    let read: ThreadReadResult = serde_json::from_value(json!({
        "thread": { "id": "board-3", "agentId": "board", "role": "thread", "name": "Fix flaky checkout test", "cwd": "", "state": "idle",
                    "worktree": { "path": "~/.helm/worktrees/board/board-3", "branch": "helm/board-3" },
                    "model": { "provider": "anthropic", "id": "claude-opus-5-5" }, "usage": { "turns": 6, "costUsd": 0.94 } },
        "transcript": { "items": [
            { "entryId": "t1", "timestamp": "", "role": "user", "text": "The checkout e2e test fails about one run in five on CI. Find out why and fix it on this branch." },
            { "entryId": "t2", "timestamp": "", "role": "tool", "toolName": "bash", "text": "$ npx playwright test checkout --repeat-each 20\n  4 failed, 16 passed" },
            { "entryId": "t3", "timestamp": "", "role": "assistant", "text": "The submit click lands before the payment iframe has loaded. I made the test wait for its `load` event and retry the submit once; 20 of 20 runs pass now." }
        ] }
    }))
    .unwrap();
    s.thread = Some(OpenThread { id: "board-3".into(), read: Some(read), ..Default::default() });
    s.inspector.set_open(true);
}

/// A helmd restart pausing threads: the sidebar footer says so (no countdown), one thread has
/// reached its step boundary and shows "paused", the agent still finishes its step.
pub fn restart(s: &mut App) {
    agent(s);
    let status = s.status.as_mut().expect("agent() sets status");
    status.daemon.pending_restart = Some(
        serde_json::from_value(json!({
            "reason": "new code 3f2a1bc..9d04e77", "since": "2026-11-24T17:30:00Z", "waitingFor": ["board-agent", "board-4"],
            "phase": "pausing", "pausing": 2,
            "changes": { "from": "3f2a1bc", "to": "9d04e77", "commits": [
                { "hash": "9d04e77", "subject": "Activity summaries via Haiku" }, { "hash": "b810d8e", "subject": "Video spike" }
            ], "files": ["src/daemon/supervisor/index.ts"] }
        }))
        .unwrap(),
    );
    let pause = json!({ "reason": "restart", "since": "2026-11-24T17:30:05Z", "midRun": true });
    let detail = s.agents.get_mut("board").expect("agent() adds board");
    if let Some(t) = detail.work_threads.iter_mut().find(|t| t.id == "board-4") {
        t.state = "paused".into();
        t.pause = Some(serde_json::from_value(pause).unwrap());
    }
}

/// After the restart: the footer says the paused threads are resuming.
pub fn restart_resuming(s: &mut App) {
    agent(s);
    s.status.as_mut().expect("agent() sets status").daemon.resuming = vec!["board-4".into(), "docs-2".into()];
    let detail = s.agents.get_mut("board").expect("agent() adds board");
    if let Some(t) = detail.work_threads.iter_mut().find(|t| t.id == "board-4") {
        t.resumed_after_restart = Some("2026-11-24T17:31:00Z".into());
    }
}

/// A thread the user paused: a "paused" badge in the running strip, the agent's thread list and
/// the inspector, which offers Resume.
pub fn paused(s: &mut App) {
    use crate::activity::{ThreadActivity, format_iso_ms, now_ms};
    agent(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let pause = json!({ "reason": "user", "since": ago(140), "midRun": true });
    let detail = s.agents.get_mut("board").expect("agent() adds board");
    if let Some(t) = detail.work_threads.iter_mut().find(|t| t.id == "board-4") {
        t.state = "paused".into();
        t.pause = Some(serde_json::from_value(pause.clone()).unwrap());
    }
    s.activity = serde_json::from_value::<Vec<ThreadActivity>>(json!([
        { "threadId": "board-agent", "agentId": "board", "role": "agent", "name": "Board", "state": "running",
          "runStartedAt": ago(95), "doing": "checking on board-3", "doingSince": ago(3), "toolCalls": 4, "costUsd": 0.21, "recent": [] },
        { "threadId": "board-4", "agentId": "board", "role": "thread", "name": "Upgrade the date picker", "state": "paused",
          "runStartedAt": ago(734), "doing": "paused", "doingSince": ago(140), "toolCalls": 23, "costUsd": 1.84, "recent": [] }
    ]))
    .unwrap();
    let read: ThreadReadResult = serde_json::from_value(json!({
        "thread": { "id": "board-4", "agentId": "board", "role": "thread", "name": "Upgrade the date picker", "cwd": "", "state": "paused",
                    "pause": pause, "worktree": { "path": "~/.helm/worktrees/board/board-4", "branch": "helm/board-4" },
                    "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "usage": { "turns": 3, "costUsd": 1.84 } },
        "transcript": { "items": [
            { "entryId": "p1", "timestamp": "", "role": "user", "text": "Upgrade react-day-picker to v9 and fix the breaking changes" },
            { "entryId": "p2", "timestamp": "", "role": "tool", "toolName": "bash", "text": "$ npm test -- date-picker\n  12 passed" },
            { "entryId": "p3", "timestamp": "", "role": "assistant", "text": "The picker tests pass on v9. Next: the range selection in the booking form." }
        ] }
    }))
    .unwrap();
    s.thread = Some(OpenThread { id: "board-4".into(), read: Some(read), ..Default::default() });
}

/// No network: helmd's check fails, the Orchestrator model's last run failed on it (one muted note,
/// Pi's retries collapsed), a message typed since waits in the thread, and the footer says so.
pub fn no_network(s: &mut App) {
    dispatch(s);
    let error = "OAuth refresh failed for pi-sub-anthropic: getaddrinfo ENOTFOUND api.anthropic.com";
    s.status.as_mut().expect("dispatch() sets status").daemon.network = Some(crate::protocol::NetworkStatus {
        state: "offline".into(),
        since: "2026-11-24T17:41:00Z".into(),
        error: Some(error.into()),
        next_check_at: Some("2026-11-24T17:42:30Z".into()),
    });
    for item in [
        json!({ "entryId": "o1", "timestamp": "2026-11-24T17:41:00Z", "role": "user", "text": "what did Board change in the checkout test?" }),
        json!({ "entryId": "o2", "timestamp": "2026-11-24T17:41:05Z", "role": "assistant", "text": "", "stopReason": "error", "errorMessage": error, "network": true }),
        json!({ "entryId": "o3", "timestamp": "2026-11-24T17:41:40Z", "role": "user", "text": "and is it merged yet?" }),
    ] {
        s.items.push(serde_json::from_value(item).unwrap());
    }
    s.dispatch.status_lines.insert("helm-router".into(), format!("{} (1 message held)", OFFLINE_LINE));
}

/// No network, an agent's page: one thread waits for the network (helmd resumes it).
pub fn no_network_agent(s: &mut App) {
    agent(s);
    s.status.as_mut().expect("agent() sets status").daemon.network = Some(crate::protocol::NetworkStatus {
        state: "offline".into(),
        since: "2026-11-24T17:41:00Z".into(),
        error: Some("getaddrinfo ENOTFOUND api.anthropic.com".into()),
        next_check_at: None,
    });
    let detail = s.agents.get_mut("board").expect("agent() adds board");
    if let Some(t) = detail.work_threads.iter_mut().find(|t| t.id == "board-4") {
        t.state = "interrupted".into();
        t.waiting_for_network = Some("2026-11-24T17:41:00Z".into());
        t.network_error = Some("getaddrinfo ENOTFOUND api.anthropic.com".into());
    }
}

/// No network, the retry button pressed: "Checking…" in the footer while `network.retry` runs.
pub fn no_network_checking(s: &mut App) {
    no_network_agent(s);
    s.network_retry.checking = true;
}

/// No network, a retry that found it still down ("Checked: still offline"), and the inspector open
/// on the thread that waits for the network (its Retry now button).
pub fn no_network_retried(s: &mut App) {
    no_network_agent(s);
    s.network_retry.note = Some(crate::network::Note {
        since: "2026-11-24T17:41:00Z".into(),
        text: "Checked: still offline".into(),
        help: "getaddrinfo ENOTFOUND api.anthropic.com".into(),
        error: false,
    });
    let read: ThreadReadResult = serde_json::from_value(json!({
        "thread": { "id": "board-4", "agentId": "board", "role": "thread", "name": "Upgrade the date picker", "cwd": "", "state": "interrupted",
                    "waitingForNetwork": "2026-11-24T17:41:00Z", "networkError": "getaddrinfo ENOTFOUND api.anthropic.com",
                    "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "usage": { "turns": 3, "costUsd": 0.31 } },
        "transcript": { "items": [
            { "entryId": "t1", "timestamp": "", "role": "user", "text": "Upgrade react-day-picker to v9 and fix the breaking changes." }
        ] }
    }))
    .unwrap();
    s.thread = Some(OpenThread { id: "board-4".into(), read: Some(read), ..Default::default() });
    s.inspector.set_open(true);
}

/// src/protocol/network.ts `OFFLINE_TEXT`.
const OFFLINE_LINE: &str = "Offline: waiting for the network; your message will be sent when it's back.";

pub fn offline(s: &mut App) {
    s.link = Link::Connecting { detail: "helmd is not answering (No such file or directory)".into() };
    s.dispatch_error = Some("not connected to helmd".into());
}

/// The feed after a crash (`crash.rs`): "Helm crashed last time", with Send / Always send / Dismiss.
/// In memory only; no crash file is written.
pub fn crash_report(s: &mut App) {
    feed(s);
    let file = crate::crash::CrashFile {
        version: 1,
        at: "2026-12-17T19:22:36.000Z".into(),
        message: "end byte index 8 is not a char boundary; it is inside '·' (bytes 7..9 of string)".into(),
        location: Some("src/links.rs:87:109".into()),
        thread: Some("main".into()),
        commit: "f86a42c".into(),
        view: "Orchestrator (feed)".into(),
        window: [1180.0, 760.0],
        ..Default::default()
    };
    s.crash.pending = vec![("/tmp/crashes/2026-12-17T19-22-36.000Z-85516.json".into(), file)];
}

/// The crash strip in a narrow window: its buttons wrap.
pub fn crash_report_narrow(s: &mut App) {
    crash_report(s);
    s.crash.error = Some("Not sent: not connected to helmd".into());
}

pub fn icon(s: &mut App) {
    s.icon_only = true;
}

/// Orchestrator as a feed (`feed.rs`): yesterday as one-line rows, today as cards (a conversation
/// with two replies and an artifact, Orchestrator's own answer, two thread failures rolled up, a failed
/// app build; thread started/finished lines stay in the transcript), and the pinned strip: a decision with options, an
/// answered item, and the proposed commands of `proposed` (one open, one running).
pub fn feed(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    proposed(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let day = 86_400;
    s.artifacts.remember(sample_artifact("install-guide", "Install guide 0.2 (draft)", "markdown", 3, "docs-2"));
    let status = s.status.as_mut().expect("proposed() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(json!([
        { "id": "n1", "text": "Merge board-3 (fix flaky checkout test)? CI is green.", "threadId": "board-3", "askedAt": ago(1260),
          "link": "helm://artifact/board/checkout-flake",
          "options": [
            { "label": "Merge it", "description": "squash into main; board-3's worktree is archived" },
            { "label": "Wait for the release", "description": "keep the branch; merge on Monday" }
          ] },
        { "id": "n2", "text": "Approve $40 of CI minutes for the e2e matrix this week?", "askedAt": ago(3000),
          "link": "https://github.com/acme/shop/pull/12",
          "answer": { "text": "yes, but cap it at $40", "answeredAt": ago(240), "messageId": "a-1", "by": "helm-app" } }
    ]))
    .unwrap();
    let notice = |id: &str, t: String, lifecycle: &str, thread: &str, text: &str| {
        json!({ "entryId": id, "timestamp": t, "role": "helm", "customType": "helm-notice", "text": text,
                "details": { "level": "info", "text": text, "agentId": "board", "threadId": thread, "lifecycle": lifecycle } })
    };
    let older: Vec<DispatchItem> = serde_json::from_value(json!([
        { "entryId": "y1", "timestamp": ago(day + 7200), "role": "helm", "customType": "helm-routed", "text": "→ Docs",
          "details": { "messageId": "my1", "text": "@docs where do the guide screenshots live?", "agentId": "docs", "agentName": "Docs", "step": "address", "delivery": "queue" } },
        { "entryId": "y2", "timestamp": ago(day + 7000), "role": "helm", "customType": "helm-reply", "text": "Docs: …",
          "details": { "agentId": "docs", "agentName": "Docs", "threadId": "docs-agent", "inReplyTo": "my1",
                       "text": "In `site/assets/guide`, one folder per page. The build picks up any PNG there." } },
        notice("y3", ago(day + 5000), "finished", "board-2", "board-2 finished: checkout totals refactor merged"),
        // A done talk of today: its thread finished and nothing is open, so it is one row.
        { "entryId": "g1", "timestamp": ago(5400), "role": "helm", "customType": "helm-routed", "text": "→ Docs",
          "details": { "messageId": "mg1", "text": "@docs write the changelog for 0.2, the release notes draft is in the screenshot",
                       "agentId": "docs", "agentName": "Docs", "step": "address", "delivery": "queue",
                       "images": [ { "id": "img-g1", "mimeType": "image/png", "bytes": 48000, "name": "notes.png", "width": 1200, "height": 800 } ] } },
        { "entryId": "g2", "timestamp": ago(5300), "role": "helm", "customType": "helm-notice", "text": "docs-2 started: changelog for 0.2",
          "details": { "level": "info", "text": "docs-2 started: changelog for 0.2", "agentId": "docs", "threadId": "docs-2", "lifecycle": "started" } },
        { "entryId": "g3", "timestamp": ago(4300), "role": "helm", "customType": "helm-notice", "text": "docs-2 finished",
          "details": { "level": "info", "text": "docs-2 finished: changelog written", "agentId": "docs", "threadId": "docs-2", "lifecycle": "finished" } },
        { "entryId": "g4", "timestamp": ago(4250), "role": "helm", "customType": "helm-reply", "text": "Docs: …",
          "details": { "agentId": "docs", "agentName": "Docs", "threadId": "docs-agent", "inReplyTo": "mg1",
                       "text": "Written: docs-2 added the 0.2 changelog from your draft, grouped by feature, and linked it from the README." } },
        { "entryId": "f1", "timestamp": ago(3000), "role": "helm", "customType": "helm-routed", "text": "→ Board (clef 0.93)",
          "details": { "messageId": "mf1", "text": "the checkout e2e test keeps failing on CI, can you look?", "agentId": "board", "agentName": "Board",
                       "step": "classifier", "classifier": "clef", "confidence": 0.93, "delivery": "queue" } },
        notice("f2", ago(2900), "started", "board-3", "board-3 started: fix the flaky checkout test"),
        notice("f3", ago(1500), "asking", "board-3", "board-3 asked Board: retry the submit, or wait longer?"),
        notice("f4", ago(1300), "finished", "board-3", "board-3 finished: fix pushed to helm/board-3"),
        notice("f4a", ago(1290), "failed", "board-4", "board-4 failed: the date picker migration hit a type error in checkout.tsx"),
        notice("f4b", ago(1280), "failed", "board-5", "board-5 failed: pnpm install could not reach the registry"),
        { "entryId": "f5", "timestamp": ago(1270), "role": "helm", "customType": "helm-reply", "text": "Board: …",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "inReplyTo": "mf1",
                       "text": "Found it: the test raced the **payment iframe**. Thread `board-3` fixed it on `helm/board-3`:\n\n- waits for the iframe's `load` event\n- retries the submit once\n\nCI passed three times in a row. I wrote it up in [Why checkout flakes](helm://artifact/board/checkout-flake?v=2)." } },
        { "entryId": "f6", "timestamp": ago(1260), "role": "helm", "customType": "helm-needs-you", "text": "Board needs you",
          "details": { "agentId": "board", "agentName": "Board", "seq": 89, "added": ["n1"],
                       "items": [{ "id": "n1", "text": "Merge board-3 (fix flaky checkout test)? CI is green.", "threadId": "board-3",
                                   "link": "helm://artifact/board/checkout-flake" }] } },
        { "entryId": "f7", "timestamp": ago(900), "role": "user", "text": "what's everyone working on?" },
        { "entryId": "f8", "timestamp": ago(896), "role": "assistant", "text": "", "toolCalls": ["helm_status"] },
        { "entryId": "f9", "timestamp": ago(895), "role": "tool", "toolName": "helm_status", "text": "3 agents, 2 running" },
        { "entryId": "f10", "timestamp": ago(891), "role": "assistant",
          "text": "Two agents are busy: Board is upgrading the date picker (board-4) and Docs is rewriting the install guide.\n\nOps is idle. **Board** is waiting on you to merge the e2e fix." },
        { "entryId": "f10a", "timestamp": ago(600), "role": "helm", "customType": "helm-notice", "text": "The Helm app did not build",
          "details": { "level": "warning", "text": "The Helm app did not build (21afb9fd..9d47ca39); the installed app is unchanged. Details: ~/.helm/logs/app-build.log" } },
        { "entryId": "f10b", "timestamp": ago(500), "role": "helm", "customType": "helm-handoff", "text": "Board → Docs (handoff)",
          "details": { "fromAgentId": "board", "fromName": "Board", "toAgentId": "docs", "toName": "Docs", "seq": 95,
                       "title": "Checkout flake: what changed, for the release notes",
                       "path": "~/.helm/agents/docs/drive/handoffs/20261124-171000-board-checkout-flake.md" } },
        { "entryId": "f11", "timestamp": ago(400), "role": "helm", "customType": "helm-routed", "text": "→ Docs",
          "details": { "messageId": "mf2", "text": "@docs mention the new mise tasks too", "agentId": "docs", "agentName": "Docs", "step": "address", "delivery": "queue" } },
        { "entryId": "f12", "timestamp": ago(200), "role": "helm", "customType": "helm-reply", "text": "Docs: …",
          "details": { "agentId": "docs", "agentName": "Docs", "threadId": "docs-agent", "inReplyTo": "mf2",
                       "text": "Added a Tasks section after Install: `mise run check`, `test` and `app:run`, each with one line on when to use it. The draft is in [Install guide 0.2](helm://artifact/docs/install-guide)." } }
    ]))
    .unwrap();
    s.artifacts.remember(sample_artifact("checkout-flake", "Why checkout flakes", "markdown", 3, "board-3"));
    let mut items = older;
    items.append(&mut s.items);
    // The `proposed` items, a little older than today's talk so the talk sits near the bottom.
    items.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
    s.items = items;
}

/// The feed of a long session: many rows on earlier days, thread rollups opened, and long names.
/// Pi's MCP status notice in the feed with its one-click fixes (`notice_actions.rs`): "Sign in to
/// platform" waiting, linear already signed in (its run exited 0).
pub fn feed_notice_actions(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    feed(s);
    let action = |name: &str| crate::protocol::DispatchNoticeAction {
        kind: "mcp-login".into(),
        label: format!("Sign in to {name}"),
        command: format!("pi mcp login {name}"),
        target: name.into(),
    };
    let notice = DispatchNotice {
        id: "mcp".into(),
        level: "warning".into(),
        text: "MCP servers need attention:\n  platform: needs sign-in\n  linear: needs sign-in\nRun /mcp to fix.".into(),
        time: format_iso_ms(now_ms() - 20_000),
        actions: vec![action("platform"), action("linear")],
    };
    let mut done = crate::terminal_view::Terminal::replay(80, 4, b"Signed in to linear.\r\n");
    done.ended(0);
    s.terminals.insert(crate::notice_actions::run_key(&notice.id, &notice.actions[1]), done);
    s.dispatch.notices.push(notice);
}

/// An offer from another machine (`helm send`) in the feed: "<machine> sent <name> (N files, size)"
/// with Accept and Dismiss (`state.rs` `on_transfer`), and a landed file from earlier as a plain note.
pub fn feed_transfer_offer(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    feed(s);
    let event = |secs: i64, id: &str, status: &str, text: &str| -> crate::protocol::HelmEvent {
        serde_json::from_value(json!({
            "kind": "transfer.changed", "time": format_iso_ms(now_ms() - secs * 1000), "direction": "in", "text": text,
            "offer": { "id": id, "status": status },
        }))
        .unwrap()
    };
    s.on_transfer(&event(3600, "t1", "landed", "Landed retro-notes.md from studio-mini in ~/Downloads/helm/retro-notes.md"));
    s.on_transfer(&event(30, "t2", "offered", "studio-mini sent voices (3 files, 48 MB)"));
}

pub fn feed_long(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    feed(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let mut more: Vec<DispatchItem> = Vec::new();
    for d in 2..6 {
        for i in 0..4 {
            let t = d * 86_400 + i * 1800;
            let id = format!("l{d}-{i}");
            more.extend(serde_json::from_value::<Vec<DispatchItem>>(json!([
                { "entryId": format!("{id}u"), "timestamp": ago(t), "role": "helm", "customType": "helm-routed", "text": "→ Board",
                  "details": { "messageId": format!("m{id}"), "text": "a very long question about the checkout totals refactor that needs a careful answer and wraps across several lines in the transcript, as long messages do",
                               "agentId": "board", "agentName": "Board the extremely long agent name", "step": "address", "delivery": "queue" } },
                { "entryId": format!("{id}r"), "timestamp": ago(t - 600), "role": "helm", "customType": "helm-reply", "text": "Board: …",
                  "details": { "agentId": "board", "agentName": "Board the extremely long agent name", "threadId": "board-agent", "inReplyTo": format!("m{id}"),
                               "text": "Averyveryverylongwordwithoutanyspacesthatcannotbreakanywhereatallinthefeedrowsoitmustclip and then the rest of the sentence. More." } }
            ])).unwrap());
        }
    }
    more.append(&mut s.items);
    more.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
    s.items = more;
    // The thread failures' roll-up, opened (a roll-up is keyed by its first line).
    s.feed.toggle_open("f4a");
}

/// The feed scrolled up to read older days while activity arrived below: the transcript stays put
/// and the "↓ New activity" pill floats over its bottom edge.
pub fn feed_new_activity(s: &mut App) {
    feed_long(s);
    s.feed.scene_scrolled = Some(200.0);
    s.feed.unseen = true;
}

/// Today's cards of `feed` only, with the needs-you row opened into its card: a conversation
/// card (Reply / Show full reply / Open thread in its header), a needs-you card (its design doc
/// and Fold) and the pinned cards (the items' design doc and PR links, Copy). Snapped tall so the whole talk card shows.
pub fn feed_cards(s: &mut App) {
    feed(s);
    s.items.retain(|i| i.entry_id.starts_with('f') && !["f7", "f8", "f9", "f10", "f10a", "f11", "f12"].contains(&i.entry_id.as_str()));
    s.feed.toggle_open("f6");
}

/// The quiet-work line above the running strip (docs/DESIGN.md "Quiet threads"): Board's
/// "Okta login" went quiet 4h ago and did not answer helmd's status check; one more thread is quiet.
pub fn feed_quiet(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    feed(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let status = s.status.as_mut().expect("feed() sets status");
    status.agents[0].quiet_threads = serde_json::from_value(json!([
        { "threadId": "board-9", "name": "Okta login", "since": ago(4 * 3600 + 12 * 60), "graduated": true }
    ]))
    .unwrap();
    if let Some(c) = status.agents.get_mut(1) {
        c.quiet_threads =
            serde_json::from_value(json!([{ "threadId": "docs-4", "name": "API reference", "since": ago(2 * 3600 + 5 * 60) }])).unwrap();
    }
}

/// The exchange that raised a waiting needs-you item, flagged: helmd stamped Board's reply (seq 88)
/// on `n1` (`NeedsYouSource.replySeq`), so that card gets the amber rail, "⚑ Needs you · Board ·
/// … · waiting 21m" and Answer, forced open. The answered `n2` carries no stamp and flags nothing.
pub fn feed_flagged(s: &mut App) {
    feed(s);
    s.items.retain(|i| i.entry_id.starts_with('f') && !["f7", "f8", "f9", "f10", "f10a", "f10b"].contains(&i.entry_id.as_str()));
    if let Some(d) = s.items.iter_mut().find(|i| i.entry_id == "f5").and_then(|i| i.details.as_mut()) {
        d["seq"] = json!(88);
    }
    let status = s.status.as_mut().expect("feed() sets status");
    status.agents[0].digest.needs_you[0].source =
        Some(crate::protocol::NeedsYouSource { thread_id: "board-agent".into(), entry_id: Some("a12".into()), reply_seq: Some(88.0) });
}

/// Older days fold to one line each (`days.rs`): `feed` plus three earlier days. Two days ago
/// Ops merged two PRs; three days ago Board's reply raised a question that still waits, so that
/// exchange stays out under its day's line ("1 needs you"); four days ago is opened by a click.
/// Yesterday folds too: the user has seen it (`seen.rs`, the mark after today's first talk).
pub fn feed_days(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    feed(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let day = 86_400;
    let talk = |id: &str, at: i64, agent: &str, name: &str, ask: &str, answer: &str, seq: i64| {
        json!([
            { "entryId": format!("{id}u"), "timestamp": ago(at), "role": "helm", "customType": "helm-routed", "text": "→",
              "details": { "messageId": format!("m{id}"), "text": ask, "agentId": agent, "agentName": name, "step": "address", "delivery": "queue" } },
            { "entryId": format!("{id}r"), "timestamp": ago(at - 120), "role": "helm", "customType": "helm-reply", "text": "…",
              "details": { "agentId": agent, "agentName": name, "threadId": format!("{agent}-agent"), "seq": seq, "inReplyTo": format!("m{id}"), "text": answer } }
        ])
    };
    let mut more: Vec<DispatchItem> = Vec::new();
    let mut add = |v: serde_json::Value| more.extend(serde_json::from_value::<Vec<DispatchItem>>(v).unwrap());
    add(talk("d2a", 2 * day + 9000, "ops", "Ops", "bump node to 24 in CI", "Done: ops-3 opened acme/shop#41 and it merged green.", 40));
    add(talk("d2b", 2 * day + 7000, "ops", "Ops", "and the runner images?", "Rebuilt; acme/shop#42 merged.", 41));
    add(talk("d2c", 2 * day + 5000, "docs", "Docs", "@docs draft the 0.2 install guide", "Started docs-2 on the install guide.", 30));
    add(talk(
        "d3a",
        3 * day + 8000,
        "board",
        "Board",
        "can refunds skip the second approver?",
        "Only with a policy change: refunds over $500 need two approvers today. Should I change it?",
        70,
    ));
    add(talk("d3b", 3 * day + 6000, "board", "Board", "what's the refund volume?", "About 40 a week, 3 over $500.", 71));
    add(talk("d4a", 4 * day + 8000, "docs", "Docs", "@docs where's the style guide?", "`docs/style.md`; the voice section is new.", 20));
    add(talk("d4b", 4 * day + 7000, "ops", "Ops", "is staging up?", "Yes, since 9:40.", 30));
    more.append(&mut s.items);
    more.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
    s.items = more;
    let pr = |n: u32| {
        json!({ "repo": "acme/shop", "number": n, "url": format!("https://github.com/acme/shop/pull/{n}"), "via": "gh",
                "state": "merged", "attention": "merged", "registeredAt": ago(2 * day + 9000), "closedAt": ago(2 * day + 7100) })
    };
    let status = s.status.as_mut().expect("feed() sets status");
    if let Some(ops) = status.agents.iter_mut().find(|c| c.agent_id == "ops") {
        ops.digest.pull_requests = serde_json::from_value(json!([pr(41), pr(42)])).unwrap();
    }
    if let Some(board) = status.agents.iter_mut().find(|c| c.agent_id == "board") {
        board.digest.needs_you.push(
            serde_json::from_value(json!({ "id": "n9", "text": "Change the refund policy so one approver can sign off refunds over $500?",
                "askedAt": ago(3 * day + 7880), "source": { "threadId": "board-agent", "replySeq": 70 },
                "options": [{ "label": "Yes, one approver" }, { "label": "Keep two" }] }))
            .unwrap(),
        );
    }
    let seen = crate::protocol::DispatchSeen { until: ago(4250), at: ago(4200) };
    s.seen.anchor = Some(seen);
    s.seen.visit_at = now;
    s.seen.dismissed = true;
    if let Some(d) = crate::feed::day_of(&ago(4 * day + 8000), crate::feed::local_offset()) {
        s.feed.toggle_open(&crate::days::key(d));
    }
}

/// "Since you left" (`seen.rs`): the user last looked 1h 10m ago, right after Docs's changelog
/// reply; the line sits above Board's checkout talk, with what came since (3 exchanges, Board's
/// merge question). Yesterday, seen, is one line.
pub fn feed_since(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    feed(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    s.seen.anchor = Some(crate::protocol::DispatchSeen { until: ago(4250), at: ago(4200) });
    s.seen.visit_at = now;
}

/// An open question (DESIGN.md "Open questions"): Board answered "Checking with a crew thread"
/// and the question waits on `board-7`; a later talk with Docs sits below it.
pub fn feed_question(s: &mut App) {
    question_scene(s, false);
}

/// `feed_question` once the answer came: the report turn's reply joins the question's card,
/// which moves below the Docs talk.
pub fn feed_question_answered(s: &mut App) {
    question_scene(s, true);
}

fn question_scene(s: &mut App, answered: bool) {
    use crate::activity::{format_iso_ms, now_ms};
    proposed(s);
    if let Some(st) = s.status.as_mut() {
        for c in &mut st.agents {
            c.digest.needs_you.clear();
        }
    }
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let asked = ago(900);
    let question = |status: &str| {
        json!({ "messageId": "mq1", "status": status, "text": "which payment provider does checkout call in staging?",
                "askedAt": asked, "threadIds": ["board-7"], "ack": "Checking with a crew thread: board-7 is reading the staging config." })
    };
    let mut items = json!([
        { "entryId": "q1", "timestamp": ago(900), "role": "helm", "customType": "helm-routed", "text": "→ Board",
          "details": { "messageId": "mq1", "text": "which payment provider does checkout call in staging?", "agentId": "board",
                       "agentName": "Board", "step": "classifier", "classifier": "clef", "confidence": 0.91, "delivery": "queue" } },
        { "entryId": "q2", "timestamp": ago(880), "role": "helm", "customType": "helm-reply", "text": "Board: …",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "inReplyTo": "mq1",
                       "text": "Checking with a crew thread: board-7 is reading the staging config.", "question": question("open") } },
        { "entryId": "q3", "timestamp": ago(600), "role": "helm", "customType": "helm-routed", "text": "→ Docs",
          "details": { "messageId": "mq3", "text": "@docs is the 0.2 changelog live?", "agentId": "docs", "agentName": "Docs",
                       "step": "address", "delivery": "queue" } },
        { "entryId": "q4", "timestamp": ago(560), "role": "helm", "customType": "helm-reply", "text": "Docs: …",
          "details": { "agentId": "docs", "agentName": "Docs", "threadId": "docs-agent", "inReplyTo": "mq3",
                       "text": "Yes, it went out with the docs deploy an hour ago." } }
    ]);
    if answered {
        items.as_array_mut().unwrap().push(json!(
            { "entryId": "q5", "timestamp": ago(120), "role": "helm", "customType": "helm-reply", "text": "Board: …",
              "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent",
                           "text": "Staging calls **Stripe** in test mode (`STRIPE_MODE=test` in `config/staging.toml`); Adyen is only wired up in production.",
                           "question": question("answered") } }
        ));
    }
    s.items = serde_json::from_value(items).unwrap();
    s.activity = if answered {
        Vec::new()
    } else {
        serde_json::from_value::<Vec<crate::activity::ThreadActivity>>(json!([
            { "threadId": "board-7", "agentId": "board", "role": "thread", "name": "Staging payment provider", "state": "running",
              "runStartedAt": ago(870), "doing": "reading config/staging.toml", "doingSince": ago(30), "toolCalls": 6, "costUsd": 0.04, "recent": [] }
        ]))
        .unwrap()
    };
}

/// `feed` with the release-notes screenshot decoded, for hovering the "You:" line's image icon
/// (`peek.rs`): a script moves the pointer onto `feed-…-images` and the preview opens.
pub fn feed_peek(s: &mut App) {
    feed(s);
    // The talk with the image and a few around it, so it is on screen.
    s.items.retain(|i| i.entry_id.starts_with(['g', 'y']) || ["f1", "f2", "f4", "f5"].contains(&i.entry_id.as_str()));
    s.media.samples.insert("img-g1".into(), crate::attach::sample_pixels(300, 200, [40, 70, 120], [180, 90, 140]));
}

/// The same session as `feed`, in the transcript (the toolbar's Transcript button).
pub fn feed_transcript(s: &mut App) {
    feed(s);
    s.feed.transcript = true;
}

/// Commenting on a passage of an answer in the feed (`quote.rs`): the note box, half filled in.
pub fn quote(s: &mut App) {
    feed(s);
    let passage =
        crate::quote::Passage { source: String::new(), to: crate::quote::To::agent("docs", "Docs"), text: "The install guide is drafted".into() };
    let mut field = rune::TextEdit::new("Does it cover upgrades from 0.1?");
    field.focused = true;
    s.quote.note = Some(crate::quote::Note { passage, field, at: [520.0, 420.0, 180.0, 18.0] });
}

/// The feed with a failed agent run on top of today's talk: a "needs a look" card.
pub fn feed_failed(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    feed(s);
    let ago = |secs: i64| format_iso_ms(now_ms() - secs * 1000);
    let mut more: Vec<DispatchItem> = serde_json::from_value(json!([
        { "entryId": "q2", "timestamp": ago(119), "role": "helm", "customType": "helm-routed", "text": "→ Docs",
          "details": { "messageId": "mq1", "text": "which view is the UI question about?", "agentId": "docs", "agentName": "Docs", "step": "address", "delivery": "queue" } },
        { "entryId": "q3", "timestamp": ago(60), "role": "helm", "customType": "helm-reply", "text": "Docs: …",
          "details": { "agentId": "docs", "agentName": "Docs", "threadId": "docs-agent", "inReplyTo": "mq1",
                       "text": "Could not answer the UI question: the run stopped before it read the view.",
                       "error": "529 overloaded" } }
    ]))
    .unwrap();
    s.items.append(&mut more);
    s.items.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
}

/// `feed_failed` after "Got it": the card is its collapsed row.
pub fn feed_acked(s: &mut App) {
    feed_failed(s);
    s.feed.acknowledge("q2");
}

/// The Orchestrator transcript with thinking: one reply's block closed, one opened, and a streaming
/// reply whose thinking collapsed once the answer started.
pub fn dispatch_thinking(s: &mut App) {
    dispatch(s);
    s.feed.transcript = true;
    for item in s.items.iter_mut() {
        match item.entry_id.as_str() {
            "e5" => item.thinking = Some("The user wants a status overview. helm_status lists every agent and its running threads; call it first.".into()),
            "e7" => item.thinking = Some("Board and Docs are running. Board's needs-you item (merge board-3) is still open, so mention it.\n\nOps has no threads: call it idle. A table reads best for two rows.".into()),
            _ => {}
        }
    }
    s.dispatch_toggled.insert("item-e7-think".into());
    s.items.push(serde_json::from_value(json!({ "entryId": "e9", "timestamp": "2026-11-24T17:42:00Z", "role": "user", "text": "set up a agent for the billing service in ~/code/billing" })).unwrap());
    s.dispatch.busy = true;
    s.stream = Some(Stream {
        text: "I'll create a **Billing** agent for `~/code/billing`. It will".into(),
        thinking: "A new agent for a repo: agent_create with the path as its Drive root.".into(),
        done: false,
    });
}

/// Three profiles: main (Pi's own login), Personal with a Claude subscription, Work with a key.
fn sample_profiles() -> crate::protocol::ProfileListResult {
    sample_profiles_with(json!([{ "provider": "anthropic", "kind": "oauth" }]))
}

/// The same three, with the credentials of Personal given.
fn sample_profiles_with(personal: serde_json::Value) -> crate::protocol::ProfileListResult {
    serde_json::from_value(json!({
        "profiles": [
            { "id": "main", "name": "Main", "default": false, "builtin": true, "agentDir": "/Users/you/.pi/agent",
              "credentials": [{ "provider": "anthropic", "kind": "oauth" }, { "provider": "cloudflare-workers-ai", "kind": "api_key" }], "agents": ["docs"] },
            { "id": "personal", "name": "Personal", "description": "My own side projects: cantrip, the blog, home automation.", "default": false, "builtin": false,
              "agentDir": "/Users/you/.helm/profiles/personal", "credentials": personal, "agents": ["cantrip"] },
            { "id": "work", "name": "Work", "description": "Acme: the shop, its storefront and backend.", "default": true, "builtin": false,
              "agentDir": "/Users/you/.helm/profiles/work", "credentials": [{ "provider": "anthropic", "kind": "api_key", "keyHint": "9f3a" }], "agents": ["board", "ops"] }
        ],
        "defaultId": "work"
    }))
    .unwrap()
}

/// Settings › Sound › Customize: a few events changed, one off, two imported sounds.
pub fn sounds(s: &mut App) {
    settings(s);
    s.settings.saved = None;
    s.settings.show_gateway = false;
    s.apply_settings(json!({
        "soundMap": {
            "sent": { "sound": "tap" },
            "reply": { "sound": "system:Glass", "volume": 0.6 },
            "needsYou": { "sound": "user:Ship bell.wav" },
            "commandFailed": { "enabled": false }
        },
        "userSounds": [
            { "id": "user:Ship bell.wav", "name": "Ship bell", "path": "/Users/you/.helm/sounds/Ship bell.wav" },
            { "id": "user:Typewriter.wav", "name": "Typewriter", "path": "/Users/you/.helm/sounds/Typewriter.wav" }
        ]
    }));
    s.sounds.library = std::mem::take(&mut s.sounds.library).with_system(vec!["Basso".into(), "Glass".into(), "Tink".into()]);
    s.settings.sounds.open = true;
}

/// Settings → Profiles: three profiles, a key being typed, and a saved notice.
pub fn profiles(s: &mut App) {
    dispatch(s);
    s.view = View::Settings;
    s.load_settings(); // no client: only fills the empty fields
    s.settings.loading = false;
    s.apply_profiles(sample_profiles());
    s.set_add_step("work", crate::profiles::AddStep::Key("anthropic".into()));
    s.profiles.saved = Some("Key stored. Its agents use it from their next run.".into());
}

fn profiles_scene(s: &mut App, personal: serde_json::Value) {
    profiles(s);
    // Personal first, so the card under test is on screen.
    let mut list = sample_profiles_with(personal);
    list.profiles.sort_by_key(|c| c.id != "personal");
    s.apply_profiles(list);
    s.set_add_step("work", crate::profiles::AddStep::Closed);
    s.profiles.saved = None;
}

/// Profiles: Personal signed in with a Claude subscription.
pub fn profiles_sub(s: &mut App) {
    profiles_scene(s, json!([{ "provider": "anthropic", "kind": "oauth" }]));
}

/// Profiles: Personal with an API key (last 4 characters shown), the Replace field open.
pub fn profiles_key(s: &mut App) {
    profiles_scene(s, json!([{ "provider": "anthropic", "kind": "api_key", "keyHint": "1234" }, { "provider": "openrouter", "kind": "api_key" }]));
    // No subscription login: the sidebar counter shows the cost ("$3.87").
    s.costs.limits = Some(Default::default());
    if let Some(st) = s.status.as_mut() {
        st.usage.subscription_usd = Some(0.0);
    }
    s.set_add_step("personal", crate::profiles::AddStep::Key("anthropic".into()));
}

/// Profiles: Personal with nothing set, the Add credentials choices open.
pub fn profiles_empty(s: &mut App) {
    profiles_scene(s, json!([]));
    s.set_add_step("personal", crate::profiles::AddStep::Choose);
}

/// Profiles: Personal waiting for a ChatGPT login running in the inline terminal.
pub fn profiles_waiting(s: &mut App) {
    profiles_scene(s, json!([]));
    s.profiles.waiting = Some(crate::profiles::Waiting { profile: "personal".into(), provider: "openai-codex".into(), inline: true });
    let screen = b"Logging in to openai-codex\r\nOpen this URL in your browser:\r\nhttps://auth.openai.com/oauth/authorize?client_id=app_...\r\nWaiting for the browser\xe2\x80\xa6";
    let t = crate::terminal_view::Terminal::replay(72, crate::terminal_view::ROWS, screen);
    s.terminals.insert(crate::profiles::login_run_key("personal"), t);
}

/// The broken login helmd reports for Main: Anthropic's refresh token expired (the case that started it).
fn expired_main(s: &mut App) {
    let mut list = sample_profiles();
    list.profiles.sort_by_key(|c| c.id != "main");
    if let Some(main) = list.profiles.iter_mut().find(|c| c.id == "main") {
        main.auth_problems = serde_json::from_value(json!([{
            "provider": "anthropic", "kind": "expired", "since": "2026-12-15T09:00:00Z", "threads": ["docs-agent", "docs-2"],
            "users": ["docs", "docs thread defaults (coding, simple)"],
            "message": "OAuth refresh failed for anthropic: Anthropic token refresh request failed. status=400; body={\"error\":\"invalid_grant\",\"error_description\":\"Refresh token expired\"}"
        }]))
        .unwrap();
    }
    s.apply_profiles(list);
}

/// Settings → Profiles with Main's Anthropic login expired: the row says so and has "Sign in again".
pub fn profiles_expired(s: &mut App) {
    profiles(s);
    expired_main(s);
    s.set_add_step("work", crate::profiles::AddStep::Closed);
    s.profiles.saved = None;
}

/// A thread whose model call failed on the expired login: the error carries "Sign in again".
pub fn thread_login_expired(s: &mut App) {
    thread(s);
    expired_main(s);
    // Board runs on Main here.
    if let Some(d) = s.agents.get_mut("board") {
        d.agent.profile = None;
    }
    if let Some(t) = s.thread.as_mut().and_then(|t| t.read.as_mut()).and_then(|r| r.transcript.as_mut()) {
        t.items.retain(|i| i.entry_id != "t15");
        let err: crate::protocol::TranscriptItem = serde_json::from_value(json!({
            "entryId": "t15", "timestamp": "", "role": "assistant", "stopReason": "error",
            "errorMessage": "OAuth refresh failed for anthropic: Anthropic token refresh request failed. status=400; invalid_grant: Refresh token expired"
        }))
        .unwrap();
        t.items.push(err);
    }
}

/// The Admiral feed with the expired login: one card with the fix, and "Login expired" in the footer.
pub fn dispatch_login_expired(s: &mut App) {
    dispatch(s);
    expired_main(s);
}

/// Settings with Cloudflare stored, the gateway id from the environment, and a test answer.
pub fn settings(s: &mut App) {
    dispatch(s);
    let result: crate::protocol::SettingsGetResult = serde_json::from_value(json!({
        "credentials": [
            { "field": "cloudflareApiKey", "label": "Cloudflare API key", "env": "CLOUDFLARE_API_KEY", "secret": true, "stored": true, "environment": false },
            { "field": "cloudflareAccountId", "label": "Cloudflare account ID", "env": "CLOUDFLARE_ACCOUNT_ID", "secret": false, "stored": true, "value": "0123456789abcdef0123456789abcdef", "environment": false },
            { "field": "cloudflareGatewayId", "label": "AI Gateway ID", "env": "CLOUDFLARE_GATEWAY_ID", "secret": false, "stored": false, "environment": true },
            { "field": "cloudflareGatewayToken", "label": "AI Gateway token", "env": "CLOUDFLARE_GATEWAY_TOKEN", "secret": true, "stored": false, "environment": false }
        ],
        "classifiers": [
            { "model": "cloudflare-workers-ai/@cf/cloudflare/clef-flash", "provider": "cloudflare-workers-ai", "status": "ready", "source": "settings" },
            { "model": "cloudflare-workers-ai/@cf/cloudflare/clef", "provider": "cloudflare-workers-ai", "status": "ready", "source": "settings" }
        ],
        "sideModels": [
            { "setting": "question", "model": "pi-sub-anthropic/claude-sonnet-5-5", "defaultModel": "anthropic/claude-sonnet-5-5", "thinking": "low", "provider": "pi-sub-anthropic", "status": "no-credentials", "missing": ["a login for pi-sub-anthropic"] },
            { "setting": "activity", "model": "anthropic/claude-haiku-5-5", "defaultModel": "anthropic/claude-haiku-5-5", "provider": "anthropic", "status": "ready", "source": "login" }
        ],
        "threadDefaults": {
            "models": { "coding": { "provider": "anthropic", "id": "claude-opus-5-5" }, "simple": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "trivial": { "provider": "anthropic", "id": "claude-haiku-4-5" } },
            "thinking": { "coding": "medium", "simple": "low", "trivial": "off" },
            "allowed": [
                { "model": { "provider": "anthropic", "id": "claude-opus-5-5" } },
                { "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "maxThinking": "high" },
                { "model": { "provider": "anthropic", "id": "claude-haiku-4-5" }, "maxThinking": "low" }
            ],
            "allowedSet": false
        },
        "authFile": "/Users/you/.pi/agent/auth.json",
        "projectsRoot": "",
        "projectsRootEffective": "/Users/you/Code"
    }))
    .unwrap();
    s.view = View::Settings;
    s.load_settings(); // no client: only fills the empty fields
    s.settings.loading = false;
    s.settings.root_edit = Some(rune::TextEdit::new(result.projects_root.clone().unwrap_or_default()));
    s.settings.result = Some(result);
    let mut list = models();
    list.models.push(
        serde_json::from_value(
            json!({ "id": "anthropic/claude-haiku-5-5", "provider": "anthropic", "name": "claude-haiku-5-5", "contextWindow": 200000 }),
        )
        .unwrap(),
    );
    s.settings.helper.models = Some(list);
    s.settings.show_gateway = true;
    s.settings.saved = Some("Saved. Admiral uses it from the next message; no restart needed.".into());
    s.dispatch.notices.push(DispatchNotice {
        id: "doc".into(),
        level: "info".into(),
        text: "Helm doctor\nclassifier: cloudflare-workers-ai/@cf/cloudflare/clef-flash via Workers AI direct\nlive call: cloudflare-workers-ai/@cf/cloudflare/clef-flash answered in 412 ms: board 0.94, docs 0.03".into(),
        time: "2026-11-24T17:45:00Z".into(),
        actions: Vec::new(),
    });
    s.settings.test_before = Some(Default::default());
}

/// Needs you: two open items (one with options) and one answered, in the attention strip above
/// the composer and the sidebar; the transcript has the ⚑ card and an answer line; the answer
/// panel is open on the item with options, an option picked.
/// Just after answering a needs-you item: the confirmation above the composer, nothing else open.
pub fn sent(s: &mut App) {
    dispatch(s);
    for c in &mut s.status.as_mut().expect("dispatch() sets status").agents {
        c.digest.needs_you.clear();
    }
    s.set_notice(crate::notice::Notice::success("Sent to podcast-studio."));
}

pub fn needs(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    dispatch(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let status = s.status.as_mut().expect("dispatch() sets status");
    let board = &mut status.agents[0];
    board.digest.needs_you = serde_json::from_value(json!([
        { "id": "n1", "text": "Merge board-3 (fix flaky checkout test)? CI is green.", "threadId": "board-3", "askedAt": ago(1260),
          "options": [
            { "label": "Merge it", "description": "squash into main; board-3's worktree is archived" },
            { "label": "Wait for the release", "description": "keep the branch; merge on Monday" },
            { "label": "Close it", "description": "drop the branch; the flake stays quarantined" }
          ] },
        { "id": "n2", "text": "Approve $40 of CI minutes for the e2e matrix this week?", "askedAt": ago(3000),
          "answer": { "text": "yes, but cap it at $40", "answeredAt": ago(240), "messageId": "a-1", "by": "helm-app" } }
    ]))
    .unwrap();
    let docs = &mut status.agents[1];
    docs.digest.needs_you = serde_json::from_value(json!([
        { "id": "n3", "text": "Which name for the CLI section: \"Commands\" or \"Reference\"?", "askedAt": ago(420) }
    ]))
    .unwrap();
    s.items.push(
        serde_json::from_value(json!({ "entryId": "e10", "timestamp": "2026-11-24T17:39:30Z", "role": "helm", "customType": "helm-answer",
            "text": "yes, but cap it at $40",
            "details": { "agentId": "board", "agentName": "Board", "itemId": "n2", "itemText": "Approve $40 of CI minutes for the e2e matrix this week?",
                         "text": "yes, but cap it at $40", "answeredAt": "2026-11-24T17:39:30Z", "messageId": "a-1", "by": "helm-app" } }))
        .unwrap(),
    );
    s.open_need("board", "n1");
    if let Some(p) = s.need.as_mut() {
        p.toggle("Merge it");
        p.text = rune::TextEdit::new("after the 3pm deploy");
    }
}

/// A needs-you item written to stand alone: its context, options with what each changes (one
/// recommended), and where it was asked. `expand` opens it in Orchestrator's strip.
fn context_items(s: &mut App, expand: bool) {
    use crate::activity::{format_iso_ms, now_ms};
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let status = s.status.as_mut().expect("dispatch() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(json!([
        { "id": "n-3", "text": "Admin page: keep the old onSelect shim after the date picker upgrade?", "threadId": "board-4", "askedAt": ago(840), "link": "helm://review/board-4",
          "context": "board-4 moved the booking flow to react-day-picker v9; `npm test -- date-picker` passes (34/34). The admin page still calls the picker through an `onSelect as any` shim that hides v9's `undefined` range.\n\nRemoving it means fixing two handlers in `AdminCalendar.tsx` (about 20 minutes for board-4). Keeping it ships today but leaves a type hole that the next upgrade will trip on. I recommend **Remove it**.",
          "options": [
            { "label": "Remove it", "description": "board-4 fixes the two admin handlers, then the branch is ready to merge (about 20 minutes).", "recommended": true },
            { "label": "Keep it", "description": "Merge now; the shim stays and I file a task to remove it later." },
            { "label": "Ask design", "description": "Hold the merge until design says whether the admin calendar is going away anyway." }
          ],
          "source": { "threadId": "board-agent", "entryId": "k6" } }
    ]))
    .unwrap();
    status.agents[1].digest.needs_you = serde_json::from_value(json!([
        { "id": "n4", "text": "CLI docs: call the section \"Commands\" or \"Reference\"?", "askedAt": ago(420),
          "context": "The new install guide links to it from six places; renaming later breaks those links.",
          "options": [ { "label": "Commands", "recommended": true }, { "label": "Reference" } ],
          "source": { "threadId": "docs-agent", "entryId": "d3" } }
    ]))
    .unwrap();
    if expand {
        s.toggle_need_expanded("board", "n-3");
    }
}

/// Orchestrator's strip with a needs-you item expanded: context, each option with what it changes,
/// the recommended one marked, and "Open conversation".
pub fn needs_context(s: &mut App) {
    dispatch(s);
    context_items(s, true);
}

/// The same strip at 520px wide with the sidebar closed (the scene's size): everything wraps.
pub fn needs_context_narrow(s: &mut App) {
    needs_context(s);
    s.sidebar.set_open(false);
}

/// The agent view's answer panel on the same item.
pub fn needs_context_agent(s: &mut App) {
    agent(s);
    context_items(s, false);
    s.open_need("board", "n-3");
}

/// "Open conversation": the agent's thread scrolled to the turn that asked, marked.
pub fn needs_conversation(s: &mut App) {
    thread_agent(s);
    context_items(s, false);
    if let Some(open) = s.thread.as_mut() {
        let items = open.read.as_ref().and_then(|r| r.transcript.as_ref()).map(|t| t.items.clone()).unwrap_or_default();
        open.anchor = crate::thread::anchor_key(&items, "k6");
    }
}

/// Images: two screenshots waiting in the composer, a routed message with two images, an
/// escalated one with an image the Orchestrator model looked at, and Board's reply.
pub fn images(s: &mut App) {
    use crate::attach::sample_pixels;
    dispatch(s);
    let id = |c: char| c.to_string().repeat(64);
    s.media.samples.insert(id('a'), sample_pixels(320, 200, [40, 70, 120], [180, 90, 140]));
    s.media.samples.insert(id('b'), sample_pixels(240, 240, [30, 110, 90], [220, 200, 120]));
    s.media.samples.insert(id('c'), sample_pixels(300, 180, [90, 60, 40], [60, 120, 200]));
    let more: Vec<DispatchItem> = serde_json::from_value(json!([
        { "entryId": "i1", "timestamp": "2026-11-24T17:40:00Z", "role": "helm", "customType": "helm-routed", "text": "→ Board",
          "details": { "messageId": "m9", "text": "the cart drawer overlaps the header on mobile, see both", "agentId": "board", "agentName": "Board",
                       "step": "address", "delivery": "queue",
                       "images": [
                         { "id": id('a'), "mimeType": "image/png", "bytes": 182000, "name": "cart-drawer.png", "width": 1280, "height": 800 },
                         { "id": id('b'), "mimeType": "image/png", "bytes": 96000, "name": "header.png", "width": 900, "height": 900 }
                       ] } },
        { "entryId": "i2", "timestamp": "2026-11-24T17:41:00Z", "role": "helm", "customType": "helm-reply", "text": "Board: …",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "seq": 95,
                       "text": "Got it: the drawer's `z-index` sits below the sticky header. Thread `board-5` is on it." } },
        { "entryId": "i3", "timestamp": "2026-11-24T17:43:00Z", "role": "user", "text": "which of these logos reads better small?",
          "images": [ { "id": id('c'), "mimeType": "image/jpeg", "bytes": 64000, "name": "logos.jpg", "width": 1500, "height": 900 } ] },
        { "entryId": "i4", "timestamp": "2026-11-24T17:43:06Z", "role": "assistant",
          "text": "The left one: its counters stay open at 16 px. Want me to send this to **Docs** for the favicon?" }
    ]))
    .unwrap();
    s.items.extend(more);
    s.attachments.push_sample("checkout-error.png", (1440, 900), 412_000, sample_pixels(144, 90, [150, 40, 50], [240, 160, 80]));
    s.attachments.push_sample("pasted image.png", (800, 800), 96_000, sample_pixels(80, 80, [50, 50, 140], [120, 200, 230]));
    s.draft = rune::TextEdit::new("@b the checkout shows this after the last deploy");
}

/// A message split across two agents by @mentions: one user bubble, a routing line per part
/// (with its excerpt), and both replies tagged with how many of the two have answered.
pub fn split(s: &mut App) {
    connected(s);
    let message = "Before the release:\n@board fix the modal wrap on narrow screens. @docs add the wrap fix to the changelog.";
    s.items = serde_json::from_value(json!([
        { "entryId": "s1", "timestamp": "2026-11-24T17:50:00Z", "role": "helm", "customType": "helm-routed", "text": "→ Board (part 1 of 2)",
          "details": { "messageId": "m20", "text": "fix the modal wrap on narrow screens.", "agentId": "board", "agentName": "Board",
                       "step": "address", "delivery": "queue", "split": { "index": 1, "count": 2, "message": message } } },
        { "entryId": "s2", "timestamp": "2026-11-24T17:50:00Z", "role": "helm", "customType": "helm-routed", "text": "→ Docs (part 2 of 2)",
          "details": { "messageId": "m20", "text": "add the wrap fix to the changelog.", "agentId": "docs", "agentName": "Docs",
                       "step": "address", "delivery": "queue", "split": { "index": 2, "count": 2 } } },
        { "entryId": "s3", "timestamp": "2026-11-24T17:51:00Z", "role": "helm", "customType": "helm-reply", "text": "Docs: …",
          "details": { "agentId": "docs", "agentName": "Docs", "threadId": "docs-agent", "inReplyTo": "m20",
                       "text": "Added a line under **Fixed** in the 2.4 changelog; I will link Board's PR once it is up.",
                       "split": { "index": 2, "count": 2, "replied": 1 } } },
        { "entryId": "s4", "timestamp": "2026-11-24T17:53:00Z", "role": "helm", "customType": "helm-reply", "text": "Board: …",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "inReplyTo": "m20",
                       "text": "The modal body had `white-space: nowrap`; thread `board-6` is fixing it with a test at 360 px.",
                       "split": { "index": 1, "count": 2, "replied": 2 } } }
    ]))
    .unwrap();
}

/// An image opened larger from the transcript.
pub fn viewer(s: &mut App) {
    images(s);
    let r: crate::protocol::ImageRef =
        serde_json::from_value(json!({ "id": "a".repeat(64), "mimeType": "image/png", "name": "cart-drawer.png", "width": 1280, "height": 800 }))
            .unwrap();
    s.view_image(&r);
}

/// Needs-you cards in each state, each item drawn as it stands now: a resolved card with one item
/// resolved after an answer and one with nothing chosen (answered in chat; the answer marker right
/// under the card is hidden), answered and waiting (its marker further down points back up), dropped, and open.
pub fn cards(s: &mut App) {
    connected(s);
    let status = s.status.as_mut().expect("connected() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(json!([
        { "id": "c5", "text": "Ship the date picker behind a flag?", "askedAt": "2026-11-24T17:44:00Z",
          "options": [{ "label": "Behind a flag" }, { "label": "To everyone" }] }
    ]))
    .unwrap();
    status.agents[1].digest.needs_you = serde_json::from_value(json!([
        { "id": "c3", "text": "Which name for the CLI section: \"Commands\" or \"Reference\"?", "askedAt": "2026-11-24T17:36:00Z",
          "answer": { "option": "Reference", "text": "matches the API docs", "answeredAt": "2026-11-24T17:39:00Z", "messageId": "a-3", "by": "helm-app" } }
    ]))
    .unwrap();
    let record = |agent: &str, item: &str, text: &str, outcome: &str, answer: serde_json::Value| -> crate::protocol::NeedsYouRecord {
        serde_json::from_value(json!({ "agentId": agent, "itemId": item, "text": text, "outcome": outcome, "via": "needsYou",
            "answer": answer, "resolvedAt": "2026-11-24T17:40:00Z" }))
        .unwrap()
    };
    let history = s.needs_history.get_or_insert_with(Default::default);
    crate::needs::remember(
        history,
        [
            record(
                "board",
                "c1",
                "Merge board-3 (fix flaky checkout test)? CI is green.",
                "resolved",
                json!({ "option": "Merge it", "answeredAt": "2026-11-24T17:31:00Z", "messageId": "a-1", "by": "helm-app" }),
            ),
            record("board", "c2", "Rerun the nightly against staging?", "resolved", serde_json::Value::Null),
            record("ops", "c4", "Rotate the staging keys now?", "dropped", serde_json::Value::Null),
        ],
    );
    let card = |id: &str, t: &str, agent: &str, name: &str, items: serde_json::Value, added: serde_json::Value| -> serde_json::Value {
        json!({ "entryId": id, "timestamp": t, "role": "helm", "customType": "helm-needs-you", "text": format!("{name} needs you"),
            "details": { "agentId": agent, "agentName": name, "seq": 1, "added": added, "items": items } })
    };
    s.items = serde_json::from_value(json!([
        card("k1", "2026-11-24T17:30:00Z", "board", "Board",
            json!([{ "id": "c1", "text": "Merge board-3 (fix flaky checkout test)? CI is green.", "options": [{ "label": "Merge it" }, { "label": "Wait" }] },
                   { "id": "c2", "text": "Rerun the nightly against staging?" }]), json!(["c1", "c2"])),
        { "entryId": "k1a", "timestamp": "2026-11-24T17:31:00Z", "role": "helm", "customType": "helm-answer", "text": "Merge it",
          "details": { "agentId": "board", "agentName": "Board", "itemId": "c1", "itemText": "Merge board-3 (fix flaky checkout test)? CI is green.",
                       "option": "Merge it", "answeredAt": "2026-11-24T17:31:00Z", "messageId": "a-1", "by": "helm-app" } },
        { "entryId": "k1r", "timestamp": "2026-11-24T17:31:40Z", "role": "helm", "customType": "helm-reply", "text": "Board: merged",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "seq": 2, "text": "Merged board-3 into main and archived its worktree." } },
        card("k3", "2026-11-24T17:36:00Z", "docs", "Docs",
            json!([{ "id": "c3", "text": "Which name for the CLI section: \"Commands\" or \"Reference\"?", "options": [{ "label": "Commands" }, { "label": "Reference" }] }]), json!(["c3"])),
        card("k4", "2026-11-24T17:37:00Z", "ops", "Ops", json!([{ "id": "c4", "text": "Rotate the staging keys now?" }]), json!(["c4"])),
        { "entryId": "k3a", "timestamp": "2026-11-24T17:39:00Z", "role": "helm", "customType": "helm-answer", "text": "Reference",
          "details": { "agentId": "docs", "agentName": "Docs", "itemId": "c3", "itemText": "Which name for the CLI section: \"Commands\" or \"Reference\"?",
                       "option": "Reference", "text": "matches the API docs", "answeredAt": "2026-11-24T17:39:00Z", "messageId": "a-3", "by": "helm-app" } },
        card("k5", "2026-11-24T17:44:00Z", "board", "Board",
            json!([{ "id": "c5", "text": "Ship the date picker behind a flag?", "options": [{ "label": "Behind a flag" }, { "label": "To everyone" }] }]), json!(["c5"]))
    ]))
    .unwrap();
}

/// Shell commands in replies: `sh`, `bash` and `console` fences get Copy and Run; a `ts` fence,
/// an untagged fence and inline code do not.
pub fn commands(s: &mut App) {
    connected(s);
    s.items = serde_json::from_value(json!([
        { "entryId": "r1", "timestamp": "2026-11-24T17:30:00Z", "role": "user", "text": "how do I deploy the infra?" },
        { "entryId": "r2", "timestamp": "2026-11-24T17:31:00Z", "role": "helm", "customType": "helm-reply", "text": "Ops: …",
          "details": { "agentId": "ops", "agentName": "Ops", "threadId": "ops-agent", "seq": 3,
                       "text": "Run this from the repo; it reads the token from your keychain:\n\n```sh\nCI=true CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=$(security find-generic-password -s cf-deploy -w) mise run infra:deploy\n```\n\nThen reinstall the app with `mise run app:install`. The config it writes:\n\n```ts\nexport default { name: \"helm\", compatibility_date: \"2026-11-01\" };\n```" } },
        { "entryId": "r3", "timestamp": "2026-11-24T17:32:00Z", "role": "assistant",
          "text": "To check it worked:\n\n```console\n$ cd ~/code/infra\n$ mise run infra:status\nworker helm: deployed 2 minutes ago\n```\n\nA multi-line script runs as one:\n\n```bash\nset -e\nfor env in staging prod; do\n  mise run infra:deploy -- --env \"$env\"\ndone\n```\n\nAn untagged block gets no button:\n\n```\nworker helm: deployed\n```" }
    ]))
    .unwrap();
}

/// Proposed commands (`command.rs`): Ops proposes rotating leaked tokens (open: Run, Copy,
/// Decline), one of its threads has a command running in the terminal (Stop waiting), an
/// earlier one ran with exit 0 and sent its last lines back, and one was declined.
pub fn proposed(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    connected(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let rotate = json!({ "command": "mise run cloudflare:profile", "why": "The podcast-studio Cloudflare OAuth tokens leaked into a thread session log. This logs in again in your browser and writes fresh tokens to the keychain; the old ones stop working.",
        "shell": "zsh", "cwd": "/Users/you/code/podcast-studio", "shareOutput": true, "proposedBy": "ops-agent", "proposedAt": ago(120) });
    let migrate = json!({ "command": "set -e\npnpm install --frozen-lockfile\npnpm db:migrate --env staging", "why": "Apply the two pending migrations to staging so the e2e suite can run against them.",
        "shell": "bash", "cwd": "/Users/you/.helm/worktrees/ops/ops-1", "shareOutput": true, "proposedBy": "ops-1", "proposedAt": ago(600),
        "run": { "startedAt": ago(45), "by": "helm-app", "cwd": "/Users/you/.helm/worktrees/ops/ops-1", "resultDir": "/tmp/r1" } });
    let login = json!({ "command": "gh auth refresh -s workflow", "why": "The release job needs the workflow scope on your GitHub token.",
        "shell": "zsh", "cwd": "/Users/you/code/podcast-studio", "shareOutput": true, "proposedBy": "ops-agent", "proposedAt": ago(3600),
        "run": { "startedAt": ago(3300), "by": "helm-app", "cwd": "/Users/you/code/podcast-studio", "resultDir": "/tmp/r0", "exitCode": 0, "endedAt": ago(3240),
                 "outputTail": "! First copy your one-time code: 4F2A-91C3\nOpen this URL to continue in your web browser: https://github.com/login/device\n✓ Authentication complete." } });
    let wipe = json!({ "command": "rm -rf node_modules .turbo && pnpm install", "why": "A clean install might fix the stale build cache.", "shell": "zsh", "cwd": "/Users/you/code/site",
        "cwdNote": "~/code/site-old does not exist; it runs in your home directory.", "shareOutput": false, "proposedBy": "docs-agent", "proposedAt": ago(5400),
        "declined": { "at": ago(5000), "by": "helm-app" } });
    let status = s.status.as_mut().expect("connected() sets status");
    if let Some(ops) = status.agents.iter_mut().find(|c| c.agent_id == "ops") {
        ops.needs_input = 1;
        ops.digest.needs_you = serde_json::from_value(json!([
            { "id": "n-7", "text": "Run `mise run cloudflare:profile`", "askedAt": ago(120), "command": rotate.clone() },
            { "id": "n-6", "text": "Run `set -e` …", "threadId": "ops-1", "askedAt": ago(600), "command": migrate.clone() }
        ]))
        .unwrap();
    }
    let record = |agent: &str, item: &str, text: &str, outcome: &str, command: &serde_json::Value| -> crate::protocol::NeedsYouRecord {
        serde_json::from_value(json!({ "agentId": agent, "itemId": item, "text": text, "outcome": outcome, "via": "needsYou",
            "command": command, "resolvedAt": ago(3000) }))
        .unwrap()
    };
    crate::needs::remember(
        s.needs_history.get_or_insert_with(Default::default),
        [
            record("ops", "n-3", "Refresh the GitHub token's scopes", "resolved", &login),
            record("docs", "n-2", "Run `rm -rf node_modules .turbo && pnpm install`", "dropped", &wipe),
        ],
    );
    let card = |id: &str, t: String, agent: &str, name: &str, items: serde_json::Value, added: serde_json::Value| -> serde_json::Value {
        json!({ "entryId": id, "timestamp": t, "role": "helm", "customType": "helm-needs-you", "text": format!("{name} needs you"),
            "details": { "agentId": agent, "agentName": name, "seq": 1, "added": added, "items": items } })
    };
    s.items = serde_json::from_value(json!([
        card("p1", ago(5400), "docs", "Docs", json!([{ "id": "n-2", "text": "Run `rm -rf node_modules .turbo && pnpm install`", "command": wipe }]), json!(["n-2"])),
        card("p2", ago(3600), "ops", "Ops", json!([{ "id": "n-3", "text": "Refresh the GitHub token's scopes", "command": login }]), json!(["n-3"])),
        card("p3", ago(600), "ops", "Ops", json!([{ "id": "n-6", "text": "Run `set -e` …", "threadId": "ops-1", "command": migrate }]), json!(["n-6"])),
        { "entryId": "p4", "timestamp": ago(130), "role": "user", "text": "@ops the podcast-studio tokens leaked, rotate them" },
        card("p5", ago(120), "ops", "Ops", json!([{ "id": "n-7", "text": "Run `mise run cloudflare:profile`", "command": rotate }]), json!(["n-7"]))
    ]))
    .unwrap();
}

/// The open proposed command of `proposed` in the answer panel.
pub fn proposed_panel(s: &mut App) {
    proposed(s);
    s.open_need("ops", "n-7");
}

/// `proposed`'s running command (n-6) as an inline run in the app: its row in the command dock
/// (`dock.rs`) shows the terminal, `screen` replayed into it (`terminal_view.rs`; no process
/// behind it). With `ended`, helmd has resolved the item and the run's copy keeps the row.
fn inline_run<'a>(s: &'a mut App, screen: &str, ended: Option<i32>) -> &'a mut crate::terminal_view::Terminal {
    proposed(s);
    let status = s.status.as_mut().expect("proposed() sets status");
    let ops = status.agents.iter_mut().find(|c| c.agent_id == "ops").expect("proposed() has Ops");
    let mut kept = None;
    if let Some(item) = ops.digest.needs_you.iter_mut().find(|i| i.id == "n-6")
        && let Some(run) = item.command.as_mut().and_then(|c| c.run.as_mut())
    {
        run.inline = true;
        kept = Some(item.clone());
    }
    // An ended run's item is resolved: only the run's own copy keeps it in the strip.
    if ended.is_some() {
        ops.digest.needs_you.retain(|i| i.id != "n-6");
    }
    let key = ("ops".to_string(), "n-6".to_string());
    let mut t = crate::terminal_view::Terminal::replay(84, crate::terminal_view::ROWS, screen.as_bytes());
    t.item = kept;
    t.docked = true;
    if let Some(code) = ended {
        t.ended(code);
    }
    s.terminals.insert(key.clone(), t);
    s.terminals.get_mut(&key).expect("just inserted")
}

const PNPM: &str = "\x1b[1m$ pnpm install --frozen-lockfile\x1b[0m\r\n\x1b[90mLockfile is up to date, resolution step is skipped\x1b[0m\r\nPackages: \x1b[32m+1184\x1b[0m\r\n\x1b[32m++++++++++++++++++++++++++++++++++++++++\x1b[0m\r\nProgress: resolved 1184, reused 1184, downloaded 0, added 1184, \x1b[1mdone\x1b[0m\r\n\r\n\x1b[36mdependencies:\x1b[0m\r\n+ \x1b[1mdrizzle-orm\x1b[0m 0.44.2\r\n+ \x1b[1mhono\x1b[0m 4.9.1 \x1b[90m(4.9.4 is available)\x1b[0m\r\n\r\nDone in 3.1s · 日本語 ✓ 🚀\r\n\x1b[1m$ pnpm db:migrate --env staging\x1b[0m\r\n\x1b[33m⚠\x1b[0m 2 pending migrations: \x1b[1m0041_add_episodes\x1b[0m, \x1b[1m0042_backfill_slugs\x1b[0m\r\nApply them to \x1b[41;97m staging \x1b[0m? (y/N) ";

/// An inline run streaming colourful output and waiting at a y/N prompt.
pub fn inline_running(s: &mut App) {
    inline_run(s, PNPM, None);
}

/// An inline run printing a sign-in URL, with the pointer over it: underlined, a click opens it.
pub fn inline_link(s: &mut App) {
    let t = inline_run(
        s,
        "\x1b[1m$ sudo tailscale up\x1b[0m\r\n\r\nTo authenticate, visit:\r\n\r\n\thttps://login.tailscale.com/a/gb529ffb215cb4ead\r\n\r\n",
        None,
    );
    t.point_cell(Some((20, 4)));
}

/// An inline run at a password prompt: echo off, so the card says typing is hidden.
pub fn inline_password(s: &mut App) {
    let t = inline_run(
        s,
        "\x1b[1m$ pnpm db:migrate --env staging\x1b[0m\r\nConnecting to staging as \x1b[1mdeploy\x1b[0m\r\nPassword for deploy@db.staging: ",
        None,
    );
    t.replay_hidden();
}

/// An inline run of a full-screen program (the alternate screen: the terminal grows).
pub fn inline_fullscreen(s: &mut App) {
    let mut screen =
        String::from("\x1b[?1049h\x1b[H\x1b[44;97m  GNU nano 8.4          staging.env                          Modified  \x1b[0m\r\n\r\n");
    for line in [
        "DATABASE_URL=postgres://deploy@db.staging:5432/app",
        "PGSSLMODE=require",
        "MIGRATIONS_DIR=./drizzle",
        "# 0042 needs the slug index",
        "SLUG_BACKFILL_BATCH=500",
    ] {
        screen.push_str(line);
        screen.push_str("\r\n");
    }
    screen.push_str("\x1b[28;1H\x1b[7m^G\x1b[0m Help    \x1b[7m^O\x1b[0m Write Out  \x1b[7m^W\x1b[0m Where Is  \x1b[7m^K\x1b[0m Cut    \x1b[7m^X\x1b[0m Exit\x1b[4;27H");
    inline_run(s, &screen, None);
}

/// An inline run that ended with exit 0: the card collapses to its header (the exit in green
/// and Show output).
pub fn inline_ended(s: &mut App) {
    inline_run(
        s,
        &format!(
            "{PNPM}y\r\n\x1b[32m✓\x1b[0m 0041_add_episodes \x1b[90m(212 ms)\x1b[0m\r\n\x1b[32m✓\x1b[0m 0042_backfill_slugs \x1b[90m(1.8 s)\x1b[0m\r\n"
        ),
        Some(0),
    );
}

/// `inline_ended` after Show output, with a failure (exit 1, in red): every line it left.
pub fn inline_ended_expanded(s: &mut App) {
    let t = inline_run(
        s,
        &format!(
            "{PNPM}y\r\n\x1b[32m✓\x1b[0m 0041_add_episodes \x1b[90m(212 ms)\x1b[0m\r\n\x1b[31m✗\x1b[0m 0042_backfill_slugs: duplicate key value violates unique constraint \"episodes_slug_key\"\r\n"
        ),
        Some(1),
    );
    t.expanded = true;
}

/// The proposed commands of `proposed` in Ops's agent pane.
pub fn proposed_agent(s: &mut App) {
    proposed(s);
    s.view = View::Agent("ops".into());
}

/// Costs: the last 7 days (numbers shaped like a real week of Helm), sorted by cost.
pub fn costs(s: &mut App) {
    connected(s);
    let t = |calls: u64, input: u64, output: u64, read: u64, write: u64, cost: f64| json!({ "calls": calls, "inputTokens": input, "outputTokens": output, "cacheReadTokens": read, "cacheWriteTokens": write, "costUsd": cost });
    let with = |mut row: serde_json::Value, totals: serde_json::Value| {
        if let (Some(r), Some(t)) = (row.as_object_mut(), totals.as_object()) {
            r.extend(t.clone());
        }
        row
    };
    let thread = |id: &str, agent: &str, role: &str, name: &str, kind: Option<&str>, model: &str, state: &str, totals: serde_json::Value| {
        let mut row = json!({ "threadId": id, "agentId": agent, "role": role, "name": name, "model": model, "state": state,
                              "archived": state == "archived", "compactionUsd": 0.0 });
        if let Some(k) = kind {
            row["kind"] = json!(k);
        }
        with(row, totals)
    };
    let opus = "anthropic/claude-opus-5-5";
    let sonnet = "anthropic/claude-sonnet-5-5";
    let haiku = "anthropic/claude-haiku-5-5";
    let summary = json!({
        "range": "7d", "since": "2026-11-19T05:00:00.000Z", "until": "2026-11-25T17:20:00.000Z",
        "total": with(t(1480, 624_214, 1_091_456, 206_071_914, 6_254_463, 93.57), json!({ "subscriptionUsd": 70.48, "apiUsd": 22.41 })),
        "cacheReadShare": 0.968,
        "byBilling": [
            with(json!({ "billing": "subscription", "subscriptionUsd": 70.48 }), t(1192, 610_192, 852_776, 158_889_791, 4_597_428, 70.48)),
            with(json!({ "billing": "api", "apiUsd": 22.41 }), t(271, 9022, 238_680, 47_182_123, 1_657_035, 22.41)),
            with(json!({ "billing": "other" }), t(17, 0, 0, 0, 0, 0.68))
        ],
        "byRole": [
            with(json!({ "role": "dispatch" }), t(19, 72, 5365, 87_819, 245_202, 0.68)),
            with(json!({ "role": "agent" }), t(178, 621_246, 88_569, 19_555_431, 2_210_443, 19.22)),
            with(json!({ "role": "thread" }), t(1264, 2884, 980_395, 186_402_595, 3_642_533, 73.57)),
            with(json!({ "role": "compaction" }), t(2, 12, 17_127, 26_069, 156_285, 0.10)),
            with(json!({ "role": "classifier" }), t(17, 0, 0, 0, 0, 0.0))
        ],
        "byModel": [
            with(json!({ "model": opus }), t(1373, 623_956, 1_034_281, 204_126_042, 5_477_945, 91.40)),
            with(json!({ "model": sonnet }), t(84, 236, 39_238, 1_852_292, 596_629, 2.07)),
            with(json!({ "model": haiku }), t(6, 22, 17_937, 93_580, 179_889, 0.10)),
            with(json!({ "model": "cloudflare-workers-ai/@cf/cloudflare/clef-flash" }), t(17, 0, 0, 0, 0, 0.0))
        ],
        "byAgent": [
            with(json!({ "agentId": "board", "name": "Board", "archived": false }), t(1102, 610_000, 790_000, 150_000_000, 4_300_000, 66.12)),
            with(json!({ "agentId": "docs", "name": "Docs", "archived": false }), t(262, 9000, 210_000, 47_000_000, 1_400_000, 22.41)),
            with(json!({ "agentId": "ops", "name": "Ops", "archived": false }), t(90, 192, 62_776, 8_889_791, 297_428, 4.36))
        ],
        "byProfile": [
            with(json!({ "profileId": "work", "name": "Work" }), t(1192, 610_192, 852_776, 158_889_791, 4_597_428, 70.48)),
            with(json!({ "profileId": "main", "name": "Main" }), t(288, 9022, 238_680, 47_182_123, 1_657_035, 23.09))
        ],
        "byThread": [
            thread("board-agent", "board", "agent", "Board", None, opus, "idle", t(168, 621_222, 86_110, 19_270_877, 2_275_436, 18.83)),
            thread("board-12", "board", "thread", "Images in the checkout flow", Some("coding"), opus, "archived", t(176, 354, 139_028, 41_320_204, 300_000, 13.09)),
            thread("docs-4", "docs", "thread", "Rewrite the install guide for 0.2", Some("coding"), opus, "running", t(150, 300, 120_000, 30_000_000, 280_000, 10.39)),
            thread("board-8", "board", "thread", "Live progress on the inspector", Some("coding"), opus, "archived", t(130, 250, 98_000, 26_000_000, 240_000, 8.55)),
            thread("board-17", "board", "thread", "Async date picker", Some("coding"), opus, "idle", t(110, 230, 90_000, 23_000_000, 220_000, 7.50)),
            thread("docs-7", "docs", "thread", "Changelog for 0.2", Some("simple"), sonnet, "archived", t(60, 120, 21_000, 1_200_000, 300_000, 1.30)),
            thread("ops-1", "ops", "thread", "Rotate the staging keys", Some("coding"), opus, "needs_input", t(70, 160, 50_000, 7_000_000, 200_000, 3.74)),
            thread("board-3", "board", "thread", "Fix the flaky checkout test", Some("coding"), opus, "archived", t(80, 170, 60_000, 9_000_000, 180_000, 3.76)),
            thread("docs-agent", "docs", "agent", "Docs", None, sonnet, "idle", t(24, 116, 18_238, 652_292, 296_629, 0.77)),
            thread("ops-2", "ops", "thread", "Label the nightly alerts", Some("trivial"), haiku, "archived", t(6, 22, 3_937, 93_580, 29_889, 0.04))
        ],
        "threadCount": 22,
        "trendUnit": "day",
        "trend": [
            { "start": "2026-11-19", "costUsd": 0.0, "calls": 0 },
            { "start": "2026-11-20", "costUsd": 1.92, "calls": 31 },
            { "start": "2026-11-21", "costUsd": 0.0, "calls": 0 },
            { "start": "2026-11-22", "costUsd": 4.11, "calls": 70 },
            { "start": "2026-11-23", "costUsd": 7.97, "calls": 192 },
            { "start": "2026-11-24", "costUsd": 56.92, "calls": 812 },
            { "start": "2026-11-25", "costUsd": 22.65, "calls": 375 }
        ],
        "firstAt": "2026-11-20T14:00:00.000Z",
        "notes": [
            "The router classifier reports no cost: its 17 calls count as $0.",
            "Background summaries discarded before they were saved (a session switch or stop mid-summary) are not counted."
        ]
    });
    s.view = View::Costs;
    s.costs.apply(serde_json::from_value(summary).unwrap());
    // Two profiles with a Claude login each: the profile dropdown shows; the sidebar's glance
    // shows Main's alone (Work's 81% is not nearly spent).
    s.profiles.list = serde_json::from_value(json!({ "profiles": [
        { "id": "main", "name": "Main", "default": true, "builtin": true, "credentials": [], "agents": ["docs", "ops"] },
        { "id": "work", "name": "Work", "credentials": [], "agents": ["board"] }
    ]}))
    .ok();
    s.costs.limits = serde_json::from_value(json!({ "logins": [{
        "profileId": "work", "profileName": "Work", "provider": "pi-sub-anthropic", "service": "claude", "status": "ok",
        "account": "me@example.com", "fetchedAt": "2026-11-25T17:20:00.000Z",
        "windows": [
            { "id": "five_hour", "label": "5-hour", "utilization": 42,
              "resetsAt": crate::activity::format_iso_ms(crate::activity::now_ms() + 3 * 3_600_000 + 20 * 60_000) },
            { "id": "seven_day", "label": "weekly", "utilization": 81,
              "resetsAt": crate::activity::format_iso_ms(crate::activity::now_ms() + 4 * 86_400_000 + 6 * 3_600_000) }
        ]
    }, {
        "profileId": "main", "profileName": "Main", "provider": "anthropic", "service": "claude", "status": "ok",
        "account": "home@example.com", "fetchedAt": "2026-11-25T17:20:00.000Z",
        "windows": [
            { "id": "five_hour", "label": "5-hour", "utilization": 8,
              "resetsAt": crate::activity::format_iso_ms(crate::activity::now_ms() + 2 * 3_600_000) }
        ]
    }]}))
    .ok();
    if let Some(st) = s.status.as_mut() {
        st.usage.cost_usd = 92.89;
        st.usage.subscription_usd = Some(70.48);
    }
}

/// Extra usage in the Costs view: on without a limit and rising (Main), on with a limit and quiet
/// (Work), off (Personal).
pub fn costs_extra(s: &mut App) {
    costs(s);
    let now = crate::activity::now_ms();
    let at = |hours: i64| crate::activity::format_iso_ms(now - hours * 3_600_000);
    let day = |days: i64| at(days * 24)[..10].to_string();
    let main = json!({ "enabled": true, "usedUsd": 117.22 });
    let work = json!({ "enabled": true, "usedUsd": 12.5, "limitUsd": 50.0, "utilization": 25.0 });
    let personal = json!({ "enabled": false, "usedUsd": 0.0, "limitUsd": 100.0, "reason": "out of credits" });
    if let Some(r) = s.costs.result.as_mut() {
        r.extra_usage = serde_json::from_value(json!([
            { "profileId": "main", "profileName": "Main", "provider": "pi-sub-anthropic", "account": "me@example.com", "current": main,
              "asOf": at(0), "since": at(140), "addedUsd": 9.6,
              "days": [{ "day": day(4), "addedUsd": 1.1 }, { "day": day(1), "addedUsd": 4.25 }, { "day": day(0), "addedUsd": 2.25 }],
              "gaps": [{ "from": at(90), "to": at(55), "addedUsd": 2.0 }],
              "byAgent": [{ "agentId": "board", "name": "Board", "estimatedUsd": 5.4 }, { "agentId": "docs", "name": "Docs", "estimatedUsd": 1.95 },
                          { "name": "Orchestrator", "estimatedUsd": 0.25 }],
              "unattributedUsd": 2.0 },
            { "profileId": "work", "profileName": "Work", "provider": "anthropic", "current": work,
              "asOf": at(0), "since": at(140), "addedUsd": 0.0, "days": [], "gaps": [], "byAgent": [], "unattributedUsd": 0.0 },
            { "profileId": "personal", "profileName": "Personal", "provider": "anthropic", "current": personal,
              "asOf": at(1), "since": at(140), "addedUsd": 0.0, "days": [], "gaps": [], "byAgent": [], "unattributedUsd": 0.0 }
        ]))
        .unwrap();
    }
    if let Some(l) = s.costs.limits.as_mut() {
        l.logins[0].extra_usage = serde_json::from_value(work).ok();
        l.logins[1].extra_usage = serde_json::from_value(main).ok();
        let mut p = l.logins[1].clone();
        p.profile_id = "personal".into();
        p.profile_name = Some("Personal".into());
        p.account = Some("me@personal.example".into());
        p.extra_usage = serde_json::from_value(personal).ok();
        l.logins.push(p);
    }
}

/// The two Claude allowance notices in the feed (`usage.notice`).
pub fn feed_usage_notice(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    feed(s);
    let event = |secs: i64, seq: u64, text: &str| -> crate::protocol::HelmEvent {
        serde_json::from_value(json!({ "kind": "usage.notice", "seq": seq, "time": format_iso_ms(now_ms() - secs * 1000), "text": text })).unwrap()
    };
    s.on_usage_notice(&event(
        900,
        1,
        "Claude on Personal: weekly allowance used up, extra usage off (out of credits): calls that need it will likely be refused, not charged. Resets Nov 29 22:59.",
    ));
    s.on_usage_notice(&event(
        30,
        2,
        "Claude on Main: extra usage is rising, +$2.25 since Nov 25 14:05 (now $117.22 this month, no monthly limit). In credits, as Anthropic reports them.",
    ));
}

/// Costs narrowed to the Work profile (`usage.summary` with `profileId`), the dropdown open: the
/// numbers are Work's alone and the allowance card shows only Work's login.
pub fn costs_profile(s: &mut App) {
    costs(s);
    s.costs.profile = Some("work".into());
    s.costs.profile_open = true;
    if let Some(r) = s.costs.result.as_mut() {
        r.profile_id = Some("work".into());
        r.by_profile.retain(|p| p.profile_id == "work");
        r.by_agent.retain(|a| a.agent_id == "board");
        r.by_thread.retain(|t| t.agent_id == "board");
        r.by_billing.retain(|b| b.billing == "subscription");
        r.total = r.by_profile[0].totals.clone();
        // Work's agent (Board) ran opus threads and its own turns only.
        r.by_model.truncate(1);
        r.by_model[0].totals = r.total.clone();
        r.by_role.retain(|x| x.role == "thread" || x.role == "agent");
        r.by_role[0].totals.cost_usd = 16.83;
        r.by_role[1].totals.cost_usd = 53.65;
        r.total.subscription_usd = Some(r.total.cost_usd);
        r.thread_count = r.by_thread.len() as u64;
    }
    let result = s.costs.result.clone().expect("costs() sets a result");
    s.costs.apply(result);
}

/// Long messages: a ~600-character user message, one with an unbroken URL, an escalated message
/// whose excerpt is long, a long answer marker and a long unbroken notice. Check at narrow and wide sizes.
pub fn long(s: &mut App) {
    connected(s);
    // The longest sidebar glance: "Claude limits unavailable" and "$1,204 7d".
    s.costs.limits = None;
    s.costs.limits_failed = true;
    s.costs.personal_usd = Some(1204.5);
    if let Some(st) = s.status.as_mut() {
        st.usage.cost_usd = 1238.17;
        st.usage.subscription_usd = Some(33.67);
        st.counts.waiting = 3;
    }
    let prose = "I want agents to be able to run on different API keys / subscriptions. So, for instance, cantrip is on my personal subscription while the work agents use the company key. Right now every agent shares Admiral's credentials, which means a single rate limit hits everyone. The preset should be chosen per agent when it is created, and it should be changeable later. Also, we don't have to call it presets, maybe profiles or accounts reads better, and the settings view could list them with the one each agent uses. Does that sound reasonable, or is there a simpler way to get the same result?";
    let url = "https://example.com/a/very/long/path/that/never/breaks/because/it/has/no/spaces/or/hyphens/at/all/index.html?utm_source=newsletter&utm_medium=email&utm_campaign=spring_sale_2026&session=0123456789abcdef0123456789abcdef0123456789abcdef";
    s.items = serde_json::from_value(json!([
        { "entryId": "l1", "timestamp": "2026-11-24T17:30:00Z", "role": "user", "text": prose },
        { "entryId": "l2", "timestamp": "2026-11-24T17:30:01Z", "role": "helm", "customType": "helm-routed", "text": "→ Helm",
          "details": { "messageId": "m1", "text": prose, "agentId": "helm", "agentName": "Helm", "step": "escalation", "reworded": true, "delivery": "queue" } },
        { "entryId": "l3", "timestamp": "2026-11-24T17:31:00Z", "role": "user", "text": format!("see {url}") },
        { "entryId": "l4", "timestamp": "2026-11-24T17:31:01Z", "role": "helm", "customType": "helm-routed", "text": "→ Board",
          "details": { "messageId": "m2", "text": format!("look at {url} please"), "agentId": "board", "agentName": "Board", "step": "address", "delivery": "queue" } },
        { "entryId": "l5", "timestamp": "2026-11-24T17:32:00Z", "role": "helm", "customType": "helm-answer", "text": "x",
          "details": { "agentId": "board", "agentName": "Board", "itemId": "n2", "itemText": prose,
                       "text": prose, "answeredAt": "2026-11-24T17:32:00Z", "messageId": "a-1", "by": "helm-app" } },
        { "entryId": "l6", "timestamp": "2026-11-24T17:33:00Z", "role": "assistant", "text": "Short reply." },
        { "entryId": "l7", "timestamp": "2026-11-24T17:33:10Z", "role": "helm", "customType": "helm-notice", "text": "x",
          "details": { "level": "info", "agentId": "helm", "threadId": "helm-25", "lifecycle": "finished",
                       "text": format!("helm-25 \"Fix wrapping in app modals\" finished (4m, $0.39): **Outcome: mostly done.** The needs-you modal now wraps; `{LONG_TOKEN}` and [the report](https://example.com/{LONG_TOKEN}) follow.\n\n- one\n- two") } },
        { "entryId": "l8", "timestamp": "2026-11-24T17:33:20Z", "role": "helm", "customType": "helm-notice", "text": "x",
          "details": { "level": "warning", "text": format!("**Heads up:** {prose}") } }
    ]))
    .unwrap();
    s.dispatch.notices.push(DispatchNotice {
        id: "n-long".into(),
        level: "warning".into(),
        text: url.into(),
        time: "2026-11-24T17:34:00Z".into(),
        actions: Vec::new(),
    });
}

const LONG_Q: &str = "Merge the compaction timeout fix (823c591: messages wait for a compaction instead of erroring)? It touches the supervisor, the Admiral host and the usage ledger, CI is green on all three platforms, and the branch has been rebased onto main twice since the review, so say if you want a last look before it lands.";
const LONG_TOKEN: &str = "helm/thread-with-an-extremely-long-branch-name-that-never-breaks-0123456789abcdef0123456789abcdef";

/// The needs-you answer modal on a ~250-character question, long option labels and descriptions,
/// a long thread id, a long error, with long items in the needs strip behind it. Check at 520x800 and 1400x900.
pub fn long_modals(s: &mut App) {
    needs(s);
    let status = s.status.as_mut().expect("dispatch() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(json!([
        { "id": "n1", "text": LONG_Q, "threadId": LONG_TOKEN, "askedAt": "2026-11-24T17:00:00Z",
          "answer": { "text": LONG_Q, "answeredAt": "2026-11-24T17:10:00Z", "messageId": "a-1", "by": "helm-app" },
          "options": [
            { "label": "Merge it now and archive the worktree of the thread afterwards", "description": format!("squash into main; {LONG_Q}") },
            { "label": LONG_TOKEN, "description": LONG_TOKEN },
            { "label": "Close it" }
          ] },
        { "id": "n2", "text": LONG_TOKEN }
    ]))
    .unwrap();
    s.open_need("board", "n1");
    if let Some(p) = s.need.as_mut() {
        p.toggle("Close it");
        p.error = Some(format!("could not send: {LONG_TOKEN}"));
    }
}

/// The agent pane with the purpose being edited (a multi-line field with Save and Cancel).
pub fn agent_purpose_edit(s: &mut App) {
    agent(s);
    s.purpose_edit_start("board");
    if let Some(e) = s.purpose_edit.as_mut() {
        e.field = rune::TextEdit::new(
            "The shop's storefront: checkout, cart and the e2e suite.\nNot the admin app or the docs site: those are Ops and Docs.",
        );
        e.field.focused = false;
    }
}

/// The agent pane of an agent created on demand: the placeholder purpose, muted, with the hint.
pub fn agent_purpose_placeholder(s: &mut App) {
    agent(s);
    if let Some(d) = s.agents.get_mut("board") {
        d.agent.purpose = crate::mention::new_purpose("board", "can you look at the iframe race in checkout?");
    }
}

/// The agent pane with the long names, purpose, digest lines, branch names and errors.
pub fn long_agent(s: &mut App) {
    agent(s);
    let name = "Board of the shop's storefront, checkout, cart and the end to end suite";
    if let Some(d) = s.agents.get_mut("board") {
        d.agent.name = name.into();
        d.agent.purpose = format!("{LONG_Q} {LONG_TOKEN}");
        d.agent.project_dir = Some(format!("~/code/{LONG_TOKEN}"));
        for t in d.work_threads.iter_mut() {
            t.name = format!("{name} {name}");
            t.error = Some(format!("{LONG_Q} {LONG_TOKEN}"));
            if let Some(w) = t.worktree.as_mut() {
                w.branch = LONG_TOKEN.into();
            }
        }
    }
    if let Some(st) = s.status.as_mut() {
        st.agents[0].name = name.into();
        st.agents[0].digest.headline = format!("{LONG_Q} {LONG_TOKEN}");
        st.agents[0].digest.in_progress =
            serde_json::from_value(json!([{ "id": "p1", "text": LONG_TOKEN, "threadId": LONG_TOKEN }, { "id": "p2", "text": LONG_Q }])).unwrap();
    }
    s.link = Link::Failed { command: format!("/Users/you/{LONG_TOKEN}/bin/helm daemon start"), error: LONG_Q.into() };
}

/// Settings → Profiles with long names, ids, descriptions and errors, plus the failed-helmd footer.
pub fn long_profiles(s: &mut App) {
    profiles(s);
    s.settings.error = Some(format!("{LONG_Q} {LONG_TOKEN}"));
    s.link = Link::Failed { command: format!("/Users/you/{LONG_TOKEN}/bin/helm daemon start"), error: LONG_Q.into() };
}

/// The Costs tables with very long agent and thread names (and an unbroken one).
pub fn long_costs(s: &mut App) {
    costs(s);
    let long = format!("{LONG_Q} {LONG_TOKEN}");
    if let Some(r) = s.costs.result.as_mut() {
        if let Some(c) = r.by_agent.get_mut(0) {
            c.name = Some(long.clone());
        }
        for (i, t) in r.by_thread.iter_mut().enumerate().take(3) {
            t.name = Some(if i == 1 { LONG_TOKEN.to_string() } else { long.clone() });
        }
        if let Some(t) = r.by_thread.get_mut(3) {
            t.name = None;
            t.thread_id = LONG_TOKEN.into();
        }
    }
    let result = s.costs.result.clone().expect("costs() sets a result");
    s.costs.apply(result);
}

/// The thread inspector (right pane) with long messages, an unbroken URL, a long tool line and a long error.
pub fn long_inspector(s: &mut App) {
    agent(s);
    let read: ThreadReadResult = serde_json::from_value(json!({
        "thread": { "id": "board-3", "agentId": "board", "role": "thread", "name": format!("Fix flaky checkout test {LONG_Q}"), "cwd": "", "state": "idle",
                    "worktree": { "path": format!("~/.helm/worktrees/board/{LONG_TOKEN}"), "branch": LONG_TOKEN },
                    "model": { "provider": "anthropic", "id": "claude-opus-5-5" }, "usage": { "turns": 6, "costUsd": 0.94 } },
        "transcript": { "items": [
            { "entryId": "t1", "timestamp": "", "role": "user", "text": LONG_Q },
            { "entryId": "t2", "timestamp": "", "role": "user", "text": format!("see https://example.com/{LONG_TOKEN}/{LONG_TOKEN}") },
            { "entryId": "t3", "timestamp": "", "role": "tool", "toolName": "bash", "text": format!("$ cat {LONG_TOKEN}{LONG_TOKEN}") },
            { "entryId": "t4", "timestamp": "", "role": "assistant", "text": format!("{LONG_Q}\n\n{LONG_TOKEN}{LONG_TOKEN}\n[tool: {LONG_TOKEN}]") },
            { "entryId": "t5", "timestamp": "", "role": "system", "text": format!("{LONG_TOKEN}{LONG_TOKEN}") }
        ] }
    }))
    .unwrap();
    if let Some(o) = s.thread.as_mut() {
        o.read = Some(read);
        o.error = Some(format!("{LONG_Q} {LONG_TOKEN}"));
    }
}

/// The thread of [`thread`], expanded to the main area (⇧⌘F): the sidebar kept, the
/// conversation in a centred column.
pub fn thread_full(s: &mut App) {
    thread(s);
    assert!(s.toggle_expanded());
}

/// The thread inspector on a thread: brief, thinking, read/grep group, bash with long
/// output, an edit diff, a failing bash, a reply with its turn footer, a compaction divider and
/// a running tool at the end.
pub fn thread(s: &mut App) {
    use crate::activity::{ThreadActivity, format_iso_ms, now_ms};
    agent(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let test_out: String = (1..=34)
        .map(|i| match i {
            9 => "  ✘ DatePicker › keeps the selected range when the month changes (212ms)\n".to_string(),
            10 => "      TypeError: Cannot read properties of undefined (reading 'from') at src/components/DatePicker.tsx:88:31\n".to_string(),
            _ => format!("  ✓ DatePicker › case {i} renders without warnings ({}ms)\n", 3 + i * 7),
        })
        .collect();
    let patch = "--- a/src/components/DatePicker.tsx\n+++ b/src/components/DatePicker.tsx\n@@ -84,9 +84,12 @@\n   const [range, setRange] = useState<DateRange>();\n-  const onSelect = (r: DateRange) => {\n-    setRange(r);\n-    props.onChange(r.from, r.to);\n-  };\n+  const onSelect = (r: DateRange | undefined) => {\n+    setRange(r);\n+    if (r?.from) props.onChange(r.from, r.to ?? r.from);\n+  };\n   return (\n-    <DayPicker mode=\"range\" selected={range} onSelect={onSelect as any} />\n+    <DayPicker mode=\"range\" selected={range} onSelect={onSelect} />\n   );";
    let usage = |i: u64, o: u64, c: f64| json!({ "input": i, "output": o, "cacheRead": 0, "cacheWrite": 0, "costUsd": c });
    let read: ThreadReadResult = serde_json::from_value(json!({
        "thread": { "id": "board-4", "agentId": "board", "role": "thread", "name": "Upgrade the date picker", "cwd": "", "state": "running",
                    "worktree": { "path": "~/.helm/worktrees/board/board-4", "branch": "helm/board-4" },
                    "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "usage": { "turns": 3, "costUsd": 0.31 } },
        "transcript": { "truncated": true, "items": [
            { "entryId": "t1", "timestamp": "", "role": "user", "text": "Upgrade react-day-picker to v9 and fix the breaking changes. `npm test -- date-picker` must pass." },
            { "entryId": "t2", "timestamp": "", "role": "assistant", "thinking": "v9 renamed the range type and dropped the `onSelect as any` escape hatch. First find every use of the old API, then read the component, then change it.",
              "text": "I'll start by finding where the date picker is used.", "model": "claude-sonnet-5-5", "usage": usage(4200, 180, 0.02), "stopReason": "toolUse", "durationMs": 12000,
              "toolCalls": [
                { "id": "c1", "name": "grep", "args": { "pattern": "react-day-picker", "path": "src" } },
                { "id": "c2", "name": "read", "args": { "path": "src/components/DatePicker.tsx", "offset": 60, "limit": 61 } },
                { "id": "c3", "name": "read", "args": { "path": "package.json" } } ] },
            { "entryId": "t3", "timestamp": "", "role": "tool", "toolName": "grep", "toolCallId": "c1", "durationMs": 40, "text": "src/components/DatePicker.tsx:3:import { DayPicker } from \"react-day-picker\";\nsrc/pages/Booking.tsx:9:import type { DateRange } from \"react-day-picker\";" },
            { "entryId": "t4", "timestamp": "", "role": "tool", "toolName": "read", "toolCallId": "c2", "durationMs": 14, "text": "  const [range, setRange] = useState<DateRange>();\n  const onSelect = (r: DateRange) => {\n    setRange(r);\n    props.onChange(r.from, r.to);\n  };\n  return <DayPicker mode=\"range\" selected={range} onSelect={onSelect as any} />;" },
            { "entryId": "t5", "timestamp": "", "role": "tool", "toolName": "read", "toolCallId": "c3", "durationMs": 9, "text": "{ \"name\": \"booking\" }" },
            { "entryId": "t6", "timestamp": "", "role": "assistant", "text": "`onSelect` gets `undefined` when the range is cleared in v9. Running the tests first to see the baseline.",
              "model": "claude-sonnet-5-5", "usage": usage(6100, 240, 0.03), "stopReason": "toolUse",
              "toolCalls": [ { "id": "c4", "name": "bash", "args": { "command": "npm test -- date-picker" } } ] },
            { "entryId": "t7", "timestamp": "", "role": "tool", "toolName": "bash", "toolCallId": "c4", "durationMs": 9200, "isError": false, "text": test_out },
            { "entryId": "t8", "timestamp": "", "role": "assistant", "text": "One failure, in the range handler. Fixing it.",
              "model": "claude-sonnet-5-5", "usage": usage(7900, 410, 0.04), "stopReason": "toolUse",
              "toolCalls": [ { "id": "c5", "name": "edit", "args": { "path": "src/components/DatePicker.tsx", "oldText": "old", "newText": "new" } } ] },
            { "entryId": "t9", "timestamp": "", "role": "tool", "toolName": "edit", "toolCallId": "c5", "durationMs": 22, "text": "Edited src/components/DatePicker.tsx", "diff": patch },
            { "entryId": "t10", "timestamp": "", "role": "assistant", "text": "Type-checking before I run the tests again.",
              "usage": usage(8200, 90, 0.03), "stopReason": "toolUse",
              "toolCalls": [ { "id": "c6", "name": "bash", "args": { "command": "npx tsc --noEmit" } } ] },
            { "entryId": "t11", "timestamp": "", "role": "tool", "toolName": "bash", "toolCallId": "c6", "durationMs": 7100, "isError": true,
              "text": "src/pages/Booking.tsx(41,18): error TS2322: Type '(r: DateRange | undefined) => void' is not assignable to type '(r: DateRange) => void'.\nsrc/pages/Booking.tsx(41,18): error TS2345: Argument of type 'DateRange | undefined' is not assignable to parameter of type 'DateRange'." },
            { "entryId": "t12", "timestamp": "", "role": "assistant", "text": "The picker is migrated. **Booking.tsx** still passes a handler that does not accept `undefined`:\n\n- change its signature to `(r?: DateRange) => void`\n- then re-run `npx tsc --noEmit`\n\n```ts\nconst onRange = (r?: DateRange) => setRange(r);\n```\n\nThe review is ready at helm://review/board-4. Docs: https://react-day-picker.js.org/upgrading, or `helm://review/x` in code.",
              "model": "claude-sonnet-5-5", "usage": usage(9400, 380, 0.05), "stopReason": "stop" },
            { "entryId": "t13", "timestamp": "", "role": "summary", "tokensBefore": 84000, "text": "The thread upgraded `react-day-picker` to v9 and fixed `DatePicker.tsx`. Open: `Booking.tsx` type errors." },
            { "entryId": "t14", "timestamp": "", "role": "user", "text": "Good. Fix Booking.tsx too and run the whole date-picker suite." },
            { "entryId": "t15", "timestamp": "", "role": "assistant", "stopReason": "error", "errorMessage": "529 overloaded, retrying" },
            { "entryId": "t16", "timestamp": "", "role": "assistant", "text": "Updating the handler in Booking.tsx.", "usage": usage(2100, 60, 0.01), "stopReason": "toolUse",
              "toolCalls": [ { "id": "c7", "name": "bash", "args": { "command": "npm test -- date-picker booking --reporter=verbose" } } ] }
        ] }
    }))
    .unwrap();
    let picture = json!([{ "threadId": "board-4", "agentId": "board", "role": "thread", "name": "Upgrade the date picker", "state": "running",
        "runStartedAt": ago(734), "doing": "running npm test -- date-picker booking --reporter=verbose", "doingSince": ago(21), "toolCalls": 23, "costUsd": 1.84,
        "recent": [{ "at": ago(21), "text": "running npm test -- date-picker booking --reporter=verbose", "tool": "bash", "toolCallId": "c7" }] }]);
    s.activity = serde_json::from_value::<Vec<ThreadActivity>>(picture).unwrap();
    let mut open = OpenThread { id: "board-4".into(), read: Some(read), limit: 120, ..Default::default() };
    for k in ["call-c2", "call-c4", "call-c5", "call-c6", "t-t2-think"] {
        open.toggled.insert(k.to_string());
    }
    s.thread = Some(open);
    s.inspector.set_open(true);
}

/// The README hero: Orchestrator's feed (replies, a needs-you item) beside a running thread open in
/// the inspector, without the sample's error banner.
pub fn readme_hero(s: &mut App) {
    thread(s);
    let open = s.thread.take();
    let activity = std::mem::take(&mut s.activity);
    dispatch(s);
    s.view = View::Dispatch;
    s.activity = activity;
    s.thread = open;
    if let Some(t) = s.thread.as_mut().and_then(|t| t.read.as_mut()).and_then(|r| r.transcript.as_mut()) {
        t.items.retain(|i| i.entry_id != "t15");
    }
    s.inspector.set_open(true);
}

/// A finished thread whose report is a long markdown table (code spans holding `|`, cells that
/// must wrap), after an earlier message helmd cut (`textChars`): the cut says so.
pub fn thread_table(s: &mut App) {
    agent(s);
    let usage = json!({ "input": 30, "output": 6900, "cacheRead": 406500, "cacheWrite": 0, "costUsd": 0.19 });
    let cut = format!("{}…", "Notes on the spec, section by section. ".repeat(20));
    let report = "**Recommendation:** take Effect Schema's *model*, not its API.\n\n## Mapping\n\n| Concern | Effect | Telos fit |\n| --- | --- | --- |\n| Value versus wire | `Schema<A, I, R>` with `decode`/`encode` | Keep. A codec is a pure value-to-wire description, derived from the type by default. |\n| Validation | `ParseResult` with `Issue` trees | Keep, but a decode failure is an ordinary expected error. |\n| Paths | `Issue` tree with `path`, e.g. `` `Issue \\| Pointer` `` | Keep. Use a `DecodeError(path, cause)` nominal error, with paths of fields, indices and variant tags. |\n| JSON | Derived `toCodecJson` | Keep. The wire value is the `Json` type; the tag comes from the logical constructor identity, not the runtime tag. |\n| Pure versus effectful | `RD`/`RE` services | Ordinary requirements. Reject any codec that needs a live capability at a durable boundary. |\n\nI did not run any code.";
    let read: ThreadReadResult = serde_json::from_value(json!({
        "thread": { "id": "board-32", "agentId": "board", "role": "thread", "name": "Explore schema-style codecs", "cwd": "", "state": "archived",
                    "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "usage": { "turns": 1, "costUsd": 0.19 } },
        "transcript": { "items": [
            { "entryId": "u1", "timestamp": "", "role": "user", "text": "Compare Effect Schema with the Telos codec design. Read-only." },
            { "entryId": "a1", "timestamp": "", "role": "assistant", "text": cut, "textChars": 48210, "stopReason": "toolUse",
              "toolCalls": [ { "id": "c1", "name": "read", "args": { "path": "spec.md" } } ] },
            { "entryId": "r1", "timestamp": "", "role": "tool", "toolName": "read", "toolCallId": "c1", "text": "# Telos" },
            { "entryId": "a2", "timestamp": "", "role": "assistant", "text": report, "model": "claude-sonnet-5-5", "usage": usage, "stopReason": "stop" }
        ] }
    }))
    .unwrap();
    s.thread = Some(OpenThread { id: "board-32".into(), read: Some(read), limit: 120, ..Default::default() });
    s.inspector.set_open(true);
}

/// An expanded `read` of a screenshot: the tool result carries an image the thread panel shows.
/// An archived thread: the composer is off and offers Unarchive, the header too.
pub fn thread_archived(s: &mut App) {
    thread(s);
    if let Some(r) = s.thread.as_mut().and_then(|t| t.read.as_mut()) {
        r.thread.state = "archived".into();
        r.thread.archived_at = Some("2026-05-01T10:00:00Z".into());
    }
}

pub fn thread_image(s: &mut App) {
    use crate::attach::sample_pixels;
    thread_agent(s);
    let id = "e".repeat(64);
    s.media.samples.insert(id.clone(), sample_pixels(640, 400, [40, 70, 120], [220, 150, 90]));
    let items = json!([
        { "entryId": "i1", "timestamp": "", "role": "assistant", "text": "Looking at the screenshot.", "stopReason": "toolUse", "model": "claude-opus-5-5",
          "toolCalls": [ { "id": "img-c1", "name": "read", "args": { "path": "demo/prototype/screens/21-investigation-slack.png" } } ] },
        { "entryId": "i2", "timestamp": "", "role": "tool", "toolName": "read", "toolCallId": "img-c1", "durationMs": 14, "text": "Read image file [image/png]",
          "images": [ { "id": id, "mimeType": "image/png", "bytes": 91000, "width": 1280, "height": 800 } ] }
    ]);
    let items: Vec<crate::protocol::TranscriptItem> = serde_json::from_value(items).unwrap();
    if let Some(o) = s.thread.as_mut() {
        if let Some(t) = o.read.as_mut().and_then(|r| r.transcript.as_mut()) {
            t.items.extend(items);
        }
        o.toggled.insert("call-img-c1".into());
    }
}

/// The same inspector on an agent thread: the injected brief and thread reports as cards,
/// `thread_start`, `needs_you` and `digest_set` calls.
pub fn thread_agent(s: &mut App) {
    agent(s);
    let read: ThreadReadResult = serde_json::from_value(json!({
        "thread": { "id": "board-agent", "agentId": "board", "role": "agent", "name": "Board", "cwd": "", "state": "idle",
                    "model": { "provider": "anthropic", "id": "claude-opus-5-5" }, "usage": { "turns": 9, "costUsd": 2.4 } },
        "transcript": { "items": [
            { "entryId": "k1", "timestamp": "", "role": "user", "text": "Move the booking flow to the new date picker and tell me when it's ready to merge." },
            { "entryId": "k2", "timestamp": "", "role": "assistant", "thinking": "Two pieces: library upgrade and the booking page. One thread is enough.",
              "text": "Starting a thread for the upgrade.", "model": "claude-opus-5-5", "stopReason": "toolUse",
              "usage": { "input": 5200, "output": 210, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.09 },
              "toolCalls": [ { "id": "k-c1", "name": "thread_start", "args": { "name": "Upgrade the date picker", "kind": "coding", "task": "Upgrade react-day-picker to v9…" } } ] },
            { "entryId": "k3", "timestamp": "", "role": "tool", "toolName": "thread_start", "toolCallId": "k-c1", "durationMs": 640, "text": "Started board-4 \"Upgrade the date picker\" in ~/.helm/worktrees/board/board-4." },
            { "entryId": "k4", "timestamp": "", "role": "assistant", "text": "board-4 is on it. I will report when it finishes.", "model": "claude-opus-5-5", "stopReason": "stop",
              "usage": { "input": 5800, "output": 60, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.04 } },
            { "entryId": "k5", "timestamp": "", "role": "custom", "customType": "helm-thread-report",
              "text": "[helm] Thread report\n\n## Upgrade the date picker (`board-4`) finished its turn\n\nMigrated `DatePicker.tsx` and `Booking.tsx` to react-day-picker v9; `npm test -- date-picker` passes (34/34).\n\n**Open question:** keep the old `onSelect as any` shim for the admin page?" },
            { "entryId": "k6", "timestamp": "", "role": "assistant", "text": "I need the user's call on the admin page shim.", "stopReason": "toolUse",
              "usage": { "input": 6900, "output": 150, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.06 }, "model": "claude-opus-5-5",
              "toolCalls": [
                { "id": "k-c2", "name": "needs_you", "args": { "action": "add", "text": "Keep the onSelect shim on the admin page?", "threadId": "board-4",
                                                              "options": [ { "label": "Remove it" }, { "label": "Keep it" } ] } },
                { "id": "k-c3", "name": "digest_set", "args": { "headline": "Date picker migrated; one question for you", "inProgress": [] } } ] },
            { "entryId": "k7", "timestamp": "", "role": "tool", "toolName": "needs_you", "toolCallId": "k-c2", "durationMs": 12, "text": "Added needs-you item n-3." },
            { "entryId": "k8", "timestamp": "", "role": "tool", "toolName": "digest_set", "toolCallId": "k-c3", "durationMs": 9, "text": "Digest updated." },
            { "entryId": "k9", "timestamp": "", "role": "custom", "customType": "helm-needs-you",
              "text": "[helm] The user answered your needs-you item `n-3`: Remove it" },
            { "entryId": "k10", "timestamp": "", "role": "assistant", "text": "Understood: removing the shim. Telling board-4.", "stopReason": "toolUse", "model": "claude-opus-5-5",
              "usage": { "input": 7200, "output": 90, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.05 },
              "toolCalls": [ { "id": "k-c4", "name": "thread_send", "args": { "threadId": "board-4", "message": "Remove the onSelect shim on the admin page too.", "mode": "queue" } } ] },
            { "entryId": "k11", "timestamp": "", "role": "tool", "toolName": "thread_send", "toolCallId": "k-c4", "durationMs": 30, "text": "Queued for board-4." },
            { "entryId": "k12", "timestamp": "", "role": "assistant", "text": "Sent. I will report once it finishes.", "stopReason": "stop", "model": "claude-opus-5-5",
              "usage": { "input": 7400, "output": 30, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.04 } }
        ] }
    }))
    .unwrap();
    let mut open = OpenThread { id: "board-agent".into(), read: Some(read), limit: 120, ..Default::default() };
    for k in ["t-k5", "call-k-c2", "call-k-c1"] {
        open.toggled.insert(k.to_string());
    }
    s.thread = Some(open);
    s.inspector.set_open(true);
}

/// Board's "Recent work" (`work.recent`): the recap paragraph of what shipped lately.
fn recent_work() -> crate::protocol::WorkRecentResult {
    serde_json::from_value(json!({
        "pending": 1, "running": false,
        "summary": { "agentId": "board", "updatedAt": "2026-11-24T17:45:00Z",
            "recap": "The flaky checkout e2e test is fixed: the submit click no longer races the payment iframe, and CI passed three runs in a row (merged 1e40ed4). Before that the shop's e2e suite moved onto CI and the unused checkout feature flag was removed (merged 5cddd76; 9a8b7c6 is not pushed yet)." }
    }))
    .unwrap()
}

/// An agent's pane with its "Recent work" paragraph (no inspector).
pub fn recent(s: &mut App) {
    agent(s);
    s.thread = None;
    s.inspector.set_open(false);
    s.recent.by_agent.insert("board".into(), recent_work());
    // Pushed commits link to GitHub; 9a8b7c6 is local only and stays plain.
    crate::commits::seed("~/code/shop", Some("https://github.com/acme/shop"), &["1e40ed4", "5cddd76"]);
}

/// A recap with long words and a long error: everything must wrap or cut.
pub fn long_recent(s: &mut App) {
    recent(s);
    let mut r = recent_work();
    if let Some(summary) = r.summary.as_mut() {
        summary.recap = Some(format!("{LONG_Q} {LONG_TOKEN} {LONG_Q}"));
    }
    r.running = true;
    r.last_error = Some(format!("{LONG_Q} {LONG_TOKEN}"));
    s.recent.by_agent.insert("board".into(), r);
}

/// An agent's own settings page: profile (with its source), models, thinking, facts.
pub fn agent_settings(s: &mut App) {
    agent(s);
    profiles(s);
    s.set_add_step("work", crate::profiles::AddStep::Closed);
    s.profiles.saved = None;
    s.view = View::AgentSettings("board".into());
    s.thread = None;
    s.inspector.set_open(false);
    if let Some(d) = s.agents.get_mut("board") {
        d.drive_path = "~/.helm/agents/board/drive".into();
        d.agent.thread_thinking = Some(crate::protocol::ThreadThinking { coding: Some("high".into()), ..Default::default() });
        d.thread_allowed_own = true;
        d.thread_choices = serde_json::from_value(json!([
            { "model": { "provider": "openrouter", "id": "glm-5" }, "maxThinking": "medium", "goodFor": "cheap bulk edits" },
            { "model": { "provider": "anthropic", "id": "claude-opus-5-5" }, "kinds": ["coding"] },
            { "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "maxThinking": "high", "kinds": ["simple"] },
            { "model": { "provider": "anthropic", "id": "claude-haiku-4-5" }, "kinds": ["trivial"] }
        ]))
        .unwrap();
    }
    let c = s.agents["board"].agent.clone();
    s.agent_settings.fill(&c, true);
    s.agent_settings.saved = Some("Saved. It applies from the next run.".into());
    s.agent_settings.models_for = "board".into();
    s.agent_settings.models = Some(models());
    s.agent_settings.mcp_for = "board".into();
    s.agent_settings.mcp = Some(Ok(agent_mcp(c)));
    s.agent_settings.mcp_list.open = true;
}

/// The agent settings page with an allowed model's highest thinking level being picked.
pub fn agent_threads(s: &mut App) {
    agent_settings(s);
    s.agent_settings.saved = None;
    s.thread_models_open = Some("agent-threads-max-openrouter/glm-5".into());
}

/// Settings with a kind's default thinking level being picked.
pub fn settings_threads(s: &mut App) {
    settings(s);
    s.thread_models_open = Some("default-threads-coding-thinking".into());
}

/// A state remote is set: this machine is "Laptop"; Board runs on "retro", Ops here, Docs nobody.
fn sample_leases(s: &mut App) {
    s.leases.machine = Some(crate::protocol::Machine {
        id: "laptop".into(),
        name: "Laptop".into(),
        platform: "darwin".into(),
        created_at: String::new(),
        iroh_node_id: None,
    });
    let beat = "2026-11-29T01:10:00.000Z";
    let status = serde_json::from_value(json!({
        "machine": "laptop", "mode": "shared",
        "leases": [
            { "agentId": "board", "role": "viewer", "expired": false, "expiresAt": "2026-11-29T01:25:00.000Z",
              "lease": { "agentId": "board", "holder": "retro", "epoch": 4, "since": "2026-11-28T18:02:00.000Z", "heartbeat": beat } },
            { "agentId": "ops", "role": "holder", "expiresAt": "2026-11-29T01:25:00.000Z",
              "lease": { "agentId": "ops", "holder": "laptop", "epoch": 2, "since": "2026-11-29T00:30:00.000Z", "heartbeat": beat } },
            { "agentId": "docs", "role": "free",
              "lease": { "agentId": "docs", "holder": "laptop", "epoch": 7, "since": "2026-11-27T09:00:00.000Z", "heartbeat": beat, "released": beat } }
        ]
    }))
    .unwrap();
    s.apply_leases(status);
}

/// An agent held on another machine: the banner with "Switch here", and the holders in the sidebar.
pub fn agent_held_elsewhere(s: &mut App) {
    agent(s);
    sample_leases(s);
}

/// "Switch here" did not get the agent in time: the holder is busy; Wait or take over when the lease expires.
pub fn agent_switch_stalled(s: &mut App) {
    agent_held_elsewhere(s);
    s.leases.stalled = Some("board".into());
    s.leases.error = Some("retro is busy with this agent and hands it over once the agent is idle.".into());
}

/// Agent settings of an agent held elsewhere: the Lease block with holder and epoch.
pub fn agent_lease_settings(s: &mut App) {
    agent_settings(s);
    sample_leases(s);
}

/// Settings → Profiles with machine policies: Personal local-only, Work on two machines (the list), Main any.
pub fn profiles_machines(s: &mut App) {
    profiles(s);
    s.set_add_step("work", crate::profiles::AddStep::Closed);
    s.profiles.saved = None;
    sample_leases(s);
    let mut list = sample_profiles();
    for c in &mut list.profiles {
        c.machine_policy = match c.id.as_str() {
            "personal" => Some(crate::protocol::ProfileMachinePolicy { mode: "local-only".into(), machines: vec!["laptop".into()] }),
            "work" => Some(crate::protocol::ProfileMachinePolicy { mode: "allow".into(), machines: vec!["laptop".into(), "retro".into()] }),
            _ => None,
        };
    }
    s.apply_profiles(list);
}

/// An agent's MCP servers at scale: 15 servers, the filter field, a few set for this agent.
pub fn agent_mcp_many(s: &mut App) {
    agent_settings(s);
    let c = s.agents["board"].agent.clone();
    let mut result = agent_mcp(c);
    let names = ["github", "slack", "notion", "figma", "postgres", "sentry", "cloudflare", "stripe", "vercel", "jira", "browser"];
    for (i, name) in names.iter().enumerate() {
        result.servers.push(
            serde_json::from_value(serde_json::json!({
                "name": name, "transport": if i % 3 == 0 { "stdio" } else { "http" }, "enabled": i % 4 != 1,
                "from": "user", "agent": if i == 2 { "off" } else { "inherit" }
            }))
            .expect("sample server"),
        );
    }
    s.agent_settings.mcp = Some(Ok(result));
    s.agent_settings.saved = None;
}

/// Settings → MCP servers (all agents): sesh off for everyone, Linear on though off in mcp.json,
/// and agents that differ.
/// Settings with Notifications: the master on, "Choices" and "Failures" switched off.
pub fn settings_notifications(s: &mut App) {
    settings(s);
    s.settings.saved = None;
    s.notifier.set_off(["choice".to_string(), "failure".to_string()]);
}

pub fn settings_mcp(s: &mut App) {
    settings(s);
    s.settings.saved = None;
    s.settings.mcp = Some(Ok(serde_json::from_value(serde_json::json!({
        "mcp": { "disable": ["sesh"], "enable": ["linear"] },
        "servers": [
            { "name": "sesh", "transport": "stdio", "enabled": false, "from": "user", "changedBy": "helm", "agent": "off", "overriddenBy": ["Board"] },
            { "name": "linear", "transport": "http", "enabled": true, "from": "user", "changedBy": "helm", "agent": "on" },
            { "name": "projects", "transport": "http", "enabled": true, "from": "user", "agent": "inherit", "overriddenBy": ["Board", "Shell"] },
            { "name": "solidcraft", "transport": "stdio", "enabled": true, "from": "user", "agent": "inherit" },
            { "name": "platform", "transport": "http", "enabled": false, "from": "user", "agent": "inherit" }
        ],
        "baseDir": "~/.pi/agent",
        "warnings": []
    })).expect("sample settings.mcp")));
    s.settings.mcp_list.open = true;
}

/// `agent.mcp` for the Board: sesh off Helm-wide, Linear off for this agent, a docs server it added.
pub fn agent_mcp(mut agent: crate::protocol::Agent) -> crate::protocol::AgentMcpResult {
    agent.pi = Some(serde_json::from_value(serde_json::json!({ "mcp": { "disable": ["linear"], "enable": ["solidcraft"] } })).expect("sample pi"));
    let mut result: crate::protocol::AgentMcpResult = serde_json::from_value(serde_json::json!({
        "servers": [
            { "name": "sesh", "transport": "stdio", "enabled": false, "exposure": "direct", "from": "user", "changedBy": "helm", "agent": "inherit" },
            { "name": "linear", "transport": "http", "enabled": false, "from": "user", "changedBy": "agent", "agent": "off" },
            { "name": "projects", "transport": "http", "enabled": true, "from": "user", "agent": "inherit" },
            { "name": "solidcraft", "transport": "stdio", "enabled": true, "from": "user", "agent": "on" }
        ],
        "baseDir": "~/.pi/agent",
        "agentDir": "~/.helm/pi-dirs/3f9a1c0e5b7d2a41",
        "warnings": []
    }))
    .expect("sample agent.mcp");
    result.agent = agent;
    result
}

/// `models.list` for the work profile: Claude by subscription and Workers AI. No Haiku, so the
/// Board's trivial thread model shows as unavailable.
pub fn models() -> crate::protocol::ModelsListResult {
    serde_json::from_value(json!({ "profileId": "work", "models": [
        { "id": "anthropic/claude-opus-5-5", "provider": "anthropic", "name": "claude-opus-5-5", "contextWindow": 1000000 },
        { "id": "anthropic/claude-sonnet-5-5", "provider": "anthropic", "name": "claude-sonnet-5-5", "contextWindow": 1000000 },
        { "id": "cloudflare-workers-ai/@cf/cloudflare/clef", "provider": "cloudflare-workers-ai", "name": "@cf/cloudflare/clef", "contextWindow": 131072, "thinkingCap": "off" },
        { "id": "pi-sub-anthropic/claude-opus-5-5", "provider": "pi-sub-anthropic", "name": "claude-opus-5-5", "contextWindow": 1000000 },
        { "id": "pi-sub-anthropic/claude-sonnet-5-5", "provider": "pi-sub-anthropic", "name": "claude-sonnet-5-5", "contextWindow": 1000000 }
    ] }))
    .unwrap()
}

/// The agent settings page with the Trivial thread model's dropdown open.
pub fn agent_model_picker(s: &mut App) {
    agent_settings(s);
    s.agent_settings.saved = None;
    s.agent_settings.open = Some("trivial");
}

/// The agent settings page with the Profile dropdown open (each profile with its login state).
pub fn agent_profile_picker(s: &mut App) {
    agent_settings(s);
    s.agent_settings.saved = None;
    s.agent_settings.open = Some("profile");
}

/// The agent settings page with the Thinking dropdown open.
pub fn agent_thinking_picker(s: &mut App) {
    agent_settings(s);
    s.agent_settings.saved = None;
    s.agent_settings.open = Some("thinking");
}

/// "Archive Board?": the confirmation from its context menu or Settings, over its pane.
pub fn agent_archive(s: &mut App) {
    agent(s);
    s.ask_archive("board");
}

/// Settings with an archived agent under "Archived agents" (Restore).
pub fn settings_archived(s: &mut App) {
    settings(s);
    let mut info = crate::protocol::AgentInfo::default();
    info.agent.id = "old-shop".into();
    info.agent.name = "Old shop".into();
    info.agent.purpose = "The retired storefront: the v1 checkout and its data exports.".into();
    info.agent.state = "archived".into();
    s.roster = vec![info];
}

/// The settings page mid-rename: the name and alias edited (the Rename button shows), and a
/// agent renamed before (its old names under About).
pub fn agent_rename(s: &mut App) {
    agent_settings(s);
    if let Some(d) = s.agents.get_mut("board") {
        d.agent.former_aliases = vec!["Board v1".into(), "brd".into()];
    }
    s.agent_settings.saved = None;
    s.agent_settings.name = rune::TextEdit::new("Pinboard");
    s.agent_settings.alias = rune::TextEdit::new("pin");
}

// ---------------------------------------------------------------- artifacts

const LONG_NOTE: &str = "v2, per comment (all v1 times):\n- 0:02.1 (roll-up): removed the stray title card and re-timed the logo so it lands on the beat\n- 0:04.0 (logo): eased the logo in over six frames instead of popping it\n- 0:08.0 (outro): cut the outro from four seconds to about one\n- 0:10.5 (tagline): enlarged the tagline so it reads on a phone";

fn sample_artifact(id: &str, title: &str, kind: &str, versions: u32, thread: &str) -> crate::protocol::Artifact {
    let ext = match kind {
        "markdown" => "md",
        "mermaid" => "mmd",
        "html" => "html",
        "svg" => "svg",
        _ => "png",
    };
    let versions: Vec<_> = (1..=versions)
        .map(|v| {
            json!({ "version": v, "threadId": thread, "title": title, "kind": kind, "file": format!("v{v}.{ext}"), "bytes": 2048,
                    "mimeType": "text/plain", "createdAt": format!("2026-11-24T1{v}:00:00Z"),
                    "note": if v > 1 { Some(if kind == "video" { LONG_NOTE } else { "Reworked the retry section after the CI run." }) } else { None } })
        })
        .collect();
    serde_json::from_value(json!({
        "id": id, "agentId": "board", "threadId": thread, "title": title, "kind": kind, "version": versions.len(),
        "createdAt": "2026-11-24T11:00:00Z", "updatedAt": "2026-11-24T13:00:00Z", "versions": versions
    }))
    .unwrap()
}

fn sample_outputs() -> Vec<crate::protocol::OutputFile> {
    serde_json::from_value(json!([
        { "path": "~/.helm/agents/board/drive/artifacts/checkout-flake/v3.md", "threadId": "board-3", "kind": "artifact", "title": "Why checkout flakes",
          "artifactId": "checkout-flake", "version": 3, "time": "2026-11-24T13:00:00Z" },
        { "path": "~/.helm/worktrees/board/board-3/test-results/checkout-retry.png", "threadId": "board-3", "kind": "file",
          "title": "Checkout after the retry", "time": "2026-11-24T12:40:00Z", "bytes": 182000 },
        { "path": "~/.helm/agents/board/drive/reports/2026-11-24-board-3-ci-runs.md", "threadId": "board-3", "kind": "report",
          "title": "CI runs, 20 repeats", "time": "2026-11-24T12:30:00Z" },
        { "path": "~/.helm/agents/board/drive/artifacts/checkout-sequence/v1.mmd", "threadId": "board-3", "kind": "artifact",
          "title": "Checkout sequence", "artifactId": "checkout-sequence", "version": 1, "time": "2026-11-24T12:10:00Z" },
        { "path": "~/.helm/worktrees/board/board-4/upgrade.log", "threadId": "board-4", "kind": "file", "title": "Upgrade log",
          "time": "2026-11-24T11:50:00Z", "missing": true }
    ]))
    .unwrap()
}

const SAMPLE_DOC: &str = "## Summary\n\nThe submit click raced the payment iframe: on a slow CI runner the click landed before the iframe's `load` event, so the \
                          form posted without a token.\n\n## The sequence\n\n```mermaid\nsequenceDiagram\n    Test->>Page: click Pay\n    Page->>Iframe: \
                          request token\n    Iframe-->>Page: token\n    Page->>API: POST /checkout\n```\n\n## Fix\n\n- Wait for the iframe's `load` event \
                          before the click.\n- Retry the submit once when the token is missing.\n\nCI: 20 of 20 runs pass. See the \
                          [sequence diagram](helm://artifact/board/checkout-sequence).";

/// An agent's artifact in the panel: its reply links it (a card), the document renders with
/// its mermaid diagram, and the agent pane lists the output files.
pub fn artifact(s: &mut App) {
    agent(s);
    s.thread = None;
    for a in [
        sample_artifact("checkout-flake", "Why checkout flakes", "markdown", 3, "board-3"),
        sample_artifact("checkout-sequence", "Checkout sequence", "mermaid", 1, "board-3"),
    ] {
        s.artifacts.remember(a);
    }
    s.artifacts.outputs.insert("board".into(), sample_outputs());
    let a = s.artifacts.known.get(&("board".into(), "checkout-flake".into())).cloned().unwrap();
    let version = a.versions.last().cloned().unwrap();
    s.artifacts.panel = Some(crate::artifacts::Panel {
        target: Some(crate::artifacts::Target { agent_id: "board".into(), id: a.id.clone(), version: None }),
        kind: "markdown".into(),
        text: Some(SAMPLE_DOC.into()),
        got: Some(crate::protocol::ArtifactGetResult {
            artifact: a,
            version,
            path: "~/.helm/agents/board/drive/artifacts/checkout-flake/v3.md".into(),
            text: Some(SAMPLE_DOC.into()),
        }),
        ..Default::default()
    });
    s.inspector.set_open(true);
}

/// The panel after its Download button saved the plan: the inline note with Reveal.
pub fn artifact_saved(s: &mut App) {
    artifact(s);
    let path = crate::run::home().unwrap_or_default().join("Downloads/why-checkout-flakes-v3.md");
    s.artifacts.panel.as_mut().unwrap().saved = Some(crate::download::Saved::File { path, with_images: false });
}

/// The same in full screen: the note sits above the document.
pub fn artifact_saved_full(s: &mut App) {
    artifact_saved(s);
    s.toggle_expanded();
}

/// A document with images saved: the note also offers the self-contained copy.
pub fn artifact_saved_images(s: &mut App) {
    artifact_images(s);
    let path = crate::run::home().unwrap_or_default().join("Downloads/why-checkout-flakes-v3 (2).md");
    s.artifacts.panel.as_mut().unwrap().saved = Some(crate::download::Saved::File { path, with_images: false });
}

const IMAGES_DOC: &str = "## Before\n\nThe feed on a busy day: every reply is a full card, so the one question waiting for you \
                           is below the fold.\n\n![Before: busy day](helm://artifact/board/feed-before)\n\n## After\n\nNeeds-you items \
                           collect in one tray above the feed.\n\n![After: needs-you tray](helm://artifact/board/feed-after)\n\n\
                           [Open image](helm://artifact/board/feed-before)";

/// A mock screenshot: a sidebar, three feed cards and a highlighted one.
const IMAGES_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
<rect width="1280" height="720" fill="#1d2230"/><rect width="260" height="720" fill="#151925"/>
<rect x="24" y="40" width="200" height="18" rx="9" fill="#3a4256"/><rect x="24" y="80" width="160" height="18" rx="9" fill="#3a4256"/>
<rect x="24" y="120" width="180" height="18" rx="9" fill="#5b6ee1"/>
<rect x="300" y="40" width="940" height="170" rx="14" fill="#272d3d"/><rect x="300" y="230" width="940" height="170" rx="14" fill="#272d3d"/>
<rect x="300" y="420" width="940" height="260" rx="14" fill="#272d3d" stroke="#e0a33c" stroke-width="4"/>
<rect x="330" y="70" width="420" height="20" rx="10" fill="#59617a"/><rect x="330" y="260" width="520" height="20" rx="10" fill="#59617a"/>
<rect x="330" y="450" width="360" height="20" rx="10" fill="#e0a33c"/></svg>"##;

/// A markdown artifact embedding image artifacts (`doc_images.rs`): the first loaded inline, the
/// second never loads and shows its alt text.
pub fn artifact_images(s: &mut App) {
    artifact(s);
    let cache = rune::image::ImageCache::new(std::sync::Arc::new(|| {}));
    let image = cache.svg(IMAGES_SVG.as_bytes().to_vec(), 640.0, 2.0);
    let _ = image.wait();
    if let Some(p) = s.artifacts.panel.as_mut() {
        p.text = Some(IMAGES_DOC.into());
        if let Some(g) = p.got.as_mut() {
            g.text = Some(IMAGES_DOC.into());
        }
        let path = "~/.helm/agents/board/drive/artifacts/feed-before/v1.png".to_string();
        p.images.insert("helm://artifact/board/feed-before".into(), crate::doc_images::Embed { image, full: None, path });
    }
}

/// The same document while helmd fetches the second image from the machine running the agent:
/// its box reads "Loading" with a spinner (`doc_images.rs`).
pub fn artifact_images_loading(s: &mut App) {
    artifact_images(s);
    if let Some(p) = s.artifacts.panel.as_mut() {
        p.images_loading.insert("helm://artifact/board/feed-after".into());
    }
}

/// The artifact panel after a relative link in the document did not open (`doc_links.rs`): the
/// note above the document, with Dismiss.
pub fn artifact_link_missing(s: &mut App) {
    artifact(s);
    if let Some(p) = s.artifacts.panel.as_mut() {
        p.link_note = Some(
            "Cannot open landing-page-mockup.html: File not found: landing-page-mockup.html (/Users/me/.helm/worktrees/podcast-studio/design-the-landing-page is gone; worktree removed?)".into(),
        );
    }
}

/// The artifact panel with comments: two drafts (a passage, a note on the whole document), one
/// sent on an older version, and the composer open on a selected passage.
pub fn artifact_comments(s: &mut App) {
    artifact(s);
    let doc = SAMPLE_DOC;
    let at = |q: &str| {
        let start = doc.find(q).unwrap();
        crate::annotate::anchor_at(doc, start..start + q.len(), &q.replace('`', ""))
    };
    let comment = |id: &str, version: u32, anchor: Option<crate::protocol::ArtifactCommentAnchor>, text: &str, sent: Option<&str>| {
        crate::protocol::ArtifactComment {
            id: id.into(),
            version,
            anchor,
            text: text.into(),
            created_at: "2026-11-24T17:50:00Z".into(),
            updated_at: "2026-11-24T17:50:00Z".into(),
            sent_at: sent.map(str::to_string),
            sent_to: sent.map(|_| crate::protocol::ArtifactCommentTarget {
                thread_id: "board-3".into(),
                agent_id: "board".into(),
                fallback_from: None,
            }),
            ..Default::default()
        }
    };
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.loaded = true;
    p.notes.comments = vec![
        comment(
            "c1",
            2,
            Some(at("so the form posted without a token")),
            "Say how we know: link the failing run's trace.",
            Some("2026-11-24T18:02:00Z"),
        ),
        comment(
            "c2",
            3,
            Some(at("Retry the submit once when the token is missing.")),
            "Is a retry safe here? A second POST could charge twice.",
            None,
        ),
        comment("c3", 3, None, "Add a short \"How to reproduce\" section at the end.", None),
    ];
    let mut field = rune::TextEdit::new("Which runner was this, and how slow?");
    field.focused = true;
    p.notes.composer = Some(crate::annotate::Composer {
        editing: None,
        version: 3,
        anchor: Some(at("on a slow CI runner")),
        field,
        ask: None,
        ..Default::default()
    });
}

const VIDEO_DIR: &str = "/Users/me/.helm/agents/board/drive/artifacts/launch-teaser";

/// The "Launch teaser" video artifact (two versions, three scenes), remembered, with its
/// poster where the panel looks (beside the mp4) and where a card does (the Drive).
fn sample_video(s: &mut App) -> crate::protocol::Artifact {
    let mut a = sample_artifact("launch-teaser", "Launch teaser", "video", 2, "board-3");
    let info = json!({ "durationSeconds": 12.0, "fps": 30.0, "width": 1920, "height": 1080, "codec": "h264", "poster": "v2.poster.png",
        "scenes": [ { "id": "intro", "name": "Intro", "start": 0.0, "end": 3.0 }, { "id": "logo-reveal", "name": "Logo reveal", "start": 3.0, "end": 7.5 },
                    { "id": "outro", "name": "Outro", "start": 7.5, "end": 12.0 } ] });
    for v in &mut a.versions {
        v.file = format!("v{}.mp4", v.version);
        v.mime_type = "video/mp4".into();
        v.video = serde_json::from_value(info.clone()).ok();
    }
    s.artifacts.remember(a.clone());
    for dir in [VIDEO_DIR, "~/.helm/agents/board/drive/artifacts/launch-teaser"] {
        s.media.samples.insert(format!("{dir}/v2.poster.png"), crate::attach::sample_pixels(480, 270, [20, 30, 70], [200, 110, 60]));
    }
    a
}

/// [`artifact_video_full`] with the pointer on the timeline at 5.0 s (the "Logo reveal" scene) and
/// the speed at 1.5×: the hover card, the scene segments and the speed button.
pub fn artifact_video_hover(s: &mut App) {
    artifact_video_full(s);
    let v = s.artifacts.panel.as_mut().and_then(|p| p.video.as_mut()).unwrap();
    v.speed = 1.5;
    v.hover_at(5.0 / 12.0 * 700.0, 700.0);
}

/// The full-screen video: [`artifact_video`] expanded.
pub fn artifact_video_full(s: &mut App) {
    artifact_video(s);
    s.artifacts.full.on = true;
}

/// [`artifact_video_full`] with many notes: three drafts, ten sent comments unfolded under
/// "Earlier", and the composer open, all in the feedback column.
pub fn artifact_video_full_notes(s: &mut App) {
    artifact_video_full(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    let base = p.notes.comments[0].clone();
    for i in 1..10u32 {
        let mut c = base.clone();
        c.id = format!("sent{i}");
        c.text = format!("Earlier note {i}: tighten the cut around here.");
        if let Some(m) = c.video.as_mut() {
            m.t = f64::from(i);
        }
        p.notes.comments.push(c);
    }
    p.notes.show_earlier = true;
}

/// [`artifact_video_full`] as a chat: comments oldest to newest, a question with its reply, and the
/// pinned composer with some text under its anchor chip (the frame shown, in its scene).
pub fn artifact_video_chat(s: &mut App) {
    artifact_video_full(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.composer = None;
    p.notes.show_earlier = false;
    for (i, c) in p.notes.comments.iter_mut().enumerate() {
        c.created_at = format!("2026-11-24T17:5{i}:00Z");
    }
    if let Some(c) = p.notes.comments.iter_mut().find(|c| c.id == "v2") {
        c.kind = Some("question".into());
        c.sent_at = Some("2026-11-24T17:55:00Z".into());
        c.text = "Is this tagline legible on a phone?".into();
        c.replies = vec![crate::protocol::ArtifactCommentReply {
            id: "r1".into(),
            author: "Board".into(),
            text: "At 390pt wide it renders at about 9pt: too small. I would double it.".into(),
            at: "2026-11-24T17:56:00Z".into(),
            ..Default::default()
        }];
    }
    let v = p.video.as_mut().unwrap();
    v.compose.field = rune::TextEdit::new("Ease this in instead of popping");
    v.compose.field.focused = true;
}

/// A video artifact in the panel (`video.rs`): paused at 0:04.00 on the poster (headless runs
/// have no player), with a pin and a region on this frame, a range on the timeline, a sent
/// comment folded under them, and the composer open on a new point.
pub fn artifact_video(s: &mut App) {
    use crate::protocol::{ArtifactComment, ArtifactVideoMark, VideoPoint, VideoRange, VideoRegion};
    agent(s);
    s.thread = None;
    let a = sample_video(s);
    let version = a.versions.last().cloned().unwrap();
    let dir = VIDEO_DIR;
    let got = crate::protocol::ArtifactGetResult { artifact: a.clone(), version, path: format!("{dir}/v2.mp4"), text: None };
    // HELM_VIDEO_SAMPLE=<an mp4> plays a real file (`mise run app:run -- --scene artifact-video`).
    let real = std::env::var("HELM_VIDEO_SAMPLE").ok().filter(|p| !p.is_empty());
    let got = match &real {
        Some(path) => crate::protocol::ArtifactGetResult { path: path.clone(), ..got },
        None => got,
    };
    let mut video = crate::video::Video::of(&got, real.is_some());
    video.seek(4.0);
    let mark = |t: f64| ArtifactVideoMark { t, frame: (t * 30.0).round(), ..Default::default() };
    let comment = |id: &str, version: u32, m: ArtifactVideoMark, text: &str, sent: bool| ArtifactComment {
        id: id.into(),
        version,
        text: text.into(),
        created_at: "2026-11-24T17:50:00Z".into(),
        updated_at: "2026-11-24T17:50:00Z".into(),
        sent_at: sent.then(|| "2026-11-24T18:02:00Z".into()),
        video: Some(m),
        ..Default::default()
    };
    let mut notes = crate::annotate::Notes { loaded: true, current: Some("v2".into()), ..Default::default() };
    notes.comments = vec![
        comment("v0", 1, ArtifactVideoMark { scene: Some("intro".into()), ..mark(1.5) }, "The title card is cut off on the left.", true),
        comment(
            "v1",
            2,
            ArtifactVideoMark { point: Some(VideoPoint { x: 0.32, y: 0.4 }), scene: Some("logo-reveal".into()), ..mark(4.0) },
            "The logo lands a few frames late here.",
            false,
        ),
        comment(
            "v2",
            2,
            ArtifactVideoMark { region: Some(VideoRegion { x: 0.55, y: 0.55, w: 0.3, h: 0.25 }), scene: Some("logo-reveal".into()), ..mark(4.0) },
            "This tagline is too small to read on a phone.",
            false,
        ),
        comment(
            "v3",
            2,
            ArtifactVideoMark { range: Some(VideoRange { start: 8.0, end: 10.5 }), scene: Some("outro".into()), ..mark(8.0) },
            "The outro drags: cut it to about a second.",
            false,
        ),
    ];
    let mut field = rune::TextEdit::new("Ease this in instead of popping?");
    field.focused = true;
    notes.composer = Some(crate::annotate::Composer {
        version: 2,
        field,
        video: Some(ArtifactVideoMark { point: Some(VideoPoint { x: 0.7, y: 0.3 }), scene: Some("logo-reveal".into()), ..mark(4.0) }),
        snapshot: crate::annotate::Snapshot::Ready(std::sync::Arc::from(vec![0u8])),
        ..Default::default()
    });
    s.artifacts.panel = Some(crate::artifacts::Panel {
        target: Some(crate::artifacts::Target { agent_id: "board".into(), id: a.id.clone(), version: None }),
        kind: "video".into(),
        got: Some(got),
        video: Some(video),
        notes,
        ..Default::default()
    });
    s.inspector.set_open(true);
}

/// The sample video's transcript: narration and a title on screen, in its three scenes.
pub fn artifact_video_transcript_lines() -> Vec<crate::protocol::VideoSegment> {
    let line = |start: f64, end: f64, text: &str, kind: &str, scene: &str| crate::protocol::VideoSegment {
        start,
        end,
        text: text.into(),
        kind: Some(kind.into()),
        scene: Some(scene.into()),
        speaker: None,
    };
    vec![
        line(0.3, 2.8, "Agents are great at open-ended work.", "voiceover", "intro"),
        line(0.5, 2.9, "LAUNCH TEASER", "on-screen", "intro"),
        line(3.2, 5.4, "But some jobs should run the same way every time.", "voiceover", "logo-reveal"),
        line(5.6, 7.3, "Say we're onboarding new hires. We ask:", "voiceover", "logo-reveal"),
        line(7.6, 9.8, "Turn this into a workflow I can run every Monday.", "caption", "outro"),
        line(10.0, 11.8, "Helm writes the steps once, and runs them for you.", "voiceover", "outro"),
    ]
}

/// [`artifact_video`] with a transcript, in the panel: the lines under the player, the one on
/// screen (0:04.00) highlighted and pressed (its Comment and Edit showing).
pub fn artifact_video_transcript(s: &mut App) {
    artifact_video(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.composer = None;
    let lines = artifact_video_transcript_lines();
    if let Some(info) = p.got.as_mut().and_then(|g| g.version.video.as_mut()) {
        info.transcript = lines.clone();
    }
    let v = p.video.as_mut().unwrap();
    v.transcript = crate::video::transcript::Transcript::of(lines);
    v.transcript.picked = Some(2);
}

/// [`artifact_video_transcript`] expanded: the transcript beside the video (wide) or under it.
pub fn artifact_video_transcript_full(s: &mut App) {
    artifact_video_transcript(s);
    s.artifacts.full.on = true;
}

/// [`artifact_video_transcript_full`] on its Comments tab, with the composer pinned under the list.
pub fn artifact_video_transcript_comments(s: &mut App) {
    artifact_video_transcript_full(s);
    s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap().transcript.tab = crate::video::transcript::Tab::Comments;
}

/// The transcript's comment composer, open under a line on the words selected in it.
pub fn artifact_video_transcript_comment(s: &mut App) {
    artifact_video_transcript_full(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    let v = p.video.as_mut().unwrap();
    let m = v.transcript_mark(3, 3, "onboarding new hires".into(), None).unwrap();
    v.transcript.picked = Some(3);
    let mut field = rune::TextEdit::new("Say \"a new engineer\": it is one person in the demo.");
    field.focused = true;
    p.notes.composer = Some(crate::annotate::Composer {
        version: 2,
        field,
        video: Some(m),
        snapshot: crate::annotate::Snapshot::Ready(std::sync::Arc::from(vec![0u8])),
        ..Default::default()
    });
}

/// A transcript edit queued (struck old words, new ones under them) and another line being
/// edited.
pub fn artifact_video_transcript_edit(s: &mut App) {
    artifact_video_transcript_full(s);
    queue_transcript_edit(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    let v = p.video.as_mut().unwrap();
    let mut field = rune::TextEdit::new("Turn this into a workflow I can run every Monday at nine.");
    field.focused = true;
    v.transcript.edit = Some(crate::video::transcript::LineEdit { segment: 4, field, draft: None });
    v.transcript.picked = Some(4);
}

/// The comments side: the queued edit shown as old and new words, beside a transcript comment.
pub fn artifact_video_transcript_drafts(s: &mut App) {
    artifact_video_transcript_full(s);
    queue_transcript_edit(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    let v = p.video.as_mut().unwrap();
    let m = v.transcript_mark(2, 2, "the same way every time".into(), None).unwrap();
    v.transcript.tab = crate::video::transcript::Tab::Comments;
    p.notes.comments.push(crate::protocol::ArtifactComment {
        id: "t2".into(),
        version: 2,
        text: "Slow this line down a little; it is the point of the video.".into(),
        created_at: "2026-11-24T17:52:00Z".into(),
        updated_at: "2026-11-24T17:52:00Z".into(),
        video: Some(m),
        ..Default::default()
    });
}

/// A queued edit of line 4 ("onboarding new hires" to "a new engineer").
fn queue_transcript_edit(s: &mut App) {
    let p = s.artifacts.panel.as_mut().unwrap();
    let v = p.video.as_ref().unwrap();
    let m = v
        .transcript_mark(3, 3, "Say we're onboarding new hires. We ask:".into(), Some("Say we're onboarding a new engineer. We ask:".into()))
        .unwrap();
    p.notes.comments.push(crate::protocol::ArtifactComment {
        id: "t1".into(),
        version: 2,
        text: String::new(),
        created_at: "2026-11-24T17:51:00Z".into(),
        updated_at: "2026-11-24T17:51:00Z".into(),
        video: Some(m),
        ..Default::default()
    });
}

/// [`artifact_comments`] in a wide panel: the comments sit in a margin beside the document,
/// each level with its passage, the composer's card level with the selected one.
pub fn artifact_margin(s: &mut App) {
    artifact_comments(s);
    s.inspector.set_width(720.0);
}

/// The expanded document with the "Comment on document" popover open under its button.
pub fn artifact_doc_comment(s: &mut App) {
    artifact_full(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    let mut field = rune::TextEdit::new("The intro should say who this is for.");
    field.focused = true;
    p.notes.composer = Some(crate::annotate::Composer { version: p.notes.comments.first().map_or(1, |c| c.version), field, ..Default::default() });
}

/// A draft being edited in the margin: its card holds the composer, prefilled, with Save.
pub fn artifact_edit(s: &mut App) {
    artifact_margin(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    let c = p.notes.comments.iter().find(|c| c.id == "c2").cloned().unwrap();
    let mut field = rune::TextEdit::new(c.text.clone());
    field.focused = true;
    p.notes.composer = Some(crate::annotate::Composer {
        editing: Some(c.id.clone()),
        version: c.version,
        anchor: c.anchor.clone(),
        field,
        ask: None,
        ..Default::default()
    });
}

/// A plan with live decisions: a `choose` block answered (a draft, with a note, against the
/// recommendation), a `multi` block still open, a `text` block the author settled; a comment on
/// the text between them. Wide, so the comment sits in the margin.
pub fn artifact_decisions(s: &mut App) {
    artifact(s);
    let doc = DECISIONS_DOC;
    let p = s.artifacts.panel.as_mut().unwrap();
    let g = p.got.as_mut().unwrap();
    let span = |id: &str| {
        let start = doc.find(&format!("::decision{{#{id}}}")).unwrap();
        let end = start + doc[start..].find("\n::\n").unwrap() + 4;
        (start, end)
    };
    let opt = |key: &str, label: &str, why: &str, recommended: bool| crate::protocol::DecisionOption {
        key: key.into(),
        label: label.into(),
        why: (!why.is_empty()).then(|| why.into()),
        recommended,
    };
    let block = |id: &str, question: &str, kind: &str, options: Vec<crate::protocol::DecisionOption>| {
        let (start, end) = span(id);
        crate::protocol::DecisionBlock { id: id.into(), question: question.into(), kind: kind.into(), options, start, end, ..Default::default() }
    };
    g.version.title = "Guest booking plan".into();
    g.version.decisions = vec![
        block(
            "booking-link",
            "Which **booking link** model for v1?",
            "choose",
            vec![
                opt("a", "One reusable link per show", "What was asked for, and what Calendly does.", true),
                opt("b", "One link per invited guest", "Tracks who booked; one more step for the host.", false),
            ],
        ),
        block(
            "notify",
            "Who gets an email when a guest books?",
            "multi",
            vec![
                opt("host", "The host", "", true),
                opt("guest", "The guest", "A confirmation with the call link.", true),
                opt("team", "The whole team", "", false),
            ],
        ),
        crate::protocol::DecisionBlock {
            settled: vec!["90 days".into()],
            ..block("retention", "How long do we keep guest data?", "text", Vec::new())
        },
    ];
    p.text = Some(doc.into());
    g.text = Some(doc.into());
    p.decisions = crate::decide::Decisions {
        answers: vec![crate::protocol::DecisionAnswer {
            block_id: "booking-link".into(),
            version: 3,
            picks: vec!["b".into()],
            text: Some("Guests need their own slots; we can add reusable links later.".into()),
            state: "draft".into(),
            answered_at: "2026-11-24T17:50:00Z".into(),
            ..Default::default()
        }],
        open: vec!["booking-link".into(), "notify".into()],
        total: 3,
        loaded: true,
        ..Default::default()
    };
    let q = "the host shares one link";
    let start = doc.find(q).unwrap();
    p.notes.loaded = true;
    p.notes.comments = vec![crate::protocol::ArtifactComment {
        id: "c1".into(),
        version: 3,
        anchor: Some(crate::annotate::anchor_at(doc, start..start + q.len(), q)),
        text: "Mention the calendar invite too.".into(),
        created_at: "2026-11-24T17:50:00Z".into(),
        updated_at: "2026-11-24T17:50:00Z".into(),
        ..Default::default()
    }];
    s.inspector.set_width(720.0);
}

/// `artifact_decisions` with a question asked on the open decision and answered in its card, and
/// "Ask" open on the first (its draft pick and note as they were).
pub fn artifact_decision_ask(s: &mut App) {
    artifact_decisions(s);
    s.decision_ask_start("notify");
    let p = s.artifacts.panel.as_mut().unwrap();
    let anchor = p.notes.composer.take().and_then(|c| c.anchor);
    p.notes.comments.push(crate::protocol::ArtifactComment {
        id: "q1".into(),
        version: 3,
        anchor,
        decision: Some("notify".into()),
        text: "Does the guest's email count toward the one per person?".into(),
        created_at: "2026-11-24T18:10:00Z".into(),
        updated_at: "2026-11-24T18:14:00Z".into(),
        sent_at: Some("2026-11-24T18:10:00Z".into()),
        sent_to: Some(crate::protocol::ArtifactCommentTarget { thread_id: "board-3".into(), agent_id: "board".into(), fallback_from: None }),
        kind: Some("question".into()),
        replies: vec![crate::protocol::ArtifactCommentReply {
            id: "r1".into(),
            author: "board-3".into(),
            text: "Yes. The confirmation is that **one email**; a reschedule updates the calendar event instead.".into(),
            at: "2026-11-24T18:14:00Z".into(),
            ..Default::default()
        }],
        ..Default::default()
    });
    s.decision_ask_start("booking-link");
    if let Some(c) = s.artifacts.panel.as_mut().and_then(|p| p.notes.composer.as_mut()) {
        c.field = rune::TextEdit::new("Can a guest move their slot with a shared link?");
    }
}

/// The same in a panel too narrow for the margin.
pub fn artifact_decision_ask_narrow(s: &mut App) {
    artifact_decision_ask(s);
    s.artifacts.panel.as_mut().unwrap().notes.comments.retain(|c| c.id != "c1");
    s.inspector.set_width(420.0);
}

/// An agent's long answer: prose, a three-column table and a command.
pub const LONG_ANSWER: &str = "**Partly.** The plan uses the booking domain for the parts where a rule must hold, and plain rows for the rest. Nothing outside the host's calendar needs it for v1.\n\n| Part | Use Domain? | Why |\n|---|---|---|\n| Slot picker | Yes | Two guests can press the same slot in the same second, so the hold has to be a rule of the model and not a check in the page. |\n| Confirmation email | No | It is sent once from the stored booking and has no state of its own; a row with `sent_at` is enough. |\n| Guest details | No | Name, email and note are only shown to the host. They expire after 90 days with the booking. |\n| Rescheduling | Later | v1 cancels and books again. Once a booking moves, the old hold and the new one must change together. |\n\nTo see which modules import it today:\n\n```sh\nrg --files-with-matches 'from \"@board/booking-domain\"' apps/web/src apps/server/src packages --glob '!**/*.test.ts'\n```\n\nIf you want one model everywhere, the emails are the cheapest part to move later: they read the booking and write nothing back.";

/// The booking plan expanded, with two questions answered at length: one on the whole document (with
/// a table, `q1`) and one on a passage (`q2`), beside a short draft on a passage (`c1`).
pub fn artifact_answer_full(s: &mut App) {
    artifact_answer(s);
    s.artifacts.full.on = true;
}

/// [`artifact_answer_full`] in the side panel.
pub fn artifact_answer(s: &mut App) {
    artifact_decisions(s);
    let doc = DECISIONS_DOC;
    let q = "the host shares one link";
    let start = doc.find(q).unwrap();
    let anchor = crate::annotate::anchor_at(doc, start..start + q.len(), q);
    let ask = |id: &str, anchor: Option<crate::protocol::ArtifactCommentAnchor>, text: &str, answer: &str| crate::protocol::ArtifactComment {
        id: id.into(),
        version: 3,
        anchor,
        text: text.into(),
        kind: Some("question".into()),
        created_at: "2026-11-24T17:51:00Z".into(),
        updated_at: "2026-11-24T17:51:00Z".into(),
        sent_at: Some("2026-11-24T17:51:00Z".into()),
        sent_to: Some(crate::protocol::ArtifactCommentTarget { thread_id: "board-3".into(), agent_id: "board".into(), fallback_from: None }),
        replies: vec![crate::protocol::ArtifactCommentReply {
            id: format!("{id}-r1"),
            author: "board-3".into(),
            text: answer.into(),
            at: "2026-11-24T17:58:00Z".into(),
            ..Default::default()
        }],
        ..Default::default()
    };
    let comments = &mut s.artifacts.panel.as_mut().unwrap().notes.comments;
    comments.push(ask("q1", None, "Does this plan call for the usage of the booking domain?", LONG_ANSWER));
    comments.push(ask(
        "q2",
        Some(anchor),
        "Can a host have more than one link?",
        "Not in v1. A link belongs to a show, and a host has one show. The table already has a `show_id`, so a second link is a second row and not a new model; only the settings page assumes there is one. If hosts ask for it, that page is about a day of work and nothing a guest sees changes.",
    ));
}

/// [`artifact_answer_full`] with the whole document's answer open in it.
pub fn artifact_answer_open_full(s: &mut App) {
    artifact_answer_full(s);
    s.artifacts.panel.as_mut().unwrap().notes.open.push("q1".into());
}

/// [`artifact_answer_full`] with both questions asked on version 2: their cards wait under "Earlier".
pub fn artifact_answer_earlier_full(s: &mut App) {
    artifact_answer_full(s);
    asked_on_v2(s);
}

/// [`artifact_answer_open_full`] after a new version arrived: the answer asked on version 2 is still open.
pub fn artifact_answer_earlier_open_full(s: &mut App) {
    artifact_answer_open_full(s);
    asked_on_v2(s);
    s.artifacts.panel.as_mut().unwrap().notes.show_earlier = false;
}

/// [`artifact_answer_earlier_full`] in the side panel.
pub fn artifact_answer_earlier(s: &mut App) {
    artifact_answer(s);
    asked_on_v2(s);
}

fn asked_on_v2(s: &mut App) {
    let n = &mut s.artifacts.panel.as_mut().unwrap().notes;
    n.show_earlier = true;
    n.comments.iter_mut().filter(|c| c.sent_at.is_some() && c.is_question()).for_each(|c| c.version = 2);
}

/// [`artifact_answer`] with the whole document's answer open in it.
pub fn artifact_answer_open(s: &mut App) {
    artifact_answer(s);
    s.artifacts.panel.as_mut().unwrap().notes.open.push("q1".into());
}

/// `artifact_decisions` with a long recommended option label (and a long description): both
/// wrap inside the card and the "Recommended" badge sits under the label.
pub fn artifact_decision_long_option(s: &mut App) {
    artifact_decisions(s);
    let Some(g) = s.artifacts.panel.as_mut().and_then(|p| p.got.as_mut()) else { return };
    let o = &mut g.version.decisions[0].options[0];
    o.label = "No: flags for server-evaluated state live in `apps/server` or a workspace package the server depends on (my recommendation)".into();
    o.why =
        Some("Keeps the flag next to the code that reads it, so a change to the flag and to its reader ship in one commit and one review.".into());
    g.version.decisions[0].options[1].why =
        Some("Tracks who booked; one more step for the host, and every invite needs its own link to be sent and tracked.".into());
}

/// `artifact_decisions` with the decision list open under "N of M decisions open".
pub fn artifact_decision_list(s: &mut App) {
    artifact_decisions(s);
    if let Some(p) = s.artifacts.panel.as_mut() {
        p.decisions.list_open = true;
    }
}

/// "Cancel plan" pressed in the panel's bar: the confirmation with a reason typed.
pub fn artifact_plan_cancel(s: &mut App) {
    artifact_decisions(s);
    s.cancel_plan_from_panel();
    if let Some(c) = s.cancel_plan.as_mut() {
        c.reason = rune::TextEdit::new("We went with the agency's booking tool instead.");
    }
}

/// The plan cancelled: open cards read "Plan cancelled", the bar offers "Reopen plan".
pub fn artifact_plan_cancelled(s: &mut App) {
    artifact_decisions(s);
    let Some(p) = s.artifacts.panel.as_mut() else { return };
    let d = &mut p.decisions;
    d.answers.clear();
    d.open.clear();
    d.cancelled = Some(crate::protocol::DecisionsCancelled {
        version: 3,
        at: "2026-11-24T17:55:00Z".into(),
        reason: Some("We went with the agency's booking tool instead.".into()),
        block_ids: vec!["booking-link".into(), "notify".into()],
    });
}

/// A design doc's open decisions in Orchestrator's needs-you list, with "Cancel plan".
pub fn needs_plan(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    dispatch(s);
    let asked = format_iso_ms(now_ms() - 900 * 1000);
    let status = s.status.as_mut().expect("dispatch() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(json!([
        { "id": "artifact:guest-booking", "text": "Guest booking plan: 2 of 3 decisions open", "threadId": "board-3", "askedAt": asked,
          "link": "helm://artifact/board/guest-booking" }
    ]))
    .unwrap();
}

/// The decisions plan with `filler` bytes of prose before its `## Emails` section, so the
/// `notify` and `retention` blocks sit past the 40k characters the panel used to show.
pub fn long_decisions_doc(filler: usize) -> String {
    let para = "The booking flow keeps every guest's slot, time zone and call link in one record; the host sees them in the show's calendar and can move or cancel a slot until the day before.\n\n";
    let mut body = String::new();
    let mut n = 0;
    while body.len() < filler {
        n += 1;
        body.push_str(&format!("### Detail {n}\n\n{para}"));
    }
    let at = DECISIONS_DOC.find("## Emails").unwrap();
    format!("{}{body}{}", &DECISIONS_DOC[..at], &DECISIONS_DOC[at..])
}

/// `artifact_decisions` with a document longer than 40k characters: every decision still draws.
pub fn artifact_long_decisions(s: &mut App) {
    artifact_long_decisions_sized(s, 45_000);
}

pub fn artifact_long_decisions_sized(s: &mut App, filler: usize) {
    artifact_decisions(s);
    let doc = long_decisions_doc(filler);
    let p = s.artifacts.panel.as_mut().unwrap();
    let g = p.got.as_mut().unwrap();
    for b in &mut g.version.decisions {
        let start = doc.find(&format!("::decision{{#{}}}", b.id)).unwrap();
        b.end = start + (b.end - b.start);
        b.start = start;
    }
    p.notes.comments.clear();
    p.text = Some(doc.clone());
    g.text = Some(doc);
}

pub const DECISIONS_DOC: &str = "# Guest booking\n\nGuests book a slot on a show; today the host shares one link by hand.\n\n## Links\n\n\
::decision{#booking-link}\nWhich **booking link** model for v1?\n\n```yaml [props]\ntype: choose\noptions:\n  - key: a\n    label: One reusable link per show\n    recommended: true\n  - key: b\n    label: One link per invited guest\n```\n::\n\n\
## Emails\n\nEvery booking sends at most one email per person.\n\n\
::decision{#notify}\nWho gets an email when a guest books?\n\n```yaml [props]\ntype: multi\noptions:\n  - key: host\n    label: The host\n  - key: guest\n    label: The guest\n  - key: team\n    label: The whole team\n```\n::\n\n\
## Retention\n\n::decision{#retention}\nHow long do we keep guest data?\n\n```yaml [props]\ntype: text\nsettled: 90 days\n```\n::\n\nThe end.\n";

/// Questions in the margin: one answered (markdown), followed up and answered again, its new
/// answer not yet looked at; another still waiting for its answer.
pub fn artifact_question(s: &mut App) {
    artifact_margin(s);
    let doc = SAMPLE_DOC;
    let at = |q: &str| {
        let start = doc.find(q).unwrap();
        crate::annotate::anchor_at(doc, start..start + q.len(), &q.replace('`', ""))
    };
    let reply = |id: &str, author: &str, text: &str, at: &str| crate::protocol::ArtifactCommentReply {
        id: id.into(),
        author: author.into(),
        text: text.into(),
        at: at.into(),
        proposal: None,
        ..Default::default()
    };
    let to = Some(crate::protocol::ArtifactCommentTarget { thread_id: "board-3".into(), agent_id: "board".into(), fallback_from: None });
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.composer = None;
    p.notes.comments.retain(|c| c.id != "c2");
    p.notes.comments.push(crate::protocol::ArtifactComment {
        id: "q1".into(),
        version: 3,
        anchor: Some(at("before the iframe's `load` event")),
        text: "Why the load event and not a token check?".into(),
        created_at: "2026-11-24T18:10:00Z".into(),
        updated_at: "2026-11-24T18:31:00Z".into(),
        sent_at: Some("2026-11-24T18:10:00Z".into()),
        sent_to: to.clone(),
        kind: Some("question".into()),
        replies: vec![
            reply(
                "r1",
                "board-3",
                "The token arrives by `postMessage` **after** `load`; polling for it adds a second timer to the test.",
                "2026-11-24T18:14:00Z",
            ),
            reply("r2", "user", "Could the page expose a ready flag instead?", "2026-11-24T18:25:00Z"),
            crate::protocol::ArtifactCommentReply {
                proposal: Some(crate::protocol::ArtifactReplyProposal {
                    text: "- Set `data-ready` on the form once the token is in\n- Wait for `[data-ready]` instead of the iframe's `load` event"
                        .into(),
                    ..Default::default()
                }),
                ..reply("r3", "board-3", "Yes: `data-ready` on the form. That is a change to the page; I put it below.", "2026-11-24T18:31:00Z")
            },
        ],
        ..Default::default()
    });
    p.notes.comments.push(crate::protocol::ArtifactComment {
        id: "q2".into(),
        version: 3,
        anchor: Some(at("CI: 20 of 20 runs pass.")),
        text: "On which runner size?".into(),
        created_at: "2026-11-24T18:33:00Z".into(),
        updated_at: "2026-11-24T18:33:00Z".into(),
        sent_at: Some("2026-11-24T18:33:00Z".into()),
        sent_to: to,
        kind: Some("question".into()),
        replies: Vec::new(),
        ..Default::default()
    });
    p.notes.unread = vec!["q1".into()];
}

/// The question's proposal accepted into the drafts: the state under "Proposed change".
pub fn artifact_accepted(s: &mut App) {
    artifact_question(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    let q = p.notes.comments.iter_mut().find(|c| c.id == "q1").unwrap();
    q.replies[2].proposal.as_mut().unwrap().state = Some("accepted".into());
}

/// Expanded with the accepted proposal: in a wide window the margin grows toward the edge.
pub fn artifact_full_accepted(s: &mut App) {
    artifact_accepted(s);
    s.artifacts.full.on = true;
}

/// "Comment on document" after scrolling well down (`scripts/note-scrolled.json` scrolls and
/// presses it): the composer opens beside the visible part of the document, not at its top.
pub fn artifact_note_scrolled(s: &mut App) {
    artifact_full_accepted(s);
    s.artifacts.panel.as_mut().unwrap().notes.composer = None;
}

/// Find in the document (⌘F): "the submit" matches across inline formatting and a comment's
/// passage, the second match current (blue, ringed) over the comment's yellow.
pub fn artifact_find(s: &mut App) {
    artifact(s);
    let doc = SAMPLE_DOC;
    let q = "Retry the submit once";
    let start = doc.find(q).unwrap();
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.loaded = true;
    p.notes.comments = vec![crate::protocol::ArtifactComment {
        id: "c2".into(),
        version: 3,
        anchor: Some(crate::annotate::anchor_at(doc, start..start + q.len(), q)),
        text: "Is a retry safe here?".into(),
        created_at: "2026-11-24T17:50:00Z".into(),
        updated_at: "2026-11-24T17:50:00Z".into(),
        ..Default::default()
    }];
    s.find.open = true;
    s.find.field = rune::TextEdit::new("the submit");
    s.find.field.focused = true;
    s.find.current = 1;
}

/// Find and margin comments together: the find bar over the panel, matches drawn over the
/// comments' highlights, the cards in the margin.
pub fn artifact_find_margin(s: &mut App) {
    artifact_margin(s);
    s.artifacts.panel.as_mut().unwrap().notes.composer = None;
    s.find.open = true;
    s.find.field = rune::TextEdit::new("the");
    s.find.field.focused = true;
    s.find.current = 1;
}

/// The panel's document expanded to the whole window (⇧⌘F): the reading column, its comments
/// in the margin beside their passages, the title bar with the version and Source toggle.
pub fn artifact_full(s: &mut App) {
    artifact_comments(s);
    s.artifacts.full.on = true;
}

/// A document with a wide table (six columns, long cells) and a narrow one, with a comment on a
/// cell of the wide one and on the paragraph after it: tables break out of the text column.
pub const TABLE_DOC: &str = "# Document processing options\n\nWe compared six ways to process sensitive documents in-house, against what each costs to run and what it leaves out.\n\n| Option | Where it runs | Accuracy on scans | Handles tables | Operating cost | Main risk |\n| --- | --- | --- | --- | --- | --- |\n| Open-source OCR with a layout model | Our own GPU hosts in the secure enclave | Good on clean prints, weaker on faded or skewed pages | Yes, with a separate table-structure model | One GPU host plus an engineer a quarter | Accuracy drift that nobody notices until review |\n| Vision-language model on-premises | Rented dedicated hardware in our region | Best of the six on mixed layouts and handwriting | Yes, returns structured cells directly | Highest: dedicated accelerators, always on | Hardware lead time and model upgrades |\n| Commercial SDK under licence | Inside our own VPC | Very good on forms, fixed templates | Yes, with templates per document family | Per-page licence plus support contract | Vendor lock-in and licence audits |\n\nAfter the comparison, the cost column decides most of it.\n\n| Option | Cost |\n| --- | --- |\n| OCR | Low |\n| VLM | High |\n\nThat is the short version.\n";

/// [`TABLE_DOC`] open in the panel, with the comments in the margin.
pub fn artifact_tables(s: &mut App) {
    artifact(s);
    let doc = TABLE_DOC;
    let at = |q: &str| {
        let start = doc.find(q).unwrap();
        crate::annotate::anchor_at(doc, start..start + q.len(), q)
    };
    let p = s.artifacts.panel.as_mut().unwrap();
    p.text = Some(doc.into());
    if let Some(g) = p.got.as_mut() {
        g.text = Some(doc.into());
    }
    p.notes.loaded = true;
    let comment = |id: &str, anchor, text: &str| crate::protocol::ArtifactComment {
        id: id.into(),
        version: 3,
        anchor: Some(anchor),
        text: text.into(),
        created_at: "2026-11-24T17:50:00Z".into(),
        updated_at: "2026-11-24T17:50:00Z".into(),
        ..Default::default()
    };
    p.notes.comments = vec![
        comment("c1", at("Hardware lead time and model upgrades"), "How long is the lead time, really?"),
        comment("c2", at("the cost column decides most of it"), "Add the numbers."),
    ];
}

/// [`artifact_tables`] expanded.
pub fn artifact_tables_full(s: &mut App) {
    artifact_tables(s);
    s.artifacts.full.on = true;
}

/// A document with a ` ```mermaid diff ` block: a session cache replaced by a store.
pub const DIFF_DOC: &str = "# Sessions move to Postgres\n\nThe in-memory cache goes; sessions are read and written through one store.\n\n```mermaid diff\n flowchart TD\n   App[Web app] --> Auth[Auth middleware]\n-  Auth --> Cache[(Session cache)]\n-  Cache -.->|miss| DB[(Postgres)]\n+  Auth --> Store[Session store]\n+  Store --> DB[(Postgres)]\n   Auth --> API[API handlers]\n```\n\nThe store keeps a session for 30 days.\n";

/// [`DIFF_DOC`] in the panel: the new store green, the cache red with dotted edges.
pub fn artifact_mermaid_diff(s: &mut App) {
    artifact_doc(s, DIFF_DOC);
}

/// A document with a ` ```services ` block: the steps of a thread's creation across processes.
pub const SERVICES_DOC: &str = "# Threads get a worktree

Creating a thread now makes its worktree before Pi starts.

```services [Create a thread from the app]
participant app \"Helm app\"
participant helmd
participant pi \"pi child\"
participant store
app -> helmd: thread.create(task)
  store.tasks: +helm-12
helmd -> helmd: ensureWorktree(helm-12)
  helmd.worktrees: +helm-12
helmd -> pi: spawn(task, worktree)
pi --> helmd: ready
  store.threads: helm-12 running
helmd --> app: event thread.changed
```

A worktree that fails to build stops the thread before Pi starts.\n";

/// [`SERVICES_DOC`] in the panel: the sequence diagram, numbered, and the table of state changes.
pub fn artifact_services(s: &mut App) {
    artifact_doc(s, SERVICES_DOC);
}

/// A design doc with a PROPOSED ` ```callstack diff ` block.
pub const CALLSTACK_DOC: &str = "# Threads get a worktree (proposed)\n\nCreating a thread would make its worktree before Pi starts.\n\n```callstack diff [Create a thread from the app (proposed)]\n thread = createThread(task) [[src/daemon/threads.ts#createThread]]\n-└── return spawnPi(task)\n+├── worktree = ensureWorktree(task) # new: one per thread\n+└── return spawnPi(task, worktree) [[src/pi-child/spawn.ts#spawnPi]]\n```\n\nA worktree that fails to build stops the thread before Pi starts.\n";

/// [`CALLSTACK_DOC`] in the panel: the added rows green, the removed row red.
pub fn artifact_callstack(s: &mut App) {
    artifact_doc(s, CALLSTACK_DOC);
}

/// `doc` as the open artifact's markdown, expanded as the panel draws it.
fn artifact_doc(s: &mut App, doc: &str) {
    artifact(s);
    let a = s.artifacts.known.get(&("board".into(), "checkout-sequence".into())).cloned().unwrap();
    let version = a.versions.last().cloned().unwrap();
    let mut p = crate::artifacts::Panel {
        target: Some(crate::artifacts::Target { agent_id: "board".into(), id: a.id.clone(), version: None }),
        kind: "markdown".into(),
        text: Some(doc.into()),
        got: Some(crate::protocol::ArtifactGetResult {
            artifact: a,
            version,
            path: "~/.helm/agents/board/drive/artifacts/sessions/v1.md".into(),
            text: Some(doc.into()),
        }),
        ..Default::default()
    };
    p.drawn();
    s.artifacts.panel = Some(p);
}

/// A plan with a flowchart, for comments on its nodes.
pub const NODE_DOC: &str = "# Flag rollout plan\n\nThe flags live in one package; each flag is declared once and read through the client.\n\n## Layout\n\n```mermaid\nflowchart TD\n  A[Product code] --> B{Flag declared?}\n  B -- yes --> C[client.isOn]\n  B -- no --> D[\"packages/flags/feature-flags/key.ts defineFlag: key, owner, default\"]\n  D --> C\n```\n\nOwners review each flag before it ships.\n";

/// The expanded plan with one draft saved on a node and the composer open on another, as the
/// click on the node leaves it (the popover under the node, the saved node lit).
pub fn artifact_node_comment(s: &mut App) {
    artifact_full(s);
    let (agent, id) = ("board".to_string(), "checkout-flake".to_string());
    let a = s.artifacts.known.get(&(agent.clone(), id.clone())).cloned().unwrap();
    let version = a.versions.last().cloned().unwrap();
    let v = version.version;
    let code = NODE_DOC.split("```mermaid\n").nth(1).and_then(|r| r.split("```").next()).unwrap_or_default();
    let p = s.artifacts.panel.as_mut().unwrap();
    p.text = Some(NODE_DOC.into());
    p.got = Some(crate::protocol::ArtifactGetResult {
        artifact: a,
        version,
        path: "~/.helm/agents/board/drive/artifacts/flags/v3.md".into(),
        text: Some(NODE_DOC.into()),
    });
    p.notes.loaded = true;
    let saved = crate::annotate::node::node_anchor(NODE_DOC, code, "B", "Flag declared?");
    p.notes.comments = vec![crate::protocol::ArtifactComment {
        id: "n1".into(),
        version: v,
        anchor: saved,
        text: "Who decides what counts as declared? Say it in the plan.".into(),
        created_at: "2026-11-24T17:50:00Z".into(),
        updated_at: "2026-11-24T17:50:00Z".into(),
        ..Default::default()
    }];
    let label = "packages/flags/feature-flags/key.ts defineFlag: key, owner, default";
    let mut field = rune::TextEdit::new("Say where the owner list comes from.");
    field.focused = true;
    p.notes.composer = Some(crate::annotate::Composer {
        version: v,
        anchor: crate::annotate::node::node_anchor(NODE_DOC, code, "D", label),
        field,
        pin: Some(crate::diagram_zoom::node_path(&crate::diagram_zoom::key_in("", 0), "hover:n:D")),
        ..Default::default()
    });
}

/// Expanded, with the find bar open over the reading column.
pub fn artifact_full_find(s: &mut App) {
    artifact_full(s);
    s.find.open = true;
    s.find.field = rune::TextEdit::new("the");
    s.find.field.focused = true;
    s.find.current = 1;
}

const SAMPLE_FLOW: &str = "flowchart TD\n  cart[Cart] --> pay{Payment iframe ready?}\n  pay -- yes --> submit[Submit order]\n  pay -- no --> wait[Wait for iframe load event]\n  wait --> pay\n  submit --> done[Order confirmed]\n";

/// A mermaid artifact in the panel, zoomed in place to 300% with the bar over its corner.
pub fn artifact_diagram_zoom(s: &mut App) {
    artifact(s);
    let a = s.artifacts.known.get(&("board".into(), "checkout-sequence".into())).cloned().unwrap();
    let version = a.versions.last().cloned().unwrap();
    s.artifacts.panel = Some(crate::artifacts::Panel {
        target: Some(crate::artifacts::Target { agent_id: "board".into(), id: a.id.clone(), version: None }),
        kind: "mermaid".into(),
        text: Some(SAMPLE_FLOW.into()),
        got: Some(crate::protocol::ArtifactGetResult {
            artifact: a,
            version,
            path: "~/.helm/agents/board/drive/artifacts/checkout-sequence/v1.mmd".into(),
            text: Some(SAMPLE_FLOW.into()),
        }),
        ..Default::default()
    });
    s.diagram_zoom.preset(&crate::diagram_zoom::key_in("", 0), 3.0);
}

/// The same diagram expanded to the window (⇧⌘F), zoomed to 300%.
pub fn artifact_diagram_zoom_full(s: &mut App) {
    artifact_diagram_zoom(s);
    s.artifacts.full.on = true;
}

/// A flowchart far wider than the panel's column, in a document: fitted whole at fit.
const WIDE_FLOW: &str = "# Layers\n\n```mermaid\nflowchart TD\n  Harness[Agent harness] --> Evals[Evals] & Planner[Planner] & Tools[Tool router] & Sandbox[Sandbox] & Store[State store] & Review[Review queue] & Deploy[Deploy gate] & Metrics[Metrics] & Report[Weekly report] & Logs[Trace logs]\n```\n";

/// A document with a wide flowchart in the panel, the pointer on it (its bar and expand button).
pub fn artifact_diagram_wide(s: &mut App) {
    artifact(s);
    let a = s.artifacts.known.get(&("board".into(), "checkout-sequence".into())).cloned().unwrap();
    let version = a.versions.last().cloned().unwrap();
    s.artifacts.panel = Some(crate::artifacts::Panel {
        target: Some(crate::artifacts::Target { agent_id: "board".into(), id: a.id.clone(), version: None }),
        kind: "markdown".into(),
        text: Some(WIDE_FLOW.into()),
        got: Some(crate::protocol::ArtifactGetResult {
            artifact: a,
            version,
            path: "~/.helm/agents/board/drive/artifacts/layers/v1.md".into(),
            text: Some(WIDE_FLOW.into()),
        }),
        ..Default::default()
    });
    s.diagram_zoom.hovered = Some(crate::diagram_zoom::key_in("", 0));
}

/// The same document expanded (⇧⌘F): the flowchart, wider than the column, fitted whole.
pub fn artifact_diagram_wide_full(s: &mut App) {
    artifact_diagram_wide(s);
    s.artifacts.full.on = true;
}

/// The same document expanded (⇧⌘F), its diagram opened on its own over it.
pub fn artifact_diagram_alone(s: &mut App) {
    artifact_diagram_wide(s);
    s.artifacts.full.on = true;
    let src = WIDE_FLOW.split("```mermaid\n").nth(1).and_then(|r| r.split("```").next()).unwrap_or_default();
    s.diagram_zoom.open(crate::diagram_zoom::Alone::Mermaid(src.to_string()));
}

/// Orchestrator with a reply that links three artifacts: a card for each under the reply (the
/// video with its poster and duration).
pub fn artifact_cards(s: &mut App) {
    dispatch(s);
    for a in [
        sample_artifact("checkout-flake", "Why checkout flakes", "markdown", 3, "board-3"),
        sample_artifact("checkout-sequence", "Checkout sequence", "mermaid", 1, "board-3"),
    ] {
        s.artifacts.remember(a);
    }
    sample_video(s);
    let more: Vec<DispatchItem> = serde_json::from_value(json!([
        { "entryId": "a1", "timestamp": "2026-11-24T17:40:00Z", "role": "user", "text": "@b why did checkout flake?" },
        { "entryId": "a2", "timestamp": "2026-11-24T17:41:00Z", "role": "helm", "customType": "helm-reply", "text": "Board: …",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "seq": 96,
                       "text": "The submit click raced the payment iframe. I wrote it up in [Why checkout flakes](helm://artifact/board/checkout-flake?v=2), with the [sequence](helm://artifact/board/checkout-sequence) and a [Launch teaser](helm://artifact/board/launch-teaser) cut." } }
    ]))
    .unwrap();
    s.items.extend(more);
}

/// An image file a thread declared, in the panel; the inspector would list the rest.
pub fn artifact_image(s: &mut App) {
    artifact(s);
    let file = sample_outputs().into_iter().find(|f| f.kind == "file").unwrap();
    s.artifacts.panel = Some(crate::artifacts::Panel {
        kind: "image".into(),
        picture: Some(crate::artifacts::Picture::Sample(crate::attach::sample_pixels(320, 200, [40, 70, 120], [180, 90, 140]), (1280, 800))),
        file: Some(file),
        ..Default::default()
    });
}

/// An image artifact with comments: two pins and a region on v1, one sent on v1, the composer
/// open on a new point.
pub fn artifact_image_comments(s: &mut App) {
    use crate::protocol::{ArtifactComment, ArtifactImageMark, ImagePoint, ImageRegion};
    agent(s);
    s.thread = None;
    let mut a = sample_video(s);
    a.kind = "image".into();
    let mut version = a.versions.last().cloned().unwrap();
    version.kind = "image".into();
    version.title = "Checkout retry banner".into();
    let got = crate::protocol::ArtifactGetResult {
        artifact: a.clone(),
        version,
        path: "/Users/sam/.helm/agents/board/drive/artifacts/banner/v2.png".into(),
        text: None,
    };
    let mark = |pt: Option<(f64, f64)>, r: Option<(f64, f64, f64, f64)>| ArtifactImageMark {
        width: 1280,
        height: 800,
        point: pt.map(|(x, y)| ImagePoint { x, y }),
        region: r.map(|(x, y, w, h)| ImageRegion { x, y, w, h }),
        ..Default::default()
    };
    let comment = |id: &str, t: &str, m: ArtifactImageMark, text: &str, sent: bool| ArtifactComment {
        id: id.into(),
        version: 2,
        text: text.into(),
        created_at: format!("2026-11-24T17:5{t}:00Z"),
        updated_at: format!("2026-11-24T17:5{t}:00Z"),
        sent_at: sent.then(|| "2026-11-24T18:02:00Z".into()),
        image: Some(m),
        ..Default::default()
    };
    let mut notes = crate::annotate::Notes { loaded: true, current: Some("i2".into()), ..Default::default() };
    notes.comments = vec![
        comment("i1", "0", mark(Some((320.0, 240.0)), None), "This corner looks clipped.", false),
        comment("i2", "1", mark(None, Some((640.0, 400.0, 384.0, 240.0))), "The two buttons are too close together.", false),
        comment("i3", "2", mark(Some((1000.0, 120.0)), None), "Is this the right shade of blue?", true),
    ];
    let mut field = rune::TextEdit::new("Can this be a little bigger?");
    field.focused = true;
    notes.composer =
        Some(crate::annotate::Composer { version: 2, field, image: Some(mark(Some((480.0, 640.0)), None)), number: 4, ..Default::default() });
    s.artifacts.panel = Some(crate::artifacts::Panel {
        target: Some(crate::artifacts::Target { agent_id: "board".into(), id: a.id.clone(), version: None }),
        kind: "image".into(),
        got: Some(got),
        picture: Some(crate::artifacts::Picture::Sample(crate::attach::sample_pixels(320, 200, [40, 70, 120], [180, 90, 140]), (1280, 800))),
        notes,
        ..Default::default()
    });
    s.inspector.set_open(true);
}

/// A general comment draft on the image, pinned to nothing ("General", no number), beside
/// the pinned ones; nothing being written. Expanded, so the cards sit beside the image.
pub fn artifact_image_general(s: &mut App) {
    artifact_image_comments_full(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.composer = None;
    p.notes.current = None;
    p.notes.comments.push(crate::protocol::ArtifactComment {
        id: "g1".into(),
        version: 2,
        text: "Overall it feels cramped: give the whole banner more room to breathe.".into(),
        created_at: "2026-11-24T17:53:00Z".into(),
        updated_at: "2026-11-24T17:53:00Z".into(),
        ..Default::default()
    });
}

/// A diagram (which takes general comments only) with a general draft above it and "Comment
/// on the whole diagram" open under its button in the comment bar.
pub fn artifact_diagram_general(s: &mut App) {
    artifact_diagram_zoom(s);
    s.diagram_zoom = Default::default();
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.loaded = true;
    p.notes.comments.push(crate::protocol::ArtifactComment {
        id: "g1".into(),
        version: 1,
        text: "Show the retry path too.".into(),
        created_at: "2026-11-24T17:53:00Z".into(),
        updated_at: "2026-11-24T17:53:00Z".into(),
        ..Default::default()
    });
    let mut field = rune::TextEdit::new("Label the arrows with what they carry.");
    field.focused = true;
    p.notes.composer = Some(crate::annotate::Composer { version: 1, field, ..Default::default() });
}

/// [`artifact_image_comments`], expanded.
pub fn artifact_image_comments_full(s: &mut App) {
    artifact_image_comments(s);
    s.artifacts.full.on = true;
}

/// A report file a thread wrote, open in the panel (a markdown file, not an artifact).
pub fn artifact_report_file(s: &mut App) {
    artifact(s);
    let mut file = sample_outputs().into_iter().find(|f| f.kind == "file").unwrap();
    file.path = "/Users/sam/.helm/agents/board/drive/reports/2026-12-08T21-14-checkout-flake.md".into();
    file.title = Some("Checkout flake: root cause".into());
    let body = "# Checkout flake\n\nThe submit click raced the payment iframe.\n".to_string();
    s.artifacts.panel = Some(crate::artifacts::Panel { kind: "markdown".into(), text: Some(body), file: Some(file), ..Default::default() });
}

/// A file in full screen after its path was clicked: it reads "Copied" for a moment.
pub fn artifact_full_path_copied(s: &mut App) {
    artifact_report_file(s);
    s.toggle_expanded();
    s.artifacts.panel.as_mut().unwrap().path_copied = Some(f64::MAX);
}

/// The panel's image clicked: the large view over the window, the picture fitted to it.
pub fn artifact_zoom(s: &mut App) {
    artifact(s);
    let file = sample_outputs().into_iter().find(|f| f.kind == "file").unwrap();
    let pixels = crate::attach::sample_pixels(1600, 1000, [40, 70, 120], [180, 90, 140]);
    s.artifacts.panel = Some(crate::artifacts::Panel {
        kind: "image".into(),
        picture: Some(crate::artifacts::Picture::Sample(pixels.clone(), (1600, 1000))),
        file: Some(file.clone()),
        ..Default::default()
    });
    s.show_image(crate::attach::Viewing {
        title: "checkout-retry.png · 1600×1000".into(), pixels, size: Some((1600, 1000)), path: Some(file.path)
    });
}

/// The large view over a full-window panel: its band clears the traffic lights there too.
pub fn artifact_zoom_full(s: &mut App) {
    artifact_full(s);
    let pixels = crate::attach::sample_pixels(1600, 1000, [40, 70, 120], [180, 90, 140]);
    s.show_image(crate::attach::Viewing { title: "checkout-retry.png · 1600×1000".into(), pixels, size: Some((1600, 1000)), path: None });
}

/// A rendered page for the headless scenes: what Quick Look makes of a pricing-table mock (a
/// header band, a title, three plan cards), 1600×1600 like helmd's previews.
pub fn sample_page_pixels() -> rune::Pixels {
    let (w, h) = (800u32, 800u32);
    let mut data = Vec::with_capacity((w * h * 4) as usize);
    let in_box = |x: u32, y: u32, x0: u32, y0: u32, x1: u32, y1: u32| x >= x0 && x < x1 && y >= y0 && y < y1;
    for y in 0..h {
        for x in 0..w {
            let mut c = [246u8, 244, 239];
            if y < 64 {
                c = [32, 44, 72];
                if in_box(x, y, 40, 26, 160, 38) {
                    c = [236, 238, 244];
                }
            } else if in_box(x, y, 40, 104, 420, 130) {
                c = [40, 40, 48];
            } else if in_box(x, y, 40, 146, 560, 156) || in_box(x, y, 40, 166, 480, 176) {
                c = [150, 150, 158];
            } else {
                for (i, accent) in [[90u8, 120, 220], [220, 120, 70], [70, 160, 120]].iter().enumerate() {
                    let x0 = 40 + i as u32 * 245;
                    if in_box(x, y, x0, 210, x0 + 225, 470) {
                        c = [255, 255, 255];
                        if in_box(x, y, x0, 210, x0 + 225, 216) {
                            c = *accent;
                        } else if in_box(x, y, x0 + 20, 240, x0 + 110, 256) {
                            c = [60, 60, 70];
                        } else if in_box(x, y, x0 + 20, 276, x0 + 140, 306) {
                            c = *accent;
                        } else if (0..4).any(|r| in_box(x, y, x0 + 20, 330 + r * 24, x0 + 190 - r * 18, 338 + r * 24)) {
                            c = [180, 180, 188];
                        } else if in_box(x, y, x0 + 20, 428, x0 + 205, 452) {
                            c = *accent;
                        }
                    }
                }
            }
            data.extend_from_slice(&[c[0], c[1], c[2], 255]);
        }
    }
    let p = rune::Pixels::new();
    p.set(w, h, data);
    p
}

const PAGE_PREVIEW: &str = "~/.helm/agents/board/drive/artifacts/pricing-table/v2.preview.png";

/// The pricing-table page: two versions, the latest with its preview rendered.
fn sample_page(s: &mut App) -> crate::protocol::Artifact {
    let mut a = sample_artifact("pricing-table", "Pricing table mock", "html", 2, "board-4");
    a.versions[1].preview = Some(PAGE_PREVIEW.into());
    a.versions[0].preview_failed = true;
    s.media.samples.insert(PAGE_PREVIEW.into(), sample_page_pixels());
    s.artifacts.remember(a.clone());
    a
}

/// HTML artifact cards under a reply: the page's preview with "Open in browser", one whose
/// preview is still rendering, and one helmd could not render (title and Open in browser only).
pub fn artifact_page_cards(s: &mut App) {
    dispatch(s);
    sample_page(s);
    let mut wip = sample_artifact("onboarding-flow", "Onboarding flow prototype", "html", 1, "board-4");
    wip.versions[0].preview = None;
    s.artifacts.remember(wip);
    let mut none = sample_artifact("launch-checklist", "Launch checklist", "html", 1, "board-4");
    none.versions[0].preview_failed = true;
    s.artifacts.remember(none);
    let more: Vec<DispatchItem> = serde_json::from_value(json!([
        { "entryId": "p1", "timestamp": "2026-11-24T17:40:00Z", "role": "user", "text": "@b show me the pricing page" },
        { "entryId": "p2", "timestamp": "2026-11-24T17:41:00Z", "role": "helm", "customType": "helm-reply", "text": "Board: …",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "seq": 97,
                       "text": "Here is the [pricing page](helm://artifact/board/pricing-table), the [onboarding prototype](helm://artifact/board/onboarding-flow) and the [launch checklist](helm://artifact/board/launch-checklist)." } }
    ]))
    .unwrap();
    s.items.extend(more);
}

/// The panel following an HTML artifact's latest version: the page's preview (a click opens
/// the browser) with "Open in browser"; never its source.
pub fn artifact_html(s: &mut App) {
    artifact(s);
    let a = sample_page(s);
    s.artifacts.panel = Some(crate::artifacts::Panel {
        target: Some(crate::artifacts::Target { agent_id: "board".into(), id: a.id.clone(), version: None }),
        kind: "html".into(),
        got: Some(crate::protocol::ArtifactGetResult {
            version: a.versions[1].clone(),
            path: "~/.helm/agents/board/drive/artifacts/pricing-table/v2.html".into(),
            text: None,
            artifact: a,
        }),
        ..Default::default()
    });
}

/// A thread in the inspector with its output files open.
pub fn thread_files(s: &mut App) {
    agent(s);
    s.artifacts.outputs.insert("board".into(), sample_outputs());
    s.artifacts.files_open.insert("board-3".into());
}

/// Board's tasks (`task.list`): a plan in every phase, two waiting on others, children under a parent.
fn board_tasks() -> Vec<crate::protocol::TaskInfo> {
    let t = |id: &str,
             title: &str,
             status: &str,
             phase: &str,
             kind: &str,
             blocked: &[&str],
             waiting: &[&str],
             deps: &[&str],
             parent: Option<&str>,
             extra: serde_json::Value| {
        let mut task = json!({ "id": id, "agentId": "board", "title": title, "status": status, "kind": kind,
            "brief": format!("{title}.\n\nWork on a branch, keep CI green, and report what changed and how you verified it."),
            "blockedBy": blocked, "parent": parent, "createdBy": "agent", "createdAt": "2026-11-24T15:00:00Z", "updatedAt": "2026-11-24T17:00:00Z" });
        let mut info = json!({ "phase": phase, "waitingOn": waiting, "dependents": deps });
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            if k == "thread" {
                info["thread"] = v;
            } else {
                task[k] = v;
            }
        }
        info["task"] = task;
        serde_json::from_value(info).unwrap()
    };
    vec![
        t(
            "board-3",
            "Fix flaky checkout test",
            "active",
            "reported",
            "coding",
            &[],
            &[],
            &["board-6"],
            None,
            json!({ "startedAt": "2026-11-24T15:10:00Z", "thread": { "state": "idle", "branch": "helm/board-3" } }),
        ),
        t(
            "board-4",
            "Upgrade the date picker",
            "active",
            "running",
            "coding",
            &[],
            &[],
            &["board-7"],
            None,
            json!({ "startedAt": "2026-11-24T16:00:00Z", "thread": { "state": "running", "branch": "helm/board-4" } }),
        ),
        t("board-5", "Checkout redesign", "pending", "ready", "simple", &[], &[], &[], None, json!({})),
        t(
            "board-6",
            "Move the payment step into its own page",
            "pending",
            "blocked",
            "coding",
            &["board-3"],
            &["board-3"],
            &["board-8"],
            Some("board-5"),
            json!({}),
        ),
        t("board-7", "Restyle the delivery-date field", "pending", "blocked", "coding", &["board-4"], &["board-4"], &[], Some("board-5"), json!({})),
        t(
            "board-8",
            "Run the e2e suite against the new checkout",
            "pending",
            "blocked",
            "simple",
            &["board-6", "board-7"],
            &["board-6", "board-7"],
            &[],
            Some("board-5"),
            json!({}),
        ),
        t(
            "board-9",
            "Write the release notes",
            "pending",
            "ready",
            "trivial",
            &[],
            &[],
            &[],
            None,
            json!({ "model": { "provider": "anthropic", "id": "claude-sonnet-5-5" }, "thinking": "low" }),
        ),
        t(
            "board-2",
            "Remove the unused feature flag",
            "done",
            "done",
            "simple",
            &[],
            &[],
            &[],
            None,
            json!({ "startedAt": "2026-11-23T10:00:00Z", "endedAt": "2026-11-23T11:00:00Z", "outcome": "Merged as #412.",
                "run": { "model": { "provider": "anthropic", "id": "claude-haiku-5-5" }, "thinking": "low", "turns": 3, "costUsd": 0.21, "status": "done", "endedAt": "2026-11-23T11:00:00Z" } }),
        ),
        t(
            "board-10",
            "Speed up the product page",
            "done",
            "done",
            "coding",
            &[],
            &[],
            &[],
            None,
            json!({ "startedAt": "2026-11-24T09:00:00Z", "endedAt": "2026-11-24T12:00:00Z",
                "outcome": "LCP down from 3.1s to 1.4s; merged as #418 and deployed." }),
        ),
        t(
            "board-1",
            "Move the e2e suite onto CI",
            "cancelled",
            "cancelled",
            "coding",
            &[],
            &[],
            &[],
            None,
            json!({ "endedAt": "2026-11-22T11:00:00Z", "outcome": "Done by hand instead." }),
        ),
    ]
}

/// An agent's pane with its Tasks section: what runs, what is ready, what waits on what.
pub fn tasks(s: &mut App) {
    agent(s);
    s.thread = None;
    s.inspector.set_open(false);
    s.tasks.by_agent.insert("board".into(), board_tasks());
    if let Some(st) = s.status.as_mut() {
        st.agents[0].task_counts =
            [("running", 1), ("reported", 1), ("ready", 2), ("blocked", 3)].into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    }
}

/// A task its agent delivered (a video): waiting for the user to accept it.
fn deliver_task(s: &mut App) {
    s.tasks.by_agent.get_mut("board").unwrap().push(
        serde_json::from_value(json!({
            "phase": "delivered", "waitingOn": [], "dependents": [],
            "task": { "id": "board-9", "agentId": "board", "title": "Video: PR 7345 architecture walkthrough", "status": "delivered",
                      "kind": "coding", "brief": "Make a walkthrough video.", "blockedBy": [], "needsUserAck": true,
                      "outcome": "Four-minute walkthrough with narration, published as a video artifact.",
                      "createdBy": "agent", "createdAt": "2026-11-24T15:00:00Z", "updatedAt": "2026-11-24T17:00:00Z", "startedAt": "2026-11-24T15:10:00Z" },
            "thread": { "state": "idle", "branch": "helm/board-9" }
        }))
        .unwrap(),
    );
    s.artifacts.remember(sample_artifact("pr-7345-walkthrough", "PR 7345 architecture walkthrough", "markdown", 1, "board-9"));
    if let Some(st) = s.status.as_mut() {
        st.agents[0].task_counts.insert("delivered".into(), 1);
    }
}

/// The agent pane with a delivered task under "Needs attention": Accept and Request changes….
pub fn task_delivered(s: &mut App) {
    tasks(s);
    deliver_task(s);
}

/// The same with the "Request changes" field open.
pub fn task_delivered_changes(s: &mut App) {
    task_delivered(s);
    s.open_changes("board", "board-9");
    s.tasks.changes_text = rune::TextEdit::new("The intro is too long; cut it to ten seconds.");
}

/// The Admiral feed with a tray row for the delivered task.
pub fn delivered_feed(s: &mut App) {
    dispatch(s);
    s.tasks.by_agent.insert("board".into(), board_tasks());
    deliver_task(s);
}

/// The tray where two design docs were delivered with open decisions (board-10 by thread and
/// link, board-11 by link only) next to the video: their decision items are the only rows for
/// them, the video keeps its ◆ row.
pub fn delivered_feed_deduped(s: &mut App) {
    delivered_feed(s);
    for (id, title) in [("board-10", "Design: MCP server on existing architecture"), ("board-11", "A hosted MCP server")] {
        s.tasks.by_agent.get_mut("board").unwrap().push(
            serde_json::from_value(json!({
                "phase": "delivered", "waitingOn": [], "dependents": [],
                "task": { "id": id, "agentId": "board", "title": title, "status": "delivered",
                          "kind": "coding", "brief": "Design doc.", "blockedBy": [], "needsUserAck": true,
                          "createdBy": "agent", "createdAt": "2026-11-24T15:00:00Z", "updatedAt": "2026-11-24T17:00:00Z" },
                "thread": { "state": "idle" }
            }))
            .unwrap(),
        );
        let doc = format!("design-{id}");
        s.artifacts.remember(sample_artifact(&doc, title, "markdown", 1, id));
        let item = if id == "board-10" {
            json!({ "id": format!("artifact:{doc}"), "text": format!("{title}: 4 of 4 decisions open"), "threadId": id,
                    "link": format!("helm://artifact/board/{doc}"), "askedAt": "2026-11-24T16:00:00Z" })
        } else {
            json!({ "id": format!("artifact:{doc}"), "text": format!("{title}: 2 of 2 decisions open"),
                    "link": format!("helm://artifact/board/{doc}"), "askedAt": "2026-11-24T16:05:00Z" })
        };
        let st = s.status.as_mut().unwrap();
        st.agents[0].digest.needs_you.push(serde_json::from_value(item).unwrap());
        *st.agents[0].task_counts.entry("delivered".into()).or_insert(0) += 1;
    }
}

/// The tray with the delivered row open: its outcome shows under the unchanged header.
pub fn delivered_feed_open(s: &mut App) {
    delivered_feed(s);
    s.toggle_need_expanded("board", "board-9");
}

/// The tray with Request changes… open on the delivered row.
pub fn delivered_feed_changes(s: &mut App) {
    delivered_feed(s);
    s.open_changes("board", "board-9");
    s.tasks.changes_text = rune::TextEdit::new("The intro is too long; cut it to ten seconds.");
}

/// The delivered task's artifact open in the panel, with Accept and Request changes.
pub fn artifact_delivered(s: &mut App) {
    task_delivered(s);
    s.artifacts.remember(sample_artifact("checkout-flake", "Why checkout flakes", "markdown", 3, "board-3"));
    let a = s.artifacts.known.get(&("board".into(), "pr-7345-walkthrough".into())).cloned().unwrap();
    let version = a.versions.last().cloned().unwrap();
    s.artifacts.panel = Some(crate::artifacts::Panel {
        target: Some(crate::artifacts::Target { agent_id: "board".into(), id: a.id.clone(), version: None }),
        kind: "markdown".into(),
        text: Some(SAMPLE_DOC.into()),
        got: Some(crate::protocol::ArtifactGetResult {
            artifact: a,
            version,
            path: "~/.helm/agents/board/drive/artifacts/pr-7345-walkthrough/v1.md".into(),
            text: Some(SAMPLE_DOC.into()),
        }),
        ..Default::default()
    });
    s.inspector.set_open(true);
}

/// The task sheet of a blocked task: its brief, what it waits on, Start anyway and Cancel.
pub fn task_sheet(s: &mut App) {
    tasks(s);
    s.open_task("board", "board-8");
}

/// "Mark done" open under a reported task's row, its outcome prefilled from the thread's last
/// reply; the other open rows show their own "Mark done", the cancelled one that never ran "Reopen".
pub fn task_mark_done(s: &mut App) {
    tasks(s);
    s.tasks.show_done.insert("board".into());
    s.open_done("board", "board-3");
}

/// Long titles, briefs, branch names and errors in the Tasks section and the sheet.
pub fn long_tasks(s: &mut App) {
    tasks(s);
    if let Some(list) = s.tasks.by_agent.get_mut("board") {
        for t in list.iter_mut() {
            t.task.title = format!("{} {LONG_Q}", t.task.title);
            t.task.brief = format!("{LONG_Q}\n\n{LONG_TOKEN}\n\n{LONG_Q} {LONG_Q} {LONG_Q}");
            t.task.outcome = t.task.outcome.as_ref().map(|_| format!("{LONG_Q} {LONG_TOKEN}"));
            if let Some(th) = t.thread.as_mut() {
                th.branch = Some(LONG_TOKEN.into());
                th.error = Some(format!("{LONG_Q} {LONG_TOKEN}"));
            }
        }
    }
    s.tasks.error = Some(("board-8".into(), format!("{LONG_Q} {LONG_TOKEN}")));
    s.open_task("board", "board-8");
    s.tasks.error = Some(("board-8".into(), format!("{LONG_Q} {LONG_TOKEN}")));
}

/// Annotate UI (`markup.rs`) with a draft of three annotations on two views: picking on the
/// agent view, the first two pinned on it.
pub fn markup(s: &mut App) {
    agent(s);
    use crate::markup::{Mark, Shot, Target, view_label};
    let view = view_label(s);
    let target = |kind: &str, rect: [f32; 4]| Target { kind: kind.into(), area: "main pane".into(), rect, ..Default::default() };
    let m = &mut s.markup;
    m.on = true;
    m.picking = true;
    m.shots = vec![
        Shot { view: "Admiral (feed)".into(), image: Some(Ok(Vec::new())), open: false },
        Shot { view: view.clone(), image: Some(Ok(Vec::new())), open: true },
    ];
    m.marks = vec![
        Mark {
            note: "Feed rows feel cramped".into(),
            target: target("Admiral feed item", [300.0, 120.0, 400.0, 60.0]),
            view: "Admiral (feed)".into(),
            shot: 0,
            ..Default::default()
        },
        Mark {
            note: "Send is too faint".into(),
            target: target("button", [300.0, 520.0, 120.0, 30.0]),
            view: view.clone(),
            shot: 1,
            ..Default::default()
        },
        Mark {
            note: "Too much space here".into(),
            target: target("free rectangle", [60.0, 220.0, 260.0, 90.0]),
            view,
            shot: 1,
            ..Default::default()
        },
    ];
}

/// Annotating over a modal: Orchestrator's dialog open, the pointer on one of its options (the
/// outline and its label over the dialog, the path naming the modal). The rect is the option's
/// at the snapshot size (1180×760).
pub fn markup_dialog(s: &mut App) {
    dialog(s);
    use crate::markup::Target;
    let m = &mut s.markup;
    m.on = true;
    m.picking = true;
    m.hover = Some(Target {
        kind: "button".into(),
        text: "Docs".into(),
        key: Some("dialog-option-1".into()),
        area: "dialog".into(),
        chain: ["modal", "dialog", "dialog-d1-layer", "dialog-d1-dialog", "dialog-option-1"].map(String::from).to_vec(),
        rect: [396.0, 385.0, 388.0, 24.0],
        ..Default::default()
    });
}

/// The place the Ask scenes ask about: Orchestrator's "→ Docs (addressed)" line in the sidebar.
fn ask_target() -> crate::markup::Target {
    crate::markup::Target {
        kind: "text".into(),
        text: "→ Docs (addressed)".into(),
        area: "sidebar".into(),
        rect: [46.0, 76.0, 112.0, 20.0],
        ..Default::default()
    }
}

const ASK_QUESTION: &str = "What does “addressed” mean here?";

/// The note box in Ask mode on the agent view: a question about a sidebar line, being written.
pub fn markup_ask(s: &mut App) {
    agent(s);
    let m = &mut s.markup;
    m.on = true;
    m.picking = true;
    m.ask = true;
    m.note = rune::TextEdit::new(ASK_QUESTION);
    m.editing = Some(crate::markup::Editing::new(ask_target()));
}

/// [`markup_ask`] after the marked part of the UI vanished: the outline stays where it was, the
/// box says it changed since.
pub fn markup_changed(s: &mut App) {
    markup_ask(s);
    s.markup.ask = false;
    s.markup.note = rune::TextEdit::new("This line reads wrong");
    if let Some(e) = s.markup.editing.as_mut() {
        e.gone = true;
    }
}

/// A draft restored after a relaunch (`markup/draft.rs`): two pins and a note box with half a note,
/// written to disk and read back, as the app does at launch.
pub fn markup_restored(s: &mut App) {
    markup(s);
    s.markup.picking = true;
    s.markup.note = rune::TextEdit::new("Half a note, typed when the app rest");
    s.markup.note.set_caret(s.markup.note.text.len());
    s.markup.editing = Some(crate::markup::Editing {
        image: Some(Ok(b"\x89PNG\r\n\x1a\n-sample".to_vec())),
        ..crate::markup::Editing::new(crate::markup::Target {
            kind: "button".into(),
            area: "main pane".into(),
            rect: [300.0, 300.0, 140.0, 34.0],
            ..Default::default()
        })
    });
    let dir = std::env::temp_dir().join(format!("helm-app-snap-draft-{}", std::process::id()));
    let path = dir.join("app-markup.json");
    if crate::markup::draft::save(&s.markup, &path).is_ok()
        && let Some(loaded) = crate::markup::draft::load(&path)
    {
        s.markup = Default::default();
        loaded.apply(s);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The note box for a free rectangle at the window's bottom-left over the sidebar footer (the
/// reported bug: it ran off the window). 1920×1050 like the report.
pub fn markup_bottom_left(s: &mut App) {
    agent(s);
    let m = &mut s.markup;
    m.on = true;
    m.picking = true;
    m.window = [1920.0, 1050.0];
    m.note = rune::TextEdit::new("What is this footer?");
    m.editing = Some(crate::markup::Editing::new(crate::markup::Target {
        kind: "area".into(),
        area: "sidebar".into(),
        rect: [117.0, 749.0, 504.0, 301.0],
        ..Default::default()
    }));
}

/// A question asked at a pin on the agent view, waiting for Helm's answer (the mode is off).
pub fn markup_ask_waiting(s: &mut App) {
    agent(s);
    s.markup.asks = vec![crate::markup::ask::Ask {
        agent: "board".into(),
        n: 1,
        target: ask_target(),
        screen: Some(s.view.clone()),
        turns: vec![("m-ask-1".into(), ASK_QUESTION.into())],
        open: true,
        ..Default::default()
    }];
}

/// [`markup_ask_waiting`] once Helm answered: the answer (markdown) in the card at the pin.
pub fn markup_ask_answer(s: &mut App) {
    markup_ask_waiting(s);
    let answer = "Your last Admiral message went to **Docs** because you named it (`@d` or `/to docs`), not by \
                  routing; a routed message says *routed* instead.\n\nThe sidebar draws it from Admiral's last route.";
    s.items.push(
        serde_json::from_value(
            json!({ "entryId": "e-ask", "timestamp": "2026-11-24T17:40:00Z", "role": "helm", "customType": "helm-reply", "text": "Board: …",
            "details": { "agentId": "board", "agentName": "Board", "threadId": "board", "text": answer, "inReplyTo": "m-ask-1" } }),
        )
        .unwrap(),
    );
}

/// [`markup`] after Esc: the app in use, the three annotations kept in the bar's draft.
pub fn markup_idle(s: &mut App) {
    markup(s);
    s.markup.picking = false;
    for shot in &mut s.markup.shots {
        shot.open = false;
    }
}

// ---------------------------------------------------------------- guided review

/// board-3's branch as helmd serves it: the author's guide (two judgment groups, one skim, a
/// lockfile section), its skeleton, and state with one group reviewed and a draft.
fn review_got() -> crate::protocol::ReviewGetResult {
    let hunk = |id: &str, path: &str, header: &str, old_start: u32, new_start: u32, added: u32, removed: u32, excerpt: &[&str]| {
        json!({ "id": id, "path": path, "header": header, "oldStart": old_start, "oldLines": 6, "newStart": new_start, "newLines": 8,
                "added": added, "removed": removed, "excerpt": excerpt })
    };
    let lock_hunks: Vec<String> = (1..=14).map(|i| format!("package-lock.json#{i:08x}")).collect();
    serde_json::from_value(json!({
        "agentId": "board", "threadId": "board-3", "baseRef": "main", "branch": "helm/board-3",
        "base": "4be1c09a7d", "head": "9d04e77c21", "link": "helm://review/board-3",
        "guide": {
            "version": 1, "threadId": "board-3", "base": "4be1c09a7d", "head": "9d04e77c21", "source": "author",
            "title": "Fix the flaky checkout e2e test",
            "overview": "The checkout test clicked **Pay** before the payment iframe had loaded, so about one run in five submitted an empty form.\n\n- The page object now waits for the iframe's `load` event before it returns.\n- The submit retries once when the iframe reloads mid-click.\n- A new helper, `waitForFrame`, is shared with the cart test.\n\nStart with the retry: it is the only change that could hide a real failure.",
            "groups": [
                { "id": "retry", "title": "Retry the submit once", "summary": "One retry when the iframe reloads during the click.", "attention": "judgment", "risk": "high",
                  "why": "A retry can **mask a real failure**. It only fires on `frame detached`, and the second failure still fails the test.",
                  "hunks": [{ "id": "e2e/pages/checkout.ts#1a2b3c4d", "note": "The retry: only on frame detach, once." }] },
                { "id": "wait", "title": "Wait for the payment iframe", "summary": "The page object waits for `load` before it returns.", "attention": "judgment", "risk": "medium",
                  "why": "Changes when every checkout test starts; a slow sandbox now waits instead of racing.",
                  "hunks": [{ "id": "e2e/helpers/frames.ts#5e6f7a8b" }, { "id": "e2e/pages/checkout.ts#9c0d1e2f" }] },
                { "id": "cart", "title": "Cart test uses the helper", "summary": "Same wait, shared.", "attention": "skim", "risk": "low",
                  "why": "A straight swap of the inline wait for the helper.", "hunks": [{ "id": "e2e/cart.spec.ts#3a4b5c6d" }] }
            ],
            "mechanical": [ { "id": "lockfile", "reason": "Lockfile: @playwright/test 1.48 → 1.49", "kind": "lockfile", "hunks": lock_hunks, "sample": [lock_hunks[0].clone(), lock_hunks[7].clone()] } ],
            "checks": ["npx playwright test checkout --repeat-each 20: 20 passed", "npm test: 214 passed"],
            "createdAt": "2026-11-24T17:20:00Z"
        },
        "skeleton": {
            "version": 1, "baseRef": "main", "branch": "helm/board-3", "base": "4be1c09a7d", "head": "9d04e77c21", "commits": 3,
            "files": [
                { "path": "e2e/pages/checkout.ts", "status": "modified", "binary": false, "added": 14, "removed": 3, "hunks": [
                    hunk("e2e/pages/checkout.ts#1a2b3c4d", "e2e/pages/checkout.ts", "async submit(page: Page) {", 40, 41, 9, 2, &["+  for (let attempt = 0; attempt < 2; attempt++) {"]),
                    hunk("e2e/pages/checkout.ts#9c0d1e2f", "e2e/pages/checkout.ts", "async open(page: Page) {", 12, 12, 5, 1, &["+  await waitForFrame(page, \"payment\");"]) ] },
                { "path": "e2e/helpers/frames.ts", "status": "added", "binary": false, "added": 11, "removed": 0, "hunks": [
                    hunk("e2e/helpers/frames.ts#5e6f7a8b", "e2e/helpers/frames.ts", "", 0, 1, 11, 0, &["+export async function waitForFrame("]) ] },
                { "path": "e2e/cart.spec.ts", "status": "modified", "binary": false, "added": 1, "removed": 4, "hunks": [
                    hunk("e2e/cart.spec.ts#3a4b5c6d", "e2e/cart.spec.ts", "test(\"cart total\", async ({ page }) => {", 18, 18, 1, 4, &["-  await page.waitForTimeout(500);"]) ] }
            ],
            "totals": { "files": 4, "hunks": 18, "added": 112, "removed": 61, "mechanical": 14 }
        },
        "state": { "version": 1, "threadId": "board-3", "head": "9d04e77c21", "reviewedGroups": ["cart"], "reviewedHunks": [],
                   "comments": [
                       { "id": "c1", "anchor": { "hunkId": "e2e/pages/checkout.ts#1a2b3c4d", "startLine": 45, "endLine": 46 },
                         "text": "Log the first failure before retrying, so a flake still shows in the report.", "createdAt": "2026-11-24T17:42:00Z" },
                       { "id": "c0", "anchor": { "groupId": "wait" }, "text": "Is 10s enough on the CI sandbox?", "createdAt": "2026-11-24T17:30:00Z", "sentAt": "2026-11-24T17:31:00Z",
                         "replies": [{ "text": "It waits up to 10s but returns as soon as `load` fires; CI sandbox p99 is about 3s.", "createdAt": "2026-11-24T17:36:00Z" }] }
                   ],
                   "updatedAt": "2026-11-24T17:42:00Z" },
        "hunks": [],
        "stale": null
    }))
    .unwrap()
}

/// One of the sample review's hunks, by id.
#[cfg(test)]
pub fn review_hunk(id: &str) -> crate::protocol::ReviewHunkText {
    review_hunks().into_iter().find(|h| h.id == id).expect("a sample hunk")
}

fn review_hunks() -> Vec<crate::protocol::ReviewHunkText> {
    serde_json::from_value(json!([
        { "id": "e2e/pages/checkout.ts#1a2b3c4d", "path": "e2e/pages/checkout.ts", "header": "async submit(page: Page) {", "oldStart": 40, "newStart": 41, "lines": [
            "   async submit(page: Page) {",
            "-    await this.payButton(page).click();",
            "-    await page.waitForURL(/\\/confirmation/);",
            "+    for (let attempt = 0; attempt < 2; attempt++) {",
            "+      try {",
            "+        await this.payButton(page).click();",
            "+        await page.waitForURL(/\\/confirmation/, { timeout: 15_000 });",
            "+        return;",
            "+      } catch (err) {",
            "+        if (attempt === 1 || !String(err).includes(\"frame was detached\")) throw err;",
            "+      }",
            "+    }",
            "   }" ] },
        { "id": "e2e/pages/checkout.ts#9c0d1e2f", "path": "e2e/pages/checkout.ts", "header": "async open(page: Page) {", "oldStart": 12, "newStart": 12, "lines": [
            "   async open(page: Page) {",
            "     await page.goto(\"/checkout\");",
            "-    await page.waitForTimeout(1000);",
            "+    await waitForFrame(page, \"payment\");",
            "   }" ] },
        { "id": "e2e/helpers/frames.ts#5e6f7a8b", "path": "e2e/helpers/frames.ts", "oldStart": 0, "newStart": 1, "lines": [
            "+import type { Page } from \"@playwright/test\";",
            "+",
            "+/** Wait until the named iframe has fired `load`. */",
            "+export async function waitForFrame(page: Page, name: string, timeout = 10_000) {",
            "+  const handle = await page.waitForSelector(`iframe[name=${name}]`, { timeout });",
            "+  const frame = await handle.contentFrame();",
            "+  await frame?.waitForLoadState(\"load\", { timeout });",
            "+}" ] },
        { "id": "package-lock.json#00000001", "path": "package-lock.json", "oldStart": 1204, "newStart": 1204, "lines": [
            "     \"node_modules/@playwright/test\": {",
            "-      \"version\": \"1.48.2\",",
            "+      \"version\": \"1.49.0\"," ] },
        { "id": "package-lock.json#00000008", "path": "package-lock.json", "oldStart": 3310, "newStart": 3310, "lines": [
            "     \"node_modules/playwright-core\": {",
            "-      \"integrity\": \"sha512-Yx…Q==\",",
            "+      \"integrity\": \"sha512-Kb…w==\"," ] }
    ]))
    .unwrap()
}

/// Board asks for the verdict on board-3 with a review link (the needs-you item helmd answers).
fn review_need(s: &mut App) {
    let status = s.status.as_mut().expect("agent() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(json!([
        { "id": "n-review", "text": "Review board-3 (fix flaky checkout test) before I merge it?", "threadId": "board-3",
          "link": "helm://review/board-3", "askedAt": "2026-11-24T17:40:00Z",
          "options": [ { "label": "Approve", "description": "I merge it into main" }, { "label": "Request changes" } ] }
    ]))
    .unwrap();
}

pub(crate) fn review_open(s: &mut App, step: crate::review::Step) {
    agent(s);
    review_need(s);
    s.open_review("board-3", Some("n-review".into()));
    let r = s.review.as_mut().expect("open_review sets it");
    // A review opens expanded to the whole window; `review_docked` shows it in the side panel.
    r.got = Some(review_got());
    for h in review_hunks() {
        r.hunks.insert(h.id.clone(), h);
    }
    r.step = step;
}

/// The review's cover: overview, checks, the plan; the rail and the verdict bar.
pub fn review(s: &mut App) {
    review_open(s, crate::review::Step::Overview);
}

/// The overview leading with its scenario as a `callstack diff` block: the inline wait removed,
/// `waitForFrame` and the retry added; rows with a resolved ref go to their hunk on a click.
pub fn review_callstack(s: &mut App) {
    review_open(s, crate::review::Step::Overview);
    let Some(g) = s.review.as_mut().and_then(|r| r.got.as_mut()).map(|got| &mut got.guide) else { return };
    g.overview = [
        "Before: the checkout test clicked **Pay** before the payment iframe had loaded, so about one run in five submitted an empty form. After: the page waits for the iframe, and a click the iframe reload swallows is retried once.",
        "",
        "```callstack diff [Pay on the checkout page]",
        " test(\"checkout pays\")",
        " ├── CheckoutPage.open(page) [[e2e/pages/checkout.ts#CheckoutPage.open]]",
        " │   ├── page.goto(\"/checkout\")",
        "-│   └── page.waitForTimeout(1000) # raced the iframe",
        "+│   └── waitForFrame(page, \"payment\") [[e2e/helpers/frames.ts#waitForFrame]] # until load, at most 10s",
        " └── CheckoutPage.submit(page) [[e2e/pages/checkout.ts#CheckoutPage.submit]]",
        "     ├── payButton(page).click()",
        "+    └── on \"frame was detached\": click once more # the only retry",
        "```",
        "",
        "Decided: retry only on `frame was detached`, because any other failure is real. Start with the retry.",
    ]
    .join("\n");
    g.refs = serde_json::from_value(json!({
        "e2e/pages/checkout.ts#CheckoutPage.open": { "hunk": "e2e/pages/checkout.ts#9c0d1e2f", "line": 12, "endLine": 15 },
        "e2e/pages/checkout.ts#CheckoutPage.submit": { "hunk": "e2e/pages/checkout.ts#1a2b3c4d", "line": 41, "endLine": 52 },
        "e2e/helpers/frames.ts#waitForFrame": { "hunk": "e2e/helpers/frames.ts#5e6f7a8b", "line": 4, "endLine": 8 }
    }))
    .unwrap();
}

/// A change across processes as a ` ```services ` block in the overview: participant columns,
/// numbered messages with arrows, the state each one changes beside it; the first message has a
/// resolved ref (a click goes to its hunk).
pub fn review_services(s: &mut App) {
    review_open(s, crate::review::Step::Overview);
    let Some(g) = s.review.as_mut().and_then(|r| r.got.as_mut()).map(|got| &mut got.guide) else { return };
    g.overview = [
        "Before: the app created a thread and helmd started Pi in the main checkout. After: helmd makes the thread's worktree first, and Pi starts inside it.",
        "",
        "```services [Create a thread from the app]",
        "participant app \"Helm app\"",
        "participant helmd",
        "participant pi \"pi child\"",
        "participant store \"state repo\"",
        "app -> helmd: thread.create(task) [[src/daemon/threads.ts#createThread]]",
        "  store.tasks: +helm-12",
        "helmd -> helmd: ensureWorktree(helm-12) [[src/daemon/worktree.ts#ensureWorktree]]",
        "  helmd.worktrees: +helm-12 (branch helm/helm-12)",
        "helmd -> pi: spawn(task, worktree)",
        "pi --> helmd: ready",
        "  store.threads: helm-12 running",
        "helmd --> app: event thread.changed",
        "```",
        "",
        "Decided: a worktree that fails stops the thread before Pi starts, because Pi in the main checkout would edit the user's files.",
    ]
    .join("\n");
    g.refs = serde_json::from_value(json!({
        "src/daemon/threads.ts#createThread": { "hunk": "src/daemon/threads.ts#9c0d1e2f", "line": 40, "endLine": 71 }
    }))
    .unwrap();
}

/// Refs and line notes: the group's why names [[path#symbol]]s, drawn as monospace links to their
/// hunks (one helmd could not resolve stays plain), and a line note sits under the retry's
/// condition.
pub fn review_refs(s: &mut App) {
    review_open(s, crate::review::Step::Group("retry".into()));
    let Some(g) = s.review.as_mut().and_then(|r| r.got.as_mut()).map(|got| &mut got.guide) else { return };
    g.refs = serde_json::from_value(json!({
        "e2e/pages/checkout.ts#CheckoutPage.submit": { "hunk": "e2e/pages/checkout.ts#1a2b3c4d", "line": 41, "endLine": 52 },
        "e2e/helpers/frames.ts#waitForFrame": { "hunk": "e2e/helpers/frames.ts#5e6f7a8b", "line": 4, "endLine": 8 }
    }))
    .unwrap();
    let x = &mut g.groups[0];
    x.why = "A retry can **mask a real failure**. [[e2e/pages/checkout.ts#CheckoutPage.submit]] retries only on `frame detached`, and only after [[e2e/helpers/frames.ts#waitForFrame]] saw the iframe load; the second failure still fails the test (see [[e2e/report.ts#logFlake]]).".into();
    x.hunks[0].notes = serde_json::from_value(json!([
        { "line": 48, "text": "Only a detached frame is retried; any other error, or a second detach, is thrown as before. Same wait as [[e2e/helpers/frames.ts#waitForFrame]]." }
    ]))
    .unwrap();
}

/// Before/after screenshots: the group's why holds two `:::gallery side-by-side` blocks, one
/// with both sides, one for a view new on the branch (no before); a click enlarges a shot.
pub fn review_gallery(s: &mut App) {
    review_open(s, crate::review::Step::Group("retry".into()));
    let Some(r) = s.review.as_mut() else { return };
    let Some(got) = r.got.as_mut() else { return };
    let x = &mut got.guide.groups[0];
    x.why = [
        "The checkout page shows the retry: a notice under **Pay** while the click is retried.",
        "",
        ":::gallery side-by-side [Checkout, the payment iframe reloading]",
        "![Before: Pay stays pressed](before/checkout-dark.png \"Nothing says the click is being retried\")",
        "![After: a notice under Pay](after/checkout-dark.png \"The amber notice under Pay, gone once the retry lands\")",
        ":::",
        "",
        ":::gallery side-by-side [The retry log, new on this branch]",
        "![Before: no log](none \"The view is new\")",
        "![After: one row per retry](after/retries-dark.png \"The reason column: only frame detached\")",
        ":::",
    ]
    .join("\n");
    let shots = [
        ("before/checkout-dark.png", crate::attach::sample_pixels(1600, 1000, [36, 40, 52], [70, 60, 90])),
        ("after/checkout-dark.png", crate::attach::sample_pixels(1600, 1000, [36, 40, 52], [150, 110, 40])),
        ("after/retries-dark.png", crate::attach::sample_pixels(1600, 1000, [30, 50, 60], [60, 120, 110])),
    ];
    for (src, px) in shots {
        got.assets.insert(src.into(), format!("/Users/me/.helm/agents/board/drive/reviews/board-3/c3d4e5f/assets/{}.png", src.replace('/', "-")));
        r.gallery.0.insert(src.into(), crate::artifacts::Picture::Sample(px, (1600, 1000)));
    }
}

/// The review docked in the side panel (its collapse button, ⇧⌘F) beside the feed.
pub fn review_docked(s: &mut App) {
    review_group(s);
    if let Some(r) = s.review.as_mut() {
        r.full = false;
    }
}

/// A high-risk group expanded to the whole window (`fullscreen.rs`): rail left, diff wide.
pub fn review_full(s: &mut App) {
    review_group(s);
    if let Some(r) = s.review.as_mut() {
        r.full = true;
    }
}

/// A high-risk group: why, the diff, a draft line comment under its lines, a range picked.
pub fn review_group(s: &mut App) {
    review_open(s, crate::review::Step::Group("retry".into()));
    if let Some(r) = s.review.as_mut() {
        r.selection = Some(crate::review::Selection { hunk: "e2e/pages/checkout.ts#1a2b3c4d".into(), from: 9, to: 10 });
    }
}

/// Two hunks in a short window, for the pinned file header (scroll it with a `--script`).
pub fn review_sticky(s: &mut App) {
    review_open(s, crate::review::Step::Group("wait".into()));
}

/// ⌘F in the review: "waitFor" highlighted in the diff (on added and removed lines), the second
/// match current, the counter naming its file.
pub fn review_find(s: &mut App) {
    review_open(s, crate::review::Step::Group("wait".into()));
    s.find.open = true;
    s.find.field = rune::TextEdit::new("waitFor");
    s.find.field.focused = true;
    s.find.current = 3;
}

/// Syntax colours and word changes: a TypeScript hunk and a Rust one (with a block comment
/// opened before the change) in one group.
pub fn review_syntax(s: &mut App) {
    review_open(s, crate::review::Step::Group("wait".into()));
    let Some(r) = s.review.as_mut() else { return };
    let rust: crate::protocol::ReviewHunkText = serde_json::from_value(json!({
        "id": "app/src/retry.rs#7d8e9f00", "path": "app/src/retry.rs", "header": "impl Retry {", "oldStart": 30, "newStart": 30, "lines": [
            "     /* How long to wait before the next attempt,",
            "        doubling each time. */",
            "     pub fn delay(&self, attempt: u32) -> Duration {",
            "-        let base = Duration::from_millis(250);",
            "-        base * 2u32.pow(attempt)",
            "+        let base = Duration::from_millis(self.base_ms);",
            "+        // Cap it, so a long outage doesn't wait for minutes.",
            "+        (base * 2u32.pow(attempt.min(6))).min(MAX_DELAY)",
            "     }",
            " ",
            "     #[must_use]",
            "     pub const fn attempts(&self) -> u8 { self.max }" ] }))
    .unwrap();
    if let Some(g) = r.got.as_mut().and_then(|g| g.guide.groups.iter_mut().find(|g| g.id == "wait")) {
        g.hunks.insert(0, serde_json::from_value(json!({ "id": rust.id })).unwrap());
    }
    r.hunks.insert(rust.id.clone(), rust);
}

/// Mermaid in a guide: a flowchart in the overview, a sequence diagram in the retry group's why,
/// drawn natively with the artifact panel's zoom (`diagram_zoom::zoomable_text`).
fn review_diagrams(s: &mut App, step: crate::review::Step) {
    review_open(s, step);
    let Some(g) = s.review.as_mut().and_then(|r| r.got.as_mut()).map(|g| &mut g.guide) else { return };
    g.overview = "Checkout retries a declined payment once before it shows the error.\n\n\
```mermaid\nflowchart LR\n  pay[Pay button] --> api[POST /charge]\n  api -->|declined| retry{Retry left?}\n  retry -->|yes| api\n  retry -->|no| err[Error banner]\n  api -->|ok| done[Receipt]\n```\n\n\
Check the retry only fires on a decline, not a timeout."
        .into();
    if let Some(x) = g.groups.iter_mut().find(|x| x.id == "retry") {
        x.why = "The page now waits for the second attempt before it reads the banner:\n\n\
```mermaid\nsequenceDiagram\n  participant P as Page\n  participant A as API\n  P->>A: charge\n  A-->>P: declined\n  P->>A: charge (retry)\n  A-->>P: ok\n```"
            .into();
    }
}

/// A `mermaid diff` in the overview (the retry branch added) and a state machine diff in the
/// retry group's why, both drawn through the guide's shared renderer.
fn review_mermaid_diffs(s: &mut App, step: crate::review::Step) {
    review_open(s, step);
    let Some(g) = s.review.as_mut().and_then(|r| r.got.as_mut()).map(|g| &mut g.guide) else { return };
    g.overview = "Checkout retries a declined payment once before it shows the error.\n\n\
```mermaid diff\n flowchart LR\n   pay[Pay button] --> api[POST /charge]\n-  api -->|declined| err[Error banner]\n+  api -->|declined| retry{Retry left?}\n+  retry -->|yes| api\n+  retry -->|no| err[Error banner]\n   api -->|ok| done[Receipt]\n```\n\n\
Check the retry only fires on a decline, not a timeout."
        .into();
    if let Some(x) = g.groups.iter_mut().find(|x| x.id == "retry") {
        x.why = "The payment state gains a retrying state:\n\n\
```mermaid diff\n stateDiagram-v2\n   [*] --> Charging\n-  Charging --> Failed : declined\n+  Charging --> Retrying : declined\n+  Retrying --> Charging : retry\n+  Retrying --> Failed : no retry left\n   Charging --> Paid : ok\n```"
            .into();
    }
}

/// The overview's flowchart diff.
pub fn review_mermaid_diff(s: &mut App) {
    review_mermaid_diffs(s, crate::review::Step::Overview);
}

/// The retry group's state machine diff.
pub fn review_mermaid_diff_group(s: &mut App) {
    review_mermaid_diffs(s, crate::review::Step::Group("retry".into()));
}

/// The overview's flowchart.
pub fn review_diagram(s: &mut App) {
    review_diagrams(s, crate::review::Step::Overview);
}

/// A group's sequence diagram in its why.
pub fn review_diagram_group(s: &mut App) {
    review_diagrams(s, crate::review::Step::Group("retry".into()));
}

/// A line range dragged in a hunk: the range highlighted and the composer open under it.
pub fn review_range(s: &mut App) {
    review_open(s, crate::review::Step::Group("retry".into()));
    s.review_line_down("e2e/pages/checkout.ts#1a2b3c4d", 8);
    s.review_line_drag_to(11);
    s.review_line_up();
    if let Some(c) = s.review.as_mut().and_then(|r| r.composer.as_mut()) {
        c.field = rune::TextEdit::new("Pull these into a helper.");
    }
}

/// Writing a group comment, a sent one above it; the second hunk still loading.
pub fn review_comment(s: &mut App) {
    review_open(s, crate::review::Step::Group("wait".into()));
    s.review_compose(crate::protocol::ReviewAnchor { group_id: Some("wait".into()), ..Default::default() });
    if let Some(r) = s.review.as_mut() {
        if let Some(c) = r.composer.as_mut() {
            c.field = rune::TextEdit::new("Make the timeout an env var so CI can raise it.");
        }
        r.hunks.remove("e2e/pages/checkout.ts#9c0d1e2f");
        r.loading.insert("e2e/pages/checkout.ts#9c0d1e2f".into());
    }
}

/// A conversation on a sent comment: question, answer, follow-up, answer, and the follow-up
/// field open for the next turn.
pub fn review_follow_up(s: &mut App) {
    review_open(s, crate::review::Step::Group("wait".into()));
    if let Some(c) = s.review.as_mut().and_then(|r| r.got.as_mut()).and_then(|g| g.state.comments.iter_mut().find(|c| c.id == "c0")) {
        let turn = |id: &str, author: &str, text: &str, at: &str| crate::protocol::ReviewCommentReply {
            id: Some(id.into()),
            author: Some(author.into()),
            text: text.into(),
            created_at: at.into(),
            guide_head: None,
        };
        c.replies.push(turn("r2", "user", "And on a cold runner, where the first page load also compiles the bundle?", "2026-11-24T17:38:00Z"));
        c.replies.push(turn(
            "r3",
            "board-3",
            "Cold runners take about 7s for the first `load`, still under 10s. I added a CI log line with the wait time so we see it if it creeps up.",
            "2026-11-24T17:41:00Z",
        ));
    }
    s.review_follow_up_start("c0");
    if let Some(f) = s.review.as_mut().and_then(|r| r.follow_up.as_mut()) {
        f.field = rune::TextEdit::new("Can the log line include the runner name?");
    }
}

/// Questions asked with "Ask" (no verdict): one answered inline, one waiting for its answer,
/// and the composer open on a third line with Ask beside Add draft.
pub fn review_ask(s: &mut App) {
    review_open(s, crate::review::Step::Group("retry".into()));
    let hunk = "e2e/pages/checkout.ts#1a2b3c4d";
    let asked = |id: &str, line: u32, text: &str, replies: Vec<crate::protocol::ReviewCommentReply>| crate::protocol::ReviewComment {
        id: id.into(),
        anchor: crate::protocol::ReviewAnchor { hunk_id: Some(hunk.into()), start_line: Some(line), ..Default::default() },
        text: text.into(),
        created_at: "2026-11-24T18:20:00Z".into(),
        sent_at: Some("2026-11-24T18:20:00Z".into()),
        asked: true,
        replies,
        guide_head: None,
        collapsed: false,
    };
    let answer = crate::protocol::ReviewCommentReply {
        id: Some("r1".into()),
        author: Some("board-3".into()),
        text: "One retry covers the detached-frame race we saw in CI; a third attempt never helped in 50 runs and only slows a real failure down."
            .into(),
        created_at: "2026-11-24T18:22:00Z".into(),
        guide_head: None,
    };
    if let Some(g) = s.review.as_mut().and_then(|r| r.got.as_mut()) {
        g.state.comments.push(asked("q-two", 42, "Why two attempts, not three?", vec![answer]));
        g.state.comments.push(asked("q-timeout", 45, "Is 15s the right timeout on a cold runner?", Vec::new()));
    }
    s.review_compose(crate::protocol::ReviewAnchor { hunk_id: Some(hunk.into()), start_line: Some(43), ..Default::default() });
    if let Some(c) = s.review.as_mut().and_then(|r| r.composer.as_mut()) {
        c.field = rune::TextEdit::new("Why catch the error instead of waiting for the frame first?");
    }
}

/// Two answered questions on one hunk: the first folded to one line ("2 replies"), the second
/// open with its exchange and the Collapse control in its header.
pub fn review_collapsed(s: &mut App) {
    review_open(s, crate::review::Step::Group("retry".into()));
    let hunk = "e2e/pages/checkout.ts#1a2b3c4d";
    let turn = |id: &str, author: &str, text: &str| crate::protocol::ReviewCommentReply {
        id: Some(id.into()),
        author: Some(author.into()),
        text: text.into(),
        created_at: "2026-11-24T18:22:00Z".into(),
        guide_head: None,
    };
    let asked = |id: &str, line: u32, text: &str, replies, collapsed| crate::protocol::ReviewComment {
        id: id.into(),
        anchor: crate::protocol::ReviewAnchor { hunk_id: Some(hunk.into()), start_line: Some(line), ..Default::default() },
        text: text.into(),
        created_at: "2026-11-24T18:20:00Z".into(),
        sent_at: Some("2026-11-24T18:20:00Z".into()),
        asked: true,
        replies,
        guide_head: None,
        collapsed,
    };
    let folded = vec![
        turn("r1", "board-3", "One retry covers the detached-frame race we saw in CI; a third attempt never helped in 50 runs."),
        turn("r2", "user", "Fine, thanks."),
    ];
    let open = vec![
        turn("r1", "board-3", "15s holds on a cold runner: the first `load` takes about 7s there, including the bundle compile."),
        turn("r2", "user", "And if the runner is under load from parallel jobs?"),
        turn("r3", "board-3", "Then about 9s. I added a CI log line with the wait time so we see it if it creeps up."),
    ];
    if let Some(g) = s.review.as_mut().and_then(|r| r.got.as_mut()) {
        g.state.comments.push(asked("q-two", 42, "Why two attempts, not three? A flaky frame could need more.", folded, true));
        g.state.comments.push(asked("q-timeout", 45, "Is 15s the right timeout on a cold runner?", open, false));
    }
}

/// A mechanical section: its reason, the spot-check sample, "Show all 14 hunks".
pub fn review_mechanical(s: &mut App) {
    review_open(s, crate::review::Step::Mechanical("lockfile".into()));
}

/// Approve held back: the high-risk group is unreviewed, "Approve anyway" in its place.
pub fn review_gate(s: &mut App) {
    review_open(s, crate::review::Step::Group("wait".into()));
    s.review_approve();
}

/// helmd's flat guide on a branch that moved since: both banners; a narrow panel (stepper).
pub fn review_flat(s: &mut App) {
    review_open(s, crate::review::Step::Overview);
    // Docked in a narrow side panel.
    if let Some(r) = s.review.as_mut() {
        r.full = false;
    }
    s.inspector.set_width(420.0);
    if let Some(g) = s.review.as_mut().and_then(|r| r.got.as_mut()) {
        g.guide.source = "flat".into();
        g.guide.title = String::new();
        g.stale = Some(crate::protocol::ReviewStale { guide_head: "4be1c09a7d".into(), head: "9d04e77c21".into() });
    }
}

/// Approved: the outcome line above the verdict bar.
pub fn review_done(s: &mut App) {
    review_open(s, crate::review::Step::Group("cart".into()));
    if let Some(r) = s.review.as_mut() {
        // Approve docks the review in the side panel beside the feed.
        r.full = false;
        r.outcome = Some(crate::review::Outcome {
            ok: true,
            text: "Approved. 1 comment sent to the thread. The agent has your answer and merges next.".into(),
        });
        if let Some(g) = r.got.as_mut() {
            g.state.verdict = Some(crate::protocol::ReviewVerdict {
                kind: "approved".into(),
                at: "2026-11-24T18:40:00Z".into(),
                overrode: false,
                guide_head: None,
            });
            for c in g.state.comments.iter_mut() {
                c.sent_at.get_or_insert_with(|| "2026-11-24T18:40:00Z".into());
            }
        }
    }
}

/// After Request changes: the review stays on the group, "Changes requested · board-3
/// working…" under v1 of 1, comments sent, the verdict bar still live.
pub fn review_working(s: &mut App) {
    review_open(s, crate::review::Step::Group("retry".into()));
    if let Some(t) = s.agents.get_mut("board").and_then(|d| d.work_threads.iter_mut().find(|t| t.id == "board-3")) {
        t.state = "running".into();
    }
    if let Some(st) = s.status.as_mut() {
        st.agents[0].digest.needs_you.clear();
    }
    if let Some(r) = s.review.as_mut() {
        r.full = true;
        r.head = Some("9d04e77c21".into());
        r.outcome = Some(crate::review::Outcome {
            ok: true,
            text: "Changes requested. 1 comment sent to the thread. board-3 is on it; the new version shows up here.".into(),
        });
        if let Some(g) = r.got.as_mut() {
            g.guide.revision = Some(1);
            g.versions = vec![review_version(1, "9d04e77c21", "2026-11-24T17:20:00Z")];
            g.state.verdict = Some(crate::protocol::ReviewVerdict {
                kind: "changes_requested".into(),
                at: "2026-11-24T18:40:00Z".into(),
                overrode: false,
                guide_head: Some("9d04e77c21".into()),
            });
            for c in g.state.comments.iter_mut() {
                c.sent_at.get_or_insert_with(|| "2026-11-24T18:40:00Z".into());
                c.guide_head = Some("9d04e77c21".into());
            }
        }
    }
}

fn review_version(revision: u32, head: &str, at: &str) -> crate::protocol::ReviewVersion {
    crate::protocol::ReviewVersion { revision, head: head.into(), title: "Fix the flaky checkout e2e test".into(), created_at: at.into() }
}

/// v2 landed while the reader is on v1: "New version available: v2" with Load v2; v1 of 2.
pub fn review_newer(s: &mut App) {
    review_working(s);
    let both = vec![review_version(1, "9d04e77c21", "2026-11-24T17:20:00Z"), review_version(2, "e7f8a9b0c1", "2026-11-25T09:10:00Z")];
    if let Some(r) = s.review.as_mut() {
        r.outcome = None;
        let mut v2 = review_got();
        v2.guide.head = "e7f8a9b0c1".into();
        v2.guide.revision = Some(2);
        v2.versions = both.clone();
        r.newer = Some(v2);
        if let Some(g) = r.got.as_mut() {
            g.versions = both;
        }
    }
}

/// v2 loaded: "v2 of 2 · ‹ Older", the comments made on v1 listed on the cover.
pub fn review_v2(s: &mut App) {
    review_working(s);
    if let Some(r) = s.review.as_mut() {
        r.outcome = None;
        r.full = false;
        r.step = crate::review::Step::Overview;
        r.head = Some("e7f8a9b0c1".into());
        if let Some(g) = r.got.as_mut() {
            g.guide.head = "e7f8a9b0c1".into();
            g.guide.revision = Some(2);
            g.guide.created_at = "2026-11-25T09:10:00Z".into();
            g.versions = vec![review_version(1, "9d04e77c21", "2026-11-24T17:20:00Z"), review_version(2, "e7f8a9b0c1", "2026-11-25T09:10:00Z")];
            g.state.verdict = None;
        }
    }
}

/// The agent view with a review request: Review on the needs-you item and on board-3's row.
pub fn needs_review(s: &mut App) {
    agent(s);
    review_need(s);
    s.thread = None;
    s.inspector.set_open(false);
}

/// An MCP URL elicitation answered with "Open approval": the card waits for the decision in the browser.
pub fn needs_elicitation(s: &mut App) {
    agent(s);
    let status = s.status.as_mut().expect("agent() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(json!([
        { "id": "n-elicit", "text": "Linear asks you to approve access to your workspace", "threadId": "board-3",
          "link": "https://linear.app/oauth/authorize?client_id=demo", "askedAt": "2026-11-24T17:40:00Z",
          "elicitation": { "threadId": "board-3", "server": "linear", "mode": "url" },
          "options": [ { "label": "Open approval", "openLink": true, "recommended": true }, { "label": "Decline" } ],
          "answer": { "option": "Open approval", "answeredAt": "2026-11-24T17:41:00Z", "messageId": "e-1", "by": "helm-app" } }
    ]))
    .unwrap();
    s.thread = None;
    s.inspector.set_open(false);
}

/// Computer use: a thread asks to drive the computer through cua-driver; the inline approval card
/// pinned over the Orchestrator's composer with "Allow for 15 min" and "Deny" as buttons in place.
pub fn needs_computer(s: &mut App) {
    dispatch(s);
    let status = s.status.as_mut().expect("dispatch() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(json!([
        { "id": "n-computer", "text": "Attach demo video wants to use your computer (screenshot)", "threadId": "board-3",
          "askedAt": "2026-11-24T17:40:00Z",
          "context": "It sees your screen and acts in your apps through cua-driver, your logged-in Chrome included, for 15 minutes or until its run ends. Stop ends it at once.",
          "computer": { "threadId": "board-3", "tool": "screenshot" }, "allowText": false,
          "options": [ { "label": "Allow for 15 min" }, { "label": "Deny" } ] }
    ]))
    .unwrap();
}

/// Computer use: a thread holds the screen lease; the strip over the composer with Stop.
pub fn computer_lease(s: &mut App) {
    dispatch(s);
    s.computer.lease = serde_json::from_value(json!({
        "threadId": "board-3", "agentId": "board", "threadName": "Attach demo video",
        "grantedAt": "2026-11-24T17:41:00Z", "expiresAt": "2026-11-24T17:56:00Z", "itemId": "n-computer"
    }))
    .unwrap();
}

/// Agent avatars: every costume helmd's keyword map gives (`src/store/avatar.ts`) as pixel
/// characters in the sidebar, two agents working (arm tap and blink), one rerolled (seed 2); the
/// agent view of a working one.
pub fn avatars_pixel(s: &mut App) {
    crate::avatar::set_style(crate::avatar::Style::Pixel);
    dispatch(s);
    let roster: [(&str, &str, &str, u32, u32, u32); 16] = [
        ("agent", "antenna", "gear", 200, 0, 0),
        ("assistant", "hair", "tie", 30, 0, 0),
        ("bark", "dogears", "none", 25, 0, 0),
        ("cad", "goggles", "cube", 170, 0, 0),
        ("cantrip", "wizard", "star", 270, 0, 0),
        ("computer", "monitor", "none", 140, 0, 0),
        ("effect-rune", "hood", "rune", 300, 0, 0),
        ("Helm", "captain", "wheel", 215, 0, 2),
        ("maintainer", "hardhat", "wrench", 45, 0, 0),
        ("malleable", "blob", "none", 330, 2, 0),
        ("obsidian", "hood", "gem", 255, 0, 0),
        ("plato", "laurel", "scroll", 50, 0, 0),
        ("podcast-systems", "phones", "mic", 350, 0, 1),
        ("ratchet", "mohawk", "gear", 20, 0, 0),
        ("warp", "spiky", "tie", 190, 0, 0),
        ("workspace", "beanie", "wrench", 100, 0, 0),
    ];
    let agents: Vec<_> = roster
        .iter()
        .map(|&(name, hat, item, hue, seed, running)| {
            json!({ "agentId": name.to_lowercase(), "name": name, "state": "active", "running": running, "needsInput": 0,
                    "agentThreadState": "idle", "avatar": { "kind": "procedural", "seed": seed, "traits": { "hat": hat, "item": item, "hue": hue } },
                    "digest": { "headline": format!("{hat} · {item}"), "needsYou": [], "inProgress": [], "done": [], "updatedAt": "" } })
        })
        .collect();
    if let Some(st) = s.status.as_mut() {
        st.agents = serde_json::from_value(json!(agents)).unwrap();
    }
    s.view = View::Agent("helm".into());
}
/// The character creator and gallery for Helm (its settings' "Browse gallery…"): the draft with
/// a few creator traits set, many seeds of it, random remixes and every agent.
pub fn characters(s: &mut App) {
    avatars_pixel(s);
    s.open_characters("helm", View::AgentSettings("helm".into()));
    s.characters.traits.face = "happy".into();
    s.characters.traits.hair = "silver".into();
    s.characters.traits.body = "cape".into();
}

/// The creator with the Hat dropdown open and the preview in its working loop.
pub fn characters_creator(s: &mut App) {
    characters(s);
    s.characters.working = true;
    s.characters.open = Some("hat");
}

/// An agent's settings with its Character section: the character large and moving, the creator's
/// dropdowns, Reroll, Save and "Browse gallery…", a hat picked but not saved yet.
pub fn agent_settings_character(s: &mut App) {
    agent_settings(s);
    crate::avatar::set_style(crate::avatar::Style::Pixel);
    s.agent_settings.saved = None;
    s.characters.fill("board", s.status.as_ref());
    s.characters.traits.hat = "wizard".into();
}

/// The creator for warp's character (hard hat, shades, slim, classic, seed 26) holding the phone, working.
pub fn agent_settings_character_phone(s: &mut App) {
    agent_settings_character(s);
    s.characters.seed = 26;
    s.characters.working = true;
    s.characters.traits = crate::avatar::Traits {
        hat: "hardhat".into(),
        item: "phone".into(),
        hue: 190.0,
        face: "shades".into(),
        body: "slim".into(),
        ..Default::default()
    };
}

/// Settings opened at Appearance: the avatar style and the Characters… entry.
pub fn settings_appearance(s: &mut App) {
    settings(s);
    crate::avatar::set_style(crate::avatar::Style::Pixel);
}

pub fn avatars_letters(s: &mut App) {
    crate::avatar::set_style(crate::avatar::Style::Letter);
    dispatch(s);
}

/// Agents sorted by recent activity (the default): Ops, then Docs, then Board; the sort button
/// is in the Agents header.
pub fn agents_recent(s: &mut App) {
    dispatch(s);
    if let Some(st) = s.status.as_mut() {
        for (i, c) in st.agents.iter_mut().enumerate() {
            c.last_activity_at = Some(["2026-11-24T17:00:00Z", "2026-11-24T17:20:00Z", "2026-11-24T17:40:00Z"][i % 3].into());
        }
    }
    s.reorder_agents(true);
}

/// Pull requests (`Digest.pullRequests`): chips in the sidebar rows (Board: review comments and
/// ready to merge; Docs: a draft), on Board's reply that names #418, and the two needs-you items
/// they raised in the feed, with Ask Board to address / Checks / Review guide / Not now.
pub fn pulls(s: &mut App) {
    use crate::activity::{format_iso_ms, now_ms};
    connected(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let pr = |n: u64, title: &str, thread: &str, attention: &str, extra: serde_json::Value| {
        let mut v = json!({ "repo": "acme/shop", "number": n, "url": format!("https://github.com/acme/shop/pull/{n}"), "title": title,
            "threadId": thread, "via": "tool", "state": "open", "draft": false, "attention": attention, "registeredAt": ago(86_400), "polledAt": ago(120) });
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        v
    };
    let changes =
        pr(418, "Fix flaky checkout test", "board-3", "changes", json!({ "checks": "passing", "review": "changes", "unresolvedThreads": 3 }));
    let merge =
        pr(421, "Upgrade react-day-picker to v9", "board-4", "merge", json!({ "checks": "passing", "review": "approved", "mergeable": "clean" }));
    let merged = pr(412, "Remove the unused feature flag", "", "merged", json!({ "state": "merged", "closedAt": ago(7200) }));
    let item = |id: &str, p: &serde_json::Value, text: &str, extra: serde_json::Value| {
        let mut v = json!({ "id": id, "text": text, "link": p["url"], "threadId": p["threadId"], "askedAt": ago(600),
            "pullRequest": { "repo": p["repo"], "number": p["number"], "url": p["url"], "attention": p["attention"], "title": p["title"], "threadId": p["threadId"] } });
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        v
    };
    let ask = json!({
        "options": [{ "label": "Ask Board to address", "description": "Sends the open review threads to the agent, which hands the fixes to its thread.", "recommended": true }],
        "context": "- tests/e2e/checkout.spec.ts:42 @maya: Retrying the submit hides real failures; wait for the iframe instead?\n- tests/e2e/checkout.spec.ts:57 @maya: This timeout is 30s, the suite default is 10s.\n- playwright.config.ts:12 @sam: Why bump retries globally?"
    });
    let items = json!([
        item("n-pr1", &changes, "PR #418 \"Fix flaky checkout test\": 3 review comments", ask),
        item("n-pr2", &merge, "PR #421 \"Upgrade react-day-picker to v9\" is approved and ready to merge", json!({}))
    ]);
    let status = s.status.as_mut().expect("connected() sets status");
    status.agents[0].digest.needs_you = serde_json::from_value(items.clone()).unwrap();
    status.agents[0].digest.pull_requests = serde_json::from_value(json!([changes, merge, merged])).unwrap();
    status.agents[1].digest.pull_requests = serde_json::from_value(json!([{
        "repo": "acme/site", "number": 67, "url": "https://github.com/acme/site/pull/67", "title": "Install guide for 0.2", "threadId": "docs-2",
        "via": "detected", "state": "open", "draft": true, "checks": "pending", "attention": "draft", "registeredAt": ago(3600) }]))
    .unwrap();
    s.items = serde_json::from_value(json!([
        { "entryId": "q1", "timestamp": ago(900), "role": "helm", "customType": "helm-reply", "text": "Board: …",
          "details": { "agentId": "board", "agentName": "Board", "threadId": "board-agent", "seq": 88,
                       "text": "Thread `board-3` opened PR #418 for the flaky checkout test; CI is green. I'll watch it for review comments." } },
        { "entryId": "q2", "timestamp": ago(600), "role": "helm", "customType": "helm-needs-you", "text": "Board needs you",
          "details": { "agentId": "board", "agentName": "Board", "seq": 89, "added": ["n-pr1", "n-pr2"], "items": items } }
    ]))
    .unwrap();
}

/// Park an open needs-you item as sample data: parked `secs` ago.
pub(crate) fn park(s: &mut App, agent_id: &str, item_id: &str, secs: i64) {
    use crate::activity::{format_iso_ms, now_ms};
    let at = format_iso_ms(now_ms() - secs * 1000);
    let status = s.status.as_mut().expect("status");
    let agent = status.agents.iter_mut().find(|a| a.agent_id == agent_id).expect("agent");
    agent.digest.needs_you.iter_mut().find(|i| i.id == item_id).expect("item").parked_at = Some(at);
}

/// The agent pane with a two-line needs-you item that has a task label and a review link: its
/// label, Review, Answer and Park share one line inside the row.
pub fn agent_need_review(s: &mut App) {
    needs(s);
    s.close_need();
    let board = &mut s.status.as_mut().expect("status").agents[0];
    board.digest.needs_you = serde_json::from_value(json!([
        { "id": "n1", "text": "Merge the Telos CLI framework, shell runner and calculator example? CI is green and the diff is small.",
          "threadId": "board-3", "link": "helm://review/board-3", "askedAt": "2026-11-24T17:00:00Z" }
    ]))
    .unwrap();
    s.select(crate::state::View::Agent("board".into()));
}

/// The tray with one item parked: "2 need your call" counts the others and the parked one is not
/// in the tray at all; it is on its agent's page, and a ring marks the agent's sidebar row.
pub fn admiral_parked(s: &mut App) {
    admiral_busy(s);
    park(s, "billing", "n2", 2 * 3600 + 5 * 60);
}

/// The sidebar's marks: Board waits on you (yellow dot), Billing has only a parked item (ring),
/// Ops waits and has one parked (ring behind the yellow dot), Mobile went quiet (grey dot).
pub fn sidebar_marks(s: &mut App) {
    admiral_parked(s);
    // Billing: nothing runs, so the ring is its only mark.
    let billing = s.status.as_mut().expect("status").agents.iter_mut().find(|a| a.agent_id == "billing").expect("billing");
    billing.running = 0;
    billing.agent_thread_state = "idle".into();
    let ops = s.status.as_mut().expect("status").agents.iter_mut().find(|a| a.agent_id == "ops").expect("ops");
    ops.digest
        .needs_you
        .push(serde_json::from_value(json!({ "id": "n3b", "text": "Rotate the staging deploy key?", "askedAt": "2026-11-24T17:00:00Z" })).unwrap());
    park(s, "ops", "n3b", 3600);
}

/// An agent pane's Needs you with one item parked: the Parked section under Needs you.
pub fn agent_parked(s: &mut App) {
    needs(s);
    s.close_need();
    park(s, "board", "n1", 3 * 3600);
    s.select(crate::state::View::Agent("board".into()));
}

/// Orchestrator on a busy day: five agents, a few days of exchanges with many routine
/// acknowledgements (they fold, `fold.rs`), a merge-ready PR, an open question with options, a
/// proposed command, a thread that started two days ago and went quiet, and three running
/// threads. The sidebar rows lead with each agent's state; the needs-you tray is compact.
pub fn admiral_busy(s: &mut App) {
    use crate::activity::{ThreadActivity, format_iso_ms, now_ms};
    connected(s);
    let now = now_ms();
    let ago = |secs: i64| format_iso_ms(now - secs * 1000);
    let (m, h, d) = (60, 3600, 86_400);
    let ag = |id: &str,
              name: &str,
              alias: &str,
              running: u32,
              needs: u32,
              headline: &str,
              needs_you: serde_json::Value,
              prog: serde_json::Value,
              done: serde_json::Value| {
        json!({ "agentId": id, "name": name, "alias": alias, "state": "active", "running": running, "needsInput": needs, "agentThreadState": if running > 0 { "running" } else { "idle" },
                "digest": { "headline": headline, "needsYou": needs_you, "inProgress": prog, "done": done, "updatedAt": ago(10 * m) } })
    };
    let status: StatusResult = serde_json::from_value(json!({
        "daemon": { "pid": 4242, "version": "0.1.0", "home": "/Users/you/.helm" },
        "headSeq": 220,
        "counts": { "agents": 5, "threads": 14, "running": 3, "needsInput": 3, "waiting": 0, "processes": 3 },
        "usage": { "turns": 141, "inputTokens": 2912000, "outputTokens": 140100, "costUsd": 9.87, "subscriptionUsd": 9.1 },
        "agents": [
            ag("board", "Board", "b", 1, 1, "Flaky e2e fix is green and waiting on your merge",
               json!([{ "id": "n1", "text": "Merge board-3 (fix flaky checkout test)? CI is green.", "threadId": "board-3", "askedAt": ago(2 * h + 20 * m),
                        "source": { "threadId": "board-agent", "replySeq": 90 } }]),
               json!([{ "id": "p1", "text": "Upgrading the date picker", "threadId": "board-4" }]),
               json!([{ "id": "d1", "text": "Removed the unused feature flag" }])),
            ag("billing", "Billing", "bl", 1, 1, "Refund flow blocked on one decision",
               json!([{ "id": "n2", "text": "Should refunds over $500 need a second approver?", "threadId": "billing-3", "askedAt": ago(5 * h + 10 * m),
                        "source": { "threadId": "billing-agent", "replySeq": 50 },
                        "options": [{ "label": "Yes, require approval", "recommended": true }, { "label": "No, log only" }], "allowText": true }]),
               json!([{ "id": "p3", "text": "Split the invoice service", "threadId": "billing-3" }]), json!([])),
            ag("docs", "Docs", "d", 1, 0, "Rewriting the install guide for 0.2", json!([]),
               json!([{ "id": "p2", "text": "Install guide", "threadId": "docs-2" }]), json!([])),
            ag("mobile", "Mobile", "mo", 0, 0, "Push notification rework started Mon", json!([]),
               json!([{ "id": "p4", "text": "Push notification rework", "threadId": "mobile-2" }]), json!([])),
            ag("ops", "Ops", "o", 0, 1, "Node 24 rollout done", json!([{ "id": "n3", "text": "Deploy the CI image to prod runners? (proposed: ./scripts/roll.sh prod)", "askedAt": ago(2 * h + 20 * m),
                        "source": { "threadId": "ops-agent", "replySeq": 100 }, "command": { "id": "c1", "command": "./scripts/roll.sh prod", "title": "Roll CI image", "cwd": "~/code/ops" } }]), json!([]),
               json!([{ "id": "d3", "text": "Bumped Node to 24 in CI" }]))
        ]
    }))
    .unwrap();
    s.status = Some(status);
    s.reorder_agents(true);
    let routed = |id: &str, t: i64, mid: &str, text: &str, agent: &str, name: &str| {
        json!({ "entryId": id, "timestamp": ago(t), "role": "helm", "customType": "helm-routed", "text": format!("→ {name}"),
        "details": { "messageId": mid, "text": text, "agentId": agent, "agentName": name, "step": "address", "delivery": "queue" } })
    };
    // Each reply's seq is its pair's number × 10; the needs-you items above name theirs (`replySeq`).
    let reply = |id: &str, t: i64, mid: &str, agent: &str, name: &str, thread: &str, text: &str| {
        let seq = id[1..].parse::<i64>().unwrap() * 10;
        json!({ "entryId": id, "timestamp": ago(t), "role": "helm", "customType": "helm-reply", "text": format!("{name}: …"),
        "details": { "agentId": agent, "agentName": name, "threadId": thread, "seq": seq, "inReplyTo": mid, "text": text } })
    };
    let pair = |n: &str, t: i64, agent: &str, name: &str, thread: &str, ask: &str, ans: &str| {
        vec![
            routed(&format!("r{n}"), t, &format!("m{n}"), ask, agent, name),
            reply(&format!("a{n}"), t - 30, &format!("m{n}"), agent, name, thread, ans),
        ]
    };
    let mut feed: Vec<serde_json::Value> = Vec::new();
    feed.extend(pair("1", 30 * h, "ops", "Ops", "ops-agent", "bump node to 24 in CI", "Done: Node 24 in CI, PR #77 merged."));
    feed.extend(pair("2", 29 * h, "docs", "Docs", "docs-agent", "thanks", "Anytime."));
    feed.extend(pair("3", 27 * h, "board", "Board", "board-agent", "remove the unused feature flag", "Removed `checkout_v1`, PR #412 merged."));
    feed.extend(pair(
        "4",
        2 * d + 2 * h,
        "mobile",
        "Mobile",
        "mobile-agent",
        "start on the push notification rework",
        "Started thread `mobile-2` for the push notification rework. I'll report back when the first pass is up.",
    ));
    feed.extend(pair(
        "5",
        6 * h + 10 * m,
        "billing",
        "Billing",
        "billing-agent",
        "split the invoice service, keep the public API",
        "Started `billing-3`: splitting `InvoiceService` into `Invoicing` and `Refunds`.",
    ));
    feed.extend(pair("6", 100 * m, "billing", "Billing", "billing-agent", "ok", "👍"));
    feed.extend(pair("7", 2 * h, "ops", "Ops", "ops-agent", "pushed?", "Yes."));
    feed.extend(pair("8", 110 * m, "docs", "Docs", "docs-agent", "thanks", "Anytime."));
    feed.extend(pair("9", 3 * h, "board", "Board", "board-agent", "the checkout e2e keeps failing on CI, can you look?", "Found it: the test raced the **payment iframe**. Thread `board-3` fixed it on `helm/board-3` (waits for `load`, retries once). CI passed three times. Merge it?"));
    feed.extend(pair(
        "10",
        2 * h + 20 * m,
        "ops",
        "Ops",
        "ops-agent",
        "can you roll the CI image to prod too?",
        "Proposed `./scripts/roll.sh prod`; it needs your go-ahead.",
    ));
    feed.extend(pair("11", 80 * m, "docs", "Docs", "docs-agent", "done?", "Not yet: the install guide still needs the mise section."));
    feed.extend(pair("12", 40 * m, "billing", "Billing", "billing-agent", "thx", "👍"));
    feed.extend(pair(
        "13",
        12 * m,
        "docs",
        "Docs",
        "docs-agent",
        "@docs mention the new mise tasks too",
        "Added a **mise tasks** section to the install guide draft; building the preview now.",
    ));
    s.items = serde_json::from_value(serde_json::Value::Array(feed)).unwrap();
    let act = |tid: &str, agent: &str, role: &str, name: &str, state: &str, start: i64, doing: &str| {
        json!({ "threadId": tid, "agentId": agent, "role": role, "name": name, "state": state,
        "runStartedAt": ago(start), "doing": doing, "doingSince": ago(20), "toolCalls": 12, "costUsd": 0.5, "recent": [] })
    };
    let acts = vec![
        act("board-4", "board", "thread", "Upgrade the date picker", "running", 734, "running npm test -- date-picker"),
        act("docs-2", "docs", "thread", "Install guide for 0.2", "running", 41 * 60, "writing the mise section"),
        act("billing-3", "billing", "thread", "Split the invoice service", "running", 6 * 3600, "editing src/refunds.ts"),
    ];
    s.activity = serde_json::from_value::<Vec<ThreadActivity>>(json!(acts)).unwrap();
    if let Some(st) = s.status.as_mut() {
        for a in st.agents.iter_mut() {
            a.last_activity_at = Some(ago(if a.agent_id == "mobile" { 2 * d + 2 * h } else { 20 * m }));
        }
    }
}

// ---- The status ribbon (`ribbon.rs`): one scene per status, collapsed and expanded, and two at once.

/// A restart waits for two threads; the new code is four commits.
pub fn ribbon_restart(s: &mut App) {
    agent(s);
    let status = s.status.as_mut().expect("agent() sets status");
    status.daemon.version = "0.9.0".into();
    status.daemon.pending_restart = Some(
        serde_json::from_value(json!({
            "reason": "new code 3a0d4a1..f9f83b8", "since": "2026-11-24T17:30:00Z",
            "waitingFor": ["cantrip-2 (tool call)", "helm-agent (turn running)"], "phase": "pausing", "pausing": 0,
            "changes": { "from": "3a0d4a1c9e", "to": "f9f83b8d21", "moreCommits": 2, "commits": [
                { "hash": "f9f83b8", "subject": "Activity summaries via Haiku" }, { "hash": "b810d8e", "subject": "Video spike" }
            ], "files": ["src/daemon/supervisor/index.ts"] }
        }))
        .unwrap(),
    );
}

pub fn ribbon_restart_open(s: &mut App) {
    ribbon_restart(s);
    s.ribbon_open = true;
}

/// helmd does not know a method the app calls: it is older than the app.
pub fn ribbon_mismatch(s: &mut App) {
    agent(s);
    s.dispatch_error = Some(crate::state::HELMD_OLDER.into());
}

pub fn ribbon_mismatch_open(s: &mut App) {
    ribbon_mismatch(s);
    s.ribbon_open = true;
}

pub fn ribbon_offline(s: &mut App) {
    agent(s);
    s.link = Link::Connecting { detail: "helmd is not answering (No such file or directory)".into() };
}

pub fn ribbon_offline_open(s: &mut App) {
    ribbon_offline(s);
    s.ribbon_open = true;
}

pub fn ribbon_login(s: &mut App) {
    agent(s);
    expired_main(s);
}

pub fn ribbon_login_open(s: &mut App) {
    ribbon_login(s);
    s.ribbon_open = true;
}

/// A new build is installed and waits for a quiet moment.
pub fn ribbon_update(s: &mut App) {
    agent(s);
    s.reload.ready = true;
    s.reload.waiting = Some("you are typing");
}

pub fn ribbon_update_open(s: &mut App) {
    ribbon_update(s);
    s.ribbon_open = true;
}

/// Offline, an expired login and a pending restart at once: offline leads, "+2".
pub fn ribbon_two(s: &mut App) {
    ribbon_restart(s);
    expired_main(s);
    s.link = Link::Failed { error: "spawn helm ENOENT".into(), command: "helm daemon start".into() };
}

pub fn ribbon_two_open(s: &mut App) {
    ribbon_two(s);
    s.ribbon_open = true;
}

/// The needs-you visitors (`visitor.rs`), drawn in the window instead of their own overlays.
fn visitors(s: &mut App, n: usize, more: usize, hover: bool) {
    use crate::visitor::{
        lineup::Need,
        stage::{Look, Stage},
    };
    let people = [
        ("warp", "Merge the overlay spike into main? CI is green and the review guide is up."),
        ("scout", "Which display should the visitors use when the laptop lid is closed?"),
        ("bark", "Approve: npm publish --tag next"),
    ];
    let mut stages: Vec<Stage> = people[..n]
        .iter()
        .enumerate()
        .map(|(i, (name, text))| {
            let need = Need {
                agent_id: (*name).into(),
                item_id: format!("n{i}"),
                agent: (*name).into(),
                text: (*text).into(),
                spec: crate::avatar::Spec::named(name),
            };
            let mut st = Stage::new(None, need, Look::Sit);
            st.hover = hover && i == 0;
            st
        })
        .collect();
    if more > 0
        && let Some(first) = stages.first()
    {
        stages.push(Stage::new(None, first.need.clone(), Look::Pill { more }));
    }
    s.visitors.scene = Some(stages);
}

/// One agent needs you: it sits in the corner and waits.
pub fn visitor_one(s: &mut App) {
    visitors(s, 1, 0, false);
}

/// Three in line and two more behind the pill.
pub fn visitor_three_more(s: &mut App) {
    visitors(s, 3, 2, false);
}

/// The pointer over the first: its bubble and ×.
pub fn visitor_bubble(s: &mut App) {
    visitors(s, 2, 0, true);
}
