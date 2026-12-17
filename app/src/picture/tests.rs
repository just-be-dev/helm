use super::*;

#[test]
fn a_click_is_a_point_in_image_pixels_and_a_drag_a_region() {
    let p = mark_of((1280, 800), [0.25, 0.5], None);
    let pt = p.point.unwrap();
    assert_eq!((pt.x, pt.y, p.width, p.height), (320.0, 400.0, 1280, 800));
    let r = mark_of((1280, 800), [0.0, 0.0], Some([0.5, 0.5, 0.25, 0.25])).region.unwrap();
    assert_eq!((r.x, r.y, r.w, r.h), (640.0, 400.0, 320.0, 200.0));
}

#[test]
fn places_read_in_pixels() {
    assert_eq!(place(&mark_of((100, 100), [0.2, 0.3], None)), "point 20, 30");
    assert_eq!(place(&mark_of((100, 100), [0.0, 0.0], Some([0.1, 0.2, 0.3, 0.4]))), "region 30×40 at 10, 20");
}

#[test]
fn a_region_crop_is_the_box_and_a_point_crop_is_clamped_to_the_image() {
    let (w, h) = (100u32, 50u32);
    let rgba: Vec<u8> = (0..w * h).flat_map(|i| [(i % w) as u8, (i / w) as u8, 0, 255]).collect();
    let m = mark_of((w, h), [0.0, 0.0], Some([0.1, 0.2, 0.3, 0.4]));
    let (out, cw, ch) = crop_rgba(&rgba, (w, h), &m).unwrap();
    assert_eq!((cw, ch), (30, 20));
    assert_eq!(&out[..2], &[10, 10]);
    let pt = mark_of((w, h), [0.99, 0.99], None);
    let (_, cw, ch) = crop_rgba(&rgba, (w, h), &pt).unwrap();
    assert_eq!((cw, ch), (100, 50), "the image is smaller than the point's surroundings");
    assert!(crop_rgba(&rgba, (w, h), &ArtifactImageMark { width: w, height: h, ..Default::default() }).is_none());
}

#[test]
fn a_crop_of_a_scaled_stand_in_covers_the_same_part() {
    // The shown pixels are half the image's size; the mark is in the image's pixels.
    let rgba = vec![9u8; 50 * 25 * 4];
    let m = mark_of((100, 50), [0.0, 0.0], Some([0.0, 0.0, 0.5, 0.5]));
    let (_, cw, ch) = crop_rgba(&rgba, (50, 25), &m).unwrap();
    assert_eq!((cw, ch), (25, 13));
}

#[test]
fn the_wire_mark_carries_the_crop() {
    let m = mark_of((10, 10), [0.5, 0.5], None);
    let v = mark_json(&m, Some(&[1, 2, 3]));
    assert_eq!(v["point"]["x"], 5.0);
    assert_eq!(v["crop"]["mimeType"], "image/png");
    assert!(mark_json(&m, None).get("crop").is_none());
}
