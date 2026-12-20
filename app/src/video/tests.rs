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
    assert_eq!(mark_label(&m, 30.0), "0:12.43 · frame 373 · region");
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
        if rt.presented_focus_key().is_some_and(|k| k.starts_with("comment-") && k != "comment-note") {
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

fn scenes() -> Vec<VideoScene> {
    let sc = |id: &str, name: &str, start: f64, end: f64| VideoScene { id: id.into(), name: name.into(), start, end, ..Default::default() };
    vec![sc("intro", "Intro", 0.0, 2.0), sc("sec", "Security boundaries", 2.0, 6.0), sc("bad", "Backwards", 8.0, 7.0), sc("late", "", 9.0, 40.0)]
}

#[test]
fn scene_spans_follow_the_manifest_and_the_duration() {
    let spans = scene_spans(&scenes(), 10.0, 200.0);
    assert_eq!(spans, vec![(0, 0.0, 40.0), (1, 40.0, 120.0), (3, 180.0, 200.0)], "backwards scenes make none; the last is cut at the end");
    assert!(scene_spans(&scenes(), 0.0, 200.0).is_empty());
    assert!(scene_spans(&scenes(), 10.0, 0.0).is_empty());
}

#[test]
fn the_hover_finds_the_scene_at_the_pointer() {
    let mut v = Video { scenes: scenes(), ..video() };
    assert_eq!(v.scene_index_at(0.0), Some(0));
    assert_eq!(v.scene_index_at(2.0), Some(1), "a boundary belongs to the scene that starts there");
    assert_eq!(v.scene_index_at(6.5), None);
    assert_eq!(hover_title(&v.scenes, 3.0).as_deref(), Some("2 · Security boundaries"));
    assert_eq!(hover_title(&v.scenes, 9.5).as_deref(), Some("4 · late"), "no name: the id");
    assert_eq!(hover_title(&v.scenes, 6.5), None);
    v.hover_at(100.0, 200.0);
    assert_eq!(v.hover.as_ref().map(|h| h.t), Some(5.0));
    v.hover_at(1000.0, 200.0);
    assert_eq!(v.hover.as_ref().map(|h| h.t), Some(10.0), "clamped to the clip");
}

#[test]
fn thumbnails_are_cached_by_time_bucket() {
    assert_eq!(thumb_bucket(0.0, 10.0), 0);
    assert_eq!(thumb_bucket(1.99, 10.0), 0);
    assert_eq!(thumb_bucket(2.0, 10.0), 1);
    assert_eq!(thumb_bucket(99.0, 10.0), 5, "clamped to the clip");
    assert_eq!(thumb_time(0, 10.0), 1.0);
    assert!(thumb_time(5, 10.0) < 10.0, "never past the last frame");
}

#[test]
fn speed_cycles_and_climbs() {
    let mut order = vec![1.0];
    for _ in 0..5 {
        order.push(next_speed(*order.last().unwrap()));
    }
    assert_eq!(order, vec![1.0, 1.25, 1.5, 2.0, 0.75, 1.0]);
    assert_eq!(next_speed(1.1), 1.0, "an unknown speed restarts the cycle");
    assert_eq!(ladder_speed(1.0, true), 1.25);
    assert_eq!(ladder_speed(1.0, false), 0.75);
    assert_eq!(ladder_speed(2.0, true), 2.0);
    assert_eq!(ladder_speed(0.5, false), 0.5);
    assert_eq!(
        (speed_label(1.0), speed_label(1.25), speed_label(0.75), speed_label(1.5)),
        ("1×".into(), "1.25×".into(), "0.75×".into(), "1.5×".into())
    );
    let mut v = video();
    assert_eq!(v.rate(), 1.0);
    v.cycle_speed();
    assert_eq!(v.rate(), 1.25);
    v.nudge_speed(true);
    assert_eq!(v.rate(), 1.5);
    v.set_speed(1.0);
}

#[test]
fn the_clock_advances_at_the_chosen_rate() {
    assert_eq!(clock_after(10.0, 2.0, 1.0, 60.0), 12.0);
    assert_eq!(clock_after(10.0, 2.0, 2.0, 60.0), 14.0);
    assert_eq!(clock_after(10.0, 2.0, 0.75, 60.0), 11.5);
    assert_eq!(clock_after(59.0, 2.0, 2.0, 60.0), 60.0, "held at the end");
}

#[test]
fn the_frame_number_is_a_frame_not_a_timescale_tick() {
    // minFrameDuration of a 30 fps mp4 with a 15360 timescale: one tick (the bug's cause).
    let tick = 1.0 / 15360.0;
    assert_eq!(frame_duration_of(30.0, true, Some(tick)), 1.0 / 30.0, "the manifest's rate wins");
    assert_eq!(frame_duration_of(30.0, false, Some(tick)), 1.0 / 30.0, "a tick is not a frame");
    assert_eq!(frame_duration_of(30.0, false, Some(1.0 / 25.0)), 1.0 / 25.0, "a real rate from the player counts");
    let v = Video { fps_known: true, ..video() };
    assert_eq!(v.frame_at(177.71), 5331);
    assert_eq!(v.frame_at(47.93), 1437);
}

#[test]
fn old_frame_numbers_are_read_from_their_time() {
    let m = |t: f64, frame: f64| ArtifactVideoMark { t, frame, ..Default::default() };
    assert_eq!(mark_frame(&m(177.71, 2729589.0), 30.0), 5331, "saved as ticks: recomputed from t");
    assert_eq!(mark_frame(&m(47.93, 736246.0), 30.0), 1437);
    assert_eq!(mark_frame(&m(10.0, 600.0), 60.0), 600, "a good number is kept");
    assert_eq!(mark_frame(&m(10.0, 600.0), 0.0), 600, "no rate: as saved");
    assert_eq!(mark_label(&m(177.71, 2729589.0), 30.0), "2:57.71 · frame 5331 · frame");
}

fn compose(s: &mut App, text: &str) {
    let v = s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap();
    v.typing();
    v.compose.field = rune::TextEdit::new(text);
}

#[test]
fn enter_in_the_composer_adds_a_draft_at_the_current_time_and_scene() {
    let mut s = panel();
    s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap().seek(4.0);
    compose(&mut s, "logo is late");
    s.compose_submit();
    let (method, params, _) = s.calls.borrow_mut().remove(0);
    assert_eq!(method, "artifact.saveComment");
    assert_eq!(params["comment"]["text"], "logo is late");
    assert_eq!(params["comment"]["kind"], "comment", "a draft: it waits for Send");
    let v = &params["comment"]["video"];
    assert_eq!((v["t"].as_f64(), v["frame"].as_f64()), (Some(4.0), Some(120.0)));
    assert_eq!(v["scene"], "logo-reveal");
    assert!(v.get("point").is_none() && v.get("region").is_none());
    let p = s.artifacts.panel.as_ref().unwrap();
    assert_eq!(p.notes.drafts().count(), 1);
    assert!(p.video.as_ref().unwrap().compose.field.text.is_empty(), "the composer is clear for the next one");
}

#[test]
fn the_chip_names_the_place_and_its_x_makes_the_comment_whole_video() {
    let mut s = panel();
    s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap().seek(4.0);
    let v = s.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap();
    assert_eq!(chip_label(v, &v.compose_mark().unwrap()), "at 0:04.00 · Logo reveal");
    s.compose_whole(true);
    compose(&mut s, "overall pacing is good");
    s.compose_submit();
    let (_, params, _) = s.calls.borrow_mut().remove(0);
    assert!(params["comment"].get("video").is_none());
}

#[test]
fn the_time_typing_started_is_kept() {
    let mut s = panel();
    let v = s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap();
    v.seek(2.0);
    v.typing();
    v.compose.field = rune::TextEdit::new("x");
    v.at = 6.0; // the video kept playing meanwhile
    assert_eq!(v.compose_mark().unwrap().t, 2.0);
}

#[test]
fn a_drawn_region_feeds_the_composer_anchor() {
    let mut s = panel();
    let m = mark_of(&s, |v| v.region_mark([0.1, 0.2, 0.3, 0.3]));
    s.video_anchor(m);
    let p = s.artifacts.panel.as_ref().unwrap();
    assert!(p.notes.composer.is_none(), "no separate box opens");
    let v = p.video.as_ref().unwrap();
    assert!(v.compose.field.focused);
    assert!(chip_label(v, &v.compose_mark().unwrap()).starts_with("region at "));
    compose(&mut s, "too small");
    s.compose_submit();
    let (_, params, _) = s.calls.borrow_mut().remove(0);
    assert!((params["comment"]["video"]["region"]["w"].as_f64().unwrap() - 0.3).abs() < 1e-6);
    // A range from the timeline feeds it the same way.
    let m = mark_of(&s, |v| v.range_mark(2.0, 3.5));
    s.video_anchor(m);
    let v = s.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap();
    assert_eq!(chip_label(v, &v.compose_mark().unwrap()), "0:02.00–0:03.50 · Intro");
}

#[test]
fn comments_list_oldest_first_with_the_newest_by_the_composer() {
    let mut s = panel();
    let p = s.artifacts.panel.as_mut().unwrap();
    for (id, at) in [("c", "2026-11-24T17:53:00Z"), ("a", "2026-11-24T17:51:00Z"), ("b", "2026-11-24T17:52:00Z")] {
        // Written in a different order than their time on the video.
        let t = if id == "a" { 9.0 } else { 1.0 };
        let c = ArtifactComment {
            id: id.into(),
            version: 2,
            text: id.into(),
            created_at: at.into(),
            video: Some(ArtifactVideoMark { t, ..Default::default() }),
            ..Default::default()
        };
        p.notes.comments.push(c);
    }
    use rune::{Env, Runtime};
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    (0..4).for_each(|_| {
        rt.frame(1.0 / 60.0);
    });
    let els = rt.elements();
    let y = |key: &str| els.iter().find(|e| e.key.as_deref() == Some(key)).map(|e| e.rect[1]).unwrap_or_else(|| panic!("no {key}"));
    let (a, b, c, bar) = (y("comment-a"), y("comment-b"), y("comment-c"), y("video-composer"));
    assert!(a < b && b < c && c < bar, "oldest at the top, newest by the composer: {a} {b} {c} {bar}");
}

/// The composer under the video: ⌘Return adds a comment, plain Return too (Shift+Return breaks
/// the line), and "Ask" on the chip row makes the next one a question. No Add button.
#[test]
fn cmd_return_adds_and_the_ask_segment_makes_a_question() {
    use rune::{Env, Key, KeyEvent, Mods, Runtime};
    let mut s = App::default();
    crate::sample::artifact_video_transcript_comments(&mut s);
    s.calls.borrow_mut().clear();
    let mut rt = Runtime::new(s, crate::view::view, (1180.0, 739.0), Env::new(true, 1.0));
    rt.on_key = Some(crate::on_key);
    let settle = |rt: &mut Runtime<App>| {
        (0..4).for_each(|_| {
            rt.frame(1.0 / 60.0);
        })
    };
    let press = |rt: &mut Runtime<App>, key: &str| {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    };
    let typed = |rt: &mut Runtime<App>, t: &str| {
        rt.key(KeyEvent { key: Key::Text(t.into()), mods: Mods::default() });
        settle(rt);
    };
    let sent = |rt: &Runtime<App>| -> Vec<(String, Value)> { rt.state.calls.borrow_mut().drain(..).map(|(m, p, _)| (m, p)).collect() };
    settle(&mut rt);
    assert!(rt.find("compose-add").is_none(), "no Add button");
    let chip = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("compose-chip")).unwrap().rect;
    let input = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("compose-input")).unwrap().rect;
    let bar = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("video-composer")).unwrap().rect;
    assert!((chip[0] - input[0]).abs() < 0.5, "the chip and the field share a left edge: {chip:?} {input:?}");
    assert!((input[2] - bar[2]).abs() < 0.5, "the field takes the composer's width: {input:?} {bar:?}");

    press(&mut rt, "compose-input");
    typed(&mut rt, "logo is late");
    rt.key(KeyEvent { key: Key::Enter, mods: Mods { cmd: true, ..Default::default() } });
    settle(&mut rt);
    let calls = sent(&rt);
    let save = calls.iter().find(|(m, _)| m == "artifact.saveComment").unwrap_or_else(|| panic!("⌘Return adds: {calls:?}"));
    assert_eq!(save.1["comment"]["text"], "logo is late");
    assert_eq!(save.1["comment"]["kind"], "comment");

    // The right half of "Comment | Ask".
    let r = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("compose-ask")).unwrap().rect;
    let (x, y) = (r[0] + r[2] * 0.75, r[1] + r[3] / 2.0);
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(&mut rt);
    assert!(rt.state.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap().compose.ask == Some(true), "Ask picked");
    press(&mut rt, "compose-input");
    typed(&mut rt, "why this font");
    rt.key(KeyEvent { key: Key::Enter, mods: Mods::default() });
    settle(&mut rt);
    let calls = sent(&rt);
    let save = calls.iter().find(|(m, _)| m == "artifact.saveComment").unwrap_or_else(|| panic!("Return adds: {calls:?}"));
    assert_eq!(save.1["comment"]["text"], "why this font");
    assert_eq!(save.1["comment"]["kind"], "question");
}
