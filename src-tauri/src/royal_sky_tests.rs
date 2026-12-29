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
    let text = format!("{}\u{1F41D}end", "a".repeat(31));
    let c = typed_text(&text).unwrap();
    assert_eq!(c.iter().map(Vec::len).collect::<Vec<_>>(), [31, 5]);
    assert_eq!(String::from_utf16(&c.concat()).unwrap(), text);
    assert!(typed_text("").unwrap().is_empty());
}

#[test]
fn enter_and_tab_are_never_hidden_inside_a_text() {
    for bad in ["a\nb", "a\r\n", "user\tpassword", "\u{8}", "\u{1b}"] {
        assert_eq!(typed_text(bad).unwrap_err().code, "text_keys", "{bad:?}");
    }
}

#[test]
fn keys_that_only_move_around_are_the_same_list_as_on_the_server() {
    let js = include_str!("../../server/royal_sky_safety.mjs");
    let list = js.split("const NAV_KEYS = new Set([").nth(1).and_then(|s| s.split(']').next()).unwrap();
    let names: Vec<&str> = list.split(',').map(|s| s.trim().trim_matches('"')).collect();
    assert_eq!(names, NAV_KEYS);
    assert!(NAV_KEYS.iter().all(|k| combo_keys(k).is_some()));
    assert!(!NAV_KEYS.iter().any(|k| k.contains("enter") || k.contains("space")));
}

/// All of it in one test: the stop flag belongs to the whole process, and tests run side by side.
#[test]
fn a_step_that_was_stopped_never_goes_on_after_a_resume() {
    let code = |r: Res<()>| r.map_or_else(|e| e.code, |()| "ok");
    let old = Run::begin();
    assert_eq!(code(old.check()), "ok");
    stop_now();
    assert_eq!(code(old.check()), "stopped");
    clear_stop(STOP_GEN.load(Ordering::SeqCst)).unwrap();
    assert_eq!(code(old.check()), "cancelled", "resumed, but this step is from before the stop");
    let new = Run::begin();
    assert_eq!(code(new.check()), "ok");
    #[cfg(windows)]
    {
        let (p, _) = signed("action", 'z', 1000, 2000);
        let t: Ticket = serde_json::from_str(&p).unwrap();
        assert_eq!(code(win::execute(&RoyalSky::default(), old, &t)), "cancelled");
        assert_eq!(code(win::execute(&RoyalSky::default(), new, &t)), "no_picture", "the first check after the stop");
    }
    cancel_running();
    assert_eq!(code(new.check()), "cancelled", "Dry-Run was switched on");
    assert!(!STOPPED.load(Ordering::SeqCst), "and that needs no Resume");
    assert!(LAST_STOP.load(Ordering::SeqCst) > 0, "tickets from before are void");
    // Esc is pressed while a Resume is on its way: the stop wins.
    let seen = STOP_GEN.load(Ordering::SeqCst);
    stop_now();
    assert_eq!(code(clear_stop(seen)), "stopped");
    assert!(STOPPED.load(Ordering::SeqCst));
    clear_stop(STOP_GEN.load(Ordering::SeqCst)).unwrap();
}

#[test]
fn a_stop_is_reported_again_when_the_server_is_busy() {
    use std::io::{Read, Write};
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let mut heads = vec![];
        for answer in ["", "HTTP/1.1 503 Service Unavailable\r\n\r\n", "HTTP/1.1 200 OK\r\n\r\n"] {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 1024];
            let n = s.read(&mut buf).unwrap();
            heads.push(String::from_utf8_lossy(&buf[..n]).to_string());
            s.write_all(answer.as_bytes()).unwrap();
        }
        heads
    });
    assert!(try_again(REPORT_TRIES, Duration::from_millis(1), || post_stop(port, "tok", "esc")));
    let heads = server.join().unwrap();
    assert_eq!(heads.len(), 3);
    assert!(heads[2].starts_with("POST /api/royal-sky/stop HTTP/1.1\r\n") && heads[2].contains("x-royalswarm-token: tok\r\n") && heads[2].ends_with(r#"{"reason":"esc"}"#), "{}", heads[2]);
    let mut n = 0;
    assert!(!try_again(REPORT_TRIES, Duration::from_millis(1), || { n += 1; false }));
    assert_eq!(n, 3, "it gives up after three tries");
}

#[test]
fn closing_never_waits_for_a_step_that_hangs() {
    let m = std::sync::Arc::new(Mutex::new(1));
    let held = m.lock().unwrap();
    let t0 = Instant::now();
    assert!(lock_within(&m, Duration::from_millis(40)).is_none());
    assert!(t0.elapsed() < Duration::from_secs(2));
    drop(held);
    assert_eq!(lock_within(&m, Duration::from_millis(40)).map(|g| *g), Some(1));
}

#[test]
fn a_password_field_without_a_place_makes_the_whole_window_black() {
    let win = Rect(100, 100, 900, 700);
    assert!(password_placed(&Rect(200, 200, 400, 230), &win, false));
    assert!(password_placed(&Rect(200, 2000, 400, 2030), &win, true), "scrolled out of view");
    assert!(!password_placed(&Rect(200, 2000, 400, 2030), &win, false), "says it can be seen, but is outside");
    for bad in [Rect(0, 0, 0, 0), Rect(200, 200, 200, 230), Rect(400, 230, 200, 200)] {
        assert!(!password_placed(&bad, &win, false) && !password_placed(&bad, &win, true), "{bad:?}");
    }
}

#[test]
fn a_moved_mouse_is_noticed_and_a_resting_hand_is_not() {
    assert!(near((500, 500), (500 + HAND_SLACK, 500 - HAND_SLACK), HAND_SLACK));
    assert!(!near((500, 500), (501 + HAND_SLACK, 500), HAND_SLACK));
    assert!(!near((500, 500), (500, 504), DRAG_SLACK));
}

/// S3 (v1.1.10): a program can report any number as its place. Nothing panics, and nothing is moved to a place that looks valid.
#[test]
fn extreme_rectangles_never_overflow_and_never_look_usable() {
    let all = EVERYWHERE;
    assert_eq!(all.span(), (4_294_967_295, 4_294_967_295));
    assert_eq!((all.w(), all.h()), (i32::MAX, i32::MAX));
    assert!(!all.empty() && all.size().is_none(), "too large for a picture");
    assert_eq!(all.area(), i64::MAX);
    let numbers = [i32::MIN, i32::MIN + 1, -1, 0, 1, i32::MAX - 1, i32::MAX];
    for (a, b) in numbers.iter().flat_map(|a| numbers.iter().map(move |b| (*a, *b))) {
        let r = Rect(a, a, b, b);
        let mid = r.0.checked_add(r.w() / 2).expect("the middle fits"); // what a scroll without a point uses
        assert_eq!(r.empty(), b <= a);
        assert!(r.empty() || r.has(mid, mid), "{r:?}: {mid}");
    }
    let flipped = Rect(i32::MAX, i32::MAX, i32::MIN, i32::MIN);
    assert!(flipped.empty() && flipped.size().is_none() && flipped.area() == 0);
    assert_eq!(Rect(-1920, 0, 0, 1080).size(), Some((1920, 1080)));

    assert_eq!(Rect(-10, 5, 20, 30).shift(-1920, 7), Some(Rect(-1930, 12, -1900, 37)));
    assert_eq!(Rect(0, 0, i32::MAX, 10).shift(1920, 0), None);
    assert_eq!(Rect(i32::MIN, 0, 10, 10).shift(-1, 0), None);
    assert_eq!(Rect(0, 0, 1, 1).shift(i64::MAX, i64::MIN), None);
    assert_eq!(Rect(i32::MIN, 0, i32::MIN + 5, 5).on(&Rect(i32::MIN, 0, 0, 5)), Some(Rect(0, 0, 5, 5)));
    assert_eq!(all.on(&Rect(1, 0, 2, 1)), None);

    let mut f = frame(4, 4, 200); // a black place that cannot be worked out blacks out everything
    f.blackout(all.on(&Rect(1, 0, 2, 1)).unwrap_or(EVERYWHERE));
    assert!(f.all_black());
    let mut f = frame(4, 4, 200);
    f.blackout(all.grow(PASSWORD_MARGIN));
    assert!(f.all_black(), "a field of extreme size stays black");
}

#[test]
fn the_distance_between_far_points_is_never_small() {
    for (a, b) in [((i32::MIN, 0), (i32::MAX, 0)), ((0, i32::MAX), (0, i32::MIN)), ((i32::MIN, i32::MIN), (0, 0))] {
        assert!(!near(a, b, 2) && !near(b, a, 2), "{a:?} {b:?}");
    }
    assert!(near((i32::MIN, i32::MAX), (i32::MIN + 2, i32::MAX - 2), 2));
    assert!(!near((0, 0), (0, 0), -1), "no slack below zero");
}

#[test]
fn an_administrator_window_is_marked_whatever_rights_we_have() {
    let (normal, high, system) = (Some(0x2000), Some(0x3000), Some(0x4000));
    assert!(!counts_as_admin(normal, normal));
    assert!(!counts_as_admin(normal, Some(0x1000)));
    assert!(counts_as_admin(normal, high));
    assert!(counts_as_admin(high, high), "also when Royal-Swarm runs as administrator");
    assert!(!counts_as_admin(high, normal));
    assert!(counts_as_admin(system, high) && counts_as_admin(system, system));
    assert!(counts_as_admin(Some(0x1000), normal), "more rights than we have");
    assert!(counts_as_admin(normal, None) && counts_as_admin(None, normal), "unknown");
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
    #[test]
    fn a_listener_nobody_waits_for_takes_its_hook_away() {
        assert!(win::tests_support::orphan_hook_ends());
    }
    #[test]
    fn the_listener_can_be_set_up_again_while_it_runs() {
        let mut g = win::Guard::start(|_| {}).unwrap();
        g.rearm().unwrap();
        assert!(g.alive());
        let t0 = std::time::Instant::now();
        drop(g);
        assert!(t0.elapsed() < std::time::Duration::from_secs(2));
    }
    #[test]
    fn helper_windows_are_no_target_and_the_desktop_is_marked() {
        const TOOL: u32 = 0x80;
        const NOACTIVATE: u32 = 0x0800_0000;
        assert!(win::can_be_target("Notes", 0));
        assert!(!win::can_be_target("", 0) && !win::can_be_target("Helper", NOACTIVATE) && !win::can_be_target("Tool", TOOL));
        for c in ["Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Progman", "WorkerW"] {
            assert!(win::is_desktop(c), "{c}");
        }
        assert!(!win::is_desktop("CabinetWClass"), "a folder window is an ordinary window");
    }
    #[test]
    fn only_a_plain_window_hides_what_is_behind_it() {
        const CAPTION: u32 = 0x00C0_0000;
        assert!(win::covers_fully(CAPTION, 0, false));
        assert!(!win::covers_fully(CAPTION, 0, true), "it has a shape of its own");
        assert!(!win::covers_fully(0x0080_0000, 0, false), "a border only");
        for (ex, what) in [(0x0008_0000, "layered"), (0x20, "clicks pass"), (0x0020_0000, "drawn without a surface")] {
            assert!(!win::covers_fully(CAPTION, ex, false), "{what}");
        }
    }
    #[test]
    fn an_own_window_that_stays_in_the_picture_is_reported() {
        win::tests_support::with_test_window(|h| {
            let (gone, exposed, back) = win::tests_support::left_out(h);
            assert!(gone, "Windows leaves the own window out");
            assert_eq!(exposed, vec![super::Rect(60, 60, 80, 80)], "only the part on this screen, and only the window that failed");
            assert!(back, "the old setting is back");
        });
    }
    #[test]
    fn a_window_with_a_lost_password_field_is_black_as_a_whole() {
        use super::Rect;
        let all = Rect(0, 0, 100, 100);
        assert_eq!(win::tests_support::black_for(true, vec![Rect(0, 0, 0, 0)]), vec![(all, "not_checked")]);
        assert_eq!(win::tests_support::black_for(false, vec![Rect(20, 20, 60, 40)]), vec![(Rect(20, 20, 60, 40).grow(super::PASSWORD_MARGIN), "password_field")]);
        assert!(win::tests_support::black_for(false, vec![]).is_empty());
    }
    #[test]
    fn a_changed_button_is_another_button() {
        use super::{Rect, SeenElement};
        let e = |name: &str, rect, password| SeenElement { name: name.into(), role: "Button", rect, enabled: true, password };
        let (page, save, buy) = (e("Page", Rect(0, 0, 500, 500), false), e("Save", Rect(10, 10, 60, 30), false), e("Buy now", Rect(10, 10, 60, 30), false));
        let same = win::tests_support::same_control;
        assert!(same(&[page.clone(), save.clone()], &[page.clone(), save.clone()], (20, 20)));
        assert!(!same(&[page.clone(), save.clone()], &[page.clone(), buy], (20, 20)), "the same place, another name");
        assert!(!same(&[page.clone(), save.clone()], &[page.clone(), e("Save", Rect(10, 40, 60, 60), false)], (20, 20)), "it moved away");
        assert!(!same(&[], &[], (20, 20)), "nothing known is no match");
        let secret = e("", Rect(10, 10, 60, 30), true);
        assert!(!same(&[secret.clone()], &[secret], (20, 20)), "a password field is never clicked");
    }
    #[test]
    fn every_batch_of_typing_asks_where_the_keyboard_is() {
        let t = |confirmed: bool, sensitive: bool| {
            let (p, _) = super::signed("action", 'y', 1000, 2000);
            let p = p.replace(r#""confirmed":true"#, &format!(r#""confirmed":{confirmed}"#)).replace(r#""sensitive":false"#, &format!(r#""sensitive":{sensitive}"#));
            serde_json::from_str::<super::Ticket>(&p).unwrap()
        };
        let check = win::tests_support::key_check;
        assert_eq!(check(&t(true, false), Some((true, false))), "password_focus");
        assert_eq!(check(&t(true, false), None), "password_focus", "not known");
        assert_eq!(check(&t(false, true), Some((true, false))), "password_focus", "approved as one of a batch");
        assert_eq!(check(&t(true, true), Some((false, true))), "focus_moved", "another field, also with approval");
        assert_ne!(check(&t(true, true), Some((true, false))), "password_focus");
    }
    /// Reads the screen into memory, prints sizes only, keeps nothing. Run by hand: `cargo test -- --ignored sky_live --nocapture`.
    #[test]
    #[ignore = "reads the real screen"]
    fn sky_live_picture() {
        println!("{}", win::tests_support::grab_report());
    }
}

#[test]
fn names_match_the_server() {
    let cases: Vec<(String, String)> = serde_json::from_str(include_str!("../../tests/fixtures/royal_sky_names.json")).unwrap();
    for (input, expected) in cases {
        let name = control_name(&input);
        assert_eq!(name, expected);
        assert_eq!(control_name(&name), name);
        assert_eq!(control_name(&clean_control_name(&input, 120)), name);
    }
    let long = format!("{} Delete", "a".repeat(72));
    assert_eq!(clean_control_name(&long, 120), long);
    assert_eq!(control_name(&long), "a".repeat(60));
}

#[test]
fn stroke_ticket_preserves_signed_and_empty_targets() {
    let p = serde_json::json!({
        "v": 1, "kind": "action", "nonce": "b".repeat(32), "iat": 1000, "exp": 21000,
        "action": { "type": "stroke", "points": [[5, 6], [8, 9]] },
        "expect": [{ "name": "Canvas", "role": "Document", "rect": [0, 0, 10, 10] }, null],
        "confirmed": true, "sensitive": true
    }).to_string();
    let sig = hex(&hmac_sha256(&unhex(KEY).unwrap(), p.as_bytes()));
    let t = open_ticket(Some(KEY), &mut HashMap::new(), &p, &sig, "action", 2000, 0).unwrap();
    assert_eq!(t.action, Some(Action::Stroke { points: vec![(5, 6), (8, 9)] }));
    let [Some(first), None] = t.expect.as_slice() else { panic!("unexpected targets") };
    assert_eq!((first.name.as_str(), first.role.as_str(), first.rect), ("Canvas", "Document", Rect(0, 0, 10, 10)));
}

#[test]
fn escape_needs_a_target_a_quiet_second_and_free_keys() {
    assert!(may_escape(true, 100, 1100, true));
    assert!(may_escape(true, 0, 100, true));
    assert!(!may_escape(false, 0, 1100, true));
    assert!(!may_escape(true, 101, 1100, true));
    assert!(!may_escape(true, 100, 1100, false));
}

#[test]
fn paced_typing_preserves_code_points() {
    let input = format!("{}\u{1d11e}ab", "a".repeat(31));
    let chars = one_by_one(typed_text(&input).unwrap());
    assert_eq!(chars.len(), 34);
    assert_eq!(chars[31].len(), 2);
    assert_eq!(String::from_utf16(&chars.concat()).unwrap(), input);
}

#[test]
fn effect_excludes_both_masks_and_other_windows() {
    let a = frame(5, 1, 0);
    let mut b = frame(5, 1, 100);
    b.px[8..11].fill(28);
    let area = Rect(0, 0, 4, 1);
    assert_eq!(frame_change(&a, &[Rect(0, 0, 1, 1)], &b, &[Rect(1, 0, 2, 1)], area), Some(1));
    assert_eq!(frame_change(&a, &[], &frame(1, 1, 0), &[], area), None);
}

#[test]
fn old_ticket_shape_allowed_but_never_more_than_twenty_seconds() {
    let mut used = HashMap::new();
    let (p, s) = signed("action", 'a', 1000, 21_001);
    assert!(open_ticket(Some(KEY), &mut used, &p, &s, "action", 2000, 0).is_err());
    let (p, s) = signed("action", 'a', 1000, 21_000);
    assert!(open_ticket(Some(KEY), &mut used, &p, &s, "action", 2000, 0).unwrap().expect.is_empty());
}

#[test]
fn a_stroke_visits_every_corner_within_budget() {
    for n in 2..=64 {
        let corners: Vec<_> = (0..n).map(|i| (i * 50, (i % 2) * 32000)).collect();
        let path = stroke_path(&corners).unwrap();
        assert!(path.len() <= 400);
        assert!(corners[1..].iter().all(|p| path.contains(p)));
        assert_eq!(path.last(), corners.last());
    }
    assert!(stroke_path(&[(0, 0)]).is_err());
    assert!(stroke_path(&[(0, 0); 65]).is_err());
}
