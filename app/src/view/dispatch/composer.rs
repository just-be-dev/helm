//! Orchestrator pane: the composer, its attachment chips and the @mention popup.

use crate::attach;
use crate::compose_markdown;
use crate::mention::{Address, RowKind};
use crate::state::{App, View};
use crate::ui::{self};
use crate::view::PLUS;
use crate::view::dot;
use rune::{Align, El, Side, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, PopupItem, PopupList, TextArea, glyphs};

pub(crate) fn composer(s: &App, k: &Kit, placeholder: &str) -> El {
    let disabled = !s.connected();
    let area = TextArea::new(&s.draft)
        .label("Message")
        .placeholder(placeholder.to_string())
        .plain()
        .width(None)
        .auto_grow(1, 8)
        .scroll_bar(true)
        .disabled(disabled)
        .on_edit(|s: &mut App| &mut s.draft)
        .on_submit(|s: &mut App, tx: &mut Tx| s.submit(tx))
        .on_key(|s: &mut App, ev, _| s.mention_key(ev) || s.path_key(ev) || compose_markdown::enter(&mut s.draft, ev))
        .on_input_paste(|s: &mut App, content, _| s.paste(content));
    let field = compose_markdown::styled(area, k, &s.draft.text).build(k).key("composer-field");
    // A reply goes to its card's agent without `/to`, which carries the mode.
    let steers = matches!(&s.view, View::Agent(id) if s.agent_runs(id)) && s.reply_target.is_none();
    let mut actions = row().w_full().px(10.0).pb(8.0).gap(8.0).center_y();
    if let Some(err) = &s.attachments.error {
        actions = actions.child(text(err.clone()).key("composer-attach-error").font(k.ty.small).color(k.c.warning.icon).grow(1.0).shrink());
    } else if let Some(err) = s.dispatch_error.as_ref().filter(|_| !s.helmd_older()) {
        actions = actions.child(text(err.clone()).key("composer-error").font(k.ty.small).color(k.c.danger.icon).grow(1.0).shrink());
        if s.connected() && s.dispatch.status != "ready" {
            actions = actions.child(
                Button::new("Retry")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.retry_dispatch())
                    .build(k)
                    .key("retry"),
            );
        }
    } else if let Some(n) = s.notice.as_ref().filter(|n| n.is_error()) {
        // A failure stays until dismissed (`notice.rs`).
        actions = actions.child(crate::notice::line(k, "composer-notice", n, |s: &mut App| s.dismiss_notice()));
        actions = actions.child(el().grow(1.0));
    } else if let Some(address) = s.mention_address() {
        // A complete leading `@name` or mentions anywhere: where it goes, or that sending creates an agent.
        let (hint, color) = match address {
            Address::Match(name) => (format!("→ {name}"), k.c.text_accent),
            Address::Create(name) => (format!("creates captain “{name}”"), k.c.warning.icon),
            Address::Archived(name) => (format!("@{name} is archived: /agent unarchive it first"), k.c.danger.icon),
            Address::Ambiguous { ids, .. } => (format!("matches {}: Helm will ask which", ids.join(", ")), k.c.warning.icon),
            Address::Several(names) => (format!("mentions {}: Admiral decides", names.join(", ")), k.c.warning.icon),
        };
        actions = actions.child(ui::line(text(hint).key("composer-address").font(k.ty.small).color(color)).grow(1.0).shrink());
        if let Some(Address::Ambiguous { name, .. }) = s.mention_address() {
            // Third choice next to the matches: a new agent by the typed name (`App::create_agent_named`).
            actions = actions.child(
                Button::new(format!("Create agent “{name}”"))
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .disabled(s.sending)
                    .on_press(move |s: &mut App| s.create_agent_named(name.clone()))
                    .build(k)
                    .key("composer-create-agent"),
            );
        }
    } else if let Some(n) = &s.notice {
        // "Sent to Board.": a few seconds, then the usual hint again (`notice.rs`).
        actions = actions.child(crate::notice::line(k, "composer-notice", n, |s: &mut App| s.dismiss_notice()));
        actions = actions.child(el().grow(1.0));
    } else {
        let hint = match &s.view {
            View::Agent(id) if steers => s.steer.mode(&crate::steer::agent_target(id)).hint().to_string(),
            View::Agent(id) => format!("sends /to {id}"),
            View::Dispatch => s.dispatch.status_lines.get("helm-router").cloned().unwrap_or_default(),
            View::AgentSettings(id) | View::Characters(id) => format!("sends /to {id}"),
            View::Settings | View::Costs => String::new(),
        };
        actions = actions.child(text(hint).font(k.ty.small).color(k.c.text_faint).truncate().grow(1.0).shrink());
    }
    if s.dispatch.busy && s.view == View::Dispatch {
        actions = actions.child(
            Button::new("Stop Admiral")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App| s.abort())
                .build(k)
                .key("composer-stop"),
        );
    }
    if let View::Agent(id) = &s.view
        && steers
    {
        actions = actions.child(crate::steer::mode_trigger(s, k, &crate::steer::agent_target(id)));
    }
    let empty = s.draft.text.trim().is_empty() && s.attachments.is_empty() && s.file_refs.is_empty();
    actions = actions.child(
        Button::new(if s.sending { "Sending…" } else { "Send" })
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Small)
            .disabled(empty || disabled || s.sending)
            .on_press(|s: &mut App, tx: &mut Tx| s.submit(tx))
            .build(k)
            .key("composer-send"),
    );
    let mut boxed = col()
        .key("composer")
        .role("group")
        .label("Composer")
        .w_full()
        .max_w(820.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, if s.drop_over { k.c.border_focus } else { k.c.border_base })
        .radius(k.radius.lg);
    if let Some(chip) = reply_chip(s, k) {
        boxed = boxed.child(chip);
    }
    if let Some(chips) = attachment_chips(s, k) {
        boxed = boxed.child(chips);
    }
    if let Some(pills) = file_pills(s, k) {
        boxed = boxed.child(pills);
    }
    boxed = boxed.child(field).child(actions);
    col().key("composer-drop").w_full().items_center().px(20.0).pb(16.0).pt(8.0).child(boxed)
}

/// A pane holding the composer: files dropped anywhere on it go to the composer (images as
/// attachments, anything else as a path pill), and the composer is highlighted while dragging.
pub(crate) fn drop_target(pane: El) -> El {
    pane.on_drop_files(|s: &mut App, files, _| s.attach_files(files)).on_drop_hover(|s: &mut App, over, _| s.drop_over = over)
}

/// The card the next message replies to (Reply): "↩ Replying to Board: “quote”", with × to clear it.
fn reply_chip(s: &App, k: &Kit) -> Option<El> {
    let t = s.reply_target.as_ref()?;
    let name = if t.agent_name.is_empty() { t.agent_id.clone() } else { t.agent_name.clone() };
    let quote = if t.quote.is_empty() { String::new() } else { format!(": “{}”", crate::view::text::one_line(&t.quote, 120)) };
    let remove = IconButton::new(&glyphs::CLOSE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Stop replying to this message")
        .help("Not a reply (keeps the @address)")
        .on_press(|s: &mut App| s.clear_reply())
        .build(k)
        .key("composer-reply-clear");
    let chip = row()
        .key("composer-reply")
        .role("group")
        .label(format!("Replying to {name}{quote}"))
        .w_full()
        .gap(6.0)
        .py(2.0)
        .pl(10.0)
        .pr(2.0)
        .radius(8.0)
        .center_y()
        .fill(k.c.surface_weak)
        .border(1.0, k.c.border_weak)
        .child(text("↩").font(k.ty.small).color(k.c.text_accent))
        .child(ui::line(text(format!("Replying to {name}{quote}")).font(k.ty.small).color(k.c.text_muted)).grow(1.0).shrink())
        .child(remove);
    Some(row().w_full().px(10.0).pt(10.0).child(chip))
}

/// The images waiting in the composer: thumbnails above the field, each with a remove button.
fn attachment_chips(s: &App, k: &Kit) -> Option<El> {
    if s.attachments.is_empty() {
        return None;
    }
    let mut r = row().key("composer-attachments").role("list").label("Attached images").w_full().gap(8.0).px(10.0).pt(10.0).flex_wrap();
    for a in &s.attachments.items {
        let key = a.key;
        let what = attach::describe(Some(&a.name), a.pixel_size());
        let thumb = el()
            .key(format!("attachment-{key}-thumb"))
            .size(attach::THUMB, attach::THUMB)
            .radius(8.0)
            .fill(k.c.surface_weak)
            .border(1.0, k.c.border_weak)
            .pixels_fit(&a.thumb, rune::SurfaceFit::Fill)
            .role("button")
            .label(format!("Open image {what}"))
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .help(format!("{what} · {} · {}", attach::size_label(a.bytes.len()), crate::lightbox::ENLARGE))
            .on_press(move |s: &mut App| s.view_attachment(key));
        let remove = IconButton::new(&glyphs::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(format!("Remove {}", a.name))
            .help("Remove")
            .on_press(move |s: &mut App| s.remove_attachment(key))
            .build(k)
            .key(format!("attachment-{key}-remove"));
        let chip = row()
            .key(format!("attachment-{key}"))
            .role("listitem")
            .max_w(240.0)
            .shrink()
            .gap(6.0)
            .padding(4.0)
            .pr(2.0)
            .radius(10.0)
            .center_y()
            .fill(k.c.surface_weak)
            .border(1.0, k.c.border_weak)
            .child(thumb)
            .child(
                col()
                    .gap(2.0)
                    .w(120.0)
                    .shrink()
                    .child(ui::line(text(a.name.clone()).font(k.ty.small_medium).color(k.c.text_base)))
                    .child(ui::line(text(attach::size_label(a.bytes.len())).font(k.ty.small).color(k.c.text_faint))),
            )
            .child(remove);
        r = r.child(chip);
    }
    Some(r)
}

/// Dropped files that are not images: a pill per path (icon, name, the full path as tooltip, ×).
/// Only the path is sent (`[file] <path>`), never the file.
fn file_pills(s: &App, k: &Kit) -> Option<El> {
    if s.file_refs.is_empty() {
        return None;
    }
    let mut r = row().key("composer-files").role("list").label("Attached files").w_full().gap(6.0).px(10.0).pt(10.0).flex_wrap();
    for (i, path) in s.file_refs.iter().enumerate() {
        let name = path.file_name().map_or_else(|| path.to_string_lossy().into_owned(), |n| n.to_string_lossy().into_owned());
        let full = path.to_string_lossy().into_owned();
        let icon = if path.is_dir() { &glyphs::FOLDER } else { &glyphs::FILE };
        let remove = IconButton::new(&glyphs::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(format!("Remove {name}"))
            .help("Remove")
            .on_press(move |s: &mut App| s.remove_file_ref(i))
            .build(k)
            .key(format!("file-ref-{i}-remove"));
        let pill = row()
            .key(format!("file-ref-{i}"))
            .role("listitem")
            .label(full.clone())
            .help(full)
            .max_w(280.0)
            .shrink()
            .gap(6.0)
            .py(2.0)
            .pl(8.0)
            .pr(2.0)
            .radius(k.radius.lg)
            .center_y()
            .fill(k.c.surface_weak)
            .border(1.0, k.c.border_weak)
            .child(rune::icon(icon, 12.0).color(k.c.icon_muted))
            .child(ui::line(text(name).font(k.ty.small_medium).color(k.c.text_base)).shrink())
            .child(remove);
        r = r.child(pill);
    }
    Some(r)
}

/// The `@` popup above the Orchestrator composer (see `mention.rs`). It takes no focus: the field keeps
/// typing, and its `on_key` moves the highlight, inserts (Tab, Enter) and closes (Esc).
pub(in crate::view) fn mention_popup(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some((query, rows)) = s.mention() else { return };
    let active = s.mention_highlight(&query, rows.len());
    let items: Vec<PopupItem> = rows
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let item = PopupItem::new(i.to_string(), r.label.clone()).description(r.description.clone());
            match r.kind {
                RowKind::Agent { .. } => item,
                RowKind::Create { .. } | RowKind::CreateNew { .. } => item.leading(rune::icon(&PLUS, 14.0).color(k.c.warning.icon)),
                RowKind::Archived { .. } => item.leading(dot(k.c.danger.icon)),
            }
        })
        .collect();
    PopupList::new("mentions", "composer")
        .anchored("composer", Side::Top, Align::Start, 6.0)
        .width(460.0)
        .items(items)
        .active(Some(active))
        .label("Captains")
        .on_active(|s: &mut App, i| s.hover_mention(i))
        .on_choose(|s: &mut App, id, _| s.choose_mention(id.parse().unwrap_or(0)))
        .build(k, layer);
}

static FOLDER: rune::Icon = rune::Icon {
    name: "helm-composer-folder",
    view: 16.0,
    body: r#"<path d="M2.5 4.5C2.5 3.95 2.95 3.5 3.5 3.5H6.3L7.8 5H12.5C13.05 5 13.5 5.45 13.5 6V11.5C13.5 12.05 13.05 12.5 12.5 12.5H3.5C2.95 12.5 2.5 12.05 2.5 11.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

/// The file path popup above any composer (see `paths.rs`), keyed like the `@` popup.
pub(in crate::view) fn path_popup(s: &App, k: &Kit, layer: &mut Vec<El>) {
    if s.mention().is_some() {
        return;
    }
    let Some((query, rows)) = s.path_completion() else { return };
    let active = s.mention_highlight(&query, rows.len());
    let items: Vec<PopupItem> = rows
        .iter()
        .enumerate()
        .map(|(i, e)| {
            if e.dir {
                PopupItem::new(i.to_string(), format!("{}/", e.name)).leading(rune::icon(&FOLDER, 14.0).color(k.c.text_faint))
            } else {
                PopupItem::new(i.to_string(), e.name.clone())
            }
        })
        .collect();
    PopupList::new("paths", "composer")
        .anchored("composer", Side::Top, Align::Start, 6.0)
        .width(460.0)
        .items(items)
        .active(Some(active))
        .label("Files")
        .on_active(|s: &mut App, i| s.hover_path(i))
        .on_choose(|s: &mut App, id, _| s.choose_path(id.parse().unwrap_or(0)))
        .build(k, layer);
}
