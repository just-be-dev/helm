//! Video artifacts in the panel and full screen (docs/DESIGN.md "Artifacts", Video; the design's
//! "Player" and "Annotation").
//!
//! Rune's AVFoundation [`Player`] plays the version's mp4 under a Rune-drawn overlay. Play and
//! pause (space), frame step (← →, `,` `.`), a scrub bar, and a readout of time, frame and scene.
//! Comments go through `annotate.rs` (the same drafts, composer and "Send N comments"), pointed
//! at a time instead of a passage:
//!
//! - **point:** a click on the frame (a click while it plays pauses first);
//! - **region:** a box dragged on the frame;
//! - **range:** a ⇧-drag on the timeline (a plain drag scrubs).
//!
//! Each new comment takes a snapshot: the exact frame decoded from the mp4 (`Thumbnails`, not a
//! window capture) with its point or region drawn on, sent inline with `artifact.saveComment`.
//! Comments of the version show on their frame as pins and boxes and on the timeline as ticks
//! and bands; a click on one (or its card) seeks to it.
//!
//! Headless runs (snaps, tests) make no player: the frame is the poster and the time is
//! [`Video::at`].

use std::sync::Arc;
use std::time::Duration;

use rune::{Cx, Drag, El, Key, KeyEvent, MediaSource, Phase, Player, SurfaceFit, ThumbnailPrecision, Thumbnails, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde_json::{Value, json};

pub mod transcript;

use crate::annotate::{Composer, Snapshot};
use crate::artifacts::Panel;
use crate::protocol::{ArtifactComment, ArtifactGetResult, ArtifactVideoMark, VideoPoint, VideoRange, VideoRegion, VideoScene};
use crate::state::App;
use crate::ui;

pub const FRAME_KEY: &str = "video-frame";
pub const BAR_KEY: &str = "video-timeline";
const BAR_H: f32 = 22.0;
/// Longest side of a snapshot, in pixels (a 1080p frame is ~2–3 MB as PNG; this stays ~1 MB).
const SNAP_PX: u32 = 1280;
/// The smallest box that is a region; less is a click (a point).
const MIN_REGION: f32 = 0.015;

/// The snapshot's mark colour (sRGB), and the overlay's.
const MARK_RGB: [u8; 3] = [255, 122, 38];
fn mark_color() -> rune::Color {
    rune::oklch(0.72, 0.19, 45.0)
}

/// The panel's player and what the pointer is doing on it.
#[derive(Clone, Default)]
pub struct Video {
    /// The version's mp4.
    pub path: String,
    /// The poster (absolute path), shown when there is no player.
    pub poster: Option<String>,
    /// None in headless runs and tests.
    pub clip: Option<Player>,
    /// How many times `toggle` ran (tests have no player to ask).
    #[cfg(test)]
    pub toggles: u32,
    /// From ffprobe (helmd), for when the player has not said yet.
    pub fps: f64,
    pub duration: f64,
    pub size: (u32, u32),
    pub scenes: Vec<VideoScene>,
    /// Without a player: the time shown.
    pub at: f64,
    /// The region being dragged on the frame, `[x, y, w, h]` in 0..1.
    pub drag: Option<[f32; 4]>,
    /// The press that started this gesture only paused the video: it makes no comment.
    pub pausing: bool,
    /// The range being ⇧-dragged on the timeline, in seconds.
    pub range_drag: Option<(f64, f64)>,
    /// The new comment's snapshot decoding.
    pub snap: Option<(Thumbnails, ArtifactVideoMark)>,
    /// The version's transcript and the pane that lists it (`transcript.rs`).
    pub transcript: transcript::Transcript,
    last: (f64, Option<f64>, bool, bool),
}

impl Video {
    /// The player for a version helmd sent (`artifact.get`).
    pub fn of(got: &ArtifactGetResult, play: bool) -> Self {
        let info = got.version.video.clone().unwrap_or_default();
        let dir = std::path::Path::new(&got.path).parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
        let poster = info.poster.as_ref().map(|p| format!("{dir}/{p}"));
        Video {
            path: got.path.clone(),
            poster,
            clip: play.then(|| player(&got.path)),
            fps: info.fps.filter(|f| *f > 0.0).unwrap_or(30.0),
            duration: info.duration_seconds.unwrap_or(0.0),
            size: (info.width.unwrap_or(1920), info.height.unwrap_or(1080)),
            scenes: info.scenes,
            transcript: transcript::Transcript::of(info.transcript),
            ..Default::default()
        }
    }

    /// The time on screen: the frame actually presented, else where the player is.
    pub fn now(&self) -> f64 {
        match &self.clip {
            Some(c) => c.presented_time().unwrap_or_else(|| c.time()),
            None => self.at,
        }
    }

    pub fn frame_duration(&self) -> f64 {
        self.clip.as_ref().and_then(Player::frame_duration).filter(|d| *d > 0.0).unwrap_or(1.0 / self.fps)
    }

    /// The 0-based frame shown at `t`.
    pub fn frame_at(&self, t: f64) -> u64 {
        (t / self.frame_duration() + 1e-6).floor().max(0.0) as u64
    }

    pub fn duration(&self) -> f64 {
        self.clip.as_ref().and_then(Player::duration).filter(|d| *d > 0.0).unwrap_or(self.duration)
    }

    /// Width over height.
    pub fn ratio(&self) -> f32 {
        let (w, h) = self.clip.as_ref().and_then(Player::natural_size).unwrap_or(self.size);
        w.max(1) as f32 / h.max(1) as f32
    }

    pub fn playing(&self) -> bool {
        self.clip.as_ref().is_some_and(Player::is_playing)
    }

    pub fn toggle(&mut self) {
        #[cfg(test)]
        {
            self.toggles += 1;
        }
        let Some(c) = &self.clip else { return };
        if c.is_playing() { c.pause() } else { c.play() }
    }

    /// Mute or unmute the sound (`M`). Without a player, nothing to do.
    pub fn toggle_muted(&mut self) {
        if let Some(c) = &self.clip {
            c.set_muted(!c.muted());
        }
    }

    pub fn muted(&self) -> bool {
        self.clip.as_ref().is_some_and(Player::muted)
    }

    /// False once the player knows the file has no audio track.
    pub fn has_sound(&self) -> bool {
        self.clip.as_ref().and_then(Player::has_sound).unwrap_or(true)
    }

    pub fn pause(&self) {
        if let Some(c) = &self.clip {
            c.pause();
        }
    }

    /// Exact seek (paused).
    pub fn seek(&mut self, t: f64) {
        let t = t.clamp(0.0, self.duration().max(0.0));
        match &self.clip {
            Some(c) => {
                c.pause();
                c.seek(t);
            }
            None => self.at = t,
        }
    }

    pub fn step(&mut self, frames: i32) {
        match &self.clip {
            Some(c) => {
                c.pause();
                c.step(frames);
            }
            None => {
                let fd = self.frame_duration();
                self.at = ((self.frame_at(self.at) as f64 + f64::from(frames)) * fd).clamp(0.0, self.duration().max(0.0));
            }
        }
    }

    /// The transcript line on screen now.
    pub fn line_at_now(&self) -> Option<usize> {
        self.transcript.line_at(self.now())
    }

    /// The manifest's scene at `t`.
    pub fn scene_at(&self, t: f64) -> Option<&VideoScene> {
        self.scenes.iter().find(|s| s.start <= t && t < s.end)
    }

    fn mark(&self, t: f64) -> ArtifactVideoMark {
        ArtifactVideoMark { t, frame: self.frame_at(t) as f64, scene: self.scene_at(t).map(|s| s.id.clone()), ..Default::default() }
    }

    /// A point comment on the frame shown, at `[x, y]` in 0..1.
    pub fn point_mark(&self, at: [f32; 2]) -> ArtifactVideoMark {
        let [x, y] = at.map(|v| f64::from(v.clamp(0.0, 1.0)));
        ArtifactVideoMark { point: Some(VideoPoint { x, y }), ..self.mark(self.now()) }
    }

    /// A region comment on the frame shown, `[x, y, w, h]` in 0..1 (kept inside the frame).
    pub fn region_mark(&self, r: [f32; 4]) -> ArtifactVideoMark {
        let x = f64::from(r[0].clamp(0.0, 1.0));
        let y = f64::from(r[1].clamp(0.0, 1.0));
        let w = f64::from(r[2].max(0.0)).min(1.0 - x);
        let h = f64::from(r[3].max(0.0)).min(1.0 - y);
        ArtifactVideoMark { region: Some(VideoRegion { x, y, w, h }), ..self.mark(self.now()) }
    }

    /// A range comment from `a` to `b` seconds (either order).
    pub fn range_mark(&self, a: f64, b: f64) -> ArtifactVideoMark {
        let (start, end) = (a.min(b).max(0.0), a.max(b).min(self.duration().max(a.max(b))));
        ArtifactVideoMark { range: Some(VideoRange { start, end }), ..self.mark(start) }
    }

    /// Ask for the exact frame at `m.t`, for the new comment's snapshot. False without a player.
    fn request_snapshot(&mut self, m: &ArtifactVideoMark) -> bool {
        if self.clip.is_none() {
            return false;
        }
        let batch = Thumbnails::request(MediaSource::from(self.path.as_str())).at(m.t).max_size(SNAP_PX).precision(ThumbnailPrecision::Exact).start();
        self.snap = Some((batch, m.clone()));
        true
    }

    /// The snapshot, once decoded: PNG bytes with the mark drawn on.
    fn take_snapshot(&mut self) -> Option<Snapshot> {
        let (batch, mark) = self.snap.as_ref()?;
        if !batch.is_done() {
            return None;
        }
        let got = match batch.frame(0) {
            Some(f) if f.is_ready() => match f.pixels().to_rgba() {
                Some((w, h, mut rgba)) => {
                    draw_mark(w, h, &mut rgba, mark);
                    match crate::markup::encode_png(w, h, &rgba) {
                        Ok(png) => Snapshot::Ready(Arc::from(png)),
                        Err(e) => Snapshot::Failed(e),
                    }
                }
                None => Snapshot::Failed("the frame has no pixels".into()),
            },
            Some(f) => Snapshot::Failed(f.error().unwrap_or("the frame could not be decoded").to_string()),
            None => Snapshot::Failed("no frame".into()),
        };
        self.snap = None;
        Some(got)
    }
}

/// Draw `m`'s point (a ring) or region (a box) on an RGBA frame, as the overlay shows it.
pub fn draw_mark(w: u32, h: u32, rgba: &mut [u8], m: &ArtifactVideoMark) {
    let (wf, hf) = (f64::from(w), f64::from(h));
    let stroke = (w.max(h) / 300).max(2) as i64;
    let mut put = |x: i64, y: i64| {
        if x < 0 || y < 0 || x >= i64::from(w) || y >= i64::from(h) {
            return;
        }
        let i = ((y as usize) * (w as usize) + x as usize) * 4;
        if let Some(px) = rgba.get_mut(i..i + 4) {
            px[..3].copy_from_slice(&MARK_RGB);
            px[3] = 255;
        }
    };
    if let Some(r) = &m.region {
        let (x0, y0) = ((r.x * wf) as i64, (r.y * hf) as i64);
        let (x1, y1) = (((r.x + r.w) * wf) as i64, ((r.y + r.h) * hf) as i64);
        for s in 0..stroke {
            for x in x0..=x1 {
                put(x, y0 + s);
                put(x, y1 - s);
            }
            for y in y0..=y1 {
                put(x0 + s, y);
                put(x1 - s, y);
            }
        }
    } else if let Some(p) = &m.point {
        let (cx, cy) = (p.x * wf, p.y * hf);
        let r = (wf.max(hf) / 60.0).max(8.0);
        let (lo, hi) = (r - stroke as f64, r);
        for y in (cy - hi) as i64..=(cy + hi) as i64 {
            for x in (cx - hi) as i64..=(cx + hi) as i64 {
                let d = ((x as f64 - cx).powi(2) + (y as f64 - cy).powi(2)).sqrt();
                if d <= hi && (d >= lo || d <= r / 3.0) {
                    put(x, y);
                }
            }
        }
    }
}

/// `comment.video` for `artifact.saveComment`: the mark, and the snapshot inline when there is one.
pub fn mark_json(m: &ArtifactVideoMark, snap: &Snapshot) -> Value {
    let mut v = json!({ "t": m.t, "frame": m.frame });
    if let Some(p) = &m.point {
        v["point"] = json!({ "x": p.x, "y": p.y });
    }
    if let Some(r) = &m.region {
        v["region"] = json!({ "x": r.x, "y": r.y, "w": r.w, "h": r.h });
    }
    if let Some(r) = &m.range {
        v["range"] = json!({ "start": r.start, "end": r.end });
    }
    if let Some(s) = &m.scene {
        v["scene"] = json!(s);
    }
    if let Some(t) = &m.transcript {
        v["transcript"] = json!({ "segment": t.segment, "quote": t.quote });
        if let Some(last) = t.last {
            v["transcript"]["last"] = json!(last);
        }
        if let Some(edit) = &t.edit {
            v["transcript"]["edit"] = json!(edit);
        }
    }
    if let Snapshot::Ready(png) = snap {
        let name = format!("frame-{}.png", m.frame);
        v["snapshot"] = json!({ "mimeType": "image/png", "data": crate::attach::base64(png), "name": name });
    }
    v
}

/// `0:12.43`, or `1:02:03.50`.
pub fn clock(t: f64) -> String {
    let cs = (t.max(0.0) * 100.0).round() as u64;
    let (h, m, s, c) = (cs / 360_000, cs / 6000 % 60, cs / 100 % 60, cs % 100);
    if h > 0 { format!("{h}:{m:02}:{s:02}.{c:02}") } else { format!("{m}:{s:02}.{c:02}") }
}

/// What a mark points at: `0:12.43 · frame 373 · region`, `0:20.00–0:24.50 · range`.
pub fn mark_label(m: &ArtifactVideoMark) -> String {
    let mut parts = match &m.range {
        Some(r) => vec![format!("{}–{}", clock(r.start), clock(r.end))],
        None => vec![clock(m.t)],
    };
    parts.push(format!("frame {}", m.frame as u64));
    if let Some(s) = &m.scene {
        parts.push(s.clone());
    }
    if let Some(t) = &m.transcript {
        let lines = match t.last {
            Some(last) => format!("lines {}–{}", t.segment + 1, last + 1),
            None => format!("line {}", t.segment + 1),
        };
        parts[1] = lines;
        parts.push(if t.edit.is_some() { "edit" } else { "transcript" }.into());
        return parts.join(" · ");
    }
    parts.push(
        match (&m.point, &m.region, &m.range) {
            (_, _, Some(_)) => "range",
            (_, Some(_), _) => "region",
            (Some(_), ..) => "point",
            _ => "frame",
        }
        .into(),
    );
    parts.join(" · ")
}

/// A card's place line for a video comment, with a marker in the mark's colour; under it, a
/// transcript comment's words or a transcript edit's old and new words.
pub fn mark_line(k: &Kit, m: &ArtifactVideoMark, muted: bool) -> El {
    let place = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(el().w(8.0).h(8.0).radius(4.0).fill(if muted { k.c.border_weak } else { mark_color() }))
        .child(ui::line(text(mark_label(m)).key("comment-quote").font(k.ty.small_medium).color(k.c.text_muted)).grow(1.0));
    match &m.transcript {
        Some(t) => col().w_full().gap(4.0).child(place).child(transcript::mark_words(k, t, muted)),
        None => place,
    }
}

/// A card pressed (or a pin): the player goes to the comment's time.
pub fn seek_to(p: &mut Panel, m: &ArtifactVideoMark) {
    if let Some(v) = p.video.as_mut() {
        v.seek(m.range.as_ref().map_or(m.t, |r| r.start));
    }
}

fn panel_video(s: &mut App) -> Option<&mut Video> {
    s.artifacts.panel.as_mut()?.video.as_mut()
}

impl App {
    /// Open the composer on a new video comment at `m`, and start its snapshot. A composer
    /// with text in it stays (its text would be lost).
    pub fn video_comment(&mut self, m: ArtifactVideoMark) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let (Some(g), Some(v)) = (p.got.as_ref(), p.video.as_mut()) else { return };
        if p.notes.composer.as_ref().is_some_and(|c| !c.field.text.trim().is_empty()) {
            p.notes.error = Some("Add or cancel the comment you are writing first.".into());
            return;
        }
        v.pause();
        // A frame comment shows in the comments; a transcript one under its line.
        if m.transcript.is_none() {
            v.transcript.tab = transcript::Tab::Comments;
        }
        v.transcript.edit = None;
        let snapshot = if v.request_snapshot(&m) { Snapshot::Pending } else { Snapshot::None };
        let mut field = rune::TextEdit::default();
        field.focused = true;
        p.notes.composer = Some(Composer { version: g.version.version, field, video: Some(m), snapshot, ..Default::default() });
        p.notes.current = None;
        p.notes.error = None;
        p.notes.sent_note = None;
    }
}

/// Every frame: keep a playing or seeking video drawn, and hand a decoded snapshot to the
/// composer (sending the comment when Add was pressed already). True when something changed.
pub fn poll(s: &mut App, tx: &mut Tx) -> bool {
    let Some(p) = s.artifacts.panel.as_mut() else { return false };
    let Some(v) = p.video.as_mut() else { return false };
    let Some(c) = v.clip.clone() else { return false };
    if c.is_playing() || c.is_seeking() || v.snap.is_some() {
        tx.wake_after(Duration::from_millis(33));
    }
    transcript::follow(v, tx);
    let now = (c.time(), c.presented_time(), c.is_seeking(), c.is_playing());
    let changed = (now.0 - v.last.0).abs() > 1e-3 || now.1 != v.last.1 || now.2 != v.last.2 || now.3 != v.last.3;
    v.last = now;
    let Some(snap) = v.take_snapshot() else { return changed };
    let Some(composer) = p.notes.composer.as_mut().filter(|c| c.snapshot == Snapshot::Pending) else { return true };
    composer.snapshot = snap;
    if composer.submit_waiting {
        s.comment_submit();
    }
    true
}

/// Space plays or pauses; ← → and `,` `.` step a frame (⇧: ten). Only with a video in the panel;
/// a focused text field takes the keys first.
pub fn on_key(s: &mut App, ev: &KeyEvent) -> bool {
    if ev.mods.cmd || ev.mods.alt || ev.mods.ctrl || ev.mods.logo {
        return false;
    }
    if s.need.is_some() || !s.dispatch.dialogs.is_empty() || s.markup.on {
        return false;
    }
    if s.artifacts.panel.as_ref().is_some_and(|p| p.notes.composer.as_ref().is_some_and(|c| c.field.focused)) {
        return false;
    }
    let line_edit = |p: &Panel| p.video.as_ref().and_then(|v| v.transcript.edit.as_ref()).is_some_and(|e| e.field.focused);
    if s.artifacts.panel.as_ref().is_some_and(line_edit) {
        return false;
    }
    let Some(v) = panel_video(s) else { return false };
    let n = if ev.mods.shift { 10 } else { 1 };
    match &ev.key {
        Key::Text(t) if t == " " => v.toggle(),
        Key::Left => v.step(-n),
        Key::Right => v.step(n),
        Key::Text(t) if t == "," => v.step(-1),
        Key::Text(t) if t == "." => v.step(1),
        Key::Text(t) if t == "m" || t == "M" => v.toggle_muted(),
        _ => return false,
    }
    true
}

/// The artifact panel's own `on_key`: Rune runs it for any focused control inside the panel
/// (never for a focused text field) before Space presses that control, so a focused comment
/// card or button does not swallow Space while a video is shown.
pub fn panel_key(s: &mut App, ev: &KeyEvent, _: &mut Tx) -> bool {
    on_key(s, ev)
}

// ---------------------------------------------------------------- view

/// The video comments drawn on this version: drafts, and sent ones made on it.
fn shown_marks(p: &Panel, version: u32) -> impl Iterator<Item = (&ArtifactComment, &ArtifactVideoMark)> {
    p.notes.comments.iter().filter(move |c| c.version == version).filter_map(|c| c.video.as_ref().map(|m| (c, m)))
}

/// Whether a mark is on the frame at `now` (within half a frame; a range while it runs).
pub fn on_frame(m: &ArtifactVideoMark, now: f64, fd: f64) -> bool {
    match &m.range {
        Some(r) => now + fd * 0.5 >= r.start && now <= r.end + fd * 0.5,
        None => (m.t - now).abs() < fd * 0.5 + 1e-6,
    }
}

fn pin(key: String, at: [f32; 2], size: [f32; 2], current: bool) -> El {
    const D: f32 = 22.0;
    let ring = if current { rune::oklch(0.98, 0.0, 0.0) } else { rune::oklcha(0.98, 0.0, 0.0, 0.85) };
    el().key(key).size(D, D).absolute(at[0] * size[0] - D / 2.0, at[1] * size[1] - D / 2.0).radius(D / 2.0).border(3.0, mark_color()).child(
        el().size(D - 6.0, D - 6.0).radius((D - 6.0) / 2.0).border(1.5, ring).center().child(el().size(6.0, 6.0).radius(3.0).fill(mark_color())),
    )
}

fn region_box(key: String, r: [f32; 4], size: [f32; 2], current: bool) -> El {
    el().key(key)
        .absolute(r[0] * size[0], r[1] * size[1])
        .size((r[2] * size[0]).max(2.0), (r[3] * size[1]).max(2.0))
        .radius(3.0)
        .border(if current { 3.0 } else { 2.0 }, mark_color())
        .fill(rune::oklcha(0.72, 0.19, 45.0, if current { 0.18 } else { 0.10 }))
}

/// The frame: the video surface (or the poster), its marks, and the gesture that makes a point
/// or a region.
fn frame(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel, v: &Video, version: u32) -> El {
    let mut f = el()
        .key(FRAME_KEY)
        .role("image")
        .label("Video")
        .w_full()
        .aspect_ratio(v.ratio())
        .radius(6.0)
        .clip_rounded(6.0)
        .fill(rune::oklch(0.12, 0.0, 0.0));
    f = match (&v.clip, v.poster.as_deref().and_then(|path| s.media.file(path))) {
        (Some(c), poster) => {
            let f = f.video(c, SurfaceFit::Fit);
            // Until the player has presented a picture its surface is empty: the poster covers it
            // (`presented_time()` is `None` until then; `time()` already reports a seek target).
            match poster {
                Some(crate::attach::FileImage::Ready(px)) if c.presented_time().is_none() => {
                    f.child(el().key("video-poster").w_full().h_full().absolute(0.0, 0.0).pixels_fit(&px, SurfaceFit::Fit))
                }
                _ => f,
            }
        }
        (None, Some(crate::attach::FileImage::Ready(px))) => f.pixels_fit(&px, SurfaceFit::Fit),
        _ => f.center().child(text("No player in this run").font(k.ty.small).color(k.c.text_faint)),
    };
    f = f.cursor(rune::Cursor::Crosshair).help("Click for a comment on a point; drag a box for a region").on_drag(|s: &mut App, d: &mut Drag, tx| {
        let Some(v) = panel_video(s) else { return };
        let (w, h) = (d.w.max(1.0), d.h.max(1.0));
        let norm = |x: f32, y: f32| [(x / w).clamp(0.0, 1.0), (y / h).clamp(0.0, 1.0)];
        let [x0, y0] = norm(d.start_x, d.start_y);
        let [x1, y1] = norm(d.x, d.y);
        match d.phase {
            Phase::Down => {
                v.pausing = v.playing();
                v.pause();
                v.drag = None;
            }
            Phase::Move if !v.pausing => {
                v.drag = Some([x0.min(x1), y0.min(y1), (x1 - x0).abs(), (y1 - y0).abs()]);
                tx.instant();
            }
            Phase::Move => {}
            Phase::Up => {
                let dragged = v.drag.take();
                if v.pausing || d.cancelled() {
                    v.pausing = false;
                    return;
                }
                let m = match dragged.filter(|r| r[2] > MIN_REGION && r[3] > MIN_REGION) {
                    Some(r) => v.region_mark(r),
                    None => v.point_mark([x1, y1]),
                };
                s.video_comment(m);
            }
        }
    });
    let Some([_, _, w, h]) = cx.layout(FRAME_KEY) else { return f };
    let size = [w, h];
    let now = v.now();
    let fd = v.frame_duration();
    let current = p.notes.current.as_deref();
    let composing = p.notes.composer.as_ref().filter(|c| c.editing.is_none()).and_then(|c| c.video.as_ref());
    let marks = shown_marks(p, version)
        .map(|(c, m)| (format!("video-mark-{}", c.id), Some(c.id.clone()), m))
        .chain(composing.map(|m| ("video-mark-new".to_string(), None, m)));
    for (key, id, m) in marks.filter(|(_, _, m)| m.range.is_none() && on_frame(m, now, fd)) {
        let is_current = id.is_none() || id.as_deref() == current;
        let mut mark = match (&m.region, &m.point) {
            (Some(r), _) => region_box(key, [r.x, r.y, r.w, r.h].map(|x| x as f32), size, is_current),
            (None, Some(pt)) => pin(key, [pt.x as f32, pt.y as f32], size, is_current),
            _ => continue,
        };
        if let Some(id) = id {
            mark = mark.cursor(rune::Cursor::Pointer).on_press(move |s: &mut App, tx: &mut Tx| {
                s.transcript_tab(transcript::Tab::Comments);
                s.comment_focus(&id, tx);
            });
        }
        f = f.child(mark);
    }
    if let Some(r) = v.drag {
        f = f.child(region_box("video-mark-drag".into(), r, size, true));
    }
    f
}

/// The timeline: the playhead, comments as ticks (a time) and bands (a range); a drag scrubs,
/// a ⇧-drag marks a range.
fn timeline(k: &Kit, cx: &Cx<App>, p: &Panel, v: &Video, version: u32) -> El {
    let mut bar = el()
        .key(BAR_KEY)
        .role("slider")
        .label("Timeline")
        .help("Drag to scrub; ⇧-drag for a comment on a range")
        .w_full()
        .h(BAR_H)
        .radius(4.0)
        .fill(k.c.surface_raised_hover)
        .cursor(rune::Cursor::Pointer)
        .on_drag(|s: &mut App, d: &mut Drag, tx| {
            let Some(v) = panel_video(s) else { return };
            let dur = v.duration();
            if dur <= 0.0 {
                return;
            }
            let t_at = |x: f32| f64::from((x / d.w.max(1.0)).clamp(0.0, 1.0)) * dur;
            let (t0, t1) = (t_at(d.start_x), t_at(d.x));
            if d.press_mods().shift {
                match d.phase {
                    Phase::Down | Phase::Move => {
                        v.pause();
                        v.range_drag = Some((t0.min(t1), t0.max(t1)));
                        tx.instant();
                    }
                    Phase::Up => {
                        let Some((a, b)) = v.range_drag.take() else { return };
                        if b - a >= v.frame_duration() && !d.cancelled() {
                            let m = v.range_mark(a, b);
                            v.seek(a);
                            s.video_comment(m);
                        }
                    }
                }
                return;
            }
            match (&v.clip, d.phase) {
                (Some(c), Phase::Down | Phase::Move) => {
                    c.pause();
                    c.seek_fast(t1);
                    tx.instant();
                }
                _ => v.seek(t1),
            }
        });
    let Some(w) = cx.layout(BAR_KEY).map(|r| r[2]) else { return bar };
    let dur = v.duration().max(1e-3);
    let x_of = |t: f64| ((t / dur).clamp(0.0, 1.0) as f32) * w;
    for s in &v.scenes {
        bar = bar.child(el().absolute(x_of(s.start), 0.0).size(1.0, BAR_H).fill(k.c.border_weak));
    }
    let current = p.notes.current.as_deref();
    let composing = p.notes.composer.as_ref().filter(|c| c.editing.is_none()).and_then(|c| c.video.as_ref());
    let band = |key: String, a: f64, b: f64, on: bool| {
        el().key(key).absolute(x_of(a), 0.0).size((x_of(b) - x_of(a)).max(3.0), BAR_H).radius(3.0).fill(rune::oklcha(
            0.72,
            0.19,
            45.0,
            if on { 0.55 } else { 0.32 },
        ))
    };
    for (c, m) in shown_marks(p, version) {
        let on = current == Some(c.id.as_str());
        let id = c.id.clone();
        let mark = match &m.range {
            Some(r) => band(format!("video-tick-{}", c.id), r.start, r.end, on),
            None => el()
                .key(format!("video-tick-{}", c.id))
                .absolute(x_of(m.t) - 4.0, 0.0)
                .size(9.0, BAR_H)
                .center()
                .child(el().size(3.0, BAR_H - 6.0).radius(1.5).fill(if on { rune::oklch(0.98, 0.0, 0.0) } else { mark_color() })),
        };
        bar = bar.child(mark.role("button").label(format!("Comment at {}", clock(m.t))).help(format!("{}: {}", mark_label(m), c.text)).on_press(
            move |s: &mut App, tx: &mut Tx| {
                s.transcript_tab(transcript::Tab::Comments);
                s.comment_show(&id, tx);
                s.comment_focus(&id, tx);
            },
        ));
    }
    if let Some(r) = composing.and_then(|m| m.range.as_ref()) {
        bar = bar.child(band("video-tick-new".into(), r.start, r.end, true));
    }
    if let Some((a, b)) = v.range_drag {
        bar = bar.child(band("video-range-drag".into(), a, b, true));
    }
    bar.child(el().key("video-playhead").absolute(x_of(v.now()) - 1.0, -3.0).size(2.0, BAR_H + 6.0).radius(1.0).fill(k.c.text_base))
}

fn control(k: &Kit, label: &str, key: &str, help: &str, f: impl Fn(&mut Video) + 'static) -> El {
    Button::new(label.to_string())
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .help(help.to_string())
        .on_press(move |s: &mut App| {
            if let Some(v) = panel_video(s) {
                f(v)
            }
        })
        .build(k)
        .key(key.to_string())
}

/// Play/pause, frame step and the readout: `0:12.43 / 0:58.00 · frame 373 · logo-reveal`.
fn controls(k: &Kit, v: &Video) -> El {
    let now = v.now();
    let mut readout = format!("{} / {} · frame {}", clock(now), clock(v.duration()), v.frame_at(now));
    if let Some(sc) = v.scene_at(now) {
        readout.push_str(&format!(" · {}", if sc.name.is_empty() { &sc.id } else { &sc.name }));
    }
    let play = if v.playing() { "Pause" } else { "Play" };
    row()
        .key("video-controls")
        .w_full()
        .gap(4.0)
        .center_y()
        .child(control(k, play, "video-play", "Play or pause (space)", Video::toggle))
        .child(control(k, "‹", "video-back", "Previous frame (←)", |v| v.step(-1)))
        .child(control(k, "›", "video-fwd", "Next frame (→)", |v| v.step(1)))
        .child(text(readout).key("video-readout").font(k.ty.small.mono()).color(k.c.text_muted).grow(1.0).truncate())
        .child(if v.has_sound() {
            let label = if v.muted() { "Unmute" } else { "Mute" };
            control(k, label, "video-mute", "Mute or unmute (M)", Video::toggle_muted)
        } else {
            text("No audio").key("video-no-audio").font(k.ty.small).color(k.c.text_muted)
        })
}

/// A player for the file at `path`. Rune starts videos muted (for silent autoplay); an
/// artifact is watched on purpose, so it plays with sound.
pub fn player(path: &str) -> Player {
    let p = Player::new(MediaSource::from(path));
    p.set_muted(false);
    p
}

/// The panel's (and full screen's) video: the player, its timeline and controls, then the new
/// comment's composer and the comment cards, as `annotate::document` lists them for a narrow
/// panel.
pub fn document(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel) -> El {
    let Some(player) = player_part(s, k, cx, p) else { return col() };
    player.children(pane(s, k, cx, p, false))
}

/// What goes beside (`beside`, filling the column) or under the player: with a transcript, the
/// "Transcript · Comments" switch and the one chosen; without, the comments as before.
pub fn pane(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel, beside: bool) -> Vec<El> {
    let Some(v) = p.video.as_ref().filter(|v| v.transcript.has()) else { return feedback(s, k, p) };
    let drafts = p.notes.drafts().count();
    let tabs = row().w_full().pt(4.0).child(transcript::tabs(k, v, drafts));
    let body = match v.transcript.tab {
        transcript::Tab::Transcript => transcript::list(s, k, cx, p, v, beside),
        transcript::Tab::Comments => {
            let mut list = feedback(s, k, p);
            if list.is_empty() {
                list.push(ui::para(
                    text("Mark a point, region or range, or a transcript line, to comment.")
                        .key("video-feedback-empty")
                        .font(k.ty.small)
                        .color(k.c.text_faint),
                ));
            }
            let c = col().key("video-comments").w_full().gap(8.0).children(list);
            if beside {
                col().w_full().grow(1.0).min_h(0.0).scroll(rune::ScrollSpec { stick_bottom: false }).scroll_edge_fade(12.0).child(c.pb(8.0))
            } else {
                c
            }
        }
    };
    vec![tabs, body]
}

/// The key of the hint line under the controls: [`chrome_height`] measures down to it.
pub const HINT_KEY: &str = "video-hint";

/// The player alone: frame, timeline, controls and hint (`video-body`). None before the
/// artifact loaded.
pub fn player_part(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel) -> Option<El> {
    let g = p.got.as_ref()?;
    let Some(v) = &p.video else { return Some(ui::para(text("No video to play.").font(k.ty.small).color(k.c.text_faint))) };
    let shown = g.version.version;
    let hint = "Click the frame for a point, drag a box for a region, ⇧-drag the timeline for a range.";
    Some(
        col()
            .key("video-body")
            .w_full()
            .gap(8.0)
            .child(frame(s, k, cx, p, v, shown))
            .child(timeline(k, cx, p, v, shown))
            .child(controls(k, v))
            .child(ui::para(text(hint).font(k.ty.text_xsmall).color(k.c.text_faint)).key(HINT_KEY)),
    )
}

/// The height under the frame down to the hint's bottom (timeline, controls, hint and gaps),
/// as last laid out.
pub fn chrome_height(cx: &Cx<App>) -> Option<f32> {
    let f = cx.layout(FRAME_KEY).filter(|r| r[3] > 0.0)?;
    let h = cx.layout(HINT_KEY).filter(|r| r[3] > 0.0)?;
    Some(h[1] + h[3] - (f[1] + f[3])).filter(|c| *c > 0.0)
}

/// The feedback under (or beside) the player: the new comment's composer, the drafts and
/// questions in time order, then the sent comments folded under "Earlier".
pub fn feedback(s: &App, k: &Kit, p: &Panel) -> Vec<El> {
    let Some(g) = &p.got else { return Vec::new() };
    if p.video.is_none() {
        return Vec::new();
    }
    let shown = g.version.version;
    let n = &p.notes;
    let mut out = Vec::new();
    if let Some(c) = n.composer.as_ref().filter(|c| c.editing.is_none()) {
        let mut card = crate::annotate::new_card(k, c, crate::annotate::NEW_KEY);
        if c.video.is_some() {
            card = card.child(snapshot_note(k, c));
        }
        out.push(card);
    }
    let beside = |c: &&ArtifactComment| c.sent_at.is_none() || (c.is_question() && c.version == shown);
    let mut open: Vec<&ArtifactComment> = n.comments.iter().filter(beside).collect();
    open.sort_by(|a, b| {
        let t = |c: &ArtifactComment| c.video.as_ref().map_or(f64::MAX, |m| m.t);
        t(a).total_cmp(&t(b))
    });
    out.extend(open.into_iter().map(|cm| crate::annotate::card(s, k, n, cm, shown, "")));
    let sent: Vec<El> = n.comments.iter().filter(|c| !beside(c)).rev().map(|cm| crate::annotate::card(s, k, n, cm, shown, "")).collect();
    out.extend(crate::annotate::earlier(k, n, sent));
    out
}

/// Under a new video comment: whether its snapshot is ready.
fn snapshot_note(k: &Kit, c: &Composer) -> El {
    let (t, color) = match &c.snapshot {
        Snapshot::Pending if c.submit_waiting => ("Adding once the snapshot is ready…".to_string(), k.c.text_faint),
        Snapshot::Pending => ("Taking a snapshot of the frame…".to_string(), k.c.text_faint),
        Snapshot::Ready(_) => ("Snapshot of the frame attached".to_string(), k.c.text_faint),
        Snapshot::Failed(e) => (format!("No snapshot: {e}"), k.c.danger.icon),
        Snapshot::None => (String::new(), k.c.text_faint),
    };
    ui::line(text(t).key("video-snapshot-note").font(k.ty.small).color(color))
}

// ---------------------------------------------------------------- cards

/// A video's poster (absolute path) and duration, for its card.
pub fn card_facts(s: &App, agent_id: &str, id: &str, v: &crate::protocol::ArtifactVersion) -> (Option<String>, Option<f64>) {
    let info = v.video.as_ref();
    // The agent's Drive when the app has its details, else where helmd keeps Drives
    // (`<HELM_HOME>/agents/<id>/drive`; samples use `~/.helm`).
    let drive = s.agents.get(agent_id).map(|d| d.drive_path.clone()).filter(|d| !d.is_empty()).unwrap_or_else(|| {
        let home = s.media.dir.as_ref().and_then(|d| d.parent()).map_or_else(|| "~/.helm".to_string(), |h| h.to_string_lossy().into_owned());
        format!("{home}/agents/{agent_id}/drive")
    });
    let poster = info.and_then(|i| i.poster.as_ref()).map(|p| format!("{drive}/artifacts/{id}/{p}"));
    (poster, info.and_then(|i| i.duration_seconds))
}

/// A video card's poster, in place of the kind mark (a dark frame until it loads).
pub fn card_poster(s: &App, key: &str, poster: Option<&str>) -> El {
    let f = el().key(key.to_string()).role("image").label("Poster").size(40.0, 24.0).radius(3.0).clip_rounded(3.0).fill(rune::oklch(0.18, 0.0, 0.0));
    match poster.and_then(|p| s.media.file(p)) {
        Some(crate::attach::FileImage::Ready(px)) => f.pixels_fit(&px, SurfaceFit::Fill),
        _ => f,
    }
}

/// `0:58` (a card's duration; whole seconds).
pub fn short_clock(t: f64) -> String {
    let s = t.max(0.0).round() as u64;
    if s >= 3600 { format!("{}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60) } else { format!("{}:{:02}", s / 60, s % 60) }
}

#[cfg(test)]
mod tests;
