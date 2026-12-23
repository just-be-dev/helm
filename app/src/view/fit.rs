//! How the window's width is shared between the sidebar, the main pane (the feed, an agent's
//! pane, an expanded conversation) and the detail pane beside it (a thread, an artifact, a review).
//!
//! The main pane never drops under [`MAIN_MIN`]: the detail pane gives up width first, down to
//! [`PANE_MIN`]. With no room for both, the detail pane takes the main pane's place, and closing
//! it (its close button, Esc) brings the main pane back. The main pane stays mounted meanwhile, at
//! the width it will come back to, and both panes keep their place in the tree, so scroll
//! positions and half-typed text survive the switch either way.

use rune::{El, col, el};
use rune_kit::Kit;
use rune_kit::shell::{PaneState, SplitView, toolbar_height};

use crate::state::App;

/// The narrowest the main pane is drawn beside a detail pane.
pub(crate) const MAIN_MIN: f32 = 480.0;
/// The narrowest a detail pane is squeezed to before it takes the main pane's place.
pub(crate) const PANE_MIN: f32 = 360.0;
/// The shell's margin around the main pane's card.
pub(super) const FRAME: f32 = 8.0;
/// The card's border, left and right: what is left of it when a detail pane is in its place.
const BORDER: f32 = 2.0;
/// The strip of the detail pane its resize grip takes.
const GRIP: f32 = 6.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Fit {
    /// The detail pane's width.
    pub pane: f32,
    /// The detail pane is in the main pane's place.
    pub swapped: bool,
    /// The sidebar is drawn (when it is open).
    sidebar: bool,
    /// Where the main pane starts.
    left: f32,
    /// The main pane's width without a detail pane.
    main: f32,
}

/// The widths in a window `win_w` wide (0: not known yet, everything at its own width).
pub(crate) fn fit(s: &App, win_w: f32) -> Fit {
    let open = s.sidebar.is_open();
    let left = if open { s.sidebar.width() } else { FRAME };
    let main = win_w - left - FRAME;
    let want = s.inspector.width();
    let beside = Fit { pane: want, swapped: false, sidebar: true, left, main };
    let shown = s.inspector.is_open() && !(s.is_thread_expanded() && s.artifacts.panel.is_none() && s.review.is_none());
    if win_w <= 0.0 || !shown {
        return beside;
    }
    let room = win_w - left - MAIN_MIN;
    if room >= PANE_MIN {
        return Fit { pane: want.min(room), ..beside };
    }
    // Too narrow even for the pane beside the sidebar: the sidebar goes too, until the pane closes.
    let sidebar = win_w - left >= MAIN_MIN;
    let left = if sidebar { left } else { FRAME };
    Fit { pane: win_w - left - BORDER, swapped: true, sidebar, left, main }
}

/// The detail pane's width as drawn.
pub(crate) fn pane_width(s: &App) -> f32 {
    fit(s, s.win_w).pane
}

/// Whether the detail pane is drawn in the main pane's place.
pub(crate) fn pane_in_place(s: &App) -> bool {
    fit(s, s.win_w).swapped
}

impl Fit {
    /// The main pane's content; out of sight and out of reach while a detail pane is in its place.
    pub(super) fn main(&self, main: El) -> El {
        let slot = col().key("main-slot").w_full();
        if self.swapped {
            slot.child(main.absolute(0.0, 0.0).w(self.main).h_full()).inert().a11y_hidden()
        } else {
            slot.child(main.grow(1.0).min_h(0.0))
        }
    }

    /// The sidebar's state as drawn.
    pub(super) fn sidebar(&self, s: &App) -> PaneState {
        let mut p = s.sidebar;
        if !self.sidebar {
            p.set_open(false);
        }
        p
    }

    /// `shell` with the detail pane at its width.
    pub(super) fn inspector(&self, s: &App, k: &Kit, shell: SplitView, pane: El) -> SplitView {
        let mut state = s.inspector;
        if self.swapped {
            state = state.range(self.pane, self.pane);
        }
        state.set_width(self.pane);
        // At the window's left edge the pane's header clears the traffic lights and the toggle.
        let bare = self.swapped && self.left <= FRAME;
        let band = el().key("pane-band").w_full().h(if bare { FRAME + toolbar_height(k) } else { 0.0 }).window_drag();
        let pane = col().w_full().h_full().child(band).child(col().key("pane-slot").w_full().grow(1.0).min_h(0.0).child(pane));
        let shell = if self.sidebar { shell } else { shell.hide_sidebar_toggle() };
        shell.inspector(
            &state,
            |s: &mut App| {
                // A drag starts from the width on screen, not from a wider one there is no room for.
                let f = fit(s, s.win_w);
                if !f.swapped && !s.inspector.is_resizing() {
                    s.inspector.set_width(f.pane);
                }
                &mut s.inspector
            },
            pane,
        )
    }

    /// What goes over the shell: with the detail pane in the main pane's place there is nothing
    /// to resize, so its grip (and the main pane's border) is covered.
    pub(super) fn cover(&self, k: &Kit) -> Option<El> {
        self.swapped.then(|| {
            el().key("pane-cover").absolute(self.left, 0.0).w(BORDER + GRIP).h_full().fill(k.c.bg_deep).on_press(|_: &mut App| {}).a11y_hidden()
        })
    }
}

#[cfg(test)]
mod tests;
