//! A small safe wrapper over libghostty-vt's C API: the shape a `helm-vt` crate would have (the
//! app itself forbids unsafe code). One terminal, one render state and the iterators it reuses,
//! a key encoder, and a `frame()` that copies the visible grid out as plain Rust values.

#[allow(
    non_camel_case_types,
    non_upper_case_globals,
    non_snake_case,
    dead_code,
    unsafe_op_in_unsafe_fn,
    clippy::all
)]
mod ffi {
    include!(concat!(env!("OUT_DIR"), "/vt.rs"));
}

use std::ffi::c_void;
use std::ptr::null;

pub type Key = ffi::GhosttyKey;
pub const KEY_ENTER: Key = ffi::GHOSTTY_KEY_ENTER;
pub const KEY_ESCAPE: Key = ffi::GHOSTTY_KEY_ESCAPE;
pub const KEY_ARROW_UP: Key = ffi::GHOSTTY_KEY_ARROW_UP;
pub const KEY_C: Key = ffi::GHOSTTY_KEY_C;
pub const MODS_CTRL: u16 = 1 << 1;

const BOLD: u16 = 1 << 0;
const ITALIC: u16 = 1 << 1;
const INVERSE: u16 = 1 << 4;

/// One cell as the app would draw it.
#[derive(Clone, Debug, Default)]
pub struct Cell {
    pub text: String,
    /// Resolved colours; `None` = the terminal default.
    pub fg: Option<(u8, u8, u8)>,
    pub bg: Option<(u8, u8, u8)>,
    pub bold: bool,
    pub italic: bool,
    pub inverse: bool,
    pub underline: bool,
    /// 2 for a wide (CJK, emoji) cell, 0 for its spacer tail.
    pub width: u8,
}

pub struct Frame {
    pub rows: Vec<Vec<Cell>>,
    pub cursor: Option<(u16, u16)>,
    pub cursor_visible: bool,
    pub password_input: bool,
    pub fg: (u8, u8, u8),
    pub bg: (u8, u8, u8),
}

type PtyWrite = Box<dyn FnMut(&[u8])>;

pub struct Vt {
    term: ffi::GhosttyTerminal,
    render: ffi::GhosttyRenderState,
    rows: ffi::GhosttyRenderStateRowIterator,
    cells: ffi::GhosttyRenderStateRowCells,
    encoder: ffi::GhosttyKeyEncoder,
    event: ffi::GhosttyKeyEvent,
    /// Boxed twice so the userdata pointer stays put.
    _on_write: Box<PtyWrite>,
}

fn ok(r: ffi::GhosttyResult, what: &str) {
    assert!(r == ffi::GHOSTTY_SUCCESS, "{what} failed: {r}");
}

unsafe extern "C" fn write_pty(
    _t: ffi::GhosttyTerminal,
    ud: *mut c_void,
    data: *const u8,
    len: usize,
) {
    // SAFETY: `ud` is the `Box<PtyWrite>` the `Vt` owns; called synchronously inside vt_write.
    let f = unsafe { &mut *ud.cast::<PtyWrite>() };
    f(unsafe { std::slice::from_raw_parts(data, len) });
}

impl Vt {
    pub fn new(cols: u16, rows: u16, scrollback: usize, on_write: PtyWrite) -> Vt {
        let mut on_write = Box::new(on_write);
        let mut v = Vt {
            term: std::ptr::null_mut(),
            render: std::ptr::null_mut(),
            rows: std::ptr::null_mut(),
            cells: std::ptr::null_mut(),
            encoder: std::ptr::null_mut(),
            event: std::ptr::null_mut(),
            _on_write: Box::new(Box::new(|_| {})),
        };
        // SAFETY: plain constructor calls with out-pointers; handles are freed in Drop.
        unsafe {
            ok(
                ffi::ghostty_terminal_new(null(), &mut v.term, cols, rows),
                "terminal_new",
            );
            let _ = scrollback; // 1.0 sets the scrollback limit through an option; the default is fine here.
            let ud: *mut PtyWrite = &mut *on_write;
            ok(
                ffi::ghostty_terminal_set(v.term, ffi::GHOSTTY_TERMINAL_OPT_USERDATA, ud.cast()),
                "userdata",
            );
            let cb: ffi::GhosttyTerminalWritePtyFn = Some(write_pty);
            ok(
                ffi::ghostty_terminal_set(
                    v.term,
                    ffi::GHOSTTY_TERMINAL_OPT_WRITE_PTY,
                    std::mem::transmute::<ffi::GhosttyTerminalWritePtyFn, *const c_void>(cb),
                ),
                "write_pty",
            );
            ok(
                ffi::ghostty_render_state_new(null(), &mut v.render),
                "render_state_new",
            );
            ok(
                ffi::ghostty_render_state_row_iterator_new(null(), &mut v.rows),
                "row_iterator_new",
            );
            ok(
                ffi::ghostty_render_state_row_cells_new(null(), &mut v.cells),
                "row_cells_new",
            );
            ok(
                ffi::ghostty_key_encoder_new(null(), &mut v.encoder),
                "key_encoder_new",
            );
            ok(
                ffi::ghostty_key_event_new(null(), &mut v.event),
                "key_event_new",
            );
        }
        v._on_write = on_write;
        v
    }

    pub fn write(&mut self, data: &[u8]) {
        // SAFETY: valid handle and slice.
        unsafe { ffi::ghostty_terminal_vt_write(self.term, data.as_ptr(), data.len()) }
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        // SAFETY: valid handle.
        unsafe {
            ok(
                ffi::ghostty_terminal_resize(self.term, cols, rows, 8, 16),
                "resize",
            )
        }
    }

    pub fn alternate_screen(&self) -> bool {
        let mut s: ffi::GhosttyTerminalScreen = 0;
        // SAFETY: out-pointer of the documented type.
        unsafe {
            ok(
                ffi::ghostty_terminal_get(
                    self.term,
                    ffi::GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN,
                    (&mut s as *mut ffi::GhosttyTerminalScreen).cast(),
                ),
                "screen",
            )
        };
        s == ffi::GHOSTTY_TERMINAL_SCREEN_ALTERNATE
    }

    pub fn scrollback_rows(&self) -> usize {
        let mut n: usize = 0;
        // SAFETY: as above (size_t).
        unsafe {
            ffi::ghostty_terminal_get(
                self.term,
                ffi::GHOSTTY_TERMINAL_DATA_SCROLLBACK_ROWS,
                (&mut n as *mut usize).cast(),
            )
        };
        n
    }

    pub fn title(&self) -> String {
        let mut s = ffi::GhosttyString {
            ptr: null(),
            len: 0,
        };
        // SAFETY: the string borrows terminal memory; copied out at once.
        unsafe {
            if ffi::ghostty_terminal_get(
                self.term,
                ffi::GHOSTTY_TERMINAL_DATA_TITLE,
                (&mut s as *mut ffi::GhosttyString).cast(),
            ) != ffi::GHOSTTY_SUCCESS
                || s.ptr.is_null()
            {
                return String::new();
            }
            String::from_utf8_lossy(std::slice::from_raw_parts(s.ptr, s.len)).into_owned()
        }
    }

    /// Encodes a key press for the program, following the terminal's current modes.
    pub fn encode_key(&mut self, key: Key, mods: u16, text: Option<&str>) -> Vec<u8> {
        let mut buf = [0u8; 64];
        let mut n = 0usize;
        // SAFETY: valid handles; `text` outlives the encode call.
        unsafe {
            ok(
                ffi::ghostty_key_encoder_set_from_terminal(self.encoder, self.term),
                "encoder from terminal",
            );
            ffi::ghostty_key_event_set_action(self.event, ffi::GHOSTTY_KEY_ACTION_PRESS);
            ffi::ghostty_key_event_set_key(self.event, key);
            ffi::ghostty_key_event_set_mods(self.event, mods);
            let t = text.unwrap_or("");
            ffi::ghostty_key_event_set_utf8(
                self.event,
                ffi::GhosttyString {
                    ptr: t.as_ptr(),
                    len: t.len(),
                },
            );
            ok(
                ffi::ghostty_key_encoder_encode(
                    self.encoder,
                    self.event,
                    buf.as_mut_ptr(),
                    buf.len(),
                    &mut n,
                ),
                "encode",
            );
        }
        buf[..n].to_vec()
    }

    /// The visible screen as plain text (rows joined by newlines, trailing blanks trimmed).
    pub fn text(&mut self) -> String {
        let f = self.frame();
        f.rows
            .iter()
            .map(|r| {
                r.iter()
                    .map(|c| {
                        if c.text.is_empty() && c.width != 0 {
                            " "
                        } else {
                            c.text.as_str()
                        }
                    })
                    .collect::<String>()
                    .trim_end()
                    .to_owned()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Updates the render state and copies the visible grid out.
    pub fn frame(&mut self) -> Frame {
        let mut rows = Vec::new();
        // SAFETY: every get uses the out type the header documents; row/cell data is read
        // before the next render-state update.
        unsafe {
            ok(
                ffi::ghostty_render_state_update(self.render, self.term),
                "render update",
            );
            let mut colors: ffi::GhosttyRenderStateColors = std::mem::zeroed();
            colors.size = std::mem::size_of::<ffi::GhosttyRenderStateColors>();
            ok(
                ffi::ghostty_render_state_get(
                    self.render,
                    ffi::GHOSTTY_RENDER_STATE_DATA_COLORS,
                    (&mut colors as *mut ffi::GhosttyRenderStateColors).cast(),
                ),
                "colors",
            );
            let mut cursor: ffi::GhosttyRenderStateCursor = std::mem::zeroed();
            cursor.size = std::mem::size_of::<ffi::GhosttyRenderStateCursor>();
            ok(
                ffi::ghostty_render_state_get(
                    self.render,
                    ffi::GHOSTTY_RENDER_STATE_DATA_CURSOR,
                    (&mut cursor as *mut ffi::GhosttyRenderStateCursor).cast(),
                ),
                "cursor",
            );
            ok(
                ffi::ghostty_render_state_get(
                    self.render,
                    ffi::GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR,
                    (&mut self.rows as *mut ffi::GhosttyRenderStateRowIterator).cast(),
                ),
                "rows",
            );
            let mut text = vec![0u8; 64];
            while ffi::ghostty_render_state_row_iterator_next(self.rows) {
                ok(
                    ffi::ghostty_render_state_row_get(
                        self.rows,
                        ffi::GHOSTTY_RENDER_STATE_ROW_DATA_CELLS,
                        (&mut self.cells as *mut ffi::GhosttyRenderStateRowCells).cast(),
                    ),
                    "cells",
                );
                let mut row = Vec::new();
                while ffi::ghostty_render_state_row_cells_next(self.cells) {
                    let mut buf = ffi::GhosttyBuffer {
                        ptr: text.as_mut_ptr(),
                        cap: text.len(),
                        len: 0,
                    };
                    let r = ffi::ghostty_render_state_row_cells_get(
                        self.cells,
                        ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
                        (&mut buf as *mut ffi::GhosttyBuffer).cast(),
                    );
                    if r == ffi::GHOSTTY_OUT_OF_SPACE {
                        text.resize(buf.len, 0);
                        buf = ffi::GhosttyBuffer {
                            ptr: text.as_mut_ptr(),
                            cap: text.len(),
                            len: 0,
                        };
                        ffi::ghostty_render_state_row_cells_get(
                            self.cells,
                            ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
                            (&mut buf as *mut ffi::GhosttyBuffer).cast(),
                        );
                    }
                    let mut style: ffi::GhosttyStyle = std::mem::zeroed();
                    ok(
                        ffi::ghostty_render_state_row_cells_get(
                            self.cells,
                            ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE,
                            (&mut style as *mut ffi::GhosttyStyle).cast(),
                        ),
                        "style",
                    );
                    let color = |what| {
                        let mut c = ffi::GhosttyColorRgb { r: 0, g: 0, b: 0 };
                        (ffi::ghostty_render_state_row_cells_get(
                            self.cells,
                            what,
                            (&mut c as *mut ffi::GhosttyColorRgb).cast(),
                        ) == ffi::GHOSTTY_SUCCESS)
                            .then_some((c.r, c.g, c.b))
                    };
                    let mut raw: ffi::GhosttyCell = 0;
                    ffi::ghostty_render_state_row_cells_get(
                        self.cells,
                        ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW,
                        (&mut raw as *mut ffi::GhosttyCell).cast(),
                    );
                    let mut wide: ffi::GhosttyCellWide = 0;
                    ffi::ghostty_cell_get(
                        raw,
                        ffi::GHOSTTY_CELL_DATA_WIDE,
                        (&mut wide as *mut ffi::GhosttyCellWide).cast(),
                    );
                    row.push(Cell {
                        text: String::from_utf8_lossy(&text[..buf.len]).into_owned(),
                        fg: color(ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR),
                        bg: color(ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR),
                        bold: style.flags & BOLD != 0,
                        italic: style.flags & ITALIC != 0,
                        inverse: style.flags & INVERSE != 0,
                        underline: (style.flags >> 8) & 0x7 != 0,
                        width: match wide {
                            ffi::GHOSTTY_CELL_WIDE_WIDE => 2,
                            ffi::GHOSTTY_CELL_WIDE_SPACER_TAIL => 0,
                            _ => 1,
                        },
                    });
                }
                rows.push(row);
            }
            let rgb = |c: ffi::GhosttyColorRgb| (c.r, c.g, c.b);
            Frame {
                rows,
                cursor: cursor
                    .viewport_has_value
                    .then_some((cursor.viewport_x, cursor.viewport_y)),
                cursor_visible: cursor.visible,
                password_input: cursor.password_input,
                fg: rgb(colors.foreground),
                bg: rgb(colors.background),
            }
        }
    }
}

impl Drop for Vt {
    fn drop(&mut self) {
        // SAFETY: each handle was created in `new` and is freed once.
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
