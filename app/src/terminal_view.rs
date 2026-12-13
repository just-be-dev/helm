//! The terminal in a command card (docs/design/inline-command-runner.md "The card"): a
//! libghostty-vt screen (`helm-vt`) fed by the command's PTY (`pty.rs`), drawn with Rune's
//! `grid`, with the keyboard going back to the PTY.
//!
//! - Output: the PTY's reader thread appends to a shared buffer and wakes the UI thread once
//!   per batch ([`Feed`]), so heavy output costs one screen update per frame, not one per read.
//!   Each update copies the screen and rebuilds only the rows that changed, handing the rest
//!   back as the same `Rc<GridRow>` so Rune keeps their shaping.
//! - Keys: typed text is written as UTF-8; named keys and Ctrl combinations go through
//!   libghostty-vt's encoder (which follows the program's cursor-key and keypad modes); ⌘V
//!   pastes through the terminal's bracketed paste; other ⌘ chords stay the app's. Nothing typed
//!   is logged or kept: it goes straight to the PTY.
//! - Size: the card's width sets the columns; 12 rows, 30 while the program uses the alternate
//!   screen (a full-screen program such as vim or top). The wheel scrolls the scrollback.
//! - Ended: the card collapses to its header (the exit status and a Show output toggle); the
//!   toggle shows every line again ([`Terminal::expanded`]), scrollable at the same height.

use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use helm_vt::{Cell, Frame, Key as VtKey, Mods as VtMods, Rgb, Vt};
use rune::{Color, El, GridRow, Key, KeyEvent, Span, TextStyle, Tx, grid};

use crate::client::ToUi;
use crate::host::Remote as Pty;
use crate::pty::Event;
use crate::state::App;

/// Rows while the program draws line by line, and on the alternate screen.
pub const ROWS: u16 = 12;
/// The lines an ended run keeps showing until the user expands it.
pub const ALT_ROWS: u16 = 30;
/// Columns before the card was laid out, and the bounds a layout can set.
pub const COLS: u16 = 100;
const MIN_COLS: u16 = 20;
const MAX_COLS: u16 = 400;
/// The grid's padding inside its dark box, in points.
pub const PAD: f32 = 8.0;
const FONT_SIZE: f32 = 12.0;
const LINE: f32 = 16.0;

/// The terminal's own colours, the same in light and dark mode (a terminal is dark).
const DEFAULT_FG: Rgb = (0xd8, 0xdc, 0xe1);
const DEFAULT_BG: Rgb = (0x17, 0x19, 0x1d);
const CURSOR: Rgb = (0x8a, 0xb4, 0xf8);

/// A run's key: (agent, item).
pub type RunKey = (String, String);

/// How long a finished run's row stays in the command dock (so its exit badge is seen).
pub const LEAVE_AFTER: std::time::Duration = std::time::Duration::from_secs(4);

/// One inline run's screen and process.
pub struct Terminal {
    vt: Vt,
    /// `None` in sample scenes (a screen with no process behind it).
    pty: Option<Pty>,
    rows: Vec<Rc<GridRow>>,
    last: Vec<Vec<Cell>>,
    cursor: Option<(u16, u16)>,
    pub exit: Option<i32>,
    /// A password or 2FA prompt is reading with echo off.
    pub hidden: bool,
    /// The item the run answers, as it was when it started: the card keeps showing the run
    /// after helmd resolves the item.
    pub item: Option<crate::protocol::DigestItem>,
    /// A replayed screen (sample scenes) shows a hidden-typing prompt.
    replay_hidden: bool,
    pub alternate: bool,
    pub title: String,
    cols: u16,
    /// An ended run's output shows in the card (the card's Show output toggle); hidden by default.
    pub expanded: bool,
    /// The command dock shows this run's terminal under its row (Show / Hide, `dock.rs`). A run
    /// started here opens shown; one re-attached after a relaunch opens hidden.
    pub docked: bool,
    /// When the run ended: the command dock lets its row go [`LEAVE_AFTER`] later
    /// ([`Terminal::left_dock`]).
    pub settled: Option<std::time::Instant>,
    /// Wheel points not yet worth a whole row.
    wheel: f32,
}

impl std::fmt::Debug for Terminal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Terminal").field("pty", &self.pty).field("exit", &self.exit).field("cols", &self.cols).finish()
    }
}

fn style() -> TextStyle {
    TextStyle::new(FONT_SIZE, 400.0).lh(LINE).mono()
}

/// The size of a cell in points: the mono font's advance, and the line height. Measured the
/// first time a terminal is drawn or resized, once the app's fonts are in (a scene's state is
/// built before they are, and measures a fallback font).
fn cell_size() -> (f32, f32) {
    thread_local! { static CELL: std::cell::Cell<Option<f32>> = const { std::cell::Cell::new(None) }; }
    let w = CELL.with(|c| {
        c.get().unwrap_or_else(|| {
            let (w, _) = rune::text::measure("0123456789", &[], style(), None);
            let w = if w > 1.0 { w / 10.0 } else { FONT_SIZE * 0.6 };
            c.set(Some(w));
            w
        })
    });
    (w, LINE)
}

fn color(rgb: Rgb) -> Color {
    let lin = |c: u8| rune::theme::srgb_decode(f32::from(c) / 255.0);
    Color { r: lin(rgb.0), g: lin(rgb.1), b: lin(rgb.2), a: 1.0 }
}

fn mix(a: Rgb, b: Rgb) -> Rgb {
    let m = |x: u8, y: u8| ((u16::from(x) + u16::from(y)) / 2) as u8;
    (m(a.0, b.0), m(a.1, b.1), m(a.2, b.2))
}

/// A cell's ink and background, with inverse, faint and invisible applied.
fn inks(c: &Cell) -> (Rgb, Option<Rgb>) {
    let (mut fg, mut bg) = (c.fg.unwrap_or(DEFAULT_FG), c.bg);
    if c.inverse {
        let back = bg.unwrap_or(DEFAULT_BG);
        bg = Some(fg);
        fg = back;
    }
    if c.faint {
        fg = mix(fg, bg.unwrap_or(DEFAULT_BG));
    }
    if c.invisible {
        fg = bg.unwrap_or(DEFAULT_BG);
    }
    (fg, bg)
}

/// A run of cells with one look: its start in the line, and (ink, bold, italic, underline).
type StyleRun = Option<(usize, (Rgb, bool, bool, bool))>;

/// One screen row as a grid row: the narrow ASCII cells as one styled line, other cells pinned
/// to their columns, background runs as fills, and the cursor as a fill under its cell.
pub fn grid_row(cells: &[Cell], cursor: Option<u16>) -> GridRow {
    let st = style();
    let mut line = String::new();
    let mut spans: Vec<Span> = Vec::new();
    let mut pinned: Vec<(u16, u16, String, Rgb)> = Vec::new();
    let mut fills: Vec<(u16, u16, Rgb)> = Vec::new();
    let mut run: StyleRun = None;
    let close = |spans: &mut Vec<Span>, run: &mut StyleRun, end: usize| {
        if let Some((start, (fg, bold, italic, underline))) = run.take()
            && end > start
            && (fg != DEFAULT_FG || bold || italic || underline)
        {
            let mut sp = Span::new(start, end).color(color(fg));
            if bold {
                sp = sp.bold();
            }
            if italic {
                sp = sp.italic();
            }
            if underline {
                sp = sp.underline(color(fg));
            }
            spans.push(sp);
        }
    };
    for (col, c) in cells.iter().enumerate() {
        let col = col as u16;
        if c.width == 0 {
            continue;
        }
        let (fg, bg) = inks(c);
        if let Some(bg) = bg.filter(|b| *b != DEFAULT_BG) {
            match fills.last_mut() {
                Some((_, end, last)) if *end == col && *last == bg => *end = col + u16::from(c.width),
                _ => fills.push((col, col + u16::from(c.width), bg)),
            }
        }
        let ascii = c.width == 1 && c.text.len() == 1 && c.text.is_ascii();
        if !ascii && !c.text.is_empty() && !c.text.chars().all(char::is_whitespace) {
            pinned.push((col, u16::from(c.width), c.text.clone(), fg));
            close(&mut spans, &mut run, line.len());
            line.push_str(&" ".repeat(usize::from(c.width)));
            continue;
        }
        let key = (fg, c.bold, c.italic, c.underline);
        if run.as_ref().is_none_or(|(_, k)| *k != key) {
            close(&mut spans, &mut run, line.len());
            run = Some((line.len(), key));
        }
        line.push_str(if ascii { &c.text } else { " " });
    }
    close(&mut spans, &mut run, line.len());
    let trimmed = line.trim_end().len();
    spans.retain(|s| (s.start as usize) < trimmed);
    for s in &mut spans {
        s.end = s.end.min(trimmed as u32);
    }
    line.truncate(trimmed);
    let mut row = GridRow::new(line, spans, st);
    for (start, end, bg) in fills {
        row = row.fill(start, end, color(bg));
    }
    if let Some(col) = cursor {
        let w = cells.get(usize::from(col)).map_or(1, |c| u16::from(c.width.max(1)));
        row = row.fill(col, col + w, color(CURSOR).alpha(0.55));
    }
    for (col, width, text, fg) in pinned {
        row = row.cell(col, width, text, st, color(fg));
    }
    row
}

impl Terminal {
    fn with(vt: Vt, pty: Option<Pty>, cols: u16) -> Terminal {
        let mut t = Terminal {
            vt,
            pty,
            rows: Vec::new(),
            last: Vec::new(),
            cursor: None,
            exit: None,
            hidden: false,
            replay_hidden: false,
            item: None,
            alternate: false,
            title: String::new(),
            cols,
            expanded: false,
            docked: false,
            settled: None,
            wheel: 0.0,
        };
        t.refresh();
        t
    }

    /// A replayed screen that says typing is hidden, as a password prompt does.
    pub fn replay_hidden(&mut self) {
        self.replay_hidden = true;
        self.refresh();
    }

    /// A screen with nothing behind it, showing `bytes` (sample scenes and tests).
    pub fn replay(cols: u16, rows: u16, bytes: &[u8]) -> Terminal {
        let mut vt = Vt::new(cols, rows, |_| {});
        vt.write(bytes);
        Terminal::with(vt, None, cols)
    }

    pub fn running(&self) -> bool {
        // A replayed screen (no process) runs until `ended`.
        self.exit.is_none() && self.pty.as_ref().is_none_or(|p| !p.exited())
    }

    pub fn stopping(&self) -> bool {
        self.pty.as_ref().is_some_and(Pty::stopping)
    }

    pub fn cell(&self) -> (f32, f32) {
        cell_size()
    }

    pub fn cols(&self) -> u16 {
        self.cols
    }

    /// Output from the PTY.
    pub fn feed(&mut self, bytes: &[u8]) {
        self.vt.write(bytes);
        self.refresh();
    }

    /// The program ended.
    pub fn ended(&mut self, code: i32) {
        self.exit = Some(code);
        self.settled = Some(std::time::Instant::now());
        self.hidden = false;
        self.refresh();
    }

    /// Copies the screen and rebuilds the rows that changed; follows the alternate screen's size.
    fn refresh(&mut self) {
        let alternate = self.vt.alternate_screen();
        if alternate != self.alternate {
            self.alternate = alternate;
            self.resize(self.cols);
        }
        let frame: Frame = self.vt.frame();
        let cursor = if self.exit.is_none() && frame.cursor_visible { frame.cursor } else { None };
        self.hidden = self.exit.is_none() && (frame.password_input || self.replay_hidden || self.pty.as_ref().is_some_and(Pty::typing_hidden));
        self.title = self.vt.title();
        let mut rows = Vec::with_capacity(frame.rows.len());
        for (i, cells) in frame.rows.iter().enumerate() {
            let at = cursor.filter(|(_, r)| usize::from(*r) == i).map(|(c, _)| c);
            let was = self.cursor.filter(|(_, r)| usize::from(*r) == i).map(|(c, _)| c);
            match (self.rows.get(i), self.last.get(i)) {
                (Some(row), Some(last)) if last == cells && at == was => rows.push(row.clone()),
                _ => rows.push(Rc::new(grid_row(cells, at))),
            }
        }
        self.rows = rows;
        self.last = frame.rows;
        self.cursor = cursor;
    }

    /// The card is `cols` wide now.
    pub fn resize(&mut self, cols: u16) {
        let cols = cols.clamp(MIN_COLS, MAX_COLS);
        let rows = if self.alternate { ALT_ROWS } else { ROWS };
        if (cols, rows) == self.vt.size() {
            return;
        }
        self.cols = cols;
        // An ended run's screen still reflows to the card (nothing to tell a process).
        let (cw, ch) = cell_size();
        let px = (cw.round() as u32, ch.round() as u32);
        self.vt.resize(cols, rows, px);
        if let Some(p) = self.pty.as_ref().filter(|_| self.exit.is_none()) {
            p.resize(cols, rows);
        }
        self.last.clear();
        self.refresh();
    }

    /// The rows to draw: the whole screen while it runs (and for a full-screen program); once
    /// it ended, up to the last row with something on it (the card hides them until expanded).
    pub fn shown_rows(&self) -> Vec<Rc<GridRow>> {
        if self.exit.is_none() || self.alternate {
            return self.rows.clone();
        }
        self.rows[..self.used_rows()].to_vec()
    }

    /// The screen's rows up to the last one with something on it (at least one).
    pub fn used_rows(&self) -> usize {
        let used = self.last.iter().rposition(|r| r.iter().any(|c| !c.text.trim().is_empty())).map_or(1, |i| i + 1);
        used.min(self.rows.len())
    }

    /// Whether the run's row has left the command dock by `now`: it ended [`LEAVE_AFTER`] ago.
    /// (Its output stays on the feed's ran card.)
    pub fn left_dock(&self, now: std::time::Instant) -> bool {
        !self.running() && self.settled.is_some_and(|at| now.duration_since(at) >= LEAVE_AFTER)
    }

    /// The screen's last line with something on it, trimmed: the dock's preview of a hidden run.
    pub fn last_line(&self) -> String {
        self.last
            .iter()
            .rev()
            .map(|r| r.iter().filter(|c| c.width > 0).map(|c| if c.text.is_empty() { " " } else { c.text.as_str() }).collect::<String>())
            .find(|l| !l.trim().is_empty())
            .map(|l| l.trim().to_string())
            .unwrap_or_default()
    }

    /// The card shows the terminal: while it runs, and once ended only when expanded.
    pub fn output_shown(&self) -> bool {
        self.exit.is_none() || self.expanded
    }

    /// The wheel moved the content `dy` points (positive: down, so the view goes up into the
    /// scrollback). False when there is nothing to scroll, so the page scrolls instead.
    pub fn wheel(&mut self, dy: f32) -> bool {
        if self.alternate || self.vt.scrollback_rows() == 0 {
            return false;
        }
        self.wheel += dy;
        let lines = (self.wheel / cell_size().1).trunc();
        if lines != 0.0 {
            self.wheel -= lines * cell_size().1;
            self.vt.scroll(-(lines as isize));
            self.last.clear();
            self.refresh();
        }
        true
    }

    /// The screen as text (tests, the accessibility label of an ended run).
    #[cfg(test)]
    pub fn text(&mut self) -> String {
        self.vt.screen_text()
    }

    fn write(&self, bytes: &[u8]) {
        if let Some(p) = &self.pty {
            p.write(bytes);
        }
    }

    /// A key press in the focused terminal; false when it is not the terminal's (⌘ chords).
    pub fn key(&mut self, ev: &KeyEvent) -> Input {
        if !self.running() {
            return Input::NotMine;
        }
        let input = input_for(&mut self.vt, ev);
        if let Input::Bytes(b) = &input {
            self.vt.scroll_to_bottom();
            self.write(b);
        }
        input
    }

    pub fn paste(&mut self, text: &str) {
        if self.running() && !text.is_empty() {
            let bytes = self.vt.encode_paste(text);
            self.write(&bytes);
        }
    }

    pub fn stop(&mut self) {
        if let Some(p) = self.pty.as_mut() {
            p.stop();
        }
    }
}

/// What a key press does.
#[derive(Debug, PartialEq, Eq)]
pub enum Input {
    Bytes(Vec<u8>),
    /// ⌘V: read the clipboard and paste it.
    Paste,
    NotMine,
}

/// The bytes for `ev` (see the module docs).
pub fn input_for(vt: &mut Vt, ev: &KeyEvent) -> Input {
    let m = ev.mods;
    let mods = VtMods { shift: m.shift, ctrl: m.ctrl, alt: m.alt, logo: false };
    let named = match &ev.key {
        Key::Command('v') => return Input::Paste,
        Key::Command(_) => return Input::NotMine,
        Key::Text(_) if m.cmd => return Input::NotMine,
        Key::Text(t) if m.ctrl => {
            let mut chars = t.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => return Input::Bytes(vt_key(vt, VtKey::Char(c.to_ascii_lowercase()), mods, Some(t))),
                _ => return Input::Bytes(t.as_bytes().to_vec()),
            }
        }
        // ⌥ types the layout's character on a Mac (as Terminal and Ghostty do by default).
        Key::Text(t) => return Input::Bytes(t.as_bytes().to_vec()),
        Key::Enter => VtKey::Enter,
        Key::Tab => VtKey::Tab,
        Key::Backspace => VtKey::Backspace,
        Key::Escape => VtKey::Escape,
        Key::Up => VtKey::Up,
        Key::Down => VtKey::Down,
        Key::Left => VtKey::Left,
        Key::Right => VtKey::Right,
        Key::Home => VtKey::Home,
        Key::End => VtKey::End,
        Key::PageUp => VtKey::PageUp,
        Key::PageDown => VtKey::PageDown,
        Key::Insert => VtKey::Insert,
        Key::Delete => VtKey::Delete,
        Key::Function(n) if (1..=12).contains(n) => VtKey::F(*n),
        _ => return Input::NotMine,
    };
    Input::Bytes(vt_key(vt, named, mods, None))
}

fn vt_key(vt: &mut Vt, key: VtKey, mods: VtMods, text: Option<&str>) -> Vec<u8> {
    vt.encode_key(key, mods, text)
}

/// The PTY's output on its way to the UI thread: the reader appends, and only the first chunk of
/// a batch posts a job, which takes everything gathered by the time it runs.
struct Feed {
    buf: Mutex<Vec<u8>>,
    posted: AtomicBool,
}

/// The inline runs the app holds, by (agent, item).
#[derive(Debug)]
pub struct Terminals {
    runs: HashMap<RunKey, Terminal>,
    /// The columns the last laid-out terminal had: a new run starts at that width.
    pub cols: u16,
    /// Runs the app could not re-attach to (not tried again).
    unreachable: std::collections::HashSet<RunKey>,
}

impl Default for Terminals {
    fn default() -> Terminals {
        Terminals { runs: HashMap::new(), cols: COLS, unreachable: Default::default() }
    }
}

impl Terminals {
    pub fn get(&self, key: &RunKey) -> Option<&Terminal> {
        self.runs.get(key)
    }

    pub fn get_mut(&mut self, key: &RunKey) -> Option<&mut Terminal> {
        self.runs.get_mut(key)
    }

    pub fn insert(&mut self, key: RunKey, t: Terminal) {
        self.runs.insert(key, t);
    }

    /// Every run the app holds (running or ended), in no particular order.
    pub fn iter(&self) -> impl Iterator<Item = (&RunKey, &Terminal)> {
        self.runs.iter()
    }

    /// Forgets the terminal of a run that ended.
    pub fn remove_ended(&mut self, key: &RunKey) {
        if self.runs.get(key).is_some_and(|t| !t.running()) {
            self.runs.remove(key);
        }
    }

    /// Stops `key`'s run if it still runs and drops its terminal (a profile login cancelled).
    pub fn discard(&mut self, key: &RunKey) {
        if let Some(mut t) = self.runs.remove(key)
            && t.running()
        {
            t.stop();
        }
    }

    /// Whether to try attaching to `key`'s host: no terminal for it yet, and no failed try.
    pub fn may_attach(&self, key: &RunKey) -> bool {
        !self.runs.contains_key(key) && !self.unreachable.contains(key)
    }

    pub fn unreachable(&mut self, key: RunKey) {
        self.unreachable.insert(key);
    }
}

/// Where a run's output and exit go: the reader appends to a [`Feed`] and the UI thread drains it.
fn on_event(key: RunKey, to_ui: ToUi<App>) -> impl Fn(Event) + Send + Sync + 'static {
    let feed = Arc::new(Feed { buf: Mutex::new(Vec::new()), posted: AtomicBool::new(false) });
    move |event| match event {
        Event::Output(bytes) => {
            feed.buf.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(&bytes);
            if !feed.posted.swap(true, Ordering::AcqRel) {
                let (feed, key) = (feed.clone(), key.clone());
                to_ui(Box::new(move |s: &mut App, _: &mut Tx| {
                    feed.posted.store(false, Ordering::Release);
                    let bytes = std::mem::take(&mut *feed.buf.lock().unwrap_or_else(|e| e.into_inner()));
                    if let Some(t) = s.terminals.get_mut(&key) {
                        t.feed(&bytes);
                    }
                }));
            }
        }
        Event::Exited(code) => {
            let key = key.clone();
            to_ui(Box::new(move |s: &mut App, tx: &mut Tx| {
                if let Some(t) = s.terminals.get_mut(&key) {
                    t.ended(code);
                    s.cue(crate::sound::Cue::RunExited(code));
                }
                // Draw again once the row may leave the strip.
                tx.wake_after(LEAVE_AFTER + std::time::Duration::from_millis(50));
                s.refresh_status();
            }));
        }
    }
}

/// The terminal over a run's host connection.
fn over(pty: Pty, cols: u16, rows: u16) -> Terminal {
    let writer = pty.writer();
    let vt = Vt::new(cols, rows, move |reply| {
        if let Ok(mut w) = writer.lock() {
            let _ = std::io::Write::write_all(&mut *w, reply);
        }
    });
    Terminal::with(vt, Some(pty), cols)
}

/// Starts `spec` under a PTY host (`host.rs`) with a terminal for it; output and the exit come
/// back through `to_ui`.
pub fn start(spec: &crate::pty::Spec<'_>, key: RunKey, to_ui: ToUi<App>) -> Result<Terminal, String> {
    let pty = crate::host::launch(spec, on_event(key, to_ui))?;
    Ok(over(pty, spec.size.0, spec.size.1))
}

/// Attaches to a run still going under its host (the app relaunched while it ran): the host
/// replays what it printed so far, then streams.
pub fn reattach(result_dir: &std::path::Path, key: RunKey, cols: u16, to_ui: ToUi<App>) -> Result<Terminal, String> {
    let pty = crate::host::attach(result_dir, Arc::new(on_event(key, to_ui)))?;
    // The command may have drawn for another width: tell it this card's.
    pty.resize(cols, ROWS);
    Ok(over(pty, cols, ROWS))
}

/// The terminal element for run `key`: the grid in its dark box, focused while it runs.
/// The key of the terminal in the card keyed `el_key` (it takes the keyboard).
pub fn focus_key(el_key: &str) -> String {
    format!("{el_key}-terminal")
}

pub fn view(t: &Terminal, key: &RunKey, el_key: &str) -> El {
    let (cw, ch) = t.cell();
    let rows = t.shown_rows();
    let n = rows.len().max(1) as f32;
    // The grid fills the width (cells past it are clipped until `on_layout` resizes the PTY).
    let mut g = grid(t.cols(), cw, ch, rows).w_full().h(n * ch);
    if let Some((c, r)) = t.cursor {
        g = g.grid_caret(c, r);
    }
    let fit = key.clone();
    let mut boxed =
        rune::col().key(focus_key(el_key)).w_full().px(PAD).py(PAD).radius(6.0).fill(color(DEFAULT_BG)).clip_rounded(6.0).child(g).on_layout(
            move |s: &mut App, r: [f32; 4]| {
                if let Some(t) = s.terminals.get_mut(&fit) {
                    let cols = ((r[2] - 2.0 * PAD) / t.cell().0).floor();
                    if cols.is_finite() && cols >= 1.0 {
                        t.resize(cols as u16);
                        let cols = t.cols();
                        s.terminals.cols = cols;
                    }
                }
            },
        );
    let wk = key.clone();
    boxed = boxed.on_wheel(move |s: &mut App, ev, tx| {
        let used = s.terminals.get_mut(&wk).is_some_and(|t| t.wheel(ev.dy));
        if used {
            tx.instant();
        }
        used
    });
    if t.running() {
        let (k1, k2) = (key.clone(), key.clone());
        boxed = boxed.focusable(true).autofocus().label("Terminal: type here to answer the command").on_key(
            move |s: &mut App, ev: &KeyEvent, tx: &mut Tx| {
                let Some(t) = s.terminals.get_mut(&k1) else { return false };
                match t.key(ev) {
                    Input::Bytes(_) => true,
                    Input::NotMine => false,
                    Input::Paste => {
                        let key = k2.clone();
                        tx.read_clipboard(move |s: &mut App, content: &rune::ClipboardContent, _: &mut Tx| {
                            if let Some(t) = s.terminals.get_mut(&key) {
                                t.paste(content.text());
                            }
                        });
                        true
                    }
                }
            },
        );
    }
    boxed
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::Mods;

    fn ev(key: Key, f: impl FnOnce(&mut Mods)) -> KeyEvent {
        let mut mods = Mods::default();
        f(&mut mods);
        KeyEvent { key, mods }
    }

    #[test]
    fn keys_become_the_bytes_a_terminal_sends() {
        let mut vt = Vt::new(80, 24, |_| {});
        let b = |vt: &mut Vt, e: KeyEvent| input_for(vt, &e);
        assert_eq!(b(&mut vt, ev(Key::Text("é".into()), |_| {})), Input::Bytes("é".as_bytes().to_vec()));
        assert_eq!(b(&mut vt, ev(Key::Enter, |_| {})), Input::Bytes(b"\r".to_vec()));
        assert_eq!(b(&mut vt, ev(Key::Text("c".into()), |m| m.ctrl = true)), Input::Bytes(vec![3]));
        assert_eq!(b(&mut vt, ev(Key::Up, |_| {})), Input::Bytes(b"\x1b[A".to_vec()));
        vt.write(b"\x1b[?1h");
        assert_eq!(b(&mut vt, ev(Key::Up, |_| {})), Input::Bytes(b"\x1bOA".to_vec()), "application cursor keys");
        assert_eq!(b(&mut vt, ev(Key::Backspace, |_| {})), Input::Bytes(vec![0x7f]));
        assert_eq!(b(&mut vt, ev(Key::Tab, |m| m.shift = true)), Input::Bytes(b"\x1b[Z".to_vec()));
        assert_eq!(b(&mut vt, ev(Key::Command('v'), |m| m.cmd = true)), Input::Paste);
        assert_eq!(b(&mut vt, ev(Key::Command('k'), |m| m.cmd = true)), Input::NotMine, "the app's shortcuts stay the app's");
    }

    #[test]
    fn rows_keep_colours_wide_cells_and_the_cursor() {
        let mut t = Terminal::replay(20, 4, "\x1b[31mred\x1b[0m 日本 \x1b[44mblue\x1b[0m".as_bytes());
        assert!(t.text().starts_with("red 日本 blue"));
        let rows = t.shown_rows();
        assert_eq!(rows.len(), 4, "a running screen shows every row");
        // Unchanged rows are the same Rc after more output.
        let before: Vec<_> = t.rows.clone();
        t.feed(b"\r\n\r\nline three");
        assert!(Rc::ptr_eq(&before[1], &t.rows[1]), "an untouched row is handed back");
        assert!(!Rc::ptr_eq(&before[0], &t.rows[0]), "the row the cursor left is rebuilt");
        t.ended(0);
        assert_eq!(t.shown_rows().len(), 3, "an ended run shows up to its last line");
    }

    #[test]
    fn an_ended_run_collapses_until_expanded() {
        let mut t = Terminal::replay(30, ROWS, b"one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\n");
        assert_eq!(t.shown_rows().len(), usize::from(ROWS), "running: the whole screen");
        assert!(t.output_shown(), "a running terminal shows");
        t.ended(1);
        assert!(!t.output_shown(), "exit collapses it, whatever the status");
        t.expanded = true;
        assert!(t.output_shown());
        assert_eq!(t.shown_rows().len(), 6, "expanded: every line it printed");
    }

    #[test]
    fn the_wheel_scrolls_only_when_there_is_scrollback() {
        let mut t = Terminal::replay(30, 4, b"a\r\nb\r\nc");
        assert!(!t.wheel(40.0), "nothing to scroll: the page takes the wheel");
        t.feed(b"\r\nd\r\ne\r\nf\r\ng");
        assert!(t.wheel(cell_size().1 * 2.0));
        assert_eq!(helm_vt::row_text(&t.last[0]).trim(), "b", "two rows up into the scrollback");
    }

    #[test]
    fn the_alternate_screen_grows_the_terminal() {
        let mut t = Terminal::replay(40, ROWS, b"");
        assert_eq!(t.vt.size(), (40, ROWS));
        t.feed(b"\x1b[?1049h");
        assert!(t.alternate);
        assert_eq!(t.vt.size(), (40, ALT_ROWS));
        t.feed(b"\x1b[?1049l");
        assert_eq!(t.vt.size(), (40, ROWS));
        t.resize(60);
        assert_eq!(t.vt.size(), (60, ROWS));
        t.resize(5);
        assert_eq!(t.vt.size(), (MIN_COLS, ROWS));
    }

    #[test]
    fn inverse_faint_and_invisible_cells_resolve_their_inks() {
        let c = |f: fn(&mut Cell)| {
            let mut c = Cell { text: "x".into(), width: 1, fg: Some((255, 0, 0)), ..Cell::default() };
            f(&mut c);
            inks(&c)
        };
        assert_eq!(c(|_| {}), ((255, 0, 0), None));
        assert_eq!(c(|c| c.inverse = true), (DEFAULT_BG, Some((255, 0, 0))));
        assert_eq!(c(|c| c.invisible = true), (DEFAULT_BG, None));
        assert_eq!(c(|c| c.faint = true).0, mix((255, 0, 0), DEFAULT_BG));
    }
}
