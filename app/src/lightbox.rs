//! The large view of an image: a click on a transcript image, a composer thumbnail or the
//! artifact panel's picture opens it over the whole window.
//!
//! It is rune-kit's [`Preview`] (the `@opencode/ui` image preview) on a dark scrim: the image
//! fits the window between a top band (its name, "Open in Preview") and the zoom bar, a pixel a
//! point at most, so it is never blown up past its own size. A double-click shows it at 100%
//! (or back to fit), the bar's level button fits it, ⌘ + / ⌘ − step, a wheel or a drag pans a
//! zoomed image. Escape fits a zoomed image, then closes; so do a click on the backdrop and the
//! close button.

use rune::{Cx, El, Icon, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Preview, glyphs};

use crate::attach::Viewing;
use crate::state::App;

/// What the large view keeps besides the image: its zoom and the window it fills.
#[derive(Default)]
pub struct Lightbox {
    pub zoom: rune_kit::ImageZoom,
    /// The window's size in points, from the root's layout (0 until the first frame).
    pub window: [f32; 2],
    /// A composer image decoding at full size while it shows (the cache keeps it while held).
    pub decoding: Option<rune::image::Image>,
}

pub(crate) static PLUS: Icon = Icon {
    name: "helm-zoom-in",
    view: 16.0,
    body: r#"<path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>"#,
};

/// The tooltip of every image that opens here.
pub const ENLARGE: &str = "Click to enlarge";

impl App {
    /// Open an image in the large view, fitted.
    pub fn show_image(&mut self, v: Viewing) {
        self.lightbox.zoom.reset();
        self.lightbox.decoding = None;
        self.viewing = Some(v);
    }

    pub fn close_image(&mut self) {
        self.viewing = None;
        self.lightbox.decoding = None;
    }

    /// ⌘C while the large view is open copies its image (`image_actions.rs`).
    pub fn lightbox_key(&mut self, ev: &rune::KeyEvent, tx: &mut Tx) -> bool {
        let Some(v) = &self.viewing else { return false };
        if !ev.is_command('c') || ev.mods.shift || ev.mods.alt {
            return false;
        }
        let (pixels, path) = (v.pixels.clone(), v.path.clone());
        crate::image_actions::copy(self, tx, &pixels, path.as_deref());
        true
    }
}

/// The frame clock for a zoom glide: the app's `poll`.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    s.viewing.is_some() && s.lightbox.zoom.poll(now, tx)
}

/// The root's layout: the window the view fills.
pub fn measured(s: &mut App, r: [f32; 4]) {
    if (s.lightbox.window[0] - r[2]).abs() > 0.5 || (s.lightbox.window[1] - r[3]).abs() > 0.5 {
        s.lightbox.window = [r[2], r[3]];
    }
}

/// The size the view fits: the pixels drawn (a thumbnail stays a thumbnail rather than blur),
/// else the size the image says it has.
fn natural(v: &Viewing) -> [f32; 2] {
    let (w, h) = v.pixels.size();
    if w > 0 && h > 0 {
        return [w as f32, h as f32];
    }
    match v.size {
        Some((w, h)) if w > 0 && h > 0 => [w as f32, h as f32],
        _ => [960.0, 640.0],
    }
}

/// The large view's layers (a scrim and the preview), when an image is open.
pub fn layer(s: &App, k: &Kit, cx: &Cx<App>, layer: &mut Vec<El>) {
    let Some(v) = &s.viewing else { return };
    // The view cannot ask for the window's size: it fits the one the root measured, so it waits
    // a frame when it opens before any layout (a scene; a click always comes after one).
    let window = s.lightbox.window;
    if window[0] <= 0.0 || window[1] <= 0.0 {
        return;
    }
    let image = el().key("lightbox-image").role("image").label(v.title.clone()).pixels_fit(&v.pixels, rune::SurfaceFit::Fit);
    let image = crate::image_actions::with_menu(image, v.title.clone(), v.pixels.clone(), v.path.clone());
    let preview = Preview::new(|s: &mut App| &mut s.lightbox.zoom, natural(v), image)
        .icons(&glyphs::DASH, &PLUS)
        .labels("Zoom out", "Zoom to fit", "Zoom in", "Close")
        .on_close(|s: &mut App, _| s.close_image())
        .build(&s.lightbox.zoom, k, window, cx.is_reduced_motion());
    let ink = rune::oklch(0.96, 0.0, 0.0);
    // The scrim is dark in either appearance, so the band above it is drawn in the dark kit.
    let dark = rune_theme_opencode::kit(true);
    // Its leading edge clears the traffic lights, as the window's top bar and the full-window
    // panels' bars do (the scrim covers the whole window, title bar included).
    let lead = cx.titlebar_inset() + 16.0;
    let mut band = row().key("lightbox-band").pin(Some(lead), Some(0.0), Some(16.0), None).h(44.0).gap(12.0).center_y().child(
        col()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .child(text(v.title.clone()).font(dark.ty.ui_medium).color(ink).truncate())
            .child(text("Double-click for 100%, again to fit").font(dark.ty.small).color(rune::oklcha(0.96, 0.0, 0.0, 0.6)).truncate()),
    );
    band = band.children(crate::image_actions::buttons(dark, "lightbox", &v.title, &v.pixels, v.path.as_deref()));
    if let Some(path) = v.path.clone() {
        band = band.child(open_in_preview(dark, "lightbox-open", path));
    }
    layer.push(
        el().key("lightbox-scrim")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .fill(rune::oklcha(0.08, 0.0, 0.0, 0.92))
            .token_motion(k.motion.overlay)
            .a11y_hidden(),
    );
    layer.push(preview.child(band));
}

/// "Open in Preview": macOS Preview, for zooming further and pixel checks.
pub fn open_in_preview(k: &Kit, key: &str, path: String) -> El {
    Button::new("Open in Preview")
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(move |_: &mut App| crate::artifacts::spawn_open(&["-a", "Preview", &path]))
        .build(k)
        .key(key.to_string())
}

#[cfg(test)]
mod tests {
    use rune::{Env, Key, KeyEvent, Runtime};

    use crate::state::App;

    fn app(scene: fn(&mut App)) -> Runtime<App> {
        let mut s = App::default();
        scene(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
        rt.poll = Some(super::poll);
        settle(&mut rt);
        rt
    }

    fn settle(rt: &mut Runtime<App>) {
        for i in 0..30 {
            rt.frame(if i == 0 { 0.0 } else { 1.0 / 30.0 });
        }
    }

    fn click(rt: &mut Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    fn double_click(rt: &mut Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        for _ in 0..2 {
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            rt.frame(1.0 / 60.0);
        }
        settle(rt);
    }

    fn escape(rt: &mut Runtime<App>) {
        rt.key(KeyEvent { key: Key::Escape, mods: Default::default() });
        settle(rt);
    }

    #[test]
    fn the_panels_image_opens_larger_and_escape_closes_it() {
        let mut rt = app(crate::sample::artifact_image);
        let (x, y) = rt.find("artifact-picture").expect("the panel's picture");
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.cursor(), rune::Cursor::Pointer, "a hand over the picture");
        click(&mut rt, "artifact-picture");
        let v = rt.state.viewing.as_ref().expect("open");
        assert!(v.title == "Checkout after the retry · 1280×800", "{}", v.title);
        assert!(v.path.as_deref().is_some_and(|p| p.ends_with("checkout-retry.png")));
        assert!(rt.find("lightbox-image").is_some());
        escape(&mut rt);
        assert!(rt.state.viewing.is_none(), "Escape closes it");
    }

    #[test]
    fn the_close_button_and_the_backdrop_close_it() {
        let mut rt = app(crate::sample::artifact_zoom);
        click(&mut rt, rune_kit::image_zoom::CLOSE_KEY);
        assert!(rt.state.viewing.is_none(), "the close button");

        let mut rt = app(crate::sample::artifact_zoom);
        // The band's left edge, clear of the image and the title.
        let (_, y) = rt.find("lightbox-band").unwrap();
        rt.pointer_down(4.0, y);
        rt.pointer_up(4.0, y);
        settle(&mut rt);
        assert!(rt.state.viewing.is_none(), "a click on the backdrop");
    }

    #[test]
    fn fits_the_window_and_toggles_to_actual_size() {
        let mut rt = app(crate::sample::artifact_zoom);
        let fit = rt.state.lightbox.zoom.level();
        assert!(fit < 100, "a 1600×1000 image is shrunk to fit, at {fit}%");
        let [_, _, w, h] = rt.presented("lightbox-image").unwrap().0;
        assert!(w <= 1180.0 && h <= 760.0, "inside the window: {w}×{h}");
        double_click(&mut rt, "lightbox-image");
        assert_eq!(rt.state.lightbox.zoom.level(), 100, "a double-click shows it 1:1");
        escape(&mut rt);
        assert!(rt.state.viewing.is_some(), "the first Escape fits it");
        assert_eq!(rt.state.lightbox.zoom.level(), fit);
        double_click(&mut rt, "lightbox-image");
        double_click(&mut rt, "lightbox-image");
        assert_eq!(rt.state.lightbox.zoom.level(), fit, "a second double-click fits it again");
        escape(&mut rt);
        assert!(rt.state.viewing.is_none());
    }

    #[test]
    fn a_small_image_is_never_blown_up() {
        let mut s = App::default();
        crate::sample::artifact(&mut s);
        let pixels = crate::attach::sample_pixels(200, 100, [0, 0, 0], [255, 255, 255]);
        s.show_image(crate::attach::Viewing { title: "tiny".into(), pixels, size: Some((200, 100)), path: None });
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
        settle(&mut rt);
        assert_eq!(rt.state.lightbox.zoom.level(), 100);
        let [_, _, w, h] = rt.presented("lightbox-image").unwrap().0;
        assert!((w - 200.0).abs() < 1.0 && (h - 100.0).abs() < 1.0, "1:1, {w}×{h}");
    }

    #[test]
    fn opening_another_image_starts_fitted() {
        let mut rt = app(crate::sample::artifact_zoom);
        double_click(&mut rt, "lightbox-image");
        assert!(rt.state.lightbox.zoom.zoomed());
        rt.update(|s, _| s.close_image());
        settle(&mut rt);
        click(&mut rt, "artifact-picture");
        assert!(rt.state.viewing.is_some() && !rt.state.lightbox.zoom.zoomed());
    }

    #[test]
    fn the_band_clears_the_traffic_lights_in_the_window_and_full_window_panels() {
        for expanded in [false, true] {
            let mut s = App::default();
            if expanded {
                crate::sample::artifact_zoom_full(&mut s)
            } else {
                crate::sample::artifact_zoom(&mut s)
            }
            let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
            rt.set_titlebar_inset(78.0);
            settle(&mut rt);
            assert_eq!(rt.state.is_expanded(), expanded);
            let [x, ..] = rt.presented("lightbox-band").expect("the band").0;
            assert!(x >= 78.0 + 16.0 - 0.5, "the title starts past the lights, at {x} (expanded: {expanded})");
        }
    }

    #[test]
    fn copy_puts_the_image_on_the_clipboard() {
        let mut rt = app(crate::sample::artifact_zoom);
        rt.on_key = Some(crate::on_key);
        let clip = rune::clipboard::memory();
        rt.use_clipboard(&clip);
        click(&mut rt, "lightbox-copy");
        let got = clip.content().expect("copied");
        assert_eq!(got.image().map(rune::ClipboardImage::size), Some((1600, 1000)), "the pixels, as PNG");
        assert!(rt.state.notice.as_ref().is_some_and(|n| n.text == "Image copied."));

        clip.set_text("other");
        rt.key(KeyEvent { key: Key::Command('c'), mods: rune::Mods { cmd: true, ..Default::default() } });
        settle(&mut rt);
        assert!(clip.content().and_then(|c| c.image().map(rune::ClipboardImage::size)) == Some((1600, 1000)), "⌘C copies it too");
        assert!(rt.state.viewing.is_some(), "and leaves it open");
    }

    #[test]
    fn share_opens_the_share_sheet() {
        let mut rt = app(crate::sample::artifact_zoom);
        click(&mut rt, "lightbox-share");
        assert!(rt.resolve_share(Ok(None)).is_ok(), "a share sheet was asked for");
    }

    #[test]
    fn a_composer_image_opens_with_a_hand_and_a_tip() {
        let mut rt = app(crate::sample::viewer);
        rt.update(|s, _| s.close_image());
        settle(&mut rt);
        let key = rt.state.attachments.items[0].key;
        let thumb = format!("attachment-{key}-thumb");
        let (x, y) = rt.find(&thumb).expect("a composer thumbnail");
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.cursor(), rune::Cursor::Pointer);
        click(&mut rt, &thumb);
        assert!(rt.state.viewing.as_ref().is_some_and(|v| v.title.starts_with("checkout-error.png")));
        assert!(rt.find("lightbox-image").is_some());
    }
}
