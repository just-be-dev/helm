//! Portable agents in the app (P0-16): which machine holds each agent (`lease.status`, kept fresh
//! by `lease.changed` events), the holder on each sidebar row, the epoch in an agent's settings,
//! the banner on an agent held elsewhere with "Switch here" (`handover.acquire`: helmd asks a live
//! holder to hand the agent over and waits for the release, or takes over an expired lease; then
//! worktrees, waiting messages and paused threads, as `helm agent acquire`), and the machine
//! policy of a profile (a lock and a machine list in the profile editor).
//!
//! Without a state remote helmd answers `mode: "local"`: every agent is held here, and the app
//! shows nothing of this.

use std::collections::HashMap;

use rune::{El, Icon, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, Checkbox, ControlSize, Kit, Select, SelectAppearance};
use serde_json::json;

use crate::protocol::{LeaseStatusResult, LeaseView, Machine, MachineGetResult, ProfileInfo};
use crate::state::App;

pub static LOCK: Icon = Icon {
    name: "helm-lock",
    view: 16.0,
    body: r#"<rect x="3.5" y="7" width="9" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M5.5 7V5.5C5.5 4.12 6.62 3 8 3S10.5 4.12 10.5 5.5V7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// What the app knows of leases and of this machine.
#[derive(Default)]
pub struct Leases {
    pub machine: Option<Machine>,
    /// `local` (no state remote), `shared`, or empty before the first answer.
    pub mode: String,
    pub views: HashMap<String, LeaseView>,
    pub loading: bool,
    /// The agent a `handover.acquire` is running for.
    pub busy: Option<String>,
    /// The running `handover.acquire` waits for the holder's lease to expire ("Take over").
    pub taking_over: bool,
    /// One short line in plain words: why "Switch here" did not (yet) work.
    pub error: Option<String>,
    /// The agent whose holder did not hand it over in time: the banner offers to wait or take over.
    pub stalled: Option<String>,
    /// The profile whose machine-policy dropdown is open.
    pub policy_open: Option<String>,
}

impl Leases {
    pub fn shared(&self) -> bool {
        self.mode == "shared"
    }

    pub fn here(&self) -> &str {
        self.machine.as_ref().map_or("", |m| m.id.as_str())
    }

    pub fn view(&self, agent: &str) -> Option<&LeaseView> {
        self.views.get(agent).filter(|_| self.shared())
    }

    /// "retro" for a machine id: this machine's name, else the id.
    pub fn machine_name(&self, id: &str) -> String {
        match &self.machine {
            Some(m) if m.id == id && !m.name.is_empty() => m.name.clone(),
            _ => id.to_string(),
        }
    }

    /// The machines a policy can name: this one, the holders of leases, and the ones already in `policy`.
    pub fn known_machines(&self, policy: &[String]) -> Vec<String> {
        let mut ids: Vec<String> = Vec::new();
        let mut add = |id: &str| {
            if !id.is_empty() && !ids.iter().any(|i| i == id) {
                ids.push(id.to_string());
            }
        };
        add(self.here());
        let mut holders: Vec<&str> = self.views.values().filter_map(|v| v.lease.as_ref().map(|l| l.holder.as_str())).collect();
        holders.sort_unstable();
        for h in holders {
            add(h);
        }
        for p in policy {
            add(p);
        }
        ids
    }
}

impl App {
    /// Read this machine's identity and every lease (cached by helmd unless `fetch`).
    pub fn load_leases(&mut self, fetch: bool) {
        if self.leases.loading || self.client.is_none() {
            return;
        }
        self.leases.loading = true;
        if self.leases.machine.is_none() {
            self.call_public("machine.get", json!({}), |s, _, reply| {
                if let Ok(v) = reply {
                    s.leases.machine = serde_json::from_value::<MachineGetResult>(v).ok().map(|r| r.machine);
                }
            });
        }
        let params = if fetch { json!({}) } else { json!({ "fetch": false }) };
        self.call_public("lease.status", params, |s, _, reply| {
            s.leases.loading = false;
            if let Ok(v) = reply {
                s.apply_leases(serde_json::from_value(v).unwrap_or_default());
            }
        });
    }

    pub fn apply_leases(&mut self, r: LeaseStatusResult) {
        self.leases.mode = r.mode;
        self.leases.views = r.leases.into_iter().map(|v| (v.agent_id.clone(), v)).collect();
    }

    /// "Switch here": move `agent` to this machine. helmd asks a live holder to hand it over and
    /// waits for the release (up to a minute); an expired lease is taken over at once (`force` only
    /// ever takes an expired lease). `take_over`: wait until the holder's lease expires instead, then
    /// take it. Not the bare `lease.acquire`: that takes only the lease and leaves the threads paused
    /// on the old paths.
    pub fn acquire_lease(&mut self, agent: &str, take_over: bool) {
        if self.leases.busy.is_some() {
            return;
        }
        self.leases.busy = Some(agent.to_string());
        self.leases.taking_over = take_over;
        self.leases.error = None;
        self.leases.stalled = None;
        let id = agent.to_string();
        let params = json!({ "agentId": agent, "force": true, "takeOver": take_over });
        self.call_public("handover.acquire", params, move |s, _, reply| {
            s.leases.busy = None;
            s.leases.taking_over = false;
            match reply {
                Ok(_) => s.load_leases(false),
                Err(e) => {
                    // Unavailable: the holder did not hand it over in time (or the remote was out of reach).
                    let holder = s.leases.view(&id).and_then(|v| v.lease.as_ref()).map(|l| l.holder.clone()).unwrap_or_default();
                    if e.code == UNAVAILABLE {
                        s.leases.stalled = Some(id);
                    }
                    s.leases.error = Some(plain_line(&e.message, &holder));
                    s.load_leases(false);
                }
            }
        });
    }
}

/// `ErrorCode.Unavailable` (src/protocol/errors.ts).
const UNAVAILABLE: i64 = -32030;

/// An error for the banner: its first clause, one short line, a sentence.
pub fn plain_line(message: &str, holder: &str) -> String {
    let first = message.lines().next().unwrap_or("").trim();
    let cut = [": ", "; ", ". "].iter().filter_map(|sep| first.find(sep)).min().unwrap_or(first.len());
    let mut line: String = first[..cut].trim_end_matches('.').to_string();
    if line.chars().count() > 90 {
        line = line.chars().take(89).collect::<String>() + "…";
    }
    if line.is_empty() {
        return "Could not switch to this machine.".to_string();
    }
    // A machine name stays as it is; anything else starts a sentence.
    if !holder.is_empty() && line.starts_with(holder) {
        return format!("{line}.");
    }
    let mut chars = line.chars();
    let first = chars.next().map(|c| c.to_uppercase().to_string()).unwrap_or_default();
    format!("{first}{}.", chars.as_str())
}

// ------------------------------------------------------------------------------------ views

pub static REMOTE: Icon = Icon {
    name: "helm-remote",
    view: 16.0,
    body: r#"<rect x="2" y="3" width="12" height="8" rx="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M5.5 13.5H10.5M8 11V13.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};
pub static FREE: Icon = Icon {
    name: "helm-lease-free",
    view: 16.0,
    body: r#"<rect x="3.5" y="7" width="9" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M5.5 7V5.5C5.5 4.12 6.62 3 8 3S10.5 4.12 10.5 5.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};
pub static HANDOVER: Icon = Icon {
    name: "helm-handover",
    view: 16.0,
    body: r#"<path d="M2.5 5.5H12.5M10 3L12.5 5.5L10 8M13.5 10.5H3.5M6 8L3.5 10.5L6 13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// A small trailing icon for an agent's sidebar row, with the explanation on hover. Nothing when
/// this machine holds the agent (and no handover is pending).
pub fn row_holder(s: &App, k: &Kit, agent: &str) -> Option<El> {
    let v = s.leases.view(agent)?;
    let lease = v.lease.as_ref();
    let pending = lease.and_then(|l| l.handover_to.as_deref()).filter(|t| !t.is_empty());
    let (icon, color, help) = if let Some(to) = pending {
        let from = lease.map_or("?", |l| l.holder.as_str());
        (&HANDOVER, k.c.warning.icon, format!("Handover pending: {} to {}", s.leases.machine_name(from), s.leases.machine_name(to)))
    } else {
        match v.role.as_str() {
            "holder" => return None,
            "viewer" => {
                let l = lease?;
                let name = s.leases.machine_name(&l.holder);
                let beat = crate::activity::elapsed(Some(&l.heartbeat), crate::activity::now_ms());
                let beat = match beat.as_str() {
                    "" => String::new(),
                    "now" => " · heartbeat just now".to_string(),
                    a => format!(" · heartbeat {a} ago"),
                };
                (&REMOTE, k.c.warning.icon, format!("Runs on {name} · lease epoch {}{beat}\nMessages you send here run there", l.epoch))
            }
            _ => (&FREE, k.c.text_faint, "Nobody holds this agent; sending a message from here claims it".to_string()),
        }
    };
    Some(rune::icon(icon, 12.0).color(color).key(format!("nav-{agent}-holder")).help(help))
}

/// The banner on an agent held by another machine.
pub fn banner(s: &App, k: &Kit, agent: &str) -> Option<El> {
    let v = s.leases.view(agent).filter(|v| v.role == "viewer")?;
    let holder = s.leases.machine_name(v.lease.as_ref().map_or("?", |l| l.holder.as_str()));
    let switching = s.leases.busy.as_deref() == Some(agent);
    let msg = if switching && s.leases.taking_over {
        format!("Waiting for {holder}'s lease to expire, then this machine takes over…")
    } else if switching && !v.expired {
        format!("Switching to this machine… waiting for {holder} to release it.")
    } else if v.expired {
        format!("Runs on {holder}, but {holder} has gone quiet (its lease expired). Switch here to take it over.")
    } else {
        format!("Runs on {holder}. Messages you send here run there.")
    };
    let id = agent.to_string();
    let busy = s.leases.busy.is_some() || !s.connected();
    let stalled = !switching && !v.expired && s.leases.stalled.as_deref() == Some(agent);
    let mut r = row()
        .key("lease-banner")
        .w_full()
        .gap(10.0)
        .center_y()
        .px(12.0)
        .py(8.0)
        .radius(8.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.warning.icon)
        .child(rune::icon(&LOCK, 14.0).color(k.c.warning.icon))
        .child(col().grow(1.0).shrink().child(crate::ui::para(text(msg).font(k.ty.ui).color(k.c.text_base))));
    if stalled {
        let (wait, take) = (id.clone(), id);
        r = r
            .child(
                Button::new("Wait")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(busy)
                    .on_press(move |s: &mut App| s.acquire_lease(&wait, false))
                    .build(k)
                    .key("lease-wait"),
            )
            .child(
                Button::new("Take over")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(busy)
                    .on_press(move |s: &mut App| s.acquire_lease(&take, true))
                    .build(k)
                    .key("lease-take-over"),
            );
    } else {
        r = r.child(
            Button::new(if switching { "Switching…" } else { "Switch here" })
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(busy)
                .on_press(move |s: &mut App| s.acquire_lease(&id, false))
                .build(k)
                .key("lease-switch-here"),
        );
    }
    let mut c = col().key("lease-banner-block").w_full().gap(4.0).child(r);
    if let Some(e) = s.leases.error.as_ref().filter(|_| !switching) {
        c = c.child(crate::ui::line(text(e.clone()).key("lease-error").font(k.ty.small).color(k.c.danger.icon)));
    }
    Some(c)
}

/// The Lease block of an agent's settings: holder and epoch.
pub fn settings_block(s: &App, k: &Kit, agent: &str) -> Option<El> {
    let v = s.leases.view(agent)?;
    let fact = |name: &str, value: String, key: &str| {
        row()
            .w_full()
            .gap(8.0)
            .items_start()
            .child(col().w(64.0).child(crate::ui::line(text(name.to_string()).font(k.ty.small).color(k.c.text_faint))))
            .child(col().grow(1.0).shrink().child(crate::ui::para(text(value).key(key.to_string()).font(k.ty.small.mono()).color(k.c.text_muted))))
    };
    let holder = match v.role.as_str() {
        "holder" => "this machine".to_string(),
        "viewer" => v.lease.as_ref().map_or("another machine".into(), |l| format!("{} (not this machine)", s.leases.machine_name(&l.holder))),
        _ => "nobody (released)".to_string(),
    };
    let mut b = col()
        .key("agent-lease")
        .w_full()
        .gap(4.0)
        .child(crate::ui::line(text("Lease").font(k.ty.small_medium).color(k.c.text_faint)))
        .child(fact("holder", holder, "agent-lease-holder"));
    if let Some(l) = &v.lease {
        b = b.child(fact("epoch", format!("{}", l.epoch as i64), "agent-lease-epoch"));
        b = b.child(fact("since", l.since.clone(), "agent-lease-since"));
        b = b.child(fact("beat", format!("{}{}", l.heartbeat, if v.expired { " (expired)" } else { "" }), "agent-lease-beat"));
    }
    Some(b)
}

const MODES: [(&str, &str, &str); 3] = [
    ("any", "Any machine", "Every machine may run this profile"),
    ("local-only", "This machine only", "The login stays on the machine where you set this"),
    ("allow", "Selected machines", "Only the machines you tick may run it"),
];

/// The profile editor's machine policy: a lock when it is restricted, a dropdown for the mode, and
/// the machine list for "Selected machines".
pub fn policy_block(s: &App, k: &Kit, layer: &mut Vec<El>, c: &ProfileInfo, busy: bool) -> El {
    let mode = c.machine_policy.as_ref().map_or("any", |p| p.mode.as_str()).to_string();
    let listed: Vec<String> = c.machine_policy.as_ref().map(|p| p.machines.clone()).unwrap_or_default();
    let mut head = row().w_full().gap(6.0).center_y();
    if mode != "any" {
        head = head.child(rune::icon(&LOCK, 13.0).color(k.c.warning.icon).key(format!("profile-lock-{}", c.id)).help("Restricted to some machines"));
    }
    head = head.child(crate::ui::line(text("Machines").font(k.ty.small_medium).color(k.c.text_faint)));
    let labels: Vec<&str> = MODES.iter().map(|m| m.1).collect();
    let details: Vec<Option<String>> = MODES.iter().map(|m| Some(m.2.to_string())).collect();
    let current = MODES.iter().find(|m| m.0 == mode).map(|m| m.1);
    let (tid, cid, lid) = (c.id.clone(), c.id.clone(), c.id.clone());
    let here = s.leases.here().to_string();
    let listed2 = listed.clone();
    let select = Select::new(format!("profile-policy-{}", c.id), &labels)
        .details(&details)
        .appearance(SelectAppearance::Field)
        .width(300.0)
        .current(current)
        .open(s.leases.policy_open.as_deref() == Some(c.id.as_str()))
        .disabled(busy)
        .on_toggle(move |s: &mut App| {
            s.leases.policy_open = if s.leases.policy_open.as_deref() == Some(tid.as_str()) { None } else { Some(tid.clone()) }
        })
        .on_close(move |s: &mut App| {
            if s.leases.policy_open.as_deref() == Some(cid.as_str()) {
                s.leases.policy_open = None;
            }
        })
        .on_choose(move |s: &mut App, v: &str, _: &mut Tx| {
            let Some(m) = MODES.iter().find(|m| m.1 == v) else { return };
            if m.0 == mode {
                s.leases.policy_open = None;
                return;
            }
            let policy = match m.0 {
                "any" => None,
                "local-only" => Some(json!({ "mode": "local-only" })),
                _ => {
                    let mut machines = listed2.clone();
                    if machines.is_empty() && !here.is_empty() {
                        machines.push(here.clone());
                    }
                    Some(json!({ "mode": "allow", "machines": machines }))
                }
            };
            s.set_machine_policy(&lid, policy);
        })
        .build(k, layer)
        .w_full()
        .shrink();
    let mut b = col().key(format!("profile-machines-{}", c.id)).w_full().gap(6.0).child(head).child(row().child(select));
    match c.machine_policy.as_ref().map(|p| p.mode.as_str()) {
        Some("allow") => {
            let mut list = col().w_full().gap(6.0).pl(4.0);
            for id in s.leases.known_machines(&listed) {
                let on = listed.contains(&id);
                let (pid, mid, current) = (c.id.clone(), id.clone(), listed.clone());
                let name = s.leases.machine_name(&id);
                let label = if id == s.leases.here() { format!("{name} (this machine)") } else { name };
                list = list.child(
                    Checkbox::new(on)
                        .label(label)
                        .on_toggle(move |s: &mut App| {
                            let mut machines = current.clone();
                            if on {
                                machines.retain(|m| *m != mid);
                            } else {
                                machines.push(mid.clone());
                            }
                            if machines.is_empty() {
                                s.profiles.error = Some("Keep at least one machine, or pick \"Any machine\".".into());
                            } else {
                                s.set_machine_policy(&pid, Some(json!({ "mode": "allow", "machines": machines })));
                            }
                        })
                        .build(k)
                        .key(format!("profile-machine-{}-{id}", c.id)),
                );
            }
            b = b.child(list);
        }
        Some("local-only") => {
            let name =
                c.machine_policy.as_ref().and_then(|p| p.machines.first()).map_or_else(|| "this machine".to_string(), |m| s.leases.machine_name(m));
            b = b.child(crate::ui::para(text(format!("Only {name} may run it.")).font(k.ty.small).color(k.c.text_faint)));
        }
        _ => {}
    }
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leases() -> Leases {
        let status: LeaseStatusResult = serde_json::from_value(json!({
            "machine": "laptop", "mode": "shared",
            "leases": [
                { "agentId": "board", "role": "holder", "lease": { "agentId": "board", "holder": "laptop", "epoch": 2, "since": "s", "heartbeat": "h" } },
                { "agentId": "ops", "role": "viewer", "lease": { "agentId": "ops", "holder": "retro", "epoch": 5, "since": "s", "heartbeat": "h" } },
                { "agentId": "docs", "role": "free" }
            ]
        }))
        .unwrap();
        let mut l = Leases {
            machine: Some(Machine { id: "laptop".into(), name: "Laptop".into(), ..Default::default() }),
            mode: status.mode.clone(),
            ..Default::default()
        };
        l.views = status.leases.into_iter().map(|v| (v.agent_id.clone(), v)).collect();
        l
    }

    #[test]
    fn plain_line_keeps_one_short_sentence() {
        assert_eq!(plain_line("retro has not answered, so it may be offline", "retro"), "retro has not answered, so it may be offline.");
        assert_eq!(
            plain_line("agent ops cannot run on this machine (beta): the profile Work may run only on retro", "retro"),
            "Agent ops cannot run on this machine (beta)."
        );
        assert_eq!(plain_line("", "retro"), "Could not switch to this machine.");
        assert!(plain_line(&"x".repeat(200), "retro").chars().count() <= 91);
    }

    #[test]
    fn known_machines_lists_here_holders_and_the_policy() {
        let l = leases();
        assert_eq!(l.known_machines(&["desk".into(), "retro".into()]), vec!["laptop", "retro", "desk"]);
        assert_eq!(l.machine_name("laptop"), "Laptop");
        assert_eq!(l.machine_name("retro"), "retro");
    }
}
