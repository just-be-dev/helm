//! Settings › Sound › Customize: one row per sound [`Event`] with a small animation of the moment,
//! a sound picker (None, Helm's sounds, macOS's, the user's), a ▶ preview, a volume trim and an
//! on/off switch. Hovering a row plays its animation silently; ▶ plays it with its sound, which
//! lands on the animation's hit (each sequence peaks at [`HIT`], about `afplay`'s start-up time).
//! Sounds are imported with Import… (a file dialog) or by dropping files on the page; helmd copies
//! and tidies them (`settings.importSound`). Choices are saved whole as `app.soundMap`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use rune::{Beat, Easing, El, Icon, ScrollSpec, Sequence, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, SelectOption, Slider, glyphs};
use serde_json::json;

use crate::sound::{BUILTINS, Event, NONE, Source};
use crate::state::App;

/// The audio files `settings.importSound` takes.
pub const EXTENSIONS: [&str; 6] = ["wav", "aiff", "aif", "caf", "mp3", "m4a"];

/// Seconds into each animation where its sound lands (afplay takes about this long to start).
pub const HIT: f64 = 0.1;

/// Window width (points) from which a row's controls sit on its line.
const WIDE: f32 = 1000.0;

/// The Sounds page's state (under `Settings`).
#[derive(Debug, Default)]
pub struct Page {
    pub open: bool,
    /// The event whose sound picker is open.
    pub picker: Option<Event>,
    /// Bumped to replay an event's animation (its element key changes).
    pub replays: HashMap<Event, u32>,
    /// Files being imported.
    pub importing: usize,
    pub drop_over: bool,
    pub error: Option<String>,
}

pub fn accepts(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

const SENT: &[Beat] = &[
    Beat::new(0.0),
    Beat::new(HIT).translate(16.0, -4.0).opacity(0.0).easing(Easing::EASE_IN),
    Beat::new(HIT + 0.01).translate(-12.0, 0.0).opacity(0.0),
    Beat::new(0.38).easing(Easing::EASE_OUT),
];
const ANSWERED: &[Beat] = &[
    Beat::new(0.0),
    Beat::new(0.05).scale(0.8).easing(Easing::EASE_OUT),
    Beat::new(HIT).scale(1.2).easing(Easing::EASE_OUT),
    Beat::new(0.3).easing(Easing::EASE_IN_OUT),
];
const RUN: &[Beat] = &[
    Beat::new(0.0),
    Beat::new(HIT).scale(0.78).easing(Easing::EASE_IN),
    Beat::new(0.18).scale(1.1).translate(2.0, 0.0).easing(Easing::EASE_OUT),
    Beat::new(0.34).easing(Easing::EASE_IN_OUT),
];
const REPLY: &[Beat] = &[
    Beat::new(0.0).scale(0.4).opacity(0.0),
    Beat::new(HIT).scale(1.18).easing(Easing::EASE_OUT),
    Beat::new(0.26).scale(0.95).easing(Easing::EASE_IN_OUT),
    Beat::new(0.36).easing(Easing::EASE_OUT),
];
const NEEDS_YOU: &[Beat] = &[
    Beat::new(0.0),
    Beat::new(HIT).rotate(0.38).scale(1.08).easing(Easing::EASE_OUT),
    Beat::new(0.2).rotate(-0.32).easing(Easing::EASE_IN_OUT),
    Beat::new(0.3).rotate(0.2).easing(Easing::EASE_IN_OUT),
    Beat::new(0.4).rotate(-0.1).easing(Easing::EASE_IN_OUT),
    Beat::new(0.5).easing(Easing::EASE_OUT),
];
const COMMAND_OK: &[Beat] = &[
    Beat::new(0.0).translate(0.0, 8.0).opacity(0.0).scale(0.8),
    Beat::new(HIT).translate(0.0, -3.0).scale(1.1).easing(Easing::EASE_OUT),
    Beat::new(0.32).easing(Easing::EASE_IN_OUT),
];
const COMMAND_FAILED: &[Beat] = &[
    Beat::new(0.0),
    Beat::new(0.05).translate(-5.0, 0.0),
    Beat::new(HIT).translate(5.0, 0.0),
    Beat::new(0.16).translate(-4.0, 0.0),
    Beat::new(0.22).translate(3.0, 0.0),
    Beat::new(0.3).easing(Easing::EASE_OUT),
];
const PANEL: &[Beat] = &[
    Beat::new(0.0).translate(20.0, 0.0).opacity(0.0),
    Beat::new(HIT + 0.04).translate(-2.0, 0.0).easing(Easing::EASE_OUT),
    Beat::new(0.3).easing(Easing::EASE_IN_OUT),
];

/// An event's animation and the glyph it moves.
pub fn motion(event: Event) -> (&'static [Beat], &'static Icon) {
    match event {
        Event::Sent => (SENT, &glyphs::ARROW_RIGHT),
        Event::Answered => (ANSWERED, &glyphs::CHECK),
        Event::Run => (RUN, &glyphs::TRIANGLE_RIGHT),
        Event::Reply => (REPLY, &glyphs::SPARKLE),
        Event::NeedArrived => (NEEDS_YOU, &glyphs::STAR_FILLED),
        Event::CommandOk => (COMMAND_OK, &glyphs::CIRCLE_CHECK),
        Event::CommandFailed => (COMMAND_FAILED, &glyphs::CIRCLE_X),
        Event::PanelOpened => (PANEL, &glyphs::CHEVRONS_LEFT),
    }
}

impl App {
    pub fn open_sounds_page(&mut self) {
        self.sounds.library.system();
        self.settings.sounds.open = true;
        self.settings.sounds.picker = None;
    }

    pub fn close_sounds_page(&mut self) {
        self.settings.sounds = Page::default();
    }

    /// Replay `event`'s animation; with `audible`, play its sound (the one picked, at its trim,
    /// even when the event is switched off or sound effects are).
    pub fn preview_sound(&mut self, event: Event, audible: bool) {
        *self.settings.sounds.replays.entry(event).or_default() += 1;
        if !audible || self.client.is_none() {
            return;
        }
        let (id, _, trim) = crate::sound::choice(event, &self.sounds.map, &self.sounds.library);
        if let Some(source) = self.sounds.library.source(&id) {
            crate::sound::play_source(source, self.sounds.volume.gain() * trim);
        }
    }

    /// Save `app.soundMap` with `event`'s entry changed.
    pub fn edit_sound(&mut self, event: Event, edit: impl FnOnce(&mut crate::protocol::SoundChoice)) {
        let map = self.sounds.edited(event, edit);
        self.save_sound_map(map);
    }

    pub fn save_sound_map(&mut self, map: std::collections::BTreeMap<String, crate::protocol::SoundChoice>) {
        self.sounds.map = map.clone();
        if let Some(r) = self.settings.result.as_mut() {
            r.sound_map = map.clone();
        }
        self.save_app_setting(json!({ "soundMap": map }));
    }

    pub fn pick_sound(&mut self, event: Event, id: &str) {
        self.settings.sounds.picker = None;
        let id = id.to_string();
        self.edit_sound(event, |c| {
            c.sound = Some(id);
            // Picking a sound means wanting to hear it.
            c.enabled = Some(true);
        });
        self.preview_sound(event, true);
    }

    /// Import audio files through helmd; the last one imported is previewed nowhere, only listed.
    pub fn import_sounds(&mut self, paths: &[PathBuf]) {
        let page = &mut self.settings.sounds;
        page.drop_over = false;
        let (ok, skipped): (Vec<&PathBuf>, Vec<&PathBuf>) = paths.iter().partition(|p| accepts(p));
        page.error = (!skipped.is_empty()).then(|| format!("Not a sound Helm can import (wav, aiff, caf, mp3, m4a): {}", names(&skipped)));
        if !self.connected() {
            return;
        }
        for path in ok {
            self.settings.sounds.importing += 1;
            let shown = path.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_string();
            self.settings_call("settings.importSound", json!({ "path": path }), move |s, _, reply| {
                s.settings.sounds.importing = s.settings.sounds.importing.saturating_sub(1);
                match reply {
                    Ok(v) => s.apply_settings(v),
                    Err(e) => s.settings.sounds.error = Some(format!("Could not import {shown}: {}", e.message)),
                }
            });
        }
    }

    pub fn delete_user_sound(&mut self, id: &str) {
        self.settings_call("settings.deleteSound", json!({ "id": id }), |s, _, reply| match reply {
            Ok(v) => s.apply_settings(v),
            Err(e) => s.settings.sounds.error = Some(e.message),
        });
    }

    pub fn reset_sounds(&mut self) {
        self.settings.sounds.picker = None;
        self.save_sound_map(Default::default());
    }
}

fn names(paths: &[&PathBuf]) -> String {
    paths.iter().filter_map(|p| p.file_name()?.to_str()).collect::<Vec<_>>().join(", ")
}

/// The picker's options: None, Helm's sounds, macOS's, the user's.
fn options(s: &App) -> Vec<SelectOption> {
    let lib = &s.sounds.library;
    let mut out = vec![SelectOption::new(NONE, "None")];
    out.extend(BUILTINS.iter().map(|b| SelectOption::new(b.id, b.label).group("Helm")));
    out.extend(lib.system_loaded().iter().map(|n| SelectOption::new(format!("system:{n}"), n.clone()).group("macOS")));
    out.extend(lib.user.iter().map(|u| SelectOption::new(u.id.clone(), u.name.clone()).group("Yours")));
    out
}

fn tile(s: &App, k: &Kit, event: Event, on: bool) -> El {
    let (beats, icon) = motion(event);
    let replay = s.settings.sounds.replays.get(&event).copied().unwrap_or(0);
    let mut glyph = rune::icon(icon, 18.0).color(if on { k.c.text_strong } else { k.c.text_faint });
    if replay > 0 {
        glyph = glyph.sequence(Sequence::new(beats).release());
    }
    el().key(format!("sound-tile-{}", event.key()))
        .w(44.0)
        .h(44.0)
        .radius(10.0)
        .fill(k.c.surface_weak)
        .border(1.0, k.c.border_weak)
        .center()
        .child(glyph.key(format!("sound-anim-{}-{replay}", event.key())))
}

fn event_row(s: &App, k: &Kit, layer: &mut Vec<El>, event: Event, options: &[SelectOption]) -> El {
    let (id, on, trim) = crate::sound::choice(event, &s.sounds.map, &s.sounds.library);
    let key = event.key();
    let picker = rune_kit::Select::options(format!("sound-pick-{key}"), options)
        .appearance(rune_kit::SelectAppearance::Field)
        .label(format!("Sound for {}", event.label()))
        .width(170.0)
        .current(Some(id.as_str()))
        .current_label(Some(s.sounds.library.label(&id)))
        .open(s.settings.sounds.picker == Some(event))
        .disabled(!s.connected())
        .on_toggle(move |s: &mut App| {
            let p = &mut s.settings.sounds.picker;
            *p = if *p == Some(event) { None } else { Some(event) };
        })
        .on_close(move |s: &mut App| {
            if s.settings.sounds.picker == Some(event) {
                s.settings.sounds.picker = None;
            }
        })
        .on_choose(move |s: &mut App, v: &str, _: &mut Tx| s.pick_sound(event, v))
        .build(k, layer);
    let play = IconButton::new(&glyphs::TRIANGLE_RIGHT)
        .variant(IconButtonVariant::Ghost)
        .label(format!("Play the sound for {}", event.label()))
        .disabled(id == NONE)
        .on_press(move |s: &mut App| s.preview_sound(event, true))
        .build(k)
        .key(format!("sound-play-{key}"));
    let volume = Slider::new(format!("sound-volume-{key}"), trim)
        .range(0.0..=2.0)
        .step(0.05)
        .label(format!("Volume for {}", event.label()))
        .hide_label()
        .value_text(format!("{:.0}%", trim * 100.0))
        .width(90.0)
        .on_change(move |s: &mut App, v, done| {
            if done {
                s.edit_sound(event, |c| c.volume = Some(f64::from(v)));
                s.preview_sound(event, true);
            } else if let Some(c) = s.sounds.map.get_mut(event.key()) {
                c.volume = Some(f64::from(v));
            } else {
                s.sounds.map.insert(event.key().into(), crate::protocol::SoundChoice { volume: Some(f64::from(v)), ..Default::default() });
            }
        })
        .build(k);
    let switch = rune_kit::Switch::new(on)
        .label(format!("Play a sound for {}", event.label()))
        .hide_label()
        .on_toggle(move |s: &mut App| s.edit_sound(event, |c| c.enabled = Some(!on)))
        .build(k)
        .key(format!("sound-on-{key}"));
    let words = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(text(event.label()).font(k.ty.ui_medium).color(if on { k.c.text_strong } else { k.c.text_muted }))
        .child(text(event.detail()).font(k.ty.small).color(k.c.text_muted).wrap());
    let hover = move |s: &mut App, over: bool, _: &mut Tx| {
        if over {
            s.preview_sound(event, false);
        }
    };
    let head = row().w_full().gap(12.0).center_y().child(tile(s, k, event, on)).child(words);
    if s.win_w >= WIDE {
        let controls = row().gap(12.0).center_y().child(picker).child(play).child(volume).child(switch);
        return head.key(format!("sound-row-{key}")).px(12.0).py(10.0).on_hover_change(hover).child(controls);
    }
    // Narrow: the switch beside the words, the rest on a line (or two) below.
    col()
        .key(format!("sound-row-{key}"))
        .w_full()
        .gap(8.0)
        .px(12.0)
        .py(10.0)
        .on_hover_change(hover)
        .child(head.child(switch))
        .child(row().w_full().flex_wrap().gap(12.0).center_y().child(picker).child(play).child(volume))
}

fn yours(s: &App, k: &Kit) -> El {
    let page = &s.settings.sounds;
    let mut c = col().key("sounds-yours").w_full().gap(8.0);
    let import = Button::new(if page.importing > 0 { "Importing…" } else { "Import…" })
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .disabled(!s.connected() || page.importing > 0)
        .on_press(|_: &mut App, tx: &mut Tx| {
            let options = rune::FileDialogOptions { title: "Import sounds".into(), ..Default::default() }.filter("Audio", &EXTENSIONS);
            tx.open_files(options, |s: &mut App, result, _| match result {
                Ok(Some(paths)) => s.import_sounds(&paths),
                Ok(None) => {}
                Err(e) => s.settings.sounds.error = Some(e.to_string()),
            });
        })
        .build(k)
        .key("sounds-import");
    c = c.child(
        row()
            .w_full()
            .gap(12.0)
            .center_y()
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(2.0)
                    .child(text("Your sounds").font(k.ty.body_medium).color(k.c.text_strong))
                    .child(
                        text("Import a wav, aiff, caf, mp3 or m4a, or drop files on this page. Helm trims the silence, keeps the first 6 seconds and evens out the level.")
                            .font(k.ty.small)
                            .color(k.c.text_muted)
                            .wrap(),
                    ),
            )
            .child(import),
    );
    for u in &s.sounds.library.user {
        let (id, play_id) = (u.id.clone(), u.id.clone());
        let path = PathBuf::from(&u.path);
        c = c.child(
            row()
                .key(format!("sounds-user-{}", u.id))
                .w_full()
                .gap(8.0)
                .center_y()
                .px(12.0)
                .child(text(u.name.clone()).font(k.ty.ui).color(k.c.text_base).grow(1.0).shrink().min_w(0.0).truncate())
                .child(
                    IconButton::new(&glyphs::TRIANGLE_RIGHT)
                        .variant(IconButtonVariant::Ghost)
                        .label(format!("Play {}", u.name))
                        .on_press(move |s: &mut App| {
                            if s.client.is_some() && s.sounds.library.source(&play_id).is_some() {
                                crate::sound::play_source(Source::File(path.clone()), s.sounds.volume.gain());
                            }
                        })
                        .build(k)
                        .key(format!("sounds-user-play-{}", u.id)),
                )
                .child(
                    IconButton::new(&glyphs::CLOSE)
                        .variant(IconButtonVariant::Ghost)
                        .label(format!("Delete {}", u.name))
                        .disabled(!s.connected())
                        .on_press(move |s: &mut App| s.delete_user_sound(&id))
                        .build(k)
                        .key(format!("sounds-user-delete-{}", u.id)),
                ),
        );
    }
    c
}

pub fn sounds_page(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let page = &s.settings.sounds;
    let options = options(s);
    let back = Button::new("‹ Settings")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .on_press(|s: &mut App| s.close_sounds_page())
        .build(k)
        .key("sounds-back");
    let reset = Button::new("Reset to defaults")
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .disabled(!s.connected() || s.sounds.map.is_empty())
        .on_press(|s: &mut App| s.reset_sounds())
        .build(k)
        .key("sounds-reset");
    let mut body = col()
        .key("sounds-body")
        .w_full()
        .max_w(860.0)
        .gap(14.0)
        .px(28.0)
        .py(20.0)
        .child(row().w_full().center_y().child(back).child(el().grow(1.0)).child(reset))
        .child(
            col().gap(4.0).child(text("Sounds").font(k.ty.body_medium).color(k.c.text_strong)).child(
                text(
                    "Pick what each moment sounds like. Hover a row to see its moment, ▶ to hear it. Without focus, only a new needs-you item plays.",
                )
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .wrap(),
            ),
        );
    if !s.sounds.enabled {
        body = body.child(
            text("Sound effects are off in Settings: nothing plays until they are on again. ▶ still plays here.")
                .font(k.ty.small)
                .color(k.c.warning.icon)
                .wrap(),
        );
    }
    if let Some(err) = &page.error {
        body = body.child(text(err.clone()).key("sounds-error").font(k.ty.small).color(k.c.danger.icon).wrap_anywhere());
    }
    let mut rows = col().key("sounds-events").w_full().gap(2.0).py(4.0).radius(10.0).fill(k.c.surface_raised_base).border(1.0, k.c.border_weak);
    for event in Event::ALL {
        rows = rows.child(event_row(s, k, layer, event, &options));
    }
    body = body.child(rows).child(yours(s, k));
    let scroll = col()
        .key("sounds-scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(body));
    let mut pane = col()
        .key("sounds-pane")
        .w_full()
        .h_full()
        .min_h(0.0)
        .on_drop_files(|s: &mut App, files, _| s.import_sounds(files))
        .accepts_files(accepts)
        .on_drop_hover(|s: &mut App, over, _| s.settings.sounds.drop_over = over)
        .child(scroll);
    if page.drop_over {
        pane = pane.border(2.0, k.c.border_focus);
    }
    pane
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_audio_only() {
        assert!(accepts(Path::new("/a/Bell.WAV")));
        assert!(accepts(Path::new("/a/b.m4a")));
        assert!(!accepts(Path::new("/a/b.txt")));
        assert!(!accepts(Path::new("/a/noext")));
    }

    #[test]
    fn every_animation_peaks_at_its_hit() {
        for event in Event::ALL {
            let (beats, _) = motion(event);
            assert!(beats.windows(2).all(|w| w[0].at < w[1].at), "{event:?}: beats in order");
            assert!(beats.iter().any(|b| (b.at - HIT).abs() < 0.05), "{event:?}: a beat at the hit");
            assert!(beats.last().unwrap().at <= 0.6, "{event:?}: short");
        }
    }

    #[test]
    fn picking_saves_and_enables() {
        let mut s = App::default();
        s.pick_sound(Event::PanelOpened, "system:Glass");
        let c = s.sounds.map.get("panel").unwrap();
        assert_eq!((c.sound.as_deref(), c.enabled), (Some("system:Glass"), Some(true)));
        assert_eq!(s.settings.sounds.replays.get(&Event::PanelOpened), Some(&1));
        s.pick_sound(Event::Sent, "click");
        assert!(!s.sounds.map.contains_key("sent"), "the default is not stored");
        s.reset_sounds();
        assert!(s.sounds.map.is_empty());
    }

    #[test]
    fn options_list_every_source() {
        let mut s = App::default();
        s.sounds.library = crate::sound::Library::default().with_system(vec!["Glass".into()]);
        s.sounds.library.user = vec![crate::protocol::UserSound { id: "user:a.wav".into(), name: "A".into(), path: "/a.wav".into() }];
        let ids: Vec<String> = options(&s).iter().map(|o| o.id().to_string()).collect();
        assert_eq!(ids.first().map(String::as_str), Some("none"));
        assert!(ids.contains(&"chime-two".to_string()));
        assert!(ids.contains(&"system:Glass".to_string()));
        assert!(ids.contains(&"user:a.wav".to_string()));
        assert_eq!(ids.len(), 1 + BUILTINS.len() + 2);
    }
}
