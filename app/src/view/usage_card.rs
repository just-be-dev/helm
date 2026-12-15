//! The hover card over the sidebar's usage glance: one section per profile with a row per limit
//! window (label, bar, % used, reset time), then Main's API spend (`allowance::Card`). Opens while
//! the pointer is on the glance (`App::usage_hover`), anchored above it.

use rune::{Align, El, Side, col, el, row, text};
use rune_kit::Kit;

use super::sidebar::{THIN_H, tick_tone};
use crate::allowance::{Row, Section};
use crate::state::App;
use crate::ui::{line, para};

/// The card's width, and its bars'.
const WIDTH: f32 = 272.0;
const BAR_W: f32 = 96.0;
/// Between the glance and the card.
const GAP: f32 = 6.0;

/// The card, when the glance is hovered.
pub fn layer(s: &App, k: &Kit, layer: &mut Vec<El>) {
    if !s.usage_hover {
        return;
    }
    let g = crate::allowance::glance(s.known_limits(), s.costs.personal_usd, crate::activity::now_ms(), crate::feed::local_offset());
    let mut body = col().gap(10.0).w_full();
    for sec in &g.card.sections {
        body = body.child(section(k, sec));
    }
    body = body.child(footer(k, g.card.spend.as_deref()));
    let card = col().key("usage-card").role("group").label("Usage details").w(WIDTH).padding(12.0).child(body).anchored(
        "nav-costs",
        Side::Top,
        Align::Start,
        GAP,
    );
    layer.push(k.elevate(card.radius(10.0).fill(k.c.surface_raised).border(1.0, k.alpha(k.c.std_border, 0.5)), &k.elevation.md));
}

fn section(k: &Kit, sec: &Section) -> El {
    let mut c = col().key(format!("usage-card-{}", sec.title)).w_full().gap(6.0);
    c = c.child(line(text(sec.title.clone()).font(k.ty.small_medium).color(k.c.text_base)));
    if let Some(note) = &sec.note {
        c = c.child(para(text(note.clone()).font(k.ty.small).color(k.c.text_muted)));
    }
    for r in &sec.rows {
        c = c.child(window(k, r));
    }
    c
}

/// A row's bar ink and tick: the footer bar's for the same subscription.
pub(super) fn bar_colours(k: &Kit, r: &Row) -> (rune::Color, rune::Color) {
    (crate::costs::sub_color(k, r.hue), tick_tone(k, r.level))
}

/// "Weekly ▬▬▬▬ 25%" over "resets Sat 22:59 · 5d 6h" and the pace hint.
fn window(k: &Kit, r: &Row) -> El {
    let (ink, tick) = bar_colours(k, r);
    let shape = crate::dither::thin_pace_bar(BAR_W, THIN_H, r.used / 100.0, r.elapsed, ink, k.c.text_faint, tick);
    let bar = rune::canvas(shape).w(BAR_W).h(THIN_H);
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(line(text(r.label.clone()).font(k.ty.small).color(k.c.text_muted)).grow(1.0))
        .child(bar)
        .child(el().w(34.0).child(text(format!("{:.0}%", r.used)).font(k.ty.small_medium).color(k.c.text_base)));
    let mut sub = row().w_full().gap(8.0).center_y();
    if let Some(reset) = &r.reset {
        sub = sub.child(line(text(reset.clone()).font(k.ty.small).color(k.c.text_faint)).grow(1.0));
    }
    if let Some(p) = r.pace {
        sub = sub.child(text(p).font(k.ty.small).color(k.c.text_faint));
    }
    col().w_full().gap(1.0).child(head).child(sub)
}

fn footer(k: &Kit, spend: Option<&str>) -> El {
    let mut c = col().w_full().gap(2.0);
    c = c.child(el().w_full().h(1.0).fill(k.alpha(k.c.std_border, 0.5))).child(el().h(4.0));
    if let Some(spend) = spend {
        c = c
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .child(line(text("API spend 7d").font(k.ty.small).color(k.c.text_muted)).grow(1.0))
                    .child(text(spend.to_string()).font(k.ty.small_medium).color(k.c.text_base)),
            )
            .child(para(text("Subscription use not counted").font(k.ty.small).color(k.c.text_faint)));
    }
    c.child(line(text("Click for cost analysis").font(k.ty.small).color(k.c.text_faint)))
}
