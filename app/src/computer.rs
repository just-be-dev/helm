//! Computer use in the app (docs/DESIGN.md "Computer use"): while a thread holds helmd's screen
//! lease (`computer.status`, kept fresh by `computer.changed`), a strip over the composer says who
//! drives the computer and until when, with **Stop** (`computer.stop`: ends the lease and runs
//! `cua-driver revoke --all`). The approval card itself is an ordinary needs-you card with
//! `computer` set, answered in place (`needs_card.rs`).

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde_json::json;

use crate::protocol::{ComputerStatusResult, ComputerStopResult, ScreenLease};
use crate::state::App;

#[derive(Default)]
pub struct Computer {
    pub lease: Option<ScreenLease>,
    pub loading: bool,
    /// A `computer.stop` is running.
    pub stopping: bool,
    /// One short line: why Stop did not fully work.
    pub error: Option<String>,
}

impl App {
    /// Read who holds the screen (on connect and on every `computer.changed`).
    pub fn load_computer(&mut self) {
        if self.computer.loading || self.client.is_none() {
            return;
        }
        self.computer.loading = true;
        self.call_public("computer.status", json!({}), |s, _, reply| {
            s.computer.loading = false;
            if let Ok(v) = reply {
                let r: ComputerStatusResult = serde_json::from_value(v).unwrap_or_default();
                s.computer.lease = r.lease;
            }
        });
    }

    /// The Stop chip: end the lease and revoke cua-driver's sessions.
    pub fn stop_computer(&mut self) {
        if self.computer.stopping {
            return;
        }
        self.computer.stopping = true;
        self.computer.error = None;
        self.call_public("computer.stop", json!({}), |s, _, reply| {
            s.computer.stopping = false;
            match reply {
                Ok(v) => {
                    let r: ComputerStopResult = serde_json::from_value(v).unwrap_or_default();
                    s.computer.lease = None;
                    if !r.revoked {
                        s.computer.error = Some(format!("cua-driver did not confirm the stop: {}", r.error.unwrap_or_default()));
                    }
                }
                Err(e) => s.computer.error = Some(e.message),
            }
            s.load_computer();
        });
    }
}

/// The strip over the composer while a thread drives the computer ("Stop" ends it at once).
pub fn strip(s: &App, k: &Kit, key: &str) -> Option<El> {
    let lease = s.computer.lease.as_ref()?;
    let who = lease.thread_name.clone().filter(|n| !n.is_empty()).unwrap_or_else(|| lease.thread_id.clone());
    let until = crate::feed::clock(&lease.expires_at, crate::feed::local_offset());
    let title = if until.is_empty() { format!("{who} is using your computer") } else { format!("{who} is using your computer until {until}") };
    let mut body = col()
        .w_full()
        .gap(1.0)
        .shrink()
        .child(crate::ui::para(text(title).key(format!("{key}-who")).font(k.ty.ui_medium).color(k.c.warning.fg)))
        .child(text("It sees your screen and acts in your apps through cua-driver.").font(k.ty.small).color(k.c.text_muted).max_lines(2).shrink());
    if let Some(e) = &s.computer.error {
        body = body.child(text(e.clone()).key(format!("{key}-error")).font(k.ty.small).color(k.c.danger.fg).max_lines(2).wrap_anywhere().shrink());
    }
    let busy = s.computer.stopping;
    let stop = Button::new(if busy { "Stopping…" } else { "Stop" })
        .variant(ButtonVariant::Danger)
        .control_size(ControlSize::Small)
        .help("End this thread's computer use now and revoke cua-driver's sessions")
        .disabled(busy)
        .on_press(|s: &mut App| s.stop_computer())
        .build(k)
        .key(format!("{key}-stop"));
    Some(
        // The pinned needs-you strip's frame (`feed::pinned`): centred, at most 820 wide.
        col().w_full().items_center().px(20.0).pt(6.0).child(
            row()
                .key(key.to_string())
                .w_full()
                .max_w(820.0)
                .gap(10.0)
                .center_y()
                .px(12.0)
                .py(8.0)
                .radius(8.0)
                .fill(k.c.warning.bg)
                .border(1.0, k.c.warning.border)
                .child(body)
                .child(stop),
        ),
    )
}
