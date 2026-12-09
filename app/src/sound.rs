//! Sound effects: the Helm demo video's Foley (corte's `click`, `pop`, `chime`, rendered at the
//! film's gains by `scripts/render-sounds.ts` into `app/assets/sounds/`), a few more Foley
//! variants, macOS's system sounds and the user's own (imported through helmd into `~/.helm/sounds/`).
//!
//! What plays when: a [`Cue`] is one of eight [`Event`]s; [`resolve`] looks the event up in the
//! user's map (`app.soundMap`, Settings › Sound › Customize) and falls back to the event's default.
//! [`Limiter`] keeps a burst to one sound; [`Sounds`] adds the settings, the quiet start (nothing
//! for the first seconds after launch, while the app reads its state back), the focus rule (only a
//! new needs-you item while the app is inactive) and macOS's "Play user interface sound effects".
//! Playback is `afplay` on a background thread, so the UI thread never waits on audio.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use crate::protocol::{SoundChoice, UserSound};

/// A sound compiled into the app.
#[derive(Debug, PartialEq, Eq)]
pub struct Builtin {
    pub id: &'static str,
    pub label: &'static str,
    bytes: &'static [u8],
}

macro_rules! builtin {
    ($id:literal, $label:literal) => {
        Builtin { id: $id, label: $label, bytes: include_bytes!(concat!("../assets/sounds/", $id, ".wav")) }
    };
}

/// The film's sounds first, then the variants `render-sounds.ts` adds.
pub const BUILTINS: &[Builtin] = &[
    builtin!("click", "Click"),
    builtin!("click-soft", "Soft click"),
    builtin!("click-high", "High click"),
    builtin!("snip", "Snip"),
    builtin!("tap", "Tap"),
    builtin!("pop", "Pop"),
    builtin!("pop-high", "High pop"),
    builtin!("pop-low", "Low pop"),
    builtin!("chime", "Chime"),
    builtin!("chime-low", "Low chime"),
    builtin!("chime-two", "Two-note chime"),
    builtin!("bell", "Bell"),
    builtin!("whoosh", "Whoosh"),
];

/// The id that means "no sound".
pub const NONE: &str = "none";

pub fn builtin(id: &str) -> Option<&'static Builtin> {
    BUILTINS.iter().find(|b| b.id == id)
}

/// A moment in the app that may make a sound: one row of the Sounds view.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Event {
    Sent,
    Answered,
    Run,
    Reply,
    NeedArrived,
    CommandOk,
    CommandFailed,
    PanelOpened,
}

impl Event {
    pub const ALL: [Event; 8] =
        [Event::Sent, Event::Answered, Event::Run, Event::Reply, Event::NeedArrived, Event::CommandOk, Event::CommandFailed, Event::PanelOpened];

    /// Its key in `app.soundMap`.
    pub fn key(self) -> &'static str {
        match self {
            Event::Sent => "sent",
            Event::Answered => "answered",
            Event::Run => "run",
            Event::Reply => "reply",
            Event::NeedArrived => "needsYou",
            Event::CommandOk => "commandOk",
            Event::CommandFailed => "commandFailed",
            Event::PanelOpened => "panel",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Event::Sent => "Message sent",
            Event::Answered => "Answered a needs-you item",
            Event::Run => "Pressed Run",
            Event::Reply => "Admiral replied",
            Event::NeedArrived => "New needs-you item",
            Event::CommandOk => "Command succeeded",
            Event::CommandFailed => "Command failed",
            Event::PanelOpened => "Side panel opened",
        }
    }

    pub fn detail(self) -> &'static str {
        match self {
            Event::Sent => "You send a message from a composer.",
            Event::Answered => "You answer a needs-you item or pick an option.",
            Event::Run => "You run a proposed command.",
            Event::Reply => "Admiral's reply finishes in the feed.",
            Event::NeedArrived => "A captain needs you. Plays while Helm is in the background too.",
            Event::CommandOk => "A command you ran here exits 0.",
            Event::CommandFailed => "A command you ran here fails.",
            Event::PanelOpened => "An artifact, review or thread opens beside the feed.",
        }
    }

    /// What it plays when the user has not picked anything.
    pub fn default_sound(self) -> &'static str {
        match self {
            Event::Sent | Event::Answered | Event::Run => "click",
            Event::Reply => "pop",
            Event::NeedArrived | Event::CommandOk => "chime",
            Event::CommandFailed => "chime-low",
            Event::PanelOpened => "whoosh",
        }
    }

    /// Whether it plays when the user has not switched it: all but the panel (often is too much).
    pub fn default_enabled(self) -> bool {
        self != Event::PanelOpened
    }

    /// The least time between two sounds of this event.
    fn spacing(self) -> Duration {
        match self {
            Event::Sent | Event::Answered | Event::Run => Duration::from_millis(80),
            Event::Reply | Event::PanelOpened => Duration::from_millis(600),
            Event::NeedArrived | Event::CommandOk | Event::CommandFailed => Duration::from_millis(2000),
        }
    }
}

/// Something that happened that may make a sound.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cue {
    /// The user sent a message.
    Sent,
    /// The user answered a needs-you item or picked an option.
    Answered,
    /// The user pressed Run on a proposed command.
    Run,
    /// An agent's reply landed in the Admiral feed.
    Reply,
    /// A new needs-you item arrived.
    NeedArrived,
    /// A command run the user started here exited with this code.
    RunExited(i32),
    /// The side panel (artifact, review, thread) opened.
    PanelOpened,
}

impl Cue {
    pub fn event(self) -> Event {
        match self {
            Cue::Sent => Event::Sent,
            Cue::Answered => Event::Answered,
            Cue::Run => Event::Run,
            Cue::Reply => Event::Reply,
            Cue::NeedArrived => Event::NeedArrived,
            Cue::RunExited(0) => Event::CommandOk,
            Cue::RunExited(_) => Event::CommandFailed,
            Cue::PanelOpened => Event::PanelOpened,
        }
    }
}

/// While the app is not the active one, only a new needs-you item makes a sound.
pub fn audible(event: Event, focused: bool) -> bool {
    focused || event == Event::NeedArrived
}

/// Where a sound's audio is.
#[derive(Clone, Debug, PartialEq)]
pub enum Source {
    Builtin(&'static Builtin),
    File(PathBuf),
}

/// What an event plays: the sound's id, its audio, and the per-event volume trim.
#[derive(Clone, Debug, PartialEq)]
pub struct Resolved {
    pub id: String,
    pub source: Source,
    pub trim: f32,
}

/// The sounds there are to pick: the built-ins, macOS's and the user's.
#[derive(Clone, Debug, Default)]
pub struct Library {
    /// Imported sounds, from `settings.get`'s `userSounds`.
    pub user: Vec<UserSound>,
    /// `/System/Library/Sounds/*.aiff` names, read on first use.
    system: Option<Vec<String>>,
}

pub const SYSTEM_SOUNDS: &str = "/System/Library/Sounds";

impl Library {
    pub fn with_system(mut self, names: Vec<String>) -> Self {
        self.system = Some(names);
        self
    }

    /// macOS's sound names (Basso, Glass, Tink, …); empty where there are none.
    pub fn system(&mut self) -> &[String] {
        self.system.get_or_insert_with(|| {
            let mut names: Vec<String> = std::fs::read_dir(SYSTEM_SOUNDS)
                .map(|d| d.flatten().filter_map(|e| e.file_name().to_str()?.strip_suffix(".aiff").map(str::to_string)).collect())
                .unwrap_or_default();
            names.sort();
            names
        })
    }

    /// The system names when already read (views must not touch the disk).
    pub fn system_loaded(&self) -> &[String] {
        self.system.as_deref().unwrap_or(&[])
    }

    /// Where `id` is, if it names a sound there is. `none` is not one.
    pub fn source(&self, id: &str) -> Option<Source> {
        if let Some(name) = id.strip_prefix("system:") {
            return self.system_loaded().iter().any(|n| n == name).then(|| Source::File(PathBuf::from(format!("{SYSTEM_SOUNDS}/{name}.aiff"))));
        }
        if id.starts_with("user:") {
            return self.user.iter().find(|u| u.id == id).map(|u| Source::File(PathBuf::from(&u.path)));
        }
        builtin(id).map(Source::Builtin)
    }

    /// A sound's name in the pickers.
    pub fn label(&self, id: &str) -> String {
        if id == NONE {
            return "None".into();
        }
        if let Some(name) = id.strip_prefix("system:") {
            return name.to_string();
        }
        if let Some(u) = self.user.iter().find(|u| u.id == id) {
            return u.name.clone();
        }
        builtin(id).map_or_else(|| id.to_string(), |b| b.label.to_string())
    }
}

/// The user's choice for `event`, with the defaults filled in: (sound id, enabled, trim). A sound
/// that is gone (a deleted import, an unknown name) is the default again.
pub fn choice(event: Event, map: &BTreeMap<String, SoundChoice>, library: &Library) -> (String, bool, f32) {
    let c = map.get(event.key());
    let sound = c.and_then(|c| c.sound.as_deref()).filter(|id| *id == NONE || library.source(id).is_some()).unwrap_or(event.default_sound());
    let enabled = c.and_then(|c| c.enabled).unwrap_or(event.default_enabled());
    let trim = c.and_then(|c| c.volume).map_or(1.0, |v| v.clamp(0.0, 2.0) as f32);
    (sound.to_string(), enabled, trim)
}

/// What `event` plays, or None (switched off, or "None").
pub fn resolve(event: Event, map: &BTreeMap<String, SoundChoice>, library: &Library) -> Option<Resolved> {
    let (id, enabled, trim) = choice(event, map, library);
    if !enabled || id == NONE {
        return None;
    }
    let source = library.source(&id)?;
    Some(Resolved { id, source, trim })
}

/// One sound per burst: the same sound waits its event's spacing, any two at least 60 ms.
#[derive(Debug, Default)]
pub struct Limiter {
    last: HashMap<String, Instant>,
    any: Option<Instant>,
}

impl Limiter {
    pub fn allow(&mut self, sound: &str, spacing: Duration, now: Instant) -> bool {
        let since = |t: Option<&Instant>, d: Duration| t.is_none_or(|t| now.saturating_duration_since(*t) >= d);
        if !since(self.any.as_ref(), Duration::from_millis(60)) || !since(self.last.get(sound), spacing) {
            return false;
        }
        self.last.insert(sound.to_string(), now);
        self.any = Some(now);
        true
    }
}

/// How loud: Settings › Sound's dropdown (`app.soundVolume`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Volume {
    Low,
    Medium,
    High,
}

impl Volume {
    pub const ALL: [(Volume, &'static str, &'static str); 3] =
        [(Volume::Low, "Low", "low"), (Volume::Medium, "Medium", "medium"), (Volume::High, "High", "high")];

    pub fn from_setting(v: &str) -> Volume {
        Volume::ALL.iter().find(|o| o.2 == v).map_or(Volume::Medium, |o| o.0)
    }

    pub fn label(self) -> &'static str {
        Volume::ALL.iter().find(|o| o.0 == self).map_or("Medium", |o| o.1)
    }

    /// `afplay -v`: the files are at the film's gains, so High plays them as the film did.
    pub fn gain(self) -> f32 {
        match self {
            Volume::Low => 0.35,
            Volume::Medium => 0.65,
            Volume::High => 1.0,
        }
    }
}

/// Seconds after launch in which nothing plays: the app reads back its feed, needs-you items and runs.
pub const QUIET_START: Duration = Duration::from_secs(4);

#[derive(Debug)]
pub struct Sounds {
    pub enabled: bool,
    pub volume: Volume,
    pub dropdown_open: bool,
    /// `app.soundMap`: the user's per-event choices.
    pub map: BTreeMap<String, SoundChoice>,
    pub library: Library,
    started: Instant,
    limiter: Limiter,
    /// What played (sound ids), newest last (tests read it; capped).
    pub played: Vec<String>,
    /// Open needs-you ids seen in the last `status` (None before the first: that one is a baseline).
    pub needs_seen: Option<std::collections::HashSet<String>>,
}

impl Default for Sounds {
    fn default() -> Self {
        Sounds {
            enabled: true,
            volume: Volume::Medium,
            dropdown_open: false,
            map: BTreeMap::new(),
            library: Library::default(),
            started: Instant::now(),
            limiter: Limiter::default(),
            played: Vec::new(),
            needs_seen: None,
        }
    }
}

impl Sounds {
    /// Decide whether `cue` plays now; the sound to play, if any.
    pub fn decide(&mut self, cue: Cue, focused: bool, now: Instant) -> Option<Resolved> {
        let event = cue.event();
        if !self.enabled || now.saturating_duration_since(self.started) < QUIET_START || !audible(event, focused) {
            return None;
        }
        if self.library.system.is_none() && self.map.values().any(|c| c.sound.as_deref().is_some_and(|s| s.starts_with("system:"))) {
            self.library.system();
        }
        let sound = resolve(event, &self.map, &self.library)?;
        if !self.limiter.allow(&sound.id, event.spacing(), now) {
            return None;
        }
        self.record(&sound.id);
        Some(sound)
    }

    fn record(&mut self, id: &str) {
        if self.played.len() >= 32 {
            self.played.remove(0);
        }
        self.played.push(id.to_string());
    }

    /// Tests: as if the app had started long ago.
    #[cfg(test)]
    pub fn awake(&mut self) {
        self.started = Instant::now() - QUIET_START * 2;
    }

    /// New open needs-you ids since the last `status` (none for the first one, the baseline).
    pub fn new_needs(&mut self, open: std::collections::HashSet<String>) -> bool {
        let fresh = self.needs_seen.as_ref().is_some_and(|seen| open.iter().any(|id| !seen.contains(id)));
        self.needs_seen = Some(open);
        fresh
    }

    /// The map with `event`'s entry changed by `edit`; an entry left at the defaults is dropped.
    pub fn edited(&self, event: Event, edit: impl FnOnce(&mut SoundChoice)) -> BTreeMap<String, SoundChoice> {
        let mut map = self.map.clone();
        let entry = map.entry(event.key().to_string()).or_default();
        edit(entry);
        if entry.sound.as_deref() == Some(event.default_sound()) {
            entry.sound = None;
        }
        if entry.enabled == Some(event.default_enabled()) {
            entry.enabled = None;
        }
        if entry.volume.is_some_and(|v| (v - 1.0).abs() < 0.005) {
            entry.volume = None;
        }
        if entry.sound.is_none() && entry.enabled.is_none() && entry.volume.is_none() {
            map.remove(event.key());
        }
        map
    }
}

/// Play `sound` at `volume` times its trim without blocking: `afplay` on its own thread. Built-in
/// WAVs are written once to the temp dir (they are compiled in).
pub fn play(sound: &Resolved, volume: Volume) {
    if !system_allows() {
        return;
    }
    play_source(sound.source.clone(), volume.gain() * sound.trim);
}

pub fn play_source(source: Source, gain: f32) {
    std::thread::spawn(move || {
        let path = match source {
            Source::Builtin(b) => {
                let path = std::env::temp_dir().join(format!("helm-sound-{}-{}.wav", b.id, env!("CARGO_PKG_VERSION")));
                if std::fs::metadata(&path).map(|m| m.len()).ok() != Some(b.bytes.len() as u64) && std::fs::write(&path, b.bytes).is_err() {
                    return;
                }
                path
            }
            Source::File(path) => path,
        };
        let _ = std::process::Command::new("/usr/bin/afplay")
            .arg("-v")
            .arg(format!("{gain:.2}"))
            .arg(&path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    });
}

/// Whether this app is the active one (other apps' windows in front: false).
#[cfg(target_os = "macos")]
pub fn app_active() -> bool {
    match objc2_foundation::MainThreadMarker::new() {
        Some(mtm) => objc2_app_kit::NSApplication::sharedApplication(mtm).isActive(),
        None => true,
    }
}

#[cfg(not(target_os = "macos"))]
pub fn app_active() -> bool {
    true
}

/// macOS's "Play user interface sound effects" (Sound settings), on when unset.
#[cfg(target_os = "macos")]
fn system_allows() -> bool {
    use objc2_foundation::{NSString, NSUserDefaults};
    let defaults = NSUserDefaults::standardUserDefaults();
    let key = NSString::from_str("com.apple.sound.uiaudio.enabled");
    defaults.objectForKey(&key).is_none() || defaults.boolForKey(&key)
}

#[cfg(not(target_os = "macos"))]
fn system_allows() -> bool {
    true
}

impl crate::state::App {
    /// Open the side panel (artifact, review, thread); the panel sound when it was closed.
    pub fn open_inspector(&mut self) {
        if !self.inspector.is_open() {
            self.cue(Cue::PanelOpened);
        }
        self.inspector.set_open(true);
    }

    /// Play what `cue` calls for, if anything (settings, quiet start, rate limit). Without a helmd
    /// connection (tests, headless scenes) it is only recorded.
    pub fn cue(&mut self, cue: Cue) {
        let live = self.client.is_some();
        let focused = !live || app_active();
        if let Some(sound) = self.sounds.decide(cue, focused, Instant::now())
            && live
        {
            play(&sound, self.sounds.volume);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(r: Option<Resolved>) -> Option<String> {
        r.map(|r| r.id)
    }

    fn lib() -> Library {
        let user = vec![UserSound { id: "user:Bell.wav".into(), name: "Bell".into(), path: "/tmp/Bell.wav".into() }];
        Library { user, ..Default::default() }.with_system(vec!["Glass".into(), "Tink".into()])
    }

    fn map(entries: &[(&str, SoundChoice)]) -> BTreeMap<String, SoundChoice> {
        entries.iter().map(|(k, c)| (k.to_string(), c.clone())).collect()
    }

    fn pick(sound: &str) -> SoundChoice {
        SoundChoice { sound: Some(sound.into()), ..Default::default() }
    }

    #[test]
    fn defaults_without_a_map() {
        let empty = BTreeMap::new();
        let l = Library::default();
        let got: Vec<_> = Event::ALL.iter().map(|e| id(resolve(*e, &empty, &l))).collect();
        let want = ["click", "click", "click", "pop", "chime", "chime", "chime-low"].map(|s| Some(s.to_string()));
        assert_eq!(&got[..7], &want);
        assert_eq!(got[7], None, "the panel's whoosh is off by default");
        assert_eq!(choice(Event::PanelOpened, &empty, &l), ("whoosh".into(), false, 1.0));
    }

    #[test]
    fn every_event_has_its_own_key_and_a_builtin_default() {
        let keys: std::collections::HashSet<_> = Event::ALL.iter().map(|e| e.key()).collect();
        assert_eq!(keys.len(), Event::ALL.len());
        for e in Event::ALL {
            assert!(builtin(e.default_sound()).is_some(), "{e:?}");
        }
    }

    #[test]
    fn cues_map_to_events() {
        assert_eq!(Cue::RunExited(0).event(), Event::CommandOk);
        assert_eq!(Cue::RunExited(2).event(), Event::CommandFailed);
        assert_eq!(Cue::Run.event(), Event::Run);
        assert_eq!(Cue::PanelOpened.event(), Event::PanelOpened);
    }

    #[test]
    fn the_map_overrides_and_falls_back() {
        let l = lib();
        let m = map(&[
            ("sent", pick("pop-high")),
            ("reply", pick("system:Glass")),
            ("needsYou", pick("user:Bell.wav")),
            ("commandOk", pick("user:Gone.wav")),
            ("commandFailed", pick("system:Nope")),
            ("run", SoundChoice { volume: Some(0.5), ..Default::default() }),
            ("panel", SoundChoice { enabled: Some(true), ..Default::default() }),
        ]);
        assert_eq!(id(resolve(Event::Sent, &m, &l)).as_deref(), Some("pop-high"));
        let glass = resolve(Event::Reply, &m, &l).unwrap();
        assert_eq!(glass.source, Source::File("/System/Library/Sounds/Glass.aiff".into()));
        assert_eq!(resolve(Event::NeedArrived, &m, &l).unwrap().source, Source::File("/tmp/Bell.wav".into()));
        // A deleted import or an unknown system sound: the default again.
        assert_eq!(id(resolve(Event::CommandOk, &m, &l)).as_deref(), Some("chime"));
        assert_eq!(id(resolve(Event::CommandFailed, &m, &l)).as_deref(), Some("chime-low"));
        let run = resolve(Event::Run, &m, &l).unwrap();
        assert_eq!((run.id.as_str(), run.trim), ("click", 0.5));
        assert_eq!(id(resolve(Event::PanelOpened, &m, &l)).as_deref(), Some("whoosh"));
        // Untouched events keep their defaults.
        assert_eq!(id(resolve(Event::Answered, &m, &l)).as_deref(), Some("click"));
    }

    #[test]
    fn none_and_switched_off_are_silent() {
        let l = lib();
        let m = map(&[("sent", pick(NONE)), ("reply", SoundChoice { sound: Some("pop-low".into()), enabled: Some(false), ..Default::default() })]);
        assert_eq!(resolve(Event::Sent, &m, &l), None);
        assert_eq!(resolve(Event::Reply, &m, &l), None);
        assert_eq!(choice(Event::Reply, &m, &l), ("pop-low".into(), false, 1.0), "off keeps the pick");
        let mut s = Sounds { map: m, ..Default::default() };
        s.awake();
        assert!(s.decide(Cue::Sent, true, Instant::now()).is_none());
        assert!(s.played.is_empty());
    }

    #[test]
    fn edits_drop_what_equals_the_default() {
        let s = Sounds::default();
        let m = s.edited(Event::Sent, |c| c.sound = Some("tap".into()));
        assert_eq!(m.get("sent"), Some(&pick("tap")));
        let s = Sounds { map: m, ..Default::default() };
        assert!(s.edited(Event::Sent, |c| c.sound = Some("click".into())).is_empty());
        let on = s.edited(Event::PanelOpened, |c| c.enabled = Some(true));
        assert_eq!(on.get("panel").and_then(|c| c.enabled), Some(true));
        assert!(!Sounds { map: on, ..Default::default() }.edited(Event::PanelOpened, |c| c.enabled = Some(false)).contains_key("panel"));
    }

    #[test]
    fn labels_name_every_kind() {
        let l = lib();
        assert_eq!(l.label("none"), "None");
        assert_eq!(l.label("chime-two"), "Two-note chime");
        assert_eq!(l.label("system:Tink"), "Tink");
        assert_eq!(l.label("user:Bell.wav"), "Bell");
    }

    #[test]
    fn unfocused_only_needs_you_plays() {
        assert!(audible(Event::NeedArrived, false));
        for e in [Event::Sent, Event::Answered, Event::Run, Event::Reply, Event::CommandOk, Event::CommandFailed, Event::PanelOpened] {
            assert!(!audible(e, false), "{e:?}");
            assert!(audible(e, true));
        }
    }

    #[test]
    fn limiter_keeps_a_burst_to_one() {
        let mut l = Limiter::default();
        let t = Instant::now();
        let pop = Event::Reply.spacing();
        assert!(l.allow("pop", pop, t));
        for ms in [1, 10, 100, 500] {
            assert!(!l.allow("pop", pop, t + Duration::from_millis(ms)));
        }
        assert!(l.allow("pop", pop, t + Duration::from_millis(700)));
        // Different sounds also keep a gap.
        assert!(!l.allow("click", Event::Sent.spacing(), t + Duration::from_millis(720)));
        assert!(l.allow("click", Event::Sent.spacing(), t + Duration::from_millis(800)));
    }

    #[test]
    fn nothing_plays_during_the_quiet_start() {
        let mut s = Sounds::default();
        let now = Instant::now();
        assert!(s.decide(Cue::NeedArrived, true, now).is_none());
        assert!(s.decide(Cue::Reply, true, now + Duration::from_secs(1)).is_none());
        assert_eq!(id(s.decide(Cue::Reply, true, now + QUIET_START + Duration::from_secs(1))).as_deref(), Some("pop"));
    }

    #[test]
    fn the_first_needs_list_is_a_baseline() {
        let mut s = Sounds::default();
        let ids = |v: &[&str]| v.iter().map(|x| x.to_string()).collect();
        assert!(!s.new_needs(ids(&["a", "b"])), "startup state is not new");
        assert!(!s.new_needs(ids(&["a"])), "an answered item is not new");
        assert!(s.new_needs(ids(&["a", "c"])));
    }

    #[test]
    fn off_is_silent() {
        let mut s = Sounds::default();
        s.awake();
        s.enabled = false;
        for cue in [Cue::Sent, Cue::Reply, Cue::NeedArrived, Cue::RunExited(0)] {
            assert!(s.decide(cue, true, Instant::now()).is_none());
        }
        assert!(s.played.is_empty());
    }

    #[test]
    fn app_cues_record_without_a_client() {
        let mut app = crate::state::App::default();
        app.sounds.awake();
        app.sounds.map = map(&[("sent", pick("snip"))]);
        app.cue(Cue::Sent);
        assert_eq!(app.sounds.played, vec!["snip".to_string()]);
    }
}
