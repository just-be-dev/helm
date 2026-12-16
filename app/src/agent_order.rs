//! The sidebar's agent order: by recent activity (default) or by name (`app.agentSort`).
//!
//! The order is kept in `App::agent_order` and recomputed only when it is safe: never while the
//! pointer is over the list (rows would jump under it), so a reorder waits until the pointer leaves.
//! Archived agents are not listed; the selected agent is chosen by id, so it stays selected.

use crate::protocol::AgentDigest;
use crate::state::App;

/// Agent ids in display order: latest activity first (agents with none last), or by name.
pub fn sorted_ids(agents: &[AgentDigest], recent: bool) -> Vec<String> {
    let mut v: Vec<&AgentDigest> = agents.iter().filter(|c| c.state != "archived").collect();
    let at = |c: &AgentDigest| c.last_activity_at.as_deref().and_then(crate::activity::parse_iso_ms).unwrap_or(i64::MIN);
    v.sort_by(|a, b| {
        let by_name = a.name.to_lowercase().cmp(&b.name.to_lowercase());
        if recent { at(b).cmp(&at(a)).then(by_name) } else { by_name }
    });
    v.into_iter().map(|c| c.agent_id.clone()).collect()
}

impl App {
    /// Recompute the order now, unless the pointer is over the list (then on its leaving).
    pub fn reorder_agents(&mut self, force: bool) {
        if self.sidebar_hover && !force {
            return;
        }
        let Some(st) = self.status.as_ref() else { return };
        self.agent_order = sorted_ids(&st.agents, self.agent_sort_recent);
    }

    /// The agents to list: the kept order, with agents it does not know yet in front (recent) or behind.
    pub fn ordered_agents(&self) -> Vec<&AgentDigest> {
        let Some(st) = self.status.as_ref() else { return Vec::new() };
        let live: Vec<&AgentDigest> = st.agents.iter().filter(|c| c.state != "archived").collect();
        let mut known: Vec<&AgentDigest> = self.agent_order.iter().filter_map(|id| live.iter().copied().find(|c| &c.agent_id == id)).collect();
        let fresh: Vec<&AgentDigest> = live.iter().copied().filter(|c| !self.agent_order.contains(&c.agent_id)).collect();
        if self.agent_sort_recent {
            let mut out = fresh;
            out.append(&mut known);
            out
        } else {
            known.extend(fresh);
            known
        }
    }

    /// Choose the order and store it (`app.agentSort`).
    pub fn set_agent_sort(&mut self, recent: bool) {
        self.agent_sort_recent = recent;
        self.reorder_agents(true);
        if let Some(r) = self.settings.result.as_mut() {
            r.agent_sort = Some(if recent { "recent" } else { "name" }.into());
        }
        if !self.connected() {
            return;
        }
        let value = if recent { "recent" } else { "name" };
        self.settings_call("settings.setApp", serde_json::json!({ "agentSort": value }), |s, _, reply| match reply {
            Ok(v) => s.apply_settings(v),
            Err(e) => s.settings.error = Some(crate::settings::settings_error(&e)),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(id: &str, at: Option<&str>, state: &str) -> AgentDigest {
        AgentDigest {
            agent_id: id.into(),
            name: id.to_uppercase(),
            state: state.into(),
            last_activity_at: at.map(String::from),
            ..Default::default()
        }
    }

    #[test]
    fn recent_first_then_name_and_archived_left_out() {
        let a = [
            agent("a", Some("2026-01-01T10:00:00Z"), "active"),
            agent("b", Some("2026-01-01T12:00:00Z"), "active"),
            agent("c", None, "active"),
            agent("d", Some("2026-01-02T12:00:00Z"), "archived"),
        ];
        assert_eq!(sorted_ids(&a, true), ["b", "a", "c"]);
        assert_eq!(sorted_ids(&a, false), ["a", "b", "c"]);
    }
}
