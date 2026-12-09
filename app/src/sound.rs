//! Sound effects: the Helm demo video's Foley (corte's `click`, `pop`, `chime`, rendered at the
//! film's gains by `scripts/render-sounds.ts` into `app/assets/sounds/`).
//!
//! What plays when is one pure function, [`sound_for`]; [`Limiter`] keeps a burst to one sound;
//! [`Sounds`] adds the settings (Settings › Sound), the quiet start (nothing for the first seconds
//! after launch, while the app reads its state back) and macOS's "Play user interface sound
//! effects". The film's whoosh (`whoosh.wav`) is rendered but not played: a panel opening
//! often is too much. Playback is `afplay` on a background thread, so the UI thread never waits on audio.

use std::collections::HashMap;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Sound {
    Click,
    Pop,
    Chime,
    ChimeLow,
}

impl Sound {
    fn bytes(self) -> &'static [u8] {
        match self {
            Sound::Click => include_bytes!("../assets/sounds/click.wav"),
            Sound::Pop => include_bytes!("../assets/sounds/pop.wav"),
            Sound::Chime => include_bytes!("../assets/sounds/chime.wav"),
            Sound::ChimeLow => include_bytes!("../assets/sounds/chime-low.wav"),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Sound::Click => "click",
            Sound::Pop => "pop",
            Sound::Chime => "chime",
            Sound::ChimeLow => "chime-low",
        }
    }

    /// The least time between two of this sound.
    fn spacing(self) -> Duration {
        match self {
            Sound::Click => Duration::from_millis(80),
            Sound::Pop => Duration::from_millis(600),
            Sound::Chime | Sound::ChimeLow => Duration::from_millis(2000),
        }
    }
}

/// Something that happened that may make a sound.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cue {
    /// The user sent a message.
    Sent,
    /// The user answered a needs-you item, picked an option, or pressed Run.
    Answered,
    /// An agent's reply landed in the Admiral feed.
    Reply,
    /// A new needs-you item arrived.
    NeedArrived,
    /// A command run the user started here exited with this code.
    RunExited(i32),
}

/// What a cue plays. While the app is not the active one, only a new needs-you item makes a sound.
pub fn sound_for(cue: Cue, focused: bool) -> Option<Sound> {
    let sound = match cue {
        Cue::Sent | Cue::Answered => Sound::Click,
        Cue::Reply => Sound::Pop,
        Cue::NeedArrived => Sound::Chime,
        Cue::RunExited(0) => Sound::Chime,
        Cue::RunExited(_) => Sound::ChimeLow,
    };
    (focused || cue == Cue::NeedArrived).then_some(sound)
}

/// One sound per burst: the same sound waits its [`Sound::spacing`], any two at least 60 ms.
#[derive(Debug, Default)]
pub struct Limiter {
    last: HashMap<Sound, Instant>,
    any: Option<Instant>,
}

impl Limiter {
    pub fn allow(&mut self, sound: Sound, now: Instant) -> bool {
        let since = |t: Option<&Instant>, d: Duration| t.is_none_or(|t| now.saturating_duration_since(*t) >= d);
        if !since(self.any.as_ref(), Duration::from_millis(60)) || !since(self.last.get(&sound), sound.spacing()) {
            return false;
        }
        self.last.insert(sound, now);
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
    fn gain(self) -> f32 {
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
    started: Instant,
    limiter: Limiter,
    /// What played, newest last (tests read it; capped).
    pub played: Vec<Sound>,
    /// Open needs-you ids seen in the last `status` (None before the first: that one is a baseline).
    pub needs_seen: Option<std::collections::HashSet<String>>,
}

impl Default for Sounds {
    fn default() -> Self {
        Sounds {
            enabled: true,
            volume: Volume::Medium,
            dropdown_open: false,
            started: Instant::now(),
            limiter: Limiter::default(),
            played: Vec::new(),
            needs_seen: None,
        }
    }
}

impl Sounds {
    /// Decide whether `cue` plays now; the sound to play, if any.
    pub fn decide(&mut self, cue: Cue, focused: bool, now: Instant) -> Option<Sound> {
        if !self.enabled || now.saturating_duration_since(self.started) < QUIET_START {
            return None;
        }
        let sound = sound_for(cue, focused)?;
        if !self.limiter.allow(sound, now) {
            return None;
        }
        if self.played.len() >= 32 {
            self.played.remove(0);
        }
        self.played.push(sound);
        Some(sound)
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
}

/// Play `sound` at `volume` without blocking: `afplay` on its own thread. The WAVs are written
/// once to the temp dir (they are compiled in).
pub fn play(sound: Sound, volume: Volume) {
    if !system_allows() {
        return;
    }
    std::thread::spawn(move || {
        let path = std::env::temp_dir().join(format!("helm-sound-{}-{}.wav", sound.name(), env!("CARGO_PKG_VERSION")));
        if std::fs::metadata(&path).map(|m| m.len()).ok() != Some(sound.bytes().len() as u64) && std::fs::write(&path, sound.bytes()).is_err() {
            return;
        }
        let _ = std::process::Command::new("/usr/bin/afplay")
            .arg("-v")
            .arg(format!("{:.2}", volume.gain()))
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
    /// Play what `cue` calls for, if anything (settings, quiet start, rate limit). Without a helmd
    /// connection (tests, headless scenes) it is only recorded.
    pub fn cue(&mut self, cue: Cue) {
        let live = self.client.is_some();
        let focused = !live || app_active();
        if let Some(sound) = self.sounds.decide(cue, focused, Instant::now())
            && live
        {
            play(sound, self.sounds.volume);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cues_map_to_sounds() {
        assert_eq!(sound_for(Cue::Sent, true), Some(Sound::Click));
        assert_eq!(sound_for(Cue::Answered, true), Some(Sound::Click));
        assert_eq!(sound_for(Cue::Reply, true), Some(Sound::Pop));
        assert_eq!(sound_for(Cue::NeedArrived, true), Some(Sound::Chime));
        assert_eq!(sound_for(Cue::RunExited(0), true), Some(Sound::Chime));
        assert_eq!(sound_for(Cue::RunExited(2), true), Some(Sound::ChimeLow));
    }

    #[test]
    fn unfocused_only_needs_you_plays() {
        assert_eq!(sound_for(Cue::NeedArrived, false), Some(Sound::Chime));
        for cue in [Cue::Sent, Cue::Answered, Cue::Reply, Cue::RunExited(0), Cue::RunExited(1)] {
            assert_eq!(sound_for(cue, false), None, "{cue:?}");
        }
    }

    #[test]
    fn limiter_keeps_a_burst_to_one() {
        let mut l = Limiter::default();
        let t = Instant::now();
        assert!(l.allow(Sound::Pop, t));
        for ms in [1, 10, 100, 500] {
            assert!(!l.allow(Sound::Pop, t + Duration::from_millis(ms)));
        }
        assert!(l.allow(Sound::Pop, t + Duration::from_millis(700)));
        // Different sounds also keep a gap.
        assert!(!l.allow(Sound::Click, t + Duration::from_millis(720)));
        assert!(l.allow(Sound::Click, t + Duration::from_millis(800)));
    }

    #[test]
    fn nothing_plays_during_the_quiet_start() {
        let mut s = Sounds::default();
        let now = Instant::now();
        assert_eq!(s.decide(Cue::NeedArrived, true, now), None);
        assert_eq!(s.decide(Cue::Reply, true, now + Duration::from_secs(1)), None);
        assert_eq!(s.decide(Cue::Reply, true, now + QUIET_START + Duration::from_secs(1)), Some(Sound::Pop));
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
            assert_eq!(s.decide(cue, true, Instant::now()), None);
        }
        assert!(s.played.is_empty());
    }

    #[test]
    fn app_cues_record_without_a_client() {
        let mut app = crate::state::App::default();
        app.sounds.awake();
        app.cue(Cue::Sent);
        assert_eq!(app.sounds.played, vec![Sound::Click]);
    }
}
