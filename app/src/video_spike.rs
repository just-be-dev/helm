//! Spike: a video artifact with frame comments (docs: the "video artifacts" design, v2).
//!
//! Throwaway code behind the `video-spike` scene, to prove Rune can do what video comments
//! need before any protocol work: play an mp4 (`Player` + `El::video`), seek, scrub and step by
//! frame, read the frame number and timestamp (`presented_time` / `frame_duration`), save the
//! exact current frame as a PNG (`Thumbnails` with `ThumbnailPrecision::Exact`), draw pins and
//! dragged regions over the video surface, and mark time ranges on a timeline bar.
//!
//! `helm-app --scene video-spike` opens it; `HELM_VIDEO_SPIKE=<file.mp4>` picks the clip.
//! Keys: space plays or pauses, `,` `.` step one frame, `p` / `r` / `t` pick the pin, region or
//! range tool, `s` saves the frame, `0` goes to the start.

use rune::{
    Cx, Drag, El, Key, KeyEvent, MediaSource, Phase, Player, PlayerState, SurfaceFit, ThumbnailPrecision, Thumbnails, Tx, col, el, row, text,
};
use std::time::Duration;

const VIDEO_W: f32 = 880.0;
const BAR_H: f32 = 28.0;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tool {
    Pin,
    Region,
    Range,
}

/// A point comment: where on the frame (0..1 of the video's width and height) and which frame.
#[derive(Clone, Debug)]
pub struct PinMark {
    pub at: [f32; 2],
    pub time: f64,
}

/// A region comment: `[x, y, w, h]` in 0..1 of the video.
#[derive(Clone, Debug)]
pub struct RegionMark {
    pub rect: [f32; 4],
    pub time: f64,
}

pub struct VideoSpike {
    pub source: MediaSource,
    pub clip: Player,
    pub tool: Tool,
    pub pins: Vec<PinMark>,
    pub regions: Vec<RegionMark>,
    /// Time ranges `(start, end)` in seconds.
    pub ranges: Vec<(f64, f64)>,
    /// The region being dragged, in 0..1 of the video.
    pub dragging: Option<[f32; 4]>,
    /// The range being dragged on the timeline.
    pub range_drag: Option<(f64, f64)>,
    /// A frame being saved: the batch and where its PNG goes.
    pub snap: Option<(Thumbnails, std::path::PathBuf)>,
    pub status: String,
    last: (f64, Option<f64>, bool, usize),
}

/// The clip the spike plays: `HELM_VIDEO_SPIKE`, else the corte demo from the assistant's worktree.
pub fn default_source() -> String {
    std::env::var("HELM_VIDEO_SPIKE").unwrap_or_else(|_| {
        let home = std::env::var("HOME").unwrap_or_default();
        format!("{home}/.helm/worktrees/assistant/helm-demo-video-with-corte-16/helm-demo/helm-demo-dispatch-v2.mp4")
    })
}

impl VideoSpike {
    pub fn new(path: &str) -> Self {
        let source: MediaSource = path.into();
        let clip = Player::new(source.clone());
        VideoSpike {
            source,
            clip,
            tool: Tool::Region,
            pins: Vec::new(),
            regions: Vec::new(),
            ranges: Vec::new(),
            dragging: None,
            range_drag: None,
            snap: None,
            status: String::new(),
            last: (0.0, None, false, 0),
        }
    }

    /// The frame on screen: (index, timestamp), from the picture actually presented.
    pub fn frame(&self) -> Option<(u64, f64)> {
        let pts = self.clip.presented_time()?;
        let fd = self.clip.frame_duration()?;
        Some(((pts / fd + 1e-6).floor().max(0.0) as u64, pts))
    }

    /// Saves the exact frame on screen as a full-size PNG, decoded off the UI thread.
    pub fn save_frame(&mut self) {
        let t = self.clip.presented_time().unwrap_or_else(|| self.clip.time());
        let (w, h) = self.clip.natural_size().unwrap_or((1920, 1080));
        let batch = Thumbnails::request(self.source.clone()).at(t).max_size(w.max(h)).precision(ThumbnailPrecision::Exact).start();
        let path = std::env::temp_dir().join(format!("helm-video-frame-{:.3}.png", t));
        self.status = format!("Saving frame at {t:.3} s…");
        self.snap = Some((batch, path));
    }

    /// Writes the PNG once the frame decoded. True when something changed.
    fn poll_snap(&mut self) -> bool {
        let Some((batch, path)) = &self.snap else { return false };
        if !batch.is_done() {
            return false;
        }
        self.status = match batch.frame(0) {
            Some(f) if f.is_ready() => match f.pixels().to_rgba() {
                Some((w, h, rgba)) => match rune::render::write_png(path, w, h, &rgba) {
                    Ok(()) => format!("Saved {w}x{h} frame at {:.3} s to {}", f.actual_time().unwrap_or(-1.0), path.display()),
                    Err(e) => format!("PNG failed: {e}"),
                },
                None => "No pixels".into(),
            },
            Some(f) => format!("Frame failed: {}", f.error().unwrap_or("?")),
            None => "No frame".into(),
        };
        self.snap = None;
        true
    }

    pub fn poll(&mut self, tx: &mut Tx) -> bool {
        let busy = self.clip.is_playing() || self.clip.is_seeking() || self.snap.is_some();
        if busy {
            tx.wake_after(Duration::from_millis(33));
        }
        let snapped = self.poll_snap();
        let now = (self.clip.time(), self.clip.presented_time(), self.clip.is_seeking(), self.pins.len());
        let changed = (now.0 - self.last.0).abs() > 1e-3 || now.1 != self.last.1 || now.2 != self.last.2;
        self.last = now;
        changed || snapped
    }

    pub fn on_key(&mut self, ev: &KeyEvent) -> bool {
        let Key::Text(t) = &ev.key else { return false };
        match t.as_str() {
            " " => self.toggle(),
            "," => self.clip.step(-1),
            "." => self.clip.step(1),
            "p" => self.tool = Tool::Pin,
            "r" => self.tool = Tool::Region,
            "t" => self.tool = Tool::Range,
            "s" => self.save_frame(),
            "0" => self.clip.seek(0.0),
            _ => return false,
        }
        true
    }

    fn toggle(&mut self) {
        if self.clip.is_playing() { self.clip.pause() } else { self.clip.play() }
    }

    fn video_h(&self) -> f32 {
        let (w, h) = self.clip.natural_size().unwrap_or((16, 9));
        VIDEO_W * h as f32 / w as f32
    }
}

fn spike(s: &mut crate::state::App) -> Option<&mut VideoSpike> {
    s.video_spike.as_deref_mut()
}

/// Pins and regions on top of the video surface, and the drag that draws a region or drops a pin.
fn video_pane(v: &VideoSpike) -> El {
    let vh = v.video_h();
    let accent = rune::oklch(0.72, 0.19, 40.0);
    let mut frame = el().key("video").w(VIDEO_W).h(vh).radius(8.0).clip_rounded(8.0).video(&v.clip, SurfaceFit::Fit).on_drag(
        move |s: &mut crate::state::App, d: &mut Drag, tx| {
            let Some(v) = spike(s) else { return };
            let (w, h) = (d.w.max(1.0), d.h.max(1.0));
            let norm = |x: f32, y: f32| [(x / w).clamp(0.0, 1.0), (y / h).clamp(0.0, 1.0)];
            let [x0, y0] = norm(d.start_x, d.start_y);
            let [x1, y1] = norm(d.x, d.y);
            let time = v.clip.presented_time().unwrap_or_else(|| v.clip.time());
            match (v.tool, d.phase) {
                (Tool::Pin, Phase::Up) if !d.cancelled() => {
                    v.clip.pause();
                    v.pins.push(PinMark { at: [x1, y1], time });
                }
                (Tool::Region, Phase::Down) => {
                    v.clip.pause();
                    v.dragging = Some([x0, y0, 0.0, 0.0]);
                }
                (Tool::Region, Phase::Move) => {
                    v.dragging = Some([x0.min(x1), y0.min(y1), (x1 - x0).abs(), (y1 - y0).abs()]);
                    tx.instant();
                }
                (Tool::Region, Phase::Up) => {
                    if let Some(rect) = v.dragging.take()
                        && rect[2] > 0.01
                        && rect[3] > 0.01
                        && !d.cancelled()
                    {
                        v.regions.push(RegionMark { rect, time });
                    }
                }
                _ => {}
            }
        },
    );
    // Marks show on their own frame only (within half a frame), as comments on a frame would.
    let fd = v.clip.frame_duration().unwrap_or(1.0 / 30.0);
    let now = v.clip.presented_time().unwrap_or_else(|| v.clip.time());
    let on_frame = |t: f64| (t - now).abs() < fd * 0.5 + 1e-6;
    for (i, r) in v.regions.iter().enumerate().filter(|(_, r)| on_frame(r.time)) {
        frame = frame.child(region_box(format!("region-{i}"), r.rect, vh, accent, Some(i + 1)));
    }
    if let Some(rect) = v.dragging {
        frame = frame.child(region_box("region-drag".into(), rect, vh, accent, None));
    }
    for (i, p) in v.pins.iter().enumerate().filter(|(_, p)| on_frame(p.time)) {
        const D: f32 = 26.0;
        frame = frame.child(
            el().key(format!("pin-{i}"))
                .size(D, D)
                .absolute(p.at[0] * VIDEO_W - D / 2.0, p.at[1] * vh - D)
                .radius(D / 2.0)
                .fill(accent)
                .border(2.0, rune::oklch(0.98, 0.0, 0.0))
                .center()
                .child(text(format!("{}", v.regions.len() + i + 1)).font(rune::tok::type_::LABEL).color(rune::oklch(0.98, 0.0, 0.0))),
        );
    }
    frame
}

fn region_box(key: String, rect: [f32; 4], vh: f32, accent: rune::Color, label: Option<usize>) -> El {
    let mut b = el()
        .key(key)
        .absolute(rect[0] * VIDEO_W, rect[1] * vh)
        .size(rect[2] * VIDEO_W, rect[3] * vh)
        .radius(4.0)
        .border(2.0, accent)
        .fill(rune::oklcha(0.72, 0.19, 40.0, 0.15));
    if let Some(n) = label {
        b = b.child(
            el().absolute(-1.0, -22.0)
                .px(6.0)
                .py(2.0)
                .radius(4.0)
                .fill(accent)
                .child(text(format!("{n}")).font(rune::tok::type_::LABEL).color(rune::oklch(0.98, 0.0, 0.0))),
        );
    }
    b
}

/// The timeline: playhead, range comments as bands, and pin/region ticks. Dragging with the
/// range tool marks a range; otherwise a drag scrubs (fast seek, exact on release).
fn timeline(v: &VideoSpike) -> El {
    let dur = v.clip.duration().filter(|d| *d > 0.0).unwrap_or(1.0);
    let x_of = |t: f64| ((t / dur).clamp(0.0, 1.0) as f32) * VIDEO_W;
    let now = v.clip.presented_time().unwrap_or_else(|| v.clip.time());
    let band = rune::oklcha(0.72, 0.19, 40.0, 0.35);
    let mut bar = el().key("timeline").size(VIDEO_W, BAR_H).radius(4.0).fill(rune::oklch(0.3, 0.0, 0.0)).on_drag(
        move |s: &mut crate::state::App, d: &mut Drag, tx| {
            let Some(v) = spike(s) else { return };
            let Some(dur) = v.clip.duration().filter(|d| *d > 0.0) else { return };
            let t_at = |x: f32| f64::from((x / d.w.max(1.0)).clamp(0.0, 1.0)) * dur;
            let (t0, t1) = (t_at(d.start_x), t_at(d.x));
            if v.tool == Tool::Range {
                match d.phase {
                    Phase::Down | Phase::Move => {
                        v.range_drag = Some((t0.min(t1), t0.max(t1)));
                        tx.instant();
                    }
                    Phase::Up => {
                        if let Some(r) = v.range_drag.take()
                            && r.1 - r.0 > 0.1
                        {
                            v.ranges.push(r);
                        }
                    }
                }
                return;
            }
            match d.phase {
                Phase::Down | Phase::Move => {
                    v.clip.seek_fast(t1);
                    tx.instant();
                }
                Phase::Up => v.clip.seek(t1),
            }
        },
    );
    for (i, &(a, b)) in v.ranges.iter().chain(v.range_drag.iter()).enumerate() {
        bar = bar.child(el().key(format!("range-{i}")).absolute(x_of(a), 0.0).size((x_of(b) - x_of(a)).max(2.0), BAR_H).fill(band));
    }
    let ticks = v.pins.iter().map(|p| p.time).chain(v.regions.iter().map(|r| r.time));
    for (i, t) in ticks.enumerate() {
        bar = bar.child(
            el().key(format!("tick-{i}"))
                .absolute((x_of(t) - 1.0).clamp(0.0, VIDEO_W - 3.0), BAR_H - 8.0)
                .size(3.0, 8.0)
                .fill(rune::oklch(0.85, 0.15, 80.0)),
        );
    }
    bar.child(
        el().key("playhead").absolute((x_of(now) - 1.0).clamp(0.0, VIDEO_W - 2.0), -3.0).size(2.0, BAR_H + 6.0).fill(rune::oklch(0.98, 0.0, 0.0)),
    )
}

fn button(key: &'static str, label: String, on: bool, f: fn(&mut VideoSpike)) -> El {
    el().key(key)
        .role("button")
        .label(label.clone())
        .px(10.0)
        .py(5.0)
        .radius(6.0)
        .fill(if on { rune::oklch(0.55, 0.12, 40.0) } else { rune::oklch(0.32, 0.0, 0.0) })
        .on_press(move |s: &mut crate::state::App| {
            if let Some(v) = spike(s) {
                f(v)
            }
        })
        .child(text(label).font(rune::tok::type_::LABEL).color(rune::oklch(0.96, 0.0, 0.0)))
}

pub fn view(v: &VideoSpike, _cx: &mut Cx<crate::state::App>) -> El {
    let state = match v.clip.state() {
        PlayerState::Loading => "Loading".to_string(),
        PlayerState::Playing => "Playing".into(),
        PlayerState::Ready => "Paused".into(),
        PlayerState::Ended => "Ended".into(),
        PlayerState::Failed(e) => format!("Failed: {e}"),
        _ => String::new(),
    };
    let frame = match v.frame() {
        Some((n, t)) => format!("frame {n} · {t:.3} s"),
        None => format!("{:.3} s", v.clip.time()),
    };
    let dur = v.clip.duration().map_or(String::new(), |d| format!(" / {d:.2} s"));
    let fps = v.clip.frame_duration().map_or(String::new(), |fd| format!(" · {:.2} fps", 1.0 / fd));
    let seeking = if v.clip.is_seeking() { " · seeking" } else { "" };
    let controls = row()
        .gap(6.0)
        .items_center()
        .child(button("play", if v.clip.is_playing() { "Pause".into() } else { "Play".into() }, false, |v| v.toggle()))
        .child(button("back", "−1f".into(), false, |v| v.clip.step(-1)))
        .child(button("fwd", "+1f".into(), false, |v| v.clip.step(1)))
        .child(button("seek", "Seek 12.5 s".into(), false, |v| v.clip.seek(12.5)))
        .child(button("save", "Save frame".into(), false, |v| v.save_frame()))
        .child(button("pin", "Pin".into(), v.tool == Tool::Pin, |v| v.tool = Tool::Pin))
        .child(button("region", "Region".into(), v.tool == Tool::Region, |v| v.tool = Tool::Region))
        .child(button("range", "Range".into(), v.tool == Tool::Range, |v| v.tool = Tool::Range));
    let muted = rune::oklch(0.75, 0.0, 0.0);
    col()
        .key("video-spike")
        .w_full()
        .h_full()
        .center()
        .gap(10.0)
        .fill(rune::oklch(0.2, 0.0, 0.0))
        .child(video_pane(v))
        .child(timeline(v))
        .child(controls)
        .child(text(format!("{state} · {frame}{dur}{fps}{seeking}")).font(rune::tok::type_::LABEL).color(muted))
        .child(
            text(format!("{} pins · {} regions · {} ranges  {}", v.pins.len(), v.regions.len(), v.ranges.len(), v.status))
                .font(rune::tok::type_::LABEL)
                .color(muted),
        )
}
