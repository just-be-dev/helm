//! The MCP server list shared by an agent's settings (`agent.mcp`) and the Helm-wide Settings
//! section (`settings.mcp`): a summary header that expands ("6 servers · 2 on · 1 overridden"),
//! then one compact row per server (dot, name, transport, an on/off switch). A server this layer
//! does not set follows the layers below it; flipping the switch sets it here ("set here" tag and
//! a ↺ that drops the setting again). Where the value comes from is in the row's hover help.
//! Rows are sorted enabled first, then by name; a filter field appears past `FILTER_FROM` servers.

use std::rc::Rc;

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Switch, TextInput};

use crate::protocol::EffectiveMcpServer;
use crate::state::App;

/// More servers than this get a filter field.
pub const FILTER_FROM: usize = 8;

/// The list's own UI state: expanded or not, and the filter text.
pub struct McpListState {
    pub open: bool,
    pub filter: rune::TextEdit,
}

impl Default for McpListState {
    fn default() -> Self {
        McpListState { open: false, filter: rune::TextEdit::new("") }
    }
}

/// Which layer the list edits.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// One agent's `pi.mcp` (its threads too).
    Agent,
    /// config.json's Helm-wide `pi.mcp`.
    AllAgents,
}

/// Sets a server to "on", "off" or "inherit" in this layer.
pub type SetFn = Rc<dyn Fn(&mut App, &str, &str)>;

pub struct McpList<'a> {
    pub key: &'static str,
    pub title: &'static str,
    pub blurb: &'static str,
    pub scope: Scope,
    pub servers: &'a [EffectiveMcpServer],
    pub warnings: &'a [String],
    pub state: &'a McpListState,
    pub state_mut: fn(&mut App) -> &mut McpListState,
    pub enabled: bool,
    pub set: SetFn,
    /// Drop the whole layer; shown as a quiet "Reset all" when anything is set here.
    pub reset_all: Rc<dyn Fn(&mut App)>,
}

/// True when this layer sets the server (the `agent` field holds the layer's own setting).
pub fn overridden(s: &EffectiveMcpServer) -> bool {
    s.agent != "inherit"
}

/// Where the server's current state comes from, in a word or two.
pub fn source_word(s: &EffectiveMcpServer, scope: Scope) -> &'static str {
    if overridden(s) {
        return if scope == Scope::Agent { "this captain" } else { "all captains" };
    }
    match s.changed_by.as_deref().unwrap_or(s.from.as_str()) {
        "helm" => "all captains",
        "agent" => "this agent",
        _ => "yours",
    }
}

/// The hover help of a row: transport, where it is defined, who set its state, agent overrides.
pub fn row_help(s: &EffectiveMcpServer, scope: Scope) -> String {
    let defined = match s.from.as_str() {
        "helm" => "defined in config.json (all captains)",
        "agent" => "defined by this agent",
        _ => "defined in your ~/.pi/agent/mcp.json",
    };
    let mut out = format!("{} · {} · {} from {}", s.transport, defined, if s.enabled { "on" } else { "off" }, source_word(s, scope));
    if let Some(e) = &s.exposure {
        out.push_str(&format!(" · exposure {e}"));
    }
    if !s.overridden_by.is_empty() {
        out.push_str(&format!(" · overridden by {}", s.overridden_by.join(", ")));
    }
    out
}

/// "6 servers · 2 on · 1 overridden".
pub fn summary(servers: &[EffectiveMcpServer]) -> String {
    let n = servers.len();
    let on = servers.iter().filter(|s| s.enabled).count();
    let set = servers.iter().filter(|s| overridden(s)).count();
    let mut out = format!("{n} server{} · {on} on", if n == 1 { "" } else { "s" });
    if set > 0 {
        out.push_str(&format!(" · {set} overridden"));
    }
    out
}

/// The servers to show: filtered by name (case-insensitive), enabled first, then by name.
pub fn visible<'a>(servers: &'a [EffectiveMcpServer], filter: &str) -> Vec<&'a EffectiveMcpServer> {
    let f = filter.trim().to_lowercase();
    let mut out: Vec<&EffectiveMcpServer> = servers.iter().filter(|s| f.is_empty() || s.name.to_lowercase().contains(&f)).collect();
    out.sort_by(|a, b| b.enabled.cmp(&a.enabled).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out
}

fn server_row(l: &McpList, k: &Kit, s: &EffectiveMcpServer) -> El {
    let dot = rune::el().size(7.0, 7.0).radius(3.5).fill(if s.enabled { k.c.success.icon } else { k.c.text_faint });
    // Everything but ↺ and the switch shrinks (truncating) so a narrow pane keeps the switch in view.
    let shrinking = |e: El| e.shrink().min_w(0.0).truncate();
    let mut left = row()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(8.0)
        .center_y()
        .child(dot)
        .child(shrinking(text(s.name.clone()).font(k.ty.small_medium).color(k.c.text_base)))
        .child(shrinking(text(format!("{} · {}", s.transport, source_word(s, l.scope))).font(k.ty.small).color(k.c.text_faint)))
        .child(rune::el().grow(1.0));
    if !s.overridden_by.is_empty() {
        let n = s.overridden_by.len();
        left = left.child(shrinking(
            text(format!("{n} captain{} differ{}", if n == 1 { "" } else { "s" }, if n == 1 { "s" } else { "" }))
                .key(format!("{}-{}-agents", l.key, s.name))
                .font(k.ty.small)
                .color(k.c.text_muted)
                .help(format!("Set differently by {}", s.overridden_by.join(", "))),
        ));
    }
    if overridden(s) {
        let tag = if l.scope == Scope::Agent { "set here" } else { "set for all captains" };
        left = left.child(shrinking(text(tag).key(format!("{}-{}-tag", l.key, s.name)).font(k.ty.small).color(k.c.text_accent)));
    }
    let mut r = row().key(format!("{}-{}", l.key, s.name)).w_full().h(28.0).gap(6.0).center_y().child(left).help(row_help(s, l.scope));
    if overridden(s) {
        let (set, name) = (l.set.clone(), s.name.clone());
        r = r.child(
            Button::new("↺")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(!l.enabled)
                .on_press(move |a: &mut App| set(a, &name, "inherit"))
                .build(k)
                .help("Back to inherited")
                .key(format!("{}-{}-reset", l.key, s.name)),
        );
    }
    let (set, name, on) = (l.set.clone(), s.name.clone(), s.enabled);
    r.child(
        Switch::new(s.enabled)
            .label(format!("{} on", s.name))
            .hide_label()
            .control_size(ControlSize::Small)
            .disabled(!l.enabled)
            .on_toggle(move |a: &mut App| set(a, &name, if on { "off" } else { "on" }))
            .build(k)
            .key(format!("{}-{}-switch", l.key, s.name)),
    )
}

/// The section: header (title, summary, Reset all), the explainer, and the rows when open.
pub fn view(l: McpList, k: &Kit) -> El {
    let state_mut = l.state_mut;
    let open = l.state.open;
    let mut head = row().key(format!("{}-head", l.key)).w_full().gap(8.0).center_y().child(
        row()
            .key(format!("{}-toggle", l.key))
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .gap(8.0)
            .center_y()
            .child(text(if open { "▾" } else { "▸" }).font(k.ty.small).color(k.c.text_muted))
            .child(text(l.title).font(k.ty.small_medium).color(k.c.text_base))
            .child(text(summary(l.servers)).key(format!("{}-summary", l.key)).font(k.ty.small).color(k.c.text_faint).truncate())
            .on_press(move |a: &mut App| {
                let st = state_mut(a);
                st.open = !st.open;
            }),
    );
    if l.servers.iter().any(overridden) {
        let reset = l.reset_all.clone();
        head = head.child(
            text("Reset all")
                .key(format!("{}-reset-all", l.key))
                .font(k.ty.small)
                .color(k.c.text_accent)
                .help("Drop every setting made here")
                .on_press(move |a: &mut App| reset(a)),
        );
    }
    let mut b = col().key(l.key).w_full().gap(4.0).child(head);
    b = b.child(crate::ui::para(text(l.blurb).font(k.ty.small).color(k.c.text_faint)));
    if !open {
        return b;
    }
    if l.servers.is_empty() {
        return b.child(crate::ui::line(text("No MCP servers.").font(k.ty.small).color(k.c.text_muted)));
    }
    if l.servers.len() > FILTER_FROM {
        b = b.child(
            TextInput::new(&l.state.filter)
                .label("Filter servers")
                .placeholder("Filter servers".to_string())
                .width(None)
                .on_edit(move |a: &mut App| &mut state_mut(a).filter)
                .build(k)
                .key(format!("{}-filter", l.key)),
        );
    }
    let rows = visible(l.servers, &l.state.filter.text);
    if rows.is_empty() {
        b = b.child(crate::ui::line(text("No server matches.").font(k.ty.small).color(k.c.text_muted)));
    }
    let mut list = col().key(format!("{}-rows", l.key)).w_full();
    for s in rows {
        list = list.child(server_row(&l, k, s));
    }
    b = b.child(list);
    for w in l.warnings {
        b = b.child(crate::ui::para(text(w.clone()).font(k.ty.small).color(k.c.warning.icon)));
    }
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(name: &str, enabled: bool, agent: &str) -> EffectiveMcpServer {
        EffectiveMcpServer { name: name.into(), transport: "stdio".into(), enabled, from: "user".into(), agent: agent.into(), ..Default::default() }
    }

    #[test]
    fn enabled_first_then_by_name_and_filtered() {
        let all = [server("b", false, "inherit"), server("c", true, "inherit"), server("A", true, "on")];
        let names: Vec<&str> = visible(&all, "").iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["A", "c", "b"]);
        assert_eq!(visible(&all, " B ").len(), 1);
        assert_eq!(summary(&all), "3 servers · 2 on · 1 overridden");
    }

    #[test]
    fn sources_are_short_words() {
        let mut s = server("x", false, "inherit");
        assert_eq!(source_word(&s, Scope::Agent), "yours");
        s.changed_by = Some("helm".into());
        assert_eq!(source_word(&s, Scope::Agent), "all captains");
        s.agent = "off".into();
        assert_eq!(source_word(&s, Scope::Agent), "this captain");
        assert_eq!(source_word(&s, Scope::AllAgents), "all captains");
        s.overridden_by = vec!["Board".into()];
        assert!(row_help(&s, Scope::AllAgents).ends_with("overridden by Board"));
    }
}
