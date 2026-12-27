//! Unit tests of royal_sky.rs. Nothing here clicks, types, shows a window on the screen or keeps a picture.

use super::*;

fn frame(w: u32, h: u32, v: u8) -> Frame {
    Frame { w, h, px: [v, v, v, 255].repeat((w * h) as usize) }
}
fn px(f: &Frame, x: i32, y: i32) -> [u8; 4] {
    let i = (y as usize * f.w as usize + x as usize) * 4;
    [f.px[i], f.px[i + 1], f.px[i + 2], f.px[i + 3]]
}

#[test]
fn every_vendor_gets_its_honest_backend() {
    let amd = adapter("AMD Radeon RX 6950 XT", 0x1002, 17_163_091_968, false);
    assert_eq!((amd.vendor, amd.vram_mb, amd.backend), ("AMD", 16_368, "DirectML / Vulkan / CPU"));
    let nv = adapter("NVIDIA GeForce RTX 4070", 0x10DE, 12 << 30, false);
    assert_eq!((nv.vendor, nv.backend), ("NVIDIA", "CUDA / DirectML / CPU"));
    assert_eq!(adapter("Intel(R) Arc(TM) A770", 0x8086, 0, false).backend, "DirectML / CPU");
    let soft = adapter("Microsoft Basic Render Driver", 0x1414, 0, false);
    assert_eq!((soft.vendor, soft.backend, soft.software), ("Other", "CPU", true));
    assert_eq!(classify_vendor(0, "Radeon (TM) Graphics"), "AMD");
    for v in ["AMD", "Intel", "Other"] {
        assert!(!backend_for(v, false).contains("CUDA"), "{v} must never be offered CUDA");
    }
}

#[test]
fn blackout_is_solid_black_before_the_png_exists() {
    let mut f = frame(100, 60, 200);
    f.blackout(Rect(20, 10, 50, 30).grow(PASSWORD_MARGIN));
    for (x, y) in [(16, 6), (53, 33), (30, 20)] {
        assert_eq!(px(&f, x, y), [0, 0, 0, 255], "{x},{y}");
    }
    for (x, y) in [(15, 6), (54, 33), (16, 34), (99, 59)] {
        assert_eq!(px(&f, x, y), [200, 200, 200, 255], "{x},{y}");
    }
    f.blackout(Rect(-50, -50, 5, 5)); // half outside: no panic
    f.blackout(Rect(500, 500, 600, 600));
    assert_eq!(px(&f, 4, 4), [0, 0, 0, 255]);
    let (w, h, rgb) = f.to_rgb(4096);
    let file = encode_png(w, h, &rgb).unwrap();
    let mut r = png::Decoder::new(std::io::Cursor::new(file)).read_info().unwrap();
    let mut buf = vec![0; r.output_buffer_size().unwrap()];
    r.next_frame(&mut buf).unwrap();
    let at = |x: usize, y: usize| &buf[(y * 100 + x) * 3..(y * 100 + x) * 3 + 3];
    assert_eq!(at(30, 20), [0, 0, 0], "the decoded picture is black there");
    assert_eq!(at(90, 50), [200, 200, 200]);
}

#[test]
fn a_smaller_preview_keeps_colours_in_order_and_blackouts_black() {
    let mut f = Frame { w: 5120, h: 1440, px: [10, 20, 30, 255].repeat(5120 * 1440) }; // BGRA
    f.blackout(Rect(0, 0, 2560, 1440));
    let (w, h, rgb) = f.to_rgb(2560);
    assert_eq!((w, h), (2560, 720));
    assert_eq!(&rgb[100 * 3..100 * 3 + 3], [0, 0, 0]);
    assert_eq!(&rgb[2000 * 3..2000 * 3 + 3], [30, 20, 10], "RGB");
}

#[test]
fn drift_guard_allows_a_caret_and_stops_a_changed_button() {
    let a = frame(1920, 1080, 40);
    let mut b = a.clone();
    assert!(patch_matches(&a, &b, 960, 540));
    let paint = |f: &mut Frame, n: usize| (0..n).for_each(|i| f.px[(540 * 1920 + 900 + i) * 4..][..3].fill(255));
    paint(&mut b, 77); // 240 * 108 * 0.003 = 77.76
    assert!(patch_matches(&a, &b, 960, 540), "77 changed pixels are the limit");
    paint(&mut b, 78);
    assert!(!patch_matches(&a, &b, 960, 540));
    assert!(patch_matches(&a, &b, 100, 100), "a change far away does not matter");
    let mut noise = a.clone();
    noise.px.iter_mut().for_each(|v| *v = v.saturating_add(28)); // 3 * 28 = 84: noise
    assert!(patch_matches(&a, &noise, 0, 0));
    assert!(!patch_matches(&a, &frame(1920, 1079, 40), 5, 5), "another size never matches");
    assert!(!patch_matches(&a, &a, 1920, 5), "outside never matches");
    assert!(patch_matches(&frame(50, 40, 1), &frame(50, 40, 1), 10, 10), "smaller than the patch");
}

#[test]
fn only_what_can_be_seen_is_blacked_out() {
    let r = Rect(0, 0, 100, 100);
    assert_eq!(visible_parts(r, &[]), vec![r]);
    assert!(visible_parts(r, &[Rect(-5, -5, 200, 200)]).is_empty());
    let parts = visible_parts(r, &[Rect(40, 40, 60, 60), Rect(90, 0, 200, 200)]);
    assert_eq!(parts.iter().map(|p| p.w() * p.h()).sum::<i32>(), 10_000 - 400 - 1_000);
    assert!(!parts.iter().any(|p| p.has(50, 50) || p.has(95, 5)));
}

#[test]
fn password_managers_and_sign_in_prompts_are_secret() {
    for (p, t) in [
        ("1Password.exe", ""), ("Bitwarden.exe", "x"), ("KeePass.exe", "db"), ("KeePassXC.exe", ""), ("Dashlane.exe", ""), ("LastPass.exe", ""), ("ProtonPass.exe", ""),
        ("CredentialUIBroker.exe", ""), ("consent.exe", ""), ("chrome.exe", "Bitwarden"), ("explorer.exe", "Windows Security"), ("", "no name could be read"),
    ] {
        assert!(is_secret_window(p, t), "{p} / {t}");
    }
    assert!(!is_secret_window("notepad.exe", "shopping list - Notepad"));
}

const KEY: &str = "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b";
fn hex(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}
fn signed(kind: &str, nonce: char, iat: u64, exp: u64) -> (String, String) {
    let p = format!(
        r#"{{"v":1,"kind":"{kind}","nonce":"{}","iat":{iat},"exp":{exp},"stepId":"s","action":{{"type":"click","x":5,"y":6,"button":"left","count":1}},"captureId":"c","width":10,"height":10,"hwnd":"42","rect":[0,0,10,10],"confirmed":true,"sensitive":false}}"#,
        nonce.to_string().repeat(32)
    );
    let s = hex(&hmac_sha256(&unhex(KEY).unwrap(), p.as_bytes()));
    (p, s)
}

#[test]
fn hmac_matches_rfc_4231() {
    let a = hmac_sha256(&[0x0b; 20], b"Hi There");
    assert_eq!(hex(&a), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
    let b = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
    assert_eq!(hex(&b), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    let c = hmac_sha256(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First");
    assert_eq!(hex(&c), "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
}

#[test]
fn a_ticket_works_once_and_only_while_it_is_fresh() {
    let mut used = HashMap::new();
    let (p, s) = signed("action", 'a', 1000, 21_000);
    let t = open_ticket(Some(KEY), &mut used, &p, &s, "action", 2000, 0).unwrap();
    assert_eq!(t.action, Some(Action::Click { x: 5, y: 6, button: "left".into(), count: 1 }));
    assert_eq!((t.hwnd.as_str(), t.rect, t.confirmed, t.sensitive), ("42", Some(Rect(0, 0, 10, 10)), true, false));
    assert!(open_ticket(Some(KEY), &mut used, &p, &s, "action", 2000, 0).is_err(), "used twice");
    let no = |why: &str, key: Option<&str>, p: &str, s: &str, kind: &str, now: u64, stop: u64| {
        assert!(open_ticket(key, &mut HashMap::new(), p, s, kind, now, stop).is_err_and(|e| e.code == "ticket"), "{why}");
    };
    no("no key", None, &p, &s, "action", 2000, 0);
    no("another key", Some(&"11".repeat(32)), &p, &s, "action", 2000, 0);
    no("changed text", Some(KEY), &p.replace("\"x\":5", "\"x\":6"), &s, "action", 2000, 0);
    no("no signature", Some(KEY), &p, "", "action", 2000, 0);
    no("too old", Some(KEY), &p, &s, "action", 21_000, 0);
    no("another kind", Some(KEY), &p, &s, "resume", 2000, 0);
    no("made before the last stop", Some(KEY), &p, &s, "action", 2000, 1000);
    let (p, s) = signed("action", 'b', 1000, 3_600_000);
    no("valid for too long", Some(KEY), &p, &s, "action", 2000, 0);
    let (p, s) = signed("action", 'c', 60_000, 70_000);
    no("from the future", Some(KEY), &p, &s, "action", 2000, 0);
}

#[test]
fn escape_twice_within_400_ms_stops() {
    let mut e = EscTwice::default();
    assert!(!e.key(true, true, 1000));
    for t in [1030, 1060, 1090] {
        assert!(!e.key(true, true, t), "a held key repeats and is one press");
    }
    e.key(true, false, 1100);
    assert!(e.key(true, true, 1400), "400 ms after the first press");
    e.key(true, false, 1410);
    assert!(!e.key(true, true, 1500), "the pair is used up");
    e.key(true, false, 1510);
    e.key(true, true, 2000);
    e.key(true, false, 2010);
    assert!(!e.key(true, true, 2401), "401 ms is too slow");
    e.key(true, false, 2410);
    e.key(false, true, 2450);
    assert!(!e.key(true, true, 2500), "another key in between starts over");
}

#[test]
fn a_hand_on_the_mouse_ends_a_running_step() {
    assert!(is_takeover(true, 1000, 1500, false));
    assert!(!is_takeover(false, 1000, 1500, false), "nothing runs");
    assert!(!is_takeover(true, 1000, 1300, false), "still the click on Approve");
    assert!(!is_takeover(true, 1000, 1500, true), "our own input");
}

#[test]
fn text_goes_in_pieces_of_32_units_and_keeps_pairs_whole() {
    let text = format!("{}\u{1F41D}end\r\n", "a".repeat(31));
    let c = utf16_chunks(&text);
    assert_eq!(c.iter().map(Vec::len).collect::<Vec<_>>(), [31, 6]);
    assert_eq!(String::from_utf16(&c.concat()).unwrap(), text.replace('\r', ""));
    assert!(utf16_chunks("").is_empty());
}

#[test]
fn key_names_match_the_server() {
    assert_eq!(combo_keys("ctrl+shift+enter"), Some(vec![(0x11, false), (0x10, false), (0x0D, false)]));
    assert_eq!(combo_keys("alt+f4"), Some(vec![(0x12, false), (0x73, false)]));
    assert_eq!(combo_keys("del"), Some(vec![(0x2E, true)]));
    assert_eq!((combo_keys("z"), combo_keys("7")), (Some(vec![(0x5A, false)]), Some(vec![(0x37, false)])));
    // Every name of NAMED_KEYS in server/royal_sky_dsl.mjs has a key here.
    let js = include_str!("../../server/royal_sky_dsl.mjs");
    let list = js.split("const NAMED_KEYS = Object.freeze([").nth(1).and_then(|s| s.split(']').next()).unwrap();
    let names: Vec<&str> = list.split(',').map(|s| s.trim().trim_matches('"')).collect();
    assert!(names.len() > 20);
    for n in names {
        assert!(combo_keys(n).is_some(), "{n}");
    }
    for bad in ["", "f25", "f0", "ctrl+", "hyper+a", "\u{e9}"] {
        assert_eq!(combo_keys(bad), None, "{bad}");
    }
}

#[cfg(windows)]
mod live {
    use super::super::win;

    /// Real DXGI call. A build machine without a card still has the software renderer or an empty list.
    #[test]
    fn the_cards_of_this_pc_are_listed_with_real_names() {
        for a in win::gpu_adapters().unwrap() {
            println!("{a:?}");
            assert!(!a.name.is_empty() && !a.backend.is_empty());
            assert!(a.vendor == "NVIDIA" || !a.backend.contains("CUDA"));
        }
    }
    #[test]
    fn this_process_may_send_input_to_itself_and_unknown_rights_are_refused() {
        assert!(win::verify_uipi_target(std::process::id()));
        assert!(!win::verify_uipi_target(4), "the System process");
        assert!(!win::verify_uipi_target(0xFFFF_FFF0), "no such process");
    }
    /// The hooks start, and dropping the guard ends their thread.
    #[test]
    fn the_double_esc_listener_starts_and_ends() {
        for _ in 0..2 {
            let g = win::Guard::start(|_| {}).unwrap();
            assert!(g.alive());
            drop(g);
        }
    }
    #[test]
    fn password_fields_are_found_through_ui_automation() {
        win::tests_support::with_test_window(|h| {
            let s = win::tests_support::scan(h);
            assert_eq!(s.0, 1, "one password field");
            assert!(s.1.iter().any(|(role, name, secret)| *role == "Button" && name == "Send it" && !secret), "{:?}", s.1);
            assert!(s.1.iter().any(|(role, name, secret)| *role == "Edit" && name.is_empty() && *secret), "the field is listed without a name: {:?}", s.1);
        });
    }
    /// Reads the screen into memory, prints sizes only, keeps nothing. Run by hand: `cargo test -- --ignored sky_live --nocapture`.
    #[test]
    #[ignore = "reads the real screen"]
    fn sky_live_picture() {
        println!("{}", win::tests_support::grab_report());
    }
}
