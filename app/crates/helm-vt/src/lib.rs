//! A safe wrapper over libghostty-vt 1.0.2, Ghostty's terminal emulation library (VT parsing,
//! screen state, scrollback, key encoding), for the Helm app's inline command runner
//! (docs/DESIGN.md "Proposed commands"). The app forbids unsafe code; this crate holds all of it.
//!
//! One [`Vt`] is one terminal: feed it the program's output with [`Vt::write`], read the visible
//! grid back as plain Rust values with [`Vt::frame`], and turn key presses into the bytes the
//! program expects with [`Vt::encode_key`] (which follows the modes the program set: cursor-key
//! mode, keypad mode, the kitty keyboard protocol). Replies the terminal owes the program (cursor
//! position reports, device attributes) go to the `on_write` callback given to [`Vt::new`].
//!
//! A `Vt` is neither `Send` nor `Sync`: use it from one thread (the app's UI thread).
//!
//! The library is the prebuilt static archive from the official XCFramework (see `build.rs`);
//! `src/ffi.rs` holds bindgen's output for the parts used here.

#[allow(non_camel_case_types, non_upper_case_globals, non_snake_case, dead_code, unsafe_op_in_unsafe_fn, clippy::all)]
mod ffi;

use std::ffi::c_void;
use std::marker::PhantomData;
use std::ptr::{null, null_mut};

/// The scrollback the terminal keeps, in bytes of its own page memory (libghostty-vt's default
/// is 10 KB). About 20–40k lines of typical output.
pub const SCROLLBACK_BYTES: usize = 4 * 1024 * 1024;

const BOLD: u16 = 1 << 0;
const ITALIC: u16 = 1 << 1;
const FAINT: u16 = 1 << 2;
const INVERSE: u16 = 1 << 4;
const INVISIBLE: u16 = 1 << 5;
const STRIKETHROUGH: u16 = 1 << 6;

/// An RGB colour.
pub type Rgb = (u8, u8, u8);

/// One cell of the screen, with its colours resolved (palette and 256-colour indices turned
/// into RGB). `fg`/`bg` are `None` for the terminal's default colours. `inverse` is left for the
/// renderer to apply (swap the cell's resolved foreground and background).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Cell {
    /// The cell's grapheme cluster, "" for an empty cell or a wide cell's spacer.
    pub text: String,
    pub fg: Option<Rgb>,
    pub bg: Option<Rgb>,
    pub bold: bool,
    pub italic: bool,
    pub faint: bool,
    pub inverse: bool,
    pub invisible: bool,
    pub underline: bool,
    pub strikethrough: bool,
    /// Columns the cell takes: 1, 2 for a wide cell (CJK, most emoji), 0 for the spacer after a
    /// wide cell or at the end of a row whose wide cell wrapped.
    pub width: u8,
    /// The URI of the OSC 8 hyperlink the cell is part of.
    pub link: Option<String>,
}

/// The visible screen.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Frame {
    /// Top to bottom, each row `cols` cells long.
    pub rows: Vec<Vec<Cell>>,
    /// Per row: it soft-wraps, so its line goes on in the next row.
    pub wrapped: Vec<bool>,
    /// The cursor's (column, row) in the viewport, when it is in it.
    pub cursor: Option<(u16, u16)>,
    pub cursor_visible: bool,
    /// The program asked the terminal to treat input as a password (Ghostty's heuristic; the
    /// app also checks the PTY's echo flag).
    pub password_input: bool,
    /// The default colours.
    pub fg: Rgb,
    pub bg: Rgb,
}

/// A key the app hands to [`Vt::encode_key`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    Enter,
    Tab,
    Backspace,
    Escape,
    Up,
    Down,
    Left,
    Right,
    Home,
    End,
    PageUp,
    PageDown,
    Insert,
    Delete,
    /// F1–F12.
    F(u8),
    /// A key that types a character (letters, digits, punctuation, space): its unshifted
    /// character, from which the physical key is derived for Ctrl and Alt combinations.
    Char(char),
}

/// Modifiers held with a key.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Mods {
    pub shift: bool,
    pub ctrl: bool,
    pub alt: bool,
    pub logo: bool,
}

impl Mods {
    fn bits(self) -> u16 {
        let mut m = 0;
        if self.shift {
            m |= ffi::GHOSTTY_MODS_SHIFT;
        }
        if self.ctrl {
            m |= ffi::GHOSTTY_MODS_CTRL;
        }
        if self.alt {
            m |= ffi::GHOSTTY_MODS_ALT;
        }
        if self.logo {
            m |= ffi::GHOSTTY_MODS_SUPER;
        }
        m as u16
    }
}

fn physical(key: Key) -> ffi::GhosttyKey {
    use ffi::*;
    match key {
        Key::Enter => GHOSTTY_KEY_ENTER,
        Key::Tab => GHOSTTY_KEY_TAB,
        Key::Backspace => GHOSTTY_KEY_BACKSPACE,
        Key::Escape => GHOSTTY_KEY_ESCAPE,
        Key::Up => GHOSTTY_KEY_ARROW_UP,
        Key::Down => GHOSTTY_KEY_ARROW_DOWN,
        Key::Left => GHOSTTY_KEY_ARROW_LEFT,
        Key::Right => GHOSTTY_KEY_ARROW_RIGHT,
        Key::Home => GHOSTTY_KEY_HOME,
        Key::End => GHOSTTY_KEY_END,
        Key::PageUp => GHOSTTY_KEY_PAGE_UP,
        Key::PageDown => GHOSTTY_KEY_PAGE_DOWN,
        Key::Insert => GHOSTTY_KEY_INSERT,
        Key::Delete => GHOSTTY_KEY_DELETE,
        Key::F(n) if (1..=12).contains(&n) => GHOSTTY_KEY_F1 + ffi::GhosttyKey::from(n - 1),
        Key::F(_) => GHOSTTY_KEY_UNIDENTIFIED,
        Key::Char(c) => match c.to_ascii_lowercase() {
            c @ 'a'..='z' => GHOSTTY_KEY_A + (c as u32 - 'a' as u32) as ffi::GhosttyKey,
            c @ '0'..='9' => GHOSTTY_KEY_DIGIT_0 + (c as u32 - '0' as u32) as ffi::GhosttyKey,
            ' ' => GHOSTTY_KEY_SPACE,
            '`' => GHOSTTY_KEY_BACKQUOTE,
            '\\' => GHOSTTY_KEY_BACKSLASH,
            '[' => GHOSTTY_KEY_BRACKET_LEFT,
            ']' => GHOSTTY_KEY_BRACKET_RIGHT,
            ',' => GHOSTTY_KEY_COMMA,
            '=' => GHOSTTY_KEY_EQUAL,
            '-' => GHOSTTY_KEY_MINUS,
            '.' => GHOSTTY_KEY_PERIOD,
            '\'' => GHOSTTY_KEY_QUOTE,
            ';' => GHOSTTY_KEY_SEMICOLON,
            '/' => GHOSTTY_KEY_SLASH,
            _ => GHOSTTY_KEY_UNIDENTIFIED,
        },
    }
}

type PtyWrite = Box<dyn FnMut(&[u8])>;

/// A terminal (see the crate docs).
pub struct Vt {
    term: ffi::GhosttyTerminal,
    render: ffi::GhosttyRenderState,
    rows: ffi::GhosttyRenderStateRowIterator,
    cells: ffi::GhosttyRenderStateRowCells,
    encoder: ffi::GhosttyKeyEncoder,
    event: ffi::GhosttyKeyEvent,
    size: (u16, u16),
    /// Boxed twice so the userdata pointer libghostty holds stays put.
    on_write: Box<PtyWrite>,
    /// The handles are used from one thread only.
    _not_send: PhantomData<*mut ()>,
}

fn check(r: ffi::GhosttyResult, what: &str) {
    assert!(r == ffi::GHOSTTY_SUCCESS, "libghostty-vt: {what} failed ({r})");
}

unsafe extern "C" fn write_pty(_t: ffi::GhosttyTerminal, ud: *mut c_void, data: *const u8, len: usize) {
    if ud.is_null() || data.is_null() {
        return;
    }
    // SAFETY: `ud` is the `Box<PtyWrite>` the `Vt` owns (it outlives the terminal); libghostty
    // calls this synchronously inside `vt_write`, on the thread that owns the `Vt`.
    let f = unsafe { &mut *ud.cast::<PtyWrite>() };
    f(unsafe { std::slice::from_raw_parts(data, len) });
}

impl Vt {
    /// A `cols` × `rows` terminal. `on_write` gets the bytes the terminal answers the program
    /// with (write them to the PTY).
    pub fn new(cols: u16, rows: u16, on_write: impl FnMut(&[u8]) + 'static) -> Vt {
        let (cols, rows) = (cols.max(1), rows.max(1));
        let mut v = Vt {
            term: null_mut(),
            render: null_mut(),
            rows: null_mut(),
            cells: null_mut(),
            encoder: null_mut(),
            event: null_mut(),
            size: (cols, rows),
            on_write: Box::new(Box::new(on_write)),
            _not_send: PhantomData,
        };
        // SAFETY: constructor calls with valid out-pointers and the default allocator (NULL);
        // every handle is freed once in Drop (a null one is skipped by the free functions). The
        // userdata pointer is the heap address of `v.on_write`'s inner box, stable for `v`'s life.
        unsafe {
            check(ffi::ghostty_terminal_new(null(), &mut v.term, cols, rows), "terminal_new");
            let ud: *mut PtyWrite = &mut *v.on_write;
            check(ffi::ghostty_terminal_set(v.term, ffi::GHOSTTY_TERMINAL_OPT_USERDATA, ud.cast()), "userdata");
            let cb: ffi::GhosttyTerminalWritePtyFn = Some(write_pty);
            let cb_ptr = std::mem::transmute::<ffi::GhosttyTerminalWritePtyFn, *const c_void>(cb);
            check(ffi::ghostty_terminal_set(v.term, ffi::GHOSTTY_TERMINAL_OPT_WRITE_PTY, cb_ptr), "write_pty");
            let bytes: usize = SCROLLBACK_BYTES;
            check(ffi::ghostty_terminal_set(v.term, ffi::GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, (&bytes as *const usize).cast()), "scrollback");
            check(ffi::ghostty_render_state_new(null(), &mut v.render), "render_state_new");
            check(ffi::ghostty_render_state_row_iterator_new(null(), &mut v.rows), "row_iterator_new");
            check(ffi::ghostty_render_state_row_cells_new(null(), &mut v.cells), "row_cells_new");
            check(ffi::ghostty_key_encoder_new(null(), &mut v.encoder), "key_encoder_new");
            check(ffi::ghostty_key_event_new(null(), &mut v.event), "key_event_new");
        }
        v
    }

    /// Feeds the program's output to the terminal.
    pub fn write(&mut self, data: &[u8]) {
        // SAFETY: a live handle and a valid slice; the write_pty callback it may call is ours.
        unsafe { ffi::ghostty_terminal_vt_write(self.term, data.as_ptr(), data.len()) }
    }

    /// (columns, rows).
    pub fn size(&self) -> (u16, u16) {
        self.size
    }

    /// Resizes the grid (reflowing the primary screen). `cell_px` is one cell's size in pixels,
    /// for programs that ask (XTWINOPS).
    pub fn resize(&mut self, cols: u16, rows: u16, cell_px: (u32, u32)) {
        let (cols, rows) = (cols.max(1), rows.max(1));
        if (cols, rows) == self.size {
            return;
        }
        // SAFETY: a live handle.
        unsafe { check(ffi::ghostty_terminal_resize(self.term, cols, rows, cell_px.0.max(1), cell_px.1.max(1)), "resize") };
        self.size = (cols, rows);
    }

    fn get<T>(&self, data: ffi::GhosttyTerminalData, out: &mut T) -> bool {
        // SAFETY: callers pass the out type the header documents for `data`.
        unsafe { ffi::ghostty_terminal_get(self.term, data, (out as *mut T).cast()) == ffi::GHOSTTY_SUCCESS }
    }

    /// Whether the program switched to the alternate screen (full-screen programs: vim, top, less).
    pub fn alternate_screen(&self) -> bool {
        let mut s: ffi::GhosttyTerminalScreen = 0;
        self.get(ffi::GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &mut s) && s == ffi::GHOSTTY_TERMINAL_SCREEN_ALTERNATE
    }

    /// Rows above the screen in the scrollback.
    pub fn scrollback_rows(&self) -> usize {
        let mut n: usize = 0;
        self.get(ffi::GHOSTTY_TERMINAL_DATA_SCROLLBACK_ROWS, &mut n);
        n
    }

    /// The title the program set (OSC 0/2), "" when none.
    pub fn title(&self) -> String {
        let mut s = ffi::GhosttyString { ptr: null(), len: 0 };
        if !self.get(ffi::GHOSTTY_TERMINAL_DATA_TITLE, &mut s) || s.ptr.is_null() {
            return String::new();
        }
        // SAFETY: the string borrows terminal memory valid until the next write; copied at once.
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(s.ptr, s.len) }).into_owned()
    }

    /// Whether a mode is set: a DEC private mode (`ansi` false), or an ANSI mode.
    pub fn mode(&self, number: u16, ansi: bool) -> bool {
        let mut m = ffi::GhosttyTerminalModeConfig { mode: (number & 0x7fff) | (u16::from(ansi) << 15), value: false };
        self.get(ffi::GHOSTTY_TERMINAL_DATA_MODE, &mut m) && m.value
    }

    /// Bracketed paste (DEC mode 2004).
    pub fn bracketed_paste(&self) -> bool {
        self.mode(2004, false)
    }

    /// The bytes a key press sends to the program, following the terminal's current modes.
    /// `text` is what the key types (the app's text input), if anything.
    pub fn encode_key(&mut self, key: Key, mods: Mods, text: Option<&str>) -> Vec<u8> {
        let mut buf = vec![0u8; 128];
        let t = text.unwrap_or("");
        for _ in 0..2 {
            let mut n = 0usize;
            // SAFETY: live handles; `t` and `buf` outlive the calls.
            let r = unsafe {
                check(ffi::ghostty_key_encoder_set_from_terminal(self.encoder, self.term), "encoder from terminal");
                ffi::ghostty_key_event_set_action(self.event, ffi::GHOSTTY_KEY_ACTION_PRESS);
                ffi::ghostty_key_event_set_key(self.event, physical(key));
                ffi::ghostty_key_event_set_mods(self.event, mods.bits());
                ffi::ghostty_key_event_set_utf8(self.event, ffi::GhosttyString { ptr: t.as_ptr(), len: t.len() });
                ffi::ghostty_key_encoder_encode(self.encoder, self.event, buf.as_mut_ptr(), buf.len(), &mut n)
            };
            if r == ffi::GHOSTTY_OUT_OF_SPACE {
                buf.resize(n.max(buf.len() * 2), 0);
                continue;
            }
            if r != ffi::GHOSTTY_SUCCESS {
                return Vec::new();
            }
            buf.truncate(n);
            return buf;
        }
        Vec::new()
    }

    /// The bytes pasting `text` sends: control characters that could run commands made safe,
    /// newlines as carriage returns, framed for bracketed paste when the program turned it on.
    pub fn encode_paste(&self, text: &str) -> Vec<u8> {
        let mut data = text.as_bytes().to_vec();
        let bracketed = self.bracketed_paste();
        let mut buf = vec![0u8; data.len() + 16];
        for _ in 0..3 {
            let mut n = 0usize;
            // SAFETY: `data` and `buf` are valid for their lengths; libghostty edits `data` in
            // place (stripping unsafe bytes), which is why it is our own copy.
            let r = unsafe { ffi::ghostty_paste_encode(data.as_mut_ptr().cast(), data.len(), bracketed, buf.as_mut_ptr(), buf.len(), &mut n) };
            if r == ffi::GHOSTTY_OUT_OF_SPACE {
                buf.resize(n.max(buf.len() * 2), 0);
                continue;
            }
            if r != ffi::GHOSTTY_SUCCESS {
                return Vec::new();
            }
            buf.truncate(n);
            return buf;
        }
        Vec::new()
    }

    /// Scrolls the viewport `delta` rows (negative: up into the scrollback).
    pub fn scroll(&mut self, delta: isize) {
        let s = ffi::GhosttyTerminalScrollViewport {
            tag: ffi::GHOSTTY_TERMINAL_SCROLL_VIEWPORT_DELTA,
            value: ffi::GhosttyTerminalScrollViewportValue { delta },
        };
        // SAFETY: a live handle and a tagged value.
        unsafe { ffi::ghostty_terminal_scroll_viewport(self.term, s) };
    }

    /// Scrolls the viewport back to the live screen.
    pub fn scroll_to_bottom(&mut self) {
        let s = ffi::GhosttyTerminalScrollViewport {
            tag: ffi::GHOSTTY_TERMINAL_SCROLL_VIEWPORT_BOTTOM,
            value: ffi::GhosttyTerminalScrollViewportValue { row: 0 },
        };
        // SAFETY: as in `scroll`.
        unsafe { ffi::ghostty_terminal_scroll_viewport(self.term, s) };
    }

    /// The terminal's text as plain text, scrollback and screen, lines unwrapped and trailing
    /// blanks trimmed: what the user saw, with cursor movement and redraws already applied.
    pub fn plain_text(&self) -> String {
        let mut f: ffi::GhosttyFormatter = null_mut();
        // SAFETY: a formatter over a live terminal, freed before return; the output buffer comes
        // from the default allocator and goes back to it with its length.
        unsafe {
            if ffi::ghostty_formatter_terminal_new(null(), &mut f, self.term) != ffi::GHOSTTY_SUCCESS {
                return String::new();
            }
            let fmt: ffi::GhosttyFormatterFormat = ffi::GHOSTTY_FORMATTER_FORMAT_PLAIN;
            let yes = true;
            ffi::ghostty_formatter_set(f, ffi::GHOSTTY_FORMATTER_OPT_EMIT, (&fmt as *const ffi::GhosttyFormatterFormat).cast());
            ffi::ghostty_formatter_set(f, ffi::GHOSTTY_FORMATTER_OPT_UNWRAP, (&yes as *const bool).cast());
            ffi::ghostty_formatter_set(f, ffi::GHOSTTY_FORMATTER_OPT_TRIM, (&yes as *const bool).cast());
            let (mut ptr, mut len): (*mut u8, usize) = (null_mut(), 0);
            let r = ffi::ghostty_formatter_format_alloc(f, null(), &mut ptr, &mut len);
            let out = if r == ffi::GHOSTTY_SUCCESS && !ptr.is_null() {
                let s = String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len)).into_owned();
                ffi::ghostty_free(null(), ptr, len);
                s
            } else {
                String::new()
            };
            ffi::ghostty_formatter_free(f);
            out
        }
    }

    /// The visible screen's rows as text (empty cells as spaces, trailing blanks and blank
    /// rows trimmed).
    pub fn screen_text(&mut self) -> String {
        let text = self.frame().rows.iter().map(|r| row_text(r).trim_end().to_owned()).collect::<Vec<_>>().join("\n");
        text.trim_end_matches('\n').to_owned()
    }

    /// Updates the render state and copies the visible grid out (about 65 µs for 60×12).
    pub fn frame(&mut self) -> Frame {
        let mut rows = Vec::with_capacity(usize::from(self.size.1));
        let mut wrapped = Vec::with_capacity(usize::from(self.size.1));
        // SAFETY: every get passes the out type the header documents; row and cell data is read
        // before the next render-state update. Size-prefixed structs get their `size` set.
        unsafe {
            check(ffi::ghostty_render_state_update(self.render, self.term), "render update");
            let mut colors: ffi::GhosttyRenderStateColors = std::mem::zeroed();
            colors.size = std::mem::size_of::<ffi::GhosttyRenderStateColors>();
            check(
                ffi::ghostty_render_state_get(
                    self.render,
                    ffi::GHOSTTY_RENDER_STATE_DATA_COLORS,
                    (&mut colors as *mut ffi::GhosttyRenderStateColors).cast(),
                ),
                "colors",
            );
            let mut cursor: ffi::GhosttyRenderStateCursor = std::mem::zeroed();
            cursor.size = std::mem::size_of::<ffi::GhosttyRenderStateCursor>();
            check(
                ffi::ghostty_render_state_get(
                    self.render,
                    ffi::GHOSTTY_RENDER_STATE_DATA_CURSOR,
                    (&mut cursor as *mut ffi::GhosttyRenderStateCursor).cast(),
                ),
                "cursor",
            );
            check(
                ffi::ghostty_render_state_get(
                    self.render,
                    ffi::GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR,
                    (&mut self.rows as *mut ffi::GhosttyRenderStateRowIterator).cast(),
                ),
                "rows",
            );
            let mut text = vec![0u8; 64];
            while ffi::ghostty_render_state_row_iterator_next(self.rows) {
                check(
                    ffi::ghostty_render_state_row_get(
                        self.rows,
                        ffi::GHOSTTY_RENDER_STATE_ROW_DATA_CELLS,
                        (&mut self.cells as *mut ffi::GhosttyRenderStateRowCells).cast(),
                    ),
                    "cells",
                );
                let mut raw_row: ffi::GhosttyRow = 0;
                let mut wraps = false;
                if ffi::ghostty_render_state_row_get(self.rows, ffi::GHOSTTY_RENDER_STATE_ROW_DATA_RAW, (&mut raw_row as *mut ffi::GhosttyRow).cast())
                    == ffi::GHOSTTY_SUCCESS
                {
                    ffi::ghostty_row_get(raw_row, ffi::GHOSTTY_ROW_DATA_WRAP, (&mut wraps as *mut bool).cast());
                }
                wrapped.push(wraps);
                let y = rows.len() as u32;
                let mut row = Vec::with_capacity(usize::from(self.size.0));
                while ffi::ghostty_render_state_row_cells_next(self.cells) {
                    let mut buf = ffi::GhosttyBuffer { ptr: text.as_mut_ptr(), cap: text.len(), len: 0 };
                    let graphemes = ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8;
                    let mut r = ffi::ghostty_render_state_row_cells_get(self.cells, graphemes, (&mut buf as *mut ffi::GhosttyBuffer).cast());
                    if r == ffi::GHOSTTY_OUT_OF_SPACE {
                        text.resize(buf.len.max(text.len() * 2), 0);
                        buf = ffi::GhosttyBuffer { ptr: text.as_mut_ptr(), cap: text.len(), len: 0 };
                        r = ffi::ghostty_render_state_row_cells_get(self.cells, graphemes, (&mut buf as *mut ffi::GhosttyBuffer).cast());
                    }
                    let len = if r == ffi::GHOSTTY_SUCCESS { buf.len.min(text.len()) } else { 0 };
                    let mut style: ffi::GhosttyStyle = std::mem::zeroed();
                    ffi::ghostty_render_state_row_cells_get(
                        self.cells,
                        ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE,
                        (&mut style as *mut ffi::GhosttyStyle).cast(),
                    );
                    let color = |what| {
                        let mut c = ffi::GhosttyColorRgb { r: 0, g: 0, b: 0 };
                        (ffi::ghostty_render_state_row_cells_get(self.cells, what, (&mut c as *mut ffi::GhosttyColorRgb).cast())
                            == ffi::GHOSTTY_SUCCESS)
                            .then_some((c.r, c.g, c.b))
                    };
                    let mut raw: ffi::GhosttyCell = 0;
                    ffi::ghostty_render_state_row_cells_get(
                        self.cells,
                        ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW,
                        (&mut raw as *mut ffi::GhosttyCell).cast(),
                    );
                    let mut wide: ffi::GhosttyCellWide = 0;
                    ffi::ghostty_cell_get(raw, ffi::GHOSTTY_CELL_DATA_WIDE, (&mut wide as *mut ffi::GhosttyCellWide).cast());
                    let mut has_link = false;
                    ffi::ghostty_cell_get(raw, ffi::GHOSTTY_CELL_DATA_HAS_HYPERLINK, (&mut has_link as *mut bool).cast());
                    let link = if has_link { self.link_at(row.len() as u16, y) } else { None };
                    let f = style.flags;
                    row.push(Cell {
                        link,
                        text: String::from_utf8_lossy(&text[..len]).into_owned(),
                        fg: color(ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR),
                        bg: color(ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR),
                        bold: f & BOLD != 0,
                        italic: f & ITALIC != 0,
                        faint: f & FAINT != 0,
                        inverse: f & INVERSE != 0,
                        invisible: f & INVISIBLE != 0,
                        underline: (f >> 8) & 0x7 != 0,
                        strikethrough: f & STRIKETHROUGH != 0,
                        width: match wide {
                            ffi::GHOSTTY_CELL_WIDE_WIDE => 2,
                            ffi::GHOSTTY_CELL_WIDE_SPACER_TAIL | ffi::GHOSTTY_CELL_WIDE_SPACER_HEAD => 0,
                            _ => 1,
                        },
                    });
                }
                rows.push(row);
            }
            let rgb = |c: ffi::GhosttyColorRgb| (c.r, c.g, c.b);
            Frame {
                rows,
                wrapped,
                cursor: cursor.viewport_has_value.then_some((cursor.viewport_x, cursor.viewport_y)),
                cursor_visible: cursor.visible,
                password_input: cursor.password_input,
                fg: rgb(colors.foreground),
                bg: rgb(colors.background),
            }
        }
    }
}

impl Vt {
    /// The OSC 8 hyperlink URI of the viewport cell (`x`, `y`), if it has one.
    fn link_at(&self, x: u16, y: u32) -> Option<String> {
        let point = ffi::GhosttyPoint {
            tag: ffi::GHOSTTY_POINT_TAG_VIEWPORT,
            value: ffi::GhosttyPointValue { coordinate: ffi::GhosttyPointCoordinate { x, y } },
        };
        // SAFETY: a live terminal handle and out-pointers of the header's types; the ref is used
        // at once, before the terminal changes. The URI is asked for its size first.
        unsafe {
            let mut r: ffi::GhosttyGridRef = std::mem::zeroed();
            if ffi::ghostty_terminal_grid_ref(self.term, point, &mut r) != ffi::GHOSTTY_SUCCESS {
                return None;
            }
            let mut len = 0usize;
            let res = ffi::ghostty_grid_ref_hyperlink_uri(&r, null_mut(), 0, &mut len);
            if res != ffi::GHOSTTY_OUT_OF_SPACE || len == 0 {
                return None;
            }
            let mut buf = vec![0u8; len];
            if ffi::ghostty_grid_ref_hyperlink_uri(&r, buf.as_mut_ptr(), buf.len(), &mut len) != ffi::GHOSTTY_SUCCESS {
                return None;
            }
            buf.truncate(len);
            String::from_utf8(buf).ok()
        }
    }
}

/// A row's text, one character per column (spaces for empty cells, nothing for spacers).
pub fn row_text(row: &[Cell]) -> String {
    row.iter().map(|c| if c.text.is_empty() && c.width != 0 { " " } else { c.text.as_str() }).collect()
}

impl Drop for Vt {
    fn drop(&mut self) {
        // SAFETY: each handle was created in `new` and is freed exactly once, the terminal last
        // (the render state and encoder hold no reference to it between calls).
        unsafe {
            ffi::ghostty_key_event_free(self.event);
            ffi::ghostty_key_encoder_free(self.encoder);
            ffi::ghostty_render_state_row_cells_free(self.cells);
            ffi::ghostty_render_state_row_iterator_free(self.rows);
            ffi::ghostty_render_state_free(self.render);
            ffi::ghostty_terminal_free(self.term);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    fn vt(cols: u16, rows: u16) -> (Vt, Rc<RefCell<Vec<u8>>>) {
        let replies = Rc::new(RefCell::new(Vec::new()));
        let r = replies.clone();
        (Vt::new(cols, rows, move |d: &[u8]| r.borrow_mut().extend_from_slice(d)), replies)
    }

    #[test]
    fn text_and_colours() {
        let (mut t, _) = vt(20, 3);
        t.write(b"plain \x1b[1;31mred\x1b[0m \x1b[38;2;1;2;3mrgb\x1b[0m\r\n\x1b[7minv\x1b[0m");
        let f = t.frame();
        assert_eq!(f.rows.len(), 3);
        assert_eq!(f.rows[0].len(), 20);
        assert_eq!(row_text(&f.rows[0]).trim_end(), "plain red rgb");
        let red = &f.rows[0][6];
        assert_eq!(red.text, "r");
        assert!(red.bold);
        assert!(red.fg.is_some_and(|(r, g, b)| r > 150 && r > g + 50 && r > b + 50), "{:?}", red.fg);
        assert_eq!(f.rows[0][10].fg, Some((1, 2, 3)));
        assert_eq!(f.rows[0][0].fg, None, "default colour");
        assert!(f.rows[1][0].inverse);
        assert_eq!(f.cursor, Some((3, 1)));
    }

    #[test]
    fn carriage_return_overwrites_and_wide_cells_take_two_columns() {
        let (mut t, _) = vt(20, 2);
        t.write("50%\r100% done\r\n日本".as_bytes());
        let f = t.frame();
        assert_eq!(row_text(&f.rows[0]).trim_end(), "100% done");
        assert_eq!((f.rows[1][0].text.as_str(), f.rows[1][0].width), ("日", 2));
        assert_eq!(f.rows[1][1].width, 0, "spacer");
        assert_eq!(f.rows[1][2].text, "本");
        assert_eq!(t.screen_text(), "100% done\n日本");
    }

    #[test]
    fn alternate_screen_title_and_scrollback() {
        let (mut t, _) = vt(10, 3);
        for i in 0..10 {
            t.write(format!("line {i}\r\n").as_bytes());
        }
        assert!(t.scrollback_rows() >= 7);
        assert!(t.plain_text().contains("line 0"), "{}", t.plain_text());
        t.write(b"\x1b]2;hello\x07\x1b[?1049h\x1b[Hfull");
        assert!(t.alternate_screen());
        assert_eq!(t.title(), "hello");
        assert_eq!(t.screen_text(), "full");
        t.write(b"\x1b[?1049l");
        assert!(!t.alternate_screen());
        assert!(t.screen_text().contains("line 9"));
    }

    #[test]
    fn keys_follow_the_modes() {
        let (mut t, _) = vt(10, 3);
        let none = Mods::default();
        assert_eq!(t.encode_key(Key::Up, none, None), b"\x1b[A");
        t.write(b"\x1b[?1h"); // application cursor keys (DECCKM)
        assert_eq!(t.encode_key(Key::Up, none, None), b"\x1bOA");
        assert_eq!(t.encode_key(Key::Enter, none, None), b"\r");
        assert_eq!(t.encode_key(Key::Char('c'), Mods { ctrl: true, ..none }, None), b"\x03");
        assert_eq!(t.encode_key(Key::Char('a'), none, Some("a")), b"a");
        assert_eq!(t.encode_key(Key::Backspace, none, None), b"\x7f");
    }

    #[test]
    fn paste_is_bracketed_when_asked_and_made_safe() {
        let (mut t, _) = vt(10, 3);
        assert_eq!(t.encode_paste("a\nb"), b"a\rb");
        t.write(b"\x1b[?2004h");
        assert!(t.bracketed_paste());
        let p = t.encode_paste("x\x1b[201~y");
        assert!(p.starts_with(b"\x1b[200~") && p.ends_with(b"\x1b[201~"), "{p:?}");
        assert!(!p[6..p.len() - 6].contains(&0x1b), "an embedded end marker cannot end the paste early");
    }

    #[test]
    fn replies_go_to_the_pty_callback() {
        let (mut t, replies) = vt(10, 3);
        t.write(b"ab\x1b[6n"); // cursor position report
        assert_eq!(replies.borrow().as_slice(), b"\x1b[1;3R");
    }

    #[test]
    fn resize_reflows() {
        let (mut t, _) = vt(10, 3);
        t.write(b"0123456789abcdef");
        t.resize(20, 3, (8, 16));
        assert_eq!(t.size(), (20, 3));
        assert_eq!(t.frame().rows[0].len(), 20);
        assert_eq!(t.screen_text(), "0123456789abcdef");
    }

    #[test]
    fn hyperlinks_and_soft_wraps() {
        let (mut t, _) = vt(10, 3);
        t.write(b"\x1b]8;;https://a.example/x\x1b\\go\x1b]8;;\x1b\\ no\r\n0123456789ab");
        let f = t.frame();
        assert_eq!(f.rows[0][0].link.as_deref(), Some("https://a.example/x"));
        assert_eq!(f.rows[0][1].link.as_deref(), Some("https://a.example/x"));
        assert_eq!(f.rows[0][3].link, None);
        assert_eq!(f.wrapped, vec![false, true, false], "the long line wraps into the next row");
    }
}
