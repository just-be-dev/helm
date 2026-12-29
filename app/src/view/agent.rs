//! The agent pane: headline, needs-you, in-progress and done lists, and each thread's row.

use crate::needs;
use crate::protocol::Thread;
use crate::state::{App, DigestTarget, View};
use crate::ui::{self};
use crate::view::agent_name;
use crate::view::dispatch::composer;
use crate::view::dot;
use crate::view::state_color;
use crate::view::text::one_line;
use crate::view::text::usage_money;
use rune::{Color, El, ScrollSpec, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Kit};

pub(super) fn agent_pane(s: &App, k: &Kit, id: &str) -> El {
    let digest = s.status.as_ref().and_then(|st| st.agents.iter().find(|c| c.agent_id == id));
    let detail = s.agents.get(id);
    let mut body = col().key("agent-body").w_full().max_w(820.0).shrink().gap(20.0).px(28.0).py(20.0);

    let name = agent_name(s, id);
    let settings_id = id.to_string();
    let mut head = col().gap(6.0).child(
        row()
            .w_full()
            .gap(10.0)
            .center_y()
            .flex_wrap()
            .child(crate::avatar::avatar_of(s, id, &name, 32.0, k))
            .child(ui::line(text(name.clone()).font(k.ty.body_medium).color(k.c.text_strong)))
            .child(match detail.and_then(|d| d.agent.alias.clone()) {
                Some(alias) => Badge::new(format!("@{alias}")).variant(BadgeVariant::Subtle).build(k),
                None => el(),
            })
            .child(el().grow(1.0))
            .child(
                Button::new("Settings")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App| s.select(View::AgentSettings(settings_id.clone())))
                    .build(k)
                    .key("agent-settings-open"),
            ),
    );
    if let Some(d) = detail {
        head = head.child(crate::purpose::block(s, k, id, &d.agent.purpose));
        let mut meta = vec![d.agent.model.short()];
        // Which account it runs on, once there is more than one (the picker is in its settings).
        if s.profiles.all().len() > 1 || d.agent.profile.is_some() {
            meta.push(crate::profiles::agent_profile_name(&s.profiles, &d.agent));
        }
        if let Some(dir) = &d.agent.project_dir {
            meta.push(dir.clone());
        }
        meta.push(format!("agent {}", d.thread.state_label()));
        head = head.child(text(meta.join(" · ")).font(k.ty.small).color(k.c.text_faint).wrap_anywhere());
    }
    if let Some(live) = digest.and_then(|c| crate::deployments::chips(k, id, &c.digest.deployments)) {
        head = head.child(live);
    }
    if let Some(pulls) = digest.and_then(|c| crate::pulls::chips(k, id, &c.digest.pull_requests)) {
        head = head.child(pulls);
    }
    body = body.child(head);
    if let Some(banner) = crate::lease::banner(s, k, id) {
        body = body.child(banner);
    }
    // Its profile's broken login: the fix, in place.
    body = body.children(crate::login_fix::agent_cards(s, k, id));
    // The agent's own thread (state, cost, last reply) right under the header: the first thing
    // to read. Threads keep their list at the bottom.
    if let Some(d) = detail {
        body = body.child(col().key("agent-thread").gap(6.0).child(label(k, "Captain thread")).child(thread_row(s, k, &d.thread)));
    }
    if let Some(c) = digest {
        let dg = &c.digest;
        if !dg.headline.is_empty() {
            let headline = col()
                .key("agent-headline")
                .gap(4.0)
                .child(label(k, "Headline"))
                .child(crate::links::agent_markdown(s, id, &dg.headline).selectable(true).build(k));
            body = body.child(crate::quote::source(headline, "agent-headline", crate::quote::To::agent(id, &name)));
        }
        if let Some(recent) = crate::recent::section(s, k, id) {
            body = body.child(crate::quote::source(recent, "recent-work", crate::quote::To::agent(id, &name)));
        }
        body = body.child(needs_list(s, k, id, &dg.needs_you));
        if let Some(parked) = parked_list(s, k, id, &dg.needs_you) {
            body = body.child(parked);
        }
        // With tasks (helmd derives "In progress" from them), the Tasks section takes its place.
        if let Some(tasks) = crate::tasks::section(s, k, id) {
            body = body.child(tasks);
        } else {
            body = body.child(digest_list(s, k, id, "In progress", &dg.in_progress, k.c.text_accent, "Nothing in progress."));
        }
        // No "Done" section: finished tasks carry their outcome in the Tasks section, and the
        // digest's done list (outcomes without a task) reaches the pane through Recent work.
    } else if !s.connected() {
        body = body.child(text("Not connected to helmd.").font(k.ty.ui).color(k.c.text_muted));
    }
    if let Some(files) = crate::artifacts::agent_files(s, k, id) {
        body = body.child(files);
    }

    // With tasks, threads are reached through their task rows: the list keeps any
    // thread without a task.
    let tasks = s.tasks.by_agent.get(id);
    let threads: Vec<&Thread> =
        detail.map(|d| d.work_threads.iter().filter(|t| tasks.is_none_or(|ts| !ts.iter().any(|x| x.task.id == t.id))).collect()).unwrap_or_default();
    if !threads.is_empty() {
        let title = format!("Crew ({})", threads.len());
        let mut list = col().key("threads").gap(6.0).child(label(k, &title));
        for t in threads {
            list = list.child(thread_row(s, k, t));
        }
        body = body.child(list);
    }

    let scroll = col()
        .key("agent-scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(body));
    // Its commands that run now: the command dock, as in Orchestrator (`dock.rs`).
    let dock = crate::dock::agent_dock(s, k, id);
    crate::view::drop_target(col().key("agent-pane").w_full().h_full().min_h(0.0).child(scroll).children(dock).child(composer(
        s,
        k,
        &format!("Message {name}"),
    )))
}

/// An agent's needs-you items; each opens the answer panel, and the thread chip of an item about
/// a thread opens that thread.
/// Commands that run or ran are left out (`needs::listed`): a running one is in the dock.
fn needs_list(s: &App, k: &Kit, agent_id: &str, items: &[crate::protocol::DigestItem]) -> El {
    let items: Vec<&crate::protocol::DigestItem> = items.iter().filter(|i| crate::needs::listed(i) && !crate::needs::parked(i)).collect();
    let mut c = col().gap(6.0).child(label(k, "Needs you"));
    if items.is_empty() {
        c = c.child(text("Nothing waits on you.").font(k.ty.ui).color(k.c.text_faint));
    }
    for item in &items {
        c = c.child(need_line(s, k, agent_id, item, false));
    }
    c
}

/// Parked needs-you items: their own section, always open, the same rows muted with Unpark.
fn parked_list(s: &App, k: &Kit, agent_id: &str, items: &[crate::protocol::DigestItem]) -> Option<El> {
    let parked: Vec<&crate::protocol::DigestItem> = items.iter().filter(|i| crate::needs::listed(i) && crate::needs::parked(i)).collect();
    if parked.is_empty() {
        return None;
    }
    let mut c = col().key("agent-parked").gap(6.0).child(label(k, "Parked"));
    for item in parked {
        c = c.child(need_line(s, k, agent_id, item, true));
    }
    Some(c)
}

/// One needs-you row of the agent pane: a click opens the answer panel; *Park* / *Unpark* is inline.
/// `muted`: a parked row.
fn need_line(s: &App, k: &Kit, agent_id: &str, item: &crate::protocol::DigestItem, muted: bool) -> El {
    {
        if let Some(cmd) = &item.command {
            let name = agent_name(s, agent_id);
            return crate::command::card(s, k, &format!("agent-need-{}", item.id), agent_id, &name, &item.id, &item.text, cmd);
        }
        let (cid, iid) = (agent_id.to_string(), item.id.clone());
        let answered = item.answer.is_some();
        let mut line = row()
            .key(format!("agent-need-{}", item.id))
            .role("button")
            .label(format!("Answer: {}", item.text))
            .focusable(true)
            .w_full()
            .gap(8.0)
            .center_y()
            .on_press(move |s: &mut App| s.open_need(&cid, &iid))
            .child(dot(if answered {
                k.c.success.icon
            } else if muted {
                k.c.text_faint
            } else {
                k.c.warning.icon
            }))
            .child(
                text(item.text.clone()).font(k.ty.ui).color(if muted { k.c.text_muted } else { k.c.text_base }).wrap_anywhere().grow(1.0).shrink(),
            );
        // The thread's chip even when a link wins the item's own click (`DigestTarget::of`).
        if let Some(tid) = item.thread_id.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string) {
            let name = s.thread_name(agent_id, &tid);
            let target = DigestTarget::Thread(tid.clone());
            line = line.child(
                row()
                    .key(format!("agent-need-thread-{}", item.id))
                    .role("button")
                    .label(format!("Open crew thread {name}"))
                    .help(format!("Open crew thread {tid}"))
                    .focusable(true)
                    .cursor(rune::Cursor::Pointer)
                    .px(4.0)
                    .radius(4.0)
                    .hover_fill(k.c.surface_raised_hover)
                    .max_w(180.0)
                    .shrink()
                    .on_press(move |s: &mut App| s.open_digest_item(&target))
                    .child(text(name).font(k.ty.small).color(k.c.text_muted).truncate().shrink()),
            );
        }
        if let Some(l) = crate::feed::link_action(s, k, format!("agent-need-link-{}", item.id), item.link.as_deref()) {
            line = line.hover_group().child(crate::feed::header_actions(format!("agent-need-icons-{}", item.id)).child(l));
        }
        if !answered && let Some(tid) = item.link.as_deref().and_then(crate::review::parse_link) {
            let (iid, key) = (item.id.clone(), format!("agent-need-review-{}", item.id));
            line = line.child(crate::review::review_button(k, key, move |s: &mut App| s.open_review(&tid, Some(iid.clone()))));
        }
        if answered {
            let said = if item.elicitation.is_some() {
                needs::WAITING_IN_BROWSER.to_string()
            } else {
                format!("answered: {}", one_line(&needs::answer_text(item), 40))
            };
            line = line.child(text(said).font(k.ty.small).color(k.c.success.icon).truncate().shrink());
        } else {
            if muted {
                let now = needs::now();
                let age = crate::activity::elapsed(item.parked_at.as_deref(), now);
                let said = if age.is_empty() || age == "now" { "parked".to_string() } else { format!("parked {age}") };
                line = line.child(text(said).font(k.ty.small).color(k.c.text_faint).truncate().shrink());
            }
            line = line.child(text("Answer").font(k.ty.small_medium).color(k.c.text_accent));
            // Inline Park / Unpark beside the row's own click (a sibling, so it does not open the panel).
            let park = crate::feed::park_button(s, k, &format!("agent-need-{}", item.id), agent_id, &item.id, muted);
            return need_row(k).child(line.grow(1.0).shrink()).child(park);
        }
        need_row(k).child(line.grow(1.0).shrink())
    }
}

/// The needs-you row's frame: the hover highlight covers the title, its actions and Park, which
/// share one centred line.
fn need_row(k: &Kit) -> El {
    row().w_full().gap(4.0).center_y().px(6.0).py(3.0).radius(6.0).hover_fill(k.c.surface_raised_hover)
}

fn label(k: &Kit, t: &str) -> El {
    text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint)
}

/// In progress (before tasks). An item about a thread opens it on a click; one with only a web link
/// opens that in the browser; the rest are plain lines.
fn digest_list(s: &App, k: &Kit, agent_id: &str, title: &str, items: &[crate::protocol::DigestItem], color: Color, empty: &str) -> El {
    let mut c = col().gap(6.0).child(label(k, title));
    if items.is_empty() && !empty.is_empty() {
        c = c.child(text(empty.to_string()).font(k.ty.ui).color(k.c.text_faint));
    }
    for item in items {
        let mut line = row()
            .key(format!("agent-digest-{}", item.id))
            .w_full()
            .gap(8.0)
            .px(6.0)
            .py(3.0)
            .radius(6.0)
            .child(dot(color).mt(6.0))
            .child(text(item.text.clone()).font(k.ty.ui).color(k.c.text_base).wrap_anywhere().grow(1.0).shrink());
        let Some(target) = DigestTarget::of(item) else {
            c = c.child(line);
            continue;
        };
        let (what, hint) = match &target {
            DigestTarget::Thread(tid) => {
                let name = s.thread_name(agent_id, tid);
                (format!("Open crew thread {name}"), name)
            }
            DigestTarget::Link(url) => (format!("Open {url}"), format!("{} ↗", link_host(url))),
            DigestTarget::Artifact(t) => {
                let title = s.artifacts.known(t).map_or_else(|| t.id.clone(), |a| a.title.clone());
                (format!("Open artifact {title}"), "artifact".to_string())
            }
            DigestTarget::Review(tid) => (format!("Review {}", s.thread_name(agent_id, tid)), "review".to_string()),
        };
        line = line
            .role("button")
            .label(format!("{what}: {}", item.text))
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| s.open_digest_item(&target))
            .child(text(hint).font(k.ty.small).color(k.c.text_muted).truncate().max_w(180.0).shrink());
        c = c.child(line);
    }
    c
}

/// `https://github.com/a/b/pull/3` → `github.com`.
fn link_host(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    rest.split(['/', '?', '#']).next().unwrap_or(rest)
}

fn thread_row(s: &App, k: &Kit, t: &Thread) -> El {
    let id = t.id.clone();
    let selected = s.thread.as_ref().is_some_and(|o| o.id == t.id);
    let mut title = row()
        .gap(8.0)
        .center_y()
        .child(if t.waits() {
            crate::waiting::ring(k, 7.0)
        } else if (t.paused_for_restart.is_some() || t.waiting_for_network.is_some()) && t.state == "interrupted" {
            dot(k.c.text_faint)
        } else {
            dot(state_color(k, &t.state))
        })
        .child(ui::line(text(t.name.clone()).font(k.ty.ui_medium).color(k.c.text_base)));
    if t.role == "agent" {
        title = title.child(Badge::new("agent").variant(BadgeVariant::Subtle).build(k));
    }
    if t.state == "paused" {
        title = title.child(Badge::new("paused").variant(BadgeVariant::Subtle).build(k).key(format!("paused-{}", t.id)));
    }
    title = title
        .child(el().grow(1.0))
        .child(ui::line(text(format!("{} · {}", t.state_label(), usage_money(&t.usage))).font(k.ty.small).color(k.c.text_faint)));
    let sub = t.needs.clone().or_else(|| t.error.clone()).or_else(|| t.last_reply.clone()).or_else(|| t.task.clone()).unwrap_or_default();
    let mut c = col()
        .key(format!("thread-{}", t.id))
        .role("button")
        .label(format!("Open crew thread {}", t.name))
        .focusable(true)
        .w_full()
        .gap(3.0)
        .px(12.0)
        .py(9.0)
        .radius(10.0)
        .fill(if selected { k.c.surface_raised_hover } else { k.c.surface_raised_base })
        .hover_fill(k.c.surface_raised_hover)
        .border(1.0, k.c.border_weak)
        .on_press(move |s: &mut App| s.open_thread(&id))
        .child(title);
    if !sub.is_empty() {
        c = c.child(text(one_line(&sub, 200)).font(k.ty.small).color(k.c.text_muted).truncate());
    }
    let mut meta = vec![t.id.clone(), t.model.short()];
    if let Some(w) = &t.worktree {
        meta.push(w.branch.clone());
    }
    if let Some(kind) = &t.kind {
        meta.push(kind.clone());
    }
    let meta = text(meta.join(" · ")).font(k.ty.small.mono()).color(k.c.text_faint).truncate();
    // A finished branch can be reviewed from its row (guided review, `review.rs`).
    if t.worktree.is_some() && t.role == "thread" && t.state != "running" {
        let rid = t.id.clone();
        let review = crate::review::review_button(k, format!("thread-review-{}", t.id), move |s: &mut App| s.open_review(&rid, None));
        return c.child(row().w_full().gap(8.0).center_y().child(meta.grow(1.0).shrink()).child(review));
    }
    c.child(meta)
}
