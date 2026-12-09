use super::*;
use rune::Tx;

fn video() -> Video {
    Video { fps: 30.0, duration: 10.0, size: (1920, 1080), ..Default::default() }
}

#[test]
fn clock_formats() {
    assert_eq!(clock(0.0), "0:00.00");
    assert_eq!(clock(12.434), "0:12.43");
    assert_eq!(clock(3723.5), "1:02:03.50");
    assert_eq!(short_clock(58.4), "0:58");
    assert_eq!(short_clock(3725.0), "1:02:05");
}

#[test]
fn the_player_starts_with_sound_and_m_toggles_it() {
    let mut v = Video { clip: Some(player("/nonexistent/v1.mp4")), ..video() };
    assert!(!v.muted(), "Rune mutes videos by default; artifacts must play with sound");
    v.toggle_muted();
    assert!(v.muted());
    v.toggle_muted();
    assert!(!v.muted());
}

#[test]
fn frames_and_steps_without_a_player() {
    let mut v = video();
    assert_eq!(v.frame_at(1.0), 30);
    v.step(3);
    assert_eq!(v.frame_at(v.now()), 3);
    v.step(-10);
    assert_eq!(v.now(), 0.0);
    v.seek(99.0);
    assert_eq!(v.now(), 10.0);
}

#[test]
fn marks_carry_time_frame_and_scene() {
    let mut v = video();
    v.scenes = vec![VideoScene { id: "intro".into(), start: 0.0, end: 2.0, ..Default::default() }];
    v.seek(1.0);
    let p = v.point_mark([0.25, 1.5]);
    assert_eq!((p.t, p.frame, p.scene.as_deref()), (1.0, 30.0, Some("intro")));
    assert_eq!(p.point.as_ref().map(|p| (p.x, p.y)), Some((0.25, 1.0)));
    let r = v.region_mark([0.8, 0.5, 0.5, 0.25]);
    let r = r.region.unwrap();
    assert!((r.w - 0.2).abs() < 1e-6 && (r.h - 0.25).abs() < 1e-6);
    let g = v.range_mark(4.0, 2.5);
    assert_eq!(g.range.as_ref().map(|r| (r.start, r.end)), Some((2.5, 4.0)));
    assert_eq!(g.t, 2.5);
    assert_eq!(g.scene, None);
}

#[test]
fn labels_and_frames() {
    let v = video();
    let m = ArtifactVideoMark { t: 12.43, frame: 373.0, region: Some(VideoRegion { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }), ..Default::default() };
    assert_eq!(mark_label(&m), "0:12.43 · frame 373 · region");
    let fd = v.frame_duration();
    assert!(on_frame(&m, 12.43, fd));
    assert!(!on_frame(&m, 12.43 + fd, fd));
    let r = ArtifactVideoMark { t: 2.0, range: Some(VideoRange { start: 2.0, end: 4.0 }), ..Default::default() };
    assert!(on_frame(&r, 3.0, fd) && !on_frame(&r, 5.0, fd));
}

#[test]
fn mark_json_sends_snapshot_inline() {
    let m = ArtifactVideoMark { t: 1.0, frame: 30.0, point: Some(VideoPoint { x: 0.5, y: 0.5 }), ..Default::default() };
    let none = mark_json(&m, &Snapshot::None);
    assert_eq!(none["point"]["x"], 0.5);
    assert!(none.get("snapshot").is_none());
    let png: Arc<[u8]> = Arc::from(vec![1u8, 2, 3]);
    let with = mark_json(&m, &Snapshot::Ready(png));
    assert_eq!(with["snapshot"]["mimeType"], "image/png");
    assert_eq!(with["snapshot"]["name"], "frame-30.png");
}

#[test]
fn draw_mark_paints_region_border_only() {
    let (w, h) = (100u32, 100u32);
    let mut px = vec![0u8; (w * h * 4) as usize];
    let m = ArtifactVideoMark { region: Some(VideoRegion { x: 0.2, y: 0.2, w: 0.5, h: 0.5 }), ..Default::default() };
    draw_mark(w, h, &mut px, &m);
    let at = |x: usize, y: usize| px[(y * 100 + x) * 4];
    assert_eq!(at(20, 20), MARK_RGB[0]);
    assert_eq!(at(45, 45), 0);
}

/// The `artifact-video` scene with no comments and no composer, paused at 4.0 s.
fn panel() -> App {
    let mut s = App::default();
    crate::sample::artifact_video(&mut s);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.comments.clear();
    p.notes.composer = None;
    s
}

/// Open the composer on `m`, type, Add: the `comment.video` sent to `artifact.saveComment`.
fn add(s: &mut App, m: ArtifactVideoMark) -> Value {
    s.video_comment(m);
    let c = s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().expect("composer opens");
    assert!(c.field.focused);
    c.field = rune::TextEdit::new("fix this");
    s.comment_submit();
    let (method, params, _) = s.calls.borrow_mut().remove(0);
    assert_eq!(method, "artifact.saveComment");
    assert_eq!((params["agentId"].as_str(), params["id"].as_str()), (Some("board"), Some("launch-teaser")));
    assert_eq!(params["comment"]["version"], 2);
    params["comment"]["video"].clone()
}

fn mark_of(s: &App, f: impl Fn(&Video) -> ArtifactVideoMark) -> ArtifactVideoMark {
    f(s.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap())
}

#[test]
fn adds_a_point_comment() {
    let mut s = panel();
    let m = mark_of(&s, |v| v.point_mark([0.25, 0.5]));
    let v = add(&mut s, m);
    assert_eq!((v["t"].as_f64(), v["frame"].as_f64()), (Some(4.0), Some(120.0)));
    assert_eq!((v["point"]["x"].as_f64(), v["point"]["y"].as_f64()), (Some(0.25), Some(0.5)));
    assert_eq!(v["scene"], "logo-reveal");
    // The draft shows at once, as the current one, with its mark.
    let n = &s.artifacts.panel.as_ref().unwrap().notes;
    assert_eq!(n.comments.len(), 1);
    assert!(n.comments[0].video.as_ref().is_some_and(|m| m.point.is_some()));
}

#[test]
fn adds_a_region_comment() {
    let mut s = panel();
    let m = mark_of(&s, |v| v.region_mark([0.5, 0.5, 0.25, 0.2]));
    let v = add(&mut s, m);
    assert_eq!(v["region"]["w"].as_f64(), Some(0.25));
    assert!(v.get("point").is_none() && v.get("range").is_none());
}

#[test]
fn adds_a_range_comment() {
    let mut s = panel();
    let m = mark_of(&s, |v| v.range_mark(10.5, 8.0));
    let v = add(&mut s, m);
    assert_eq!((v["range"]["start"].as_f64(), v["range"]["end"].as_f64()), (Some(8.0), Some(10.5)));
    assert_eq!((v["t"].as_f64(), v["scene"].as_str()), (Some(8.0), Some("outro")));
}

#[test]
fn add_waits_for_the_snapshot_and_sends_it() {
    let mut s = panel();
    let m = mark_of(&s, |v| v.point_mark([0.5, 0.5]));
    s.video_comment(m);
    let c = s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().unwrap();
    c.field = rune::TextEdit::new("late frame");
    c.snapshot = Snapshot::Pending;
    s.comment_submit();
    assert!(s.calls.borrow().is_empty(), "nothing goes before the snapshot");
    let c = s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().unwrap();
    assert!(c.submit_waiting);
    c.snapshot = Snapshot::Ready(Arc::from(vec![1u8, 2]));
    s.comment_submit();
    let (_, params, _) = s.calls.borrow_mut().remove(0);
    assert_eq!(params["comment"]["video"]["snapshot"]["mimeType"], "image/png");
}

#[test]
fn a_composer_with_text_is_kept() {
    let mut s = panel();
    let m = mark_of(&s, |v| v.point_mark([0.1, 0.1]));
    s.video_comment(m.clone());
    s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().unwrap().field = rune::TextEdit::new("half written");
    s.video_comment(mark_of(&s, |v| v.region_mark([0.2, 0.2, 0.3, 0.3])));
    let n = &s.artifacts.panel.as_ref().unwrap().notes;
    assert_eq!(n.composer.as_ref().unwrap().field.text, "half written");
    assert!(n.error.is_some());
}

/// Space plays or pauses even with a comment card focused; Return still edits that card; with
/// the composer focused, Space types.
#[test]
fn space_plays_over_a_focused_card_and_types_in_the_composer() {
    use rune::{Env, Key, KeyEvent, Mods, Runtime};
    let key = |k: Key| KeyEvent { key: k, mods: Mods::default() };
    let space = || key(Key::Text(" ".into()));
    let mut s = panel();
    for t in [1.0, 2.0] {
        let m = mark_of(&s, |v| v.range_mark(t, t + 0.5));
        add(&mut s, m);
    }
    s.calls.borrow_mut().clear();
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    rt.on_key = Some(crate::on_key);
    let settle = |rt: &mut Runtime<App>| {
        (0..4).for_each(|_| {
            rt.frame(1.0 / 60.0);
        })
    };
    settle(&mut rt);
    let toggles = |rt: &Runtime<App>| rt.state.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap().toggles;
    let composer = |rt: &Runtime<App>| rt.state.artifacts.panel.as_ref().unwrap().notes.composer.is_some();
    // Press the first card (its time line): it seeks to its comment and takes focus.
    let (x, y) = rt.find("comment-quote").expect("a card");
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(&mut rt);
    assert_eq!(rt.state.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap().now(), 1.0, "the card seeks");
    assert!(!composer(&rt));
    // A press leaves focus alone; Tab onto a card, as the ringed card in the report.
    for _ in 0..80 {
        if rt.presented_focus_key().is_some_and(|k| k.starts_with("comment-")) {
            break;
        }
        rt.key(key(Key::Tab));
        settle(&mut rt);
    }
    let focused = rt.presented_focus_key().map(str::to_string);
    assert!(focused.as_deref().is_some_and(|k| k.starts_with("comment-")), "a card has focus: {focused:?}");
    rt.key(space());
    settle(&mut rt);
    assert_eq!(toggles(&rt), 1, "Space plays");
    assert!(!composer(&rt), "Space does not edit the focused card");
    rt.key(key(Key::Enter));
    settle(&mut rt);
    assert!(composer(&rt), "Return edits it");
    let before = toggles(&rt);
    rt.key(space());
    settle(&mut rt);
    assert_eq!(toggles(&rt), before, "the composer takes Space");
    let typed = rt.state.artifacts.panel.as_ref().unwrap().notes.composer.as_ref().unwrap().field.text.to_string();
    assert!(typed.ends_with(' '), "Space types: {typed:?}");
}

#[test]
fn a_card_seeks_to_its_comment() {
    let mut s = panel();
    let m = mark_of(&s, |v| v.range_mark(8.0, 9.0));
    add(&mut s, m);
    let id = s.artifacts.panel.as_ref().unwrap().notes.comments[0].id.clone();
    s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap().seek(0.0);
    s.comment_show(&id, &mut Tx::default());
    assert_eq!(s.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap().now(), 8.0);
}
