//! Royal-Sky, native half (v1.1.0): sees the screen, blacks out secrets, and carries out one signed step.
//!
//! Owns: graphics card detection, the still picture of the screen, the blackout, the double-Esc stop, mouse and keyboard input.
//! Does NOT own: what a step is or how risky it is (server/royal_sky*.mjs), anything that is drawn (web/royal_sky.js).
//! Data flow: page -> command -> check the server's signature -> check window, rights, picture again -> SendInput -> page.
//! Rules: SKY-01 to SKY-04, GPU-00, GPU-01. This file opens no window: marks are drawn by the page, the hooks sit on a
//! message-only thread, and every hook, thread and handle is owned by a value that gives it back when it is dropped.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Webview};

pub const PATCH_W: u32 = 240;
pub const PATCH_H: u32 = 108;
/// At most 0.3 percent of the patch may differ (the same numbers as patchMatches() in server/royal_sky_dsl.mjs).
const PATCH_MAX_CHANGED: f64 = 0.003;
const PATCH_L1: u32 = 84;
/// Extra black around every password field, in pixels.
const PASSWORD_MARGIN: i32 = 4;
const ESC_WINDOW_MS: u64 = 400;
/// The release of the click on Approve must not count as "the user took over".
const TAKEOVER_GRACE_MS: u64 = 450;
const TYPE_CHUNK: usize = 32;
const WHEEL_NOTCH: i32 = 120;
/// A hand that rests on the mouse trembles this much. More means: the user moves it, so nothing is clicked.
const HAND_SLACK: i32 = 24;
/// While something is dragged, the mouse has to be exactly where we put it.
const DRAG_SLACK: i32 = 3;
/// SECURITY_MANDATORY_HIGH_RID: a program that runs as administrator.
const HIGH_INTEGRITY: u32 = 0x3000;
const REPORT_TRIES: u32 = 3;
const REPORT_PAUSE: Duration = Duration::from_millis(150);

/// Every failure has a short code for the page and one plain sentence for the user.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SkyError {
    pub code: &'static str,
    pub message: String,
}
type Res<T> = Result<T, SkyError>;
fn fail<T>(code: &'static str, message: impl Into<String>) -> Res<T> {
    Err(SkyError { code, message: message.into() })
}

// ==== State of this launch ====

/// The user (or the server) stopped everything. Stays on until a signed resume ticket arrives.
static STOPPED: AtomicBool = AtomicBool::new(false);
/// Goes up with every stop. A step remembers the number it began with, so a Resume can never bring an old step back.
static STOP_GEN: AtomicU64 = AtomicU64::new(0);
/// A step is moving the mouse or typing right now.
static DRIVING: AtomicBool = AtomicBool::new(false);
static DRIVING_SINCE: AtomicU64 = AtomicU64::new(0);
/// Unix ms of the last stop: every ticket made before it is void.
static LAST_STOP: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub struct RoyalSky {
    key: Mutex<Option<String>>,
    used: Mutex<HashMap<String, u64>>,
    frame: Mutex<Option<KeptFrame>>,
    /// One screen look or one step at a time.
    busy: Mutex<()>,
    #[cfg(windows)]
    guard: Mutex<Option<win::Guard>>,
}

/// The picture the user sees, kept to compare the place of a click with it. Already blacked out.
struct KeptFrame {
    id: String,
    rect: Rect,
    frame: Frame,
    black: Vec<Rect>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Ends the step that runs and voids every ticket made so far, without a stop that needs a Resume (Dry-Run was switched on).
fn cancel_running() {
    LAST_STOP.store(now_ms(), Ordering::SeqCst);
    STOP_GEN.fetch_add(1, Ordering::SeqCst);
}
/// Stops everything at once. Safe from any thread, also from a hook.
fn stop_now() {
    cancel_running();
    STOPPED.store(true, Ordering::SeqCst);
}
/// Clears the stop flag, but never a stop that came after `gen` was read.
fn clear_stop(gen: u64) -> Res<()> {
    STOPPED.store(false, Ordering::SeqCst);
    if STOP_GEN.load(Ordering::SeqCst) != gen {
        STOPPED.store(true, Ordering::SeqCst);
        return stopped();
    }
    Ok(())
}

/// One step, bound to the moment it began. Every batch of input asks check() first.
#[derive(Clone, Copy)]
struct Run(u64);
impl Run {
    fn begin() -> Self {
        Self(STOP_GEN.load(Ordering::SeqCst))
    }
    fn is_current(self) -> bool {
        STOP_GEN.load(Ordering::SeqCst) == self.0
    }
    fn check(self) -> Res<()> {
        if STOPPED.load(Ordering::SeqCst) {
            return stopped();
        }
        if !self.is_current() {
            return fail("cancelled", "This step was ended.");
        }
        Ok(())
    }
}

/// A lock that is waited for only so long: closing the app must never hang on a step that does not end.
fn lock_within<T>(m: &Mutex<T>, limit: Duration) -> Option<MutexGuard<'_, T>> {
    let end = Instant::now() + limit;
    loop {
        match m.try_lock() {
            Ok(g) => return Some(g),
            Err(TryLockError::Poisoned(e)) => return Some(e.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() >= end => return None,
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
}

/// A new signing key for a new server start. Only the server process gets it; no command ever returns it.
pub(crate) fn new_key(app: &AppHandle, key: String) {
    if let Some(sky) = app.try_state::<RoyalSky>() {
        if let Ok(mut k) = sky.key.lock() {
            *k = Some(key);
        }
        if let Ok(mut u) = sky.used.lock() {
            u.clear();
        }
    }
}

/// App exit: nothing moves any more and the hooks are gone before the process ends.
pub(crate) fn shutdown(app: &AppHandle) {
    stop_now();
    if let Some(sky) = app.try_state::<RoyalSky>() {
        #[cfg(windows)]
        if let Some(mut g) = lock_within(&sky.guard, Duration::from_secs(1)) {
            g.take();
        }
        if let Some(mut f) = lock_within(&sky.frame, Duration::from_millis(500)) {
            f.take();
        }
    }
}

// ==== Graphics cards ====

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GpuAdapter {
    pub name: String,
    pub vendor: &'static str,
    pub vram_mb: u64,
    pub backend: &'static str,
    pub software: bool,
}

/// PCI vendor id first; the name only helps when a driver reports an id we do not know.
pub fn classify_vendor(vendor_id: u32, name: &str) -> &'static str {
    match vendor_id {
        0x1002 | 0x1022 => "AMD",
        0x10DE => "NVIDIA",
        0x8086 => "Intel",
        _ => {
            let n = name.to_ascii_lowercase();
            if n.contains("nvidia") || n.contains("geforce") {
                "NVIDIA"
            } else if n.contains("radeon") || n.starts_with("amd ") {
                "AMD"
            } else if n.contains("intel") {
                "Intel"
            } else {
                "Other"
            }
        }
    }
}

/// What a card of this vendor can use on Windows. CUDA only ever for NVIDIA.
pub fn backend_for(vendor: &str, software: bool) -> &'static str {
    match vendor {
        _ if software => "CPU",
        "AMD" => "DirectML / Vulkan / CPU",
        "NVIDIA" => "CUDA / DirectML / CPU",
        "Intel" => "DirectML / CPU",
        _ => "CPU",
    }
}

fn adapter(name: &str, vendor_id: u32, vram_bytes: u64, software_flag: bool) -> GpuAdapter {
    let software = software_flag || vendor_id == 0x1414;
    let vendor = classify_vendor(vendor_id, name);
    GpuAdapter { name: name.trim().to_string(), vendor, vram_mb: vram_bytes / (1024 * 1024), backend: backend_for(vendor, software), software }
}

// ==== Rectangles, pixels, blackout, drift ====

/// left, top, right, bottom. Right and bottom are outside.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rect(pub i32, pub i32, pub i32, pub i32);

/// Stands in for a black place that cannot be worked out: then everything is black.
const EVERYWHERE: Rect = Rect(i32::MIN, i32::MIN, i32::MAX, i32::MAX);

/// v1.1.10: programs report their own rectangles, so any number can come in. Nothing here overflows, and a result that no longer
/// fits is None: it is never moved to a place that looks valid.
impl Rect {
    /// The real width and height, whatever the numbers are.
    fn span(&self) -> (i64, i64) {
        (i64::from(self.2) - i64::from(self.0), i64::from(self.3) - i64::from(self.1))
    }
    /// For the middle only: a side that does not fit stops at the last number there is, and left + w / 2 always fits.
    fn w(&self) -> i32 {
        self.2.saturating_sub(self.0)
    }
    fn h(&self) -> i32 {
        self.3.saturating_sub(self.1)
    }
    /// Width and height as a picture or a screen can have them.
    fn size(&self) -> Option<(i32, i32)> {
        let (w, h) = (i32::try_from(self.span().0).ok()?, i32::try_from(self.span().1).ok()?);
        (w > 0 && h > 0).then_some((w, h))
    }
    fn area(&self) -> i64 {
        self.span().0.max(0).saturating_mul(self.span().1.max(0))
    }
    fn empty(&self) -> bool {
        self.2 <= self.0 || self.3 <= self.1
    }
    fn has(&self, x: i32, y: i32) -> bool {
        x >= self.0 && y >= self.1 && x < self.2 && y < self.3
    }
    fn cut(&self, o: &Rect) -> Rect {
        Rect(self.0.max(o.0), self.1.max(o.1), self.2.min(o.2), self.3.min(o.3))
    }
    fn shift(&self, dx: i64, dy: i64) -> Option<Rect> {
        let to = |v: i32, d: i64| i64::from(v).checked_add(d).and_then(|n| i32::try_from(n).ok());
        Some(Rect(to(self.0, dx)?, to(self.1, dy)?, to(self.2, dx)?, to(self.3, dy)?))
    }
    /// The same place seen from the corner of the screen.
    fn on(&self, screen: &Rect) -> Option<Rect> {
        self.shift(-i64::from(screen.0), -i64::from(screen.1))
    }
    /// Only for black places: it can only get bigger, up to the last number there is.
    fn grow(&self, m: i32) -> Rect {
        Rect(self.0.saturating_sub(m), self.1.saturating_sub(m), self.2.saturating_add(m), self.3.saturating_add(m))
    }
}

/// The parts of `r` that no rectangle in `above` covers.
fn visible_parts(r: Rect, above: &[Rect]) -> Vec<Rect> {
    let mut parts = vec![r];
    for a in above {
        let mut next = Vec::with_capacity(parts.len() + 3);
        for p in parts {
            let c = p.cut(a);
            if c.empty() {
                next.push(p);
                continue;
            }
            next.extend([Rect(p.0, p.1, p.2, c.1), Rect(p.0, c.3, p.2, p.3), Rect(p.0, c.1, c.0, c.3), Rect(c.2, c.1, p.2, c.3)].into_iter().filter(|q| !q.empty()));
        }
        parts = next;
    }
    parts
}

/// Is it known where on the screen this password field is? A field without a place, or with one outside of its window
/// although it claims to be visible, could be anywhere: then the whole window has to be black.
fn password_placed(field: &Rect, window: &Rect, scrolled_away: bool) -> bool {
    !field.empty() && (scrolled_away || !field.cut(window).empty())
}
fn near(a: (i32, i32), b: (i32, i32), slack: i32) -> bool {
    u32::try_from(slack).is_ok_and(|s| a.0.abs_diff(b.0) <= s && a.1.abs_diff(b.1) <= s)
}
/// Runs as administrator, has more rights than we have, or could not be asked. Judged by its own level: when Royal-Swarm
/// itself runs as administrator, such a window is still one that needs the warning.
fn counts_as_admin(own: Option<u32>, target: Option<u32>) -> bool {
    !matches!((own, target), (Some(o), Some(t)) if t <= o && t < HIGH_INTEGRITY)
}

/// 8-bit BGRA, top row first, no padding.
#[derive(Clone)]
pub struct Frame {
    pub w: u32,
    pub h: u32,
    pub px: Vec<u8>,
}

impl Frame {
    /// Paints solid #000000. Runs on the raw pixels, before a picture file exists anywhere.
    pub fn blackout(&mut self, r: Rect) {
        let c = r.cut(&Rect(0, 0, self.w as i32, self.h as i32));
        if c.empty() {
            return;
        }
        for y in c.1 as usize..c.3 as usize {
            let row = y * self.w as usize * 4;
            for p in self.px[row + c.0 as usize * 4..row + c.2 as usize * 4].chunks_exact_mut(4) {
                p.copy_from_slice(&[0, 0, 0, 255]);
            }
        }
    }
    fn all_black(&self) -> bool {
        self.px.chunks_exact(4).all(|p| p[0] == 0 && p[1] == 0 && p[2] == 0)
    }
    /// RGB picture, made smaller when it is wider than `max_w` (every pixel of the source counts, so text stays readable).
    fn to_rgb(&self, max_w: u32) -> (u32, u32, Vec<u8>) {
        let (w, h) = (self.w as usize, self.h as usize);
        if self.w <= max_w {
            return (self.w, self.h, self.px.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0]]).collect());
        }
        let (nw, nh) = (max_w as usize, ((h * max_w as usize) / w).max(1));
        let mut out = Vec::with_capacity(nw * nh * 3);
        for y in 0..nh {
            let (y0, y1) = (y * h / nh, ((y + 1) * h / nh).max(y * h / nh + 1));
            for x in 0..nw {
                let (x0, x1) = (x * w / nw, ((x + 1) * w / nw).max(x * w / nw + 1));
                let mut sum = [0u32; 3];
                for sy in y0..y1 {
                    for p in self.px[(sy * w + x0) * 4..(sy * w + x1) * 4].chunks_exact(4) {
                        sum[0] += u32::from(p[2]);
                        sum[1] += u32::from(p[1]);
                        sum[2] += u32::from(p[0]);
                    }
                }
                let n = ((y1 - y0) * (x1 - x0)) as u32;
                out.extend(sum.map(|s| (s / n) as u8));
            }
        }
        (nw as u32, nh as u32, out)
    }
}

fn encode_png(w: u32, h: u32, rgb: &[u8]) -> Res<Vec<u8>> {
    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, w, h);
    enc.set_color(png::ColorType::Rgb);
    enc.set_depth(png::BitDepth::Eight);
    enc.set_compression(png::Compression::Fast);
    let done = enc.write_header().and_then(|mut wr| wr.write_image_data(rgb));
    match done {
        Ok(()) => Ok(out),
        Err(e) => fail("encode", format!("The picture could not be made: {e}")),
    }
}

/// Did the 240 x 108 area around the target stay the same? A frame of another size never matches.
pub fn patch_matches(before: &Frame, now: &Frame, cx: i32, cy: i32) -> bool {
    let (w, h) = (before.w, before.h);
    let size = w as usize * h as usize * 4;
    if (w, h) != (now.w, now.h) || size == 0 || before.px.len() != size || now.px.len() != size || !Rect(0, 0, w as i32, h as i32).has(cx, cy) {
        return false;
    }
    let (pw, ph) = (PATCH_W.min(w) as i32, PATCH_H.min(h) as i32);
    let x0 = (cx - pw / 2).clamp(0, w as i32 - pw) as usize;
    let y0 = (cy - ph / 2).clamp(0, h as i32 - ph) as usize;
    let limit = (f64::from(pw) * f64::from(ph) * PATCH_MAX_CHANGED) as usize;
    let mut changed = 0;
    for y in y0..y0 + ph as usize {
        let (a, b) = ((y * w as usize + x0) * 4, (y * w as usize + x0 + pw as usize) * 4);
        for (p, q) in before.px[a..b].chunks_exact(4).zip(now.px[a..b].chunks_exact(4)) {
            let d: u32 = (0..3).map(|i| u32::from(p[i].abs_diff(q[i]))).sum();
            changed += usize::from(d > PATCH_L1);
        }
    }
    changed <= limit
}

/// Compare only visible pixels of the target. A mask appearing or disappearing proves nothing.
fn frame_change(old: &Frame, old_black: &[Rect], new: &Frame, black: &[Rect], area: Rect) -> Option<u32> {
    let size = old.w as usize * old.h as usize * 4;
    if size == 0 || (old.w, old.h) != (new.w, new.h) || old.px.len() != size || new.px.len() != size {
        return None;
    }
    let area = area.cut(&Rect(0, 0, old.w as i32, old.h as i32));
    let masks: Vec<_> = old_black.iter().chain(black).copied().collect();
    let mut changed = 0;
    if !area.empty() {
        for r in visible_parts(area, &masks) {
            for y in r.1..r.3 {
                let row = y as usize * old.w as usize;
                for x in r.0..r.2 {
                    let i = (row + x as usize) * 4;
                    let diff: u32 = (i..i + 3).map(|j| u32::from(old.px[j].abs_diff(new.px[j]))).sum();
                    changed += u32::from(diff > PATCH_L1);
                }
            }
        }
    }
    Some(changed)
}

// ==== What must never be in a picture ====

const SECRET_PROCESSES: &[&str] = &[
    "1password", "bitwarden", "keepass", "keepassxc", "dashlane", "lastpass", "protonpass", "proton pass", "nordpass", "enpass", "roboform",
    "credentialuibroker", "consent", "logonui", "securityhealthui",
];
const SECRET_TITLES: &[&str] = &[
    "1password", "bitwarden", "keepass", "dashlane", "lastpass", "proton pass", "nordpass", "enpass", "windows security", "windows-sicherheit",
    "user account control", "benutzerkontensteuerung",
];
/// Password managers and Windows sign-in prompts. A program whose name could not be read counts as one.
pub fn is_secret_window(process: &str, title: &str) -> bool {
    let p = process.to_ascii_lowercase();
    let p = p.strip_suffix(".exe").unwrap_or(&p);
    let t = title.to_lowercase();
    p.is_empty() || SECRET_PROCESSES.iter().any(|s| p.starts_with(s)) || SECRET_TITLES.iter().any(|s| t.contains(s))
}

// ==== Tickets ====

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Action {
    Click { x: i32, y: i32, button: String, count: u8 },
    Move { x: i32, y: i32 },
    Drag { x: i32, y: i32, x2: i32, y2: i32 },
    Stroke { points: Vec<(i32, i32)> },
    Scroll { dx: i32, dy: i32, x: Option<i32>, y: Option<i32> },
    Type { text: String },
    Press { combo: String },
    Focus { title: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
struct Ticket {
    #[serde(default)]
    expect: Vec<Option<Expect>>,
    v: u32,
    kind: String,
    nonce: String,
    iat: u64,
    exp: u64,
    action: Option<Action>,
    #[serde(default)]
    capture_id: String,
    #[serde(default)]
    hwnd: String,
    rect: Option<Rect>,
    /// A person approved exactly this step (not a group of safe steps).
    #[serde(default)]
    confirmed: bool,
    /// The card showed the red warning.
    #[serde(default)]
    sensitive: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct Expect {
    name: String,
    role: String,
    rect: Rect,
}

fn control_name(name: &str) -> String {
    clean_control_name(name, 60)
}

fn clean_control_name(name: &str, limit: usize) -> String {
    let mut control = false;
    let clean: String = name.chars().filter_map(|c| {
        let previous = control;
        control = c.is_control();
        if control { (!previous).then_some(' ') } else { Some(c) }
    }).collect();
    let edge = |c: char| c.is_whitespace() || c == '\u{feff}';
    clean.trim_matches(edge).chars().take(limit).collect::<String>().trim_end_matches(edge).to_string()
}

/// Movement after the initial press. Reserve one rounding step per segment to retain every vertex.
fn stroke_path(points: &[(i32, i32)]) -> Res<Vec<(i32, i32)>> {
    if !(2..=64).contains(&points.len()) {
        return fail("invalid_args", "A stroke needs 2 to 64 points.");
    }
    let distance = |pair: &[(i32, i32)]| {
        let (a, b) = (pair[0], pair[1]);
        (f64::from(b.0) - f64::from(a.0)).hypot(f64::from(b.1) - f64::from(a.1))
    };
    let length: f64 = points.windows(2).map(distance).sum();
    let step = (length / (400 - (points.len() - 1)) as f64).max(4.0);
    let mut out = Vec::new();
    for pair in points.windows(2) {
        let n = (distance(pair) / step).ceil().max(1.0) as u32;
        for i in 1..=n {
            let lerp = |a: i32, b: i32| (a as f64 + (b as f64 - a as f64) * i as f64 / n as f64).round() as i32;
            out.push((lerp(pair[0].0, pair[1].0), lerp(pair[0].1, pair[1].1)));
        }
    }
    Ok(out)
}

fn may_escape(front: bool, last_esc_ms: u64, now: u64, modifiers_up: bool) -> bool {
    front && modifiers_up && (last_esc_ms == 0 || now.saturating_sub(last_esc_ms) >= 1000)
}

fn one_by_one(chunks: Vec<Vec<u16>>) -> Vec<Vec<u16>> {
    char::decode_utf16(chunks.into_iter().flatten())
        .map(|c| c.expect("typed_text produces valid UTF-16").encode_utf16(&mut [0; 2]).to_vec())
        .collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

/// HMAC-SHA256 (RFC 2104).
fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let inner = Sha256::new().chain_update(k.map(|b| b ^ 0x36)).chain_update(msg).finalize();
    Sha256::new().chain_update(k.map(|b| b ^ 0x5c)).chain_update(inner).finalize().into()
}

/// Signature, kind, age, and one use only. Everything that is not exactly right is refused.
fn open_ticket(key: Option<&str>, used: &mut HashMap<String, u64>, payload: &str, sig: &str, kind: &str, now: u64, last_stop: u64) -> Res<Ticket> {
    let bad = || SkyError { code: "ticket", message: "This step was not approved by Royal-Swarm, or its approval is over.".into() };
    let key = key.and_then(unhex).filter(|k| k.len() == 32).ok_or_else(bad)?;
    let sig = unhex(sig).filter(|s| s.len() == 32).ok_or_else(bad)?;
    let want = hmac_sha256(&key, payload.as_bytes());
    if want.iter().zip(&sig).fold(0u8, |d, (a, b)| d | (a ^ b)) != 0 {
        return Err(bad());
    }
    let t: Ticket = serde_json::from_str(payload).map_err(|_| bad())?;
    let fresh = t.iat <= now + 2000 && t.exp > now && t.exp > t.iat && t.exp - t.iat <= 20_000 && t.iat > last_stop;
    if t.v != 1 || t.kind != kind || t.nonce.len() != 32 || !fresh {
        return Err(bad());
    }
    used.retain(|_, exp| *exp > now);
    if used.insert(t.nonce.clone(), t.exp).is_some() {
        return Err(bad());
    }
    Ok(t)
}

// ==== Double Esc ====

/// Two presses of Esc within 400 ms. Holding the key repeats it: only a press after a release counts.
#[derive(Default)]
pub struct EscTwice {
    down: bool,
    last: Option<u64>,
}
impl EscTwice {
    /// Feed every key event; true = stop now. Any other key in between starts over.
    pub fn key(&mut self, is_esc: bool, pressed: bool, at_ms: u64) -> bool {
        if !is_esc {
            if pressed {
                self.last = None;
            }
            return false;
        }
        if !pressed {
            self.down = false;
            return false;
        }
        if std::mem::replace(&mut self.down, true) {
            return false;
        }
        let hit = self.last.is_some_and(|t| at_ms.saturating_sub(t) <= ESC_WINDOW_MS);
        self.last = if hit { None } else { Some(at_ms) };
        hit
    }
}

/// The user's own key or mouse button while a step runs means: hands off.
fn is_takeover(driving: bool, since_ms: u64, now: u64, own_or_injected: bool) -> bool {
    driving && !own_or_injected && now.saturating_sub(since_ms) > TAKEOVER_GRACE_MS
}

// ==== Text and keys ====

/// UTF-16 in pieces of at most 32 units. A surrogate pair is never cut in half. Enter, Tab and other control characters
/// are keys that send or move on, not text: the server makes steps of their own out of them, here they are refused.
fn typed_text(text: &str) -> Res<Vec<Vec<u16>>> {
    if text.chars().any(char::is_control) {
        return fail("text_keys", "Enter and Tab are steps of their own, so this text was not typed.");
    }
    let mut out: Vec<Vec<u16>> = vec![vec![]];
    for c in text.chars() {
        let mut b = [0u16; 2];
        let units = c.encode_utf16(&mut b);
        if out.last().is_some_and(|l| l.len() + units.len() > TYPE_CHUNK) {
            out.push(vec![]);
        }
        if let Some(l) = out.last_mut() {
            l.extend_from_slice(units);
        }
    }
    out.retain(|c| !c.is_empty());
    Ok(out)
}

/// Keys that only move around: they may go to a window with a password field without the red warning. The same list as
/// NAV_KEYS in server/royal_sky_safety.mjs (a test compares them).
const NAV_KEYS: &[&str] = &[
    "up", "down", "left", "right", "pageup", "pagedown", "home", "end", "esc", "tab", "shift+tab", "ctrl+tab", "ctrl+shift+tab", "ctrl+c", "ctrl+a", "ctrl+f",
    "ctrl+equal", "ctrl+minus", "ctrl+0", "alt+left", "alt+right",
];

/// "ctrl+shift+enter" -> virtual key codes in press order, with the extended-key flag. None = not a key we send.
fn combo_keys(combo: &str) -> Option<Vec<(u16, bool)>> {
    combo
        .split('+')
        .map(|k| {
            let b = k.as_bytes();
            Some(match k {
                "ctrl" => (0x11, false),
                "alt" => (0x12, false),
                "shift" => (0x10, false),
                "win" => (0x5B, true),
                "enter" => (0x0D, false),
                "esc" => (0x1B, false),
                "tab" => (0x09, false),
                "space" => (0x20, false),
                "backspace" => (0x08, false),
                "pageup" => (0x21, true),
                "pagedown" => (0x22, true),
                "end" => (0x23, true),
                "home" => (0x24, true),
                "left" => (0x25, true),
                "up" => (0x26, true),
                "right" => (0x27, true),
                "down" => (0x28, true),
                "printscreen" => (0x2C, true),
                "insert" => (0x2D, true),
                "del" => (0x2E, true),
                "semicolon" => (0xBA, false),
                "equal" | "plus" => (0xBB, false),
                "comma" => (0xBC, false),
                "minus" => (0xBD, false),
                "period" => (0xBE, false),
                "slash" => (0xBF, false),
                "backquote" => (0xC0, false),
                "bracketleft" => (0xDB, false),
                "backslash" => (0xDC, false),
                "bracketright" => (0xDD, false),
                "quote" => (0xDE, false),
                _ if b.len() == 1 && b[0].is_ascii_lowercase() => (u16::from(b[0].to_ascii_uppercase()), false),
                _ if b.len() == 1 && b[0].is_ascii_digit() => (u16::from(b[0]), false),
                _ => match k.strip_prefix('f').and_then(|n| n.parse::<u16>().ok()) {
                    Some(n @ 1..=24) => (0x6F + n, false),
                    _ => return None,
                },
            })
        })
        .collect()
}

// ==== What the page gets ====

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeenWindow {
    hwnd: String,
    title: String,
    process: String,
    rect: Rect,
    elevated: bool,
    own: bool,
    /// The desktop itself or a taskbar: a click there can start anything.
    desktop: bool,
}
#[derive(Debug, Clone, Serialize)]
pub struct SeenElement {
    name: String,
    role: &'static str,
    rect: Rect,
    enabled: bool,
    password: bool,
}
#[derive(Debug, Clone, Serialize)]
pub struct Blackout {
    rect: Rect,
    /// "password_manager" | "password_field" | "not_checked" | "own_window"
    reason: &'static str,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Look {
    capture_id: String,
    width: u32,
    height: u32,
    windows: Vec<SeenWindow>,
    target_hwnd: String,
    elements: Vec<SeenElement>,
    elements_ok: bool,
    /// None = not known: the server treats that like a password field.
    focus_password: Option<bool>,
    redacted: usize,
    redactions: Vec<Blackout>,
    image: Option<String>,
    source: &'static str,
    took_ms: u64,
    changed_px: Option<u32>,
}

// ==== Commands ====

/// Second lock behind the capability file: only Royal-Swarm's own page and its pop-outs.
fn only_page(caller: &Webview) -> Res<()> {
    if caller.label() == "main" || caller.label().starts_with("popout-") {
        Ok(())
    } else {
        fail("caller", "Only the Royal-Swarm window can use Royal-Sky.")
    }
}
fn stopped<T>() -> Res<T> {
    fail("stopped", "Stopped.")
}

/// The real graphics cards of this PC, the software renderer last.
#[tauri::command(async)]
pub fn detect_gpu_adapters(webview: Webview) -> Res<Vec<GpuAdapter>> {
    only_page(&webview)?;
    #[cfg(windows)]
    return win::gpu_adapters();
    #[cfg(not(windows))]
    Ok(vec![])
}

/// One still picture of the screen the target window is on, with every secret painted black first.
#[tauri::command(async)]
pub fn sky_capture(webview: Webview, sky: tauri::State<'_, RoyalSky>, max_width: Option<u32>) -> Res<Look> {
    only_page(&webview)?;
    #[cfg(windows)]
    return win::capture(&sky, max_width.unwrap_or(2560).clamp(640, 5120));
    #[cfg(not(windows))]
    {
        let _ = (sky, max_width);
        fail("platform", "Royal-Sky needs Windows 10 or 11.")
    }
}

/// Windows and controls again, without a new picture (right before an approval).
#[tauri::command(async)]
pub fn sky_observe(webview: Webview, sky: tauri::State<'_, RoyalSky>) -> Res<Look> {
    only_page(&webview)?;
    #[cfg(windows)]
    return win::observe(&sky);
    #[cfg(not(windows))]
    {
        let _ = sky;
        fail("platform", "Royal-Sky needs Windows 10 or 11.")
    }
}

/// Carries out one step. `payload` and `sig` come from the server, exactly as it signed them.
#[tauri::command(async)]
pub fn sky_execute(webview: Webview, sky: tauri::State<'_, RoyalSky>, payload: String, sig: String) -> Res<()> {
    only_page(&webview)?;
    let run = Run::begin(); // before the ticket: a stop from here on ends this step, also after a Resume
    run.check()?;
    let ticket = take_ticket(&sky, &payload, &sig, "action")?;
    #[cfg(windows)]
    {
        win::ensure_guard(webview.app_handle(), &sky, true)?;
        win::execute(&sky, run, &ticket)
    }
    #[cfg(not(windows))]
    {
        let _ = ticket;
        fail("platform", "Royal-Sky needs Windows 10 or 11.")
    }
}
fn take_ticket(sky: &RoyalSky, payload: &str, sig: &str, kind: &str) -> Res<Ticket> {
    let key = sky.key.lock().ok().and_then(|k| k.clone());
    let Ok(mut used) = sky.used.lock() else { return fail("ticket", "Royal-Sky is not ready.") };
    open_ticket(key.as_deref(), &mut used, payload, sig, kind, now_ms(), LAST_STOP.load(Ordering::SeqCst))
}

/// The emergency stop of the page. Needs no ticket and never fails.
#[tauri::command(async)]
pub fn sky_stop(sky: tauri::State<'_, RoyalSky>) {
    stop_now();
    if let Ok(mut f) = sky.frame.lock() {
        f.take();
    }
}

/// Clears the stop flag. Needs a ticket of the server that was signed after the stop.
#[tauri::command(async)]
pub fn sky_resume(webview: Webview, sky: tauri::State<'_, RoyalSky>, payload: String, sig: String) -> Res<()> {
    only_page(&webview)?;
    let gen = STOP_GEN.load(Ordering::SeqCst);
    take_ticket(&sky, &payload, &sig, "resume")?;
    clear_stop(gen)
}

/// The double-Esc listener: on while Approve Each is on. true = it runs. Off also ends a step that is still running.
#[tauri::command(async)]
pub fn sky_guard(webview: Webview, sky: tauri::State<'_, RoyalSky>, on: bool) -> Res<bool> {
    only_page(&webview)?;
    #[cfg(windows)]
    {
        if on {
            win::ensure_guard(webview.app_handle(), &sky, false)?;
        } else if let Ok(mut g) = sky.guard.lock() {
            cancel_running(); // inside the lock: a step that begins now has to set up its own listener first
            g.take();
        } else {
            cancel_running();
        }
        Ok(on)
    }
    #[cfg(not(windows))]
    {
        let _ = (sky, on);
        Ok(false)
    }
}

/// Tells the local server about a stop that came from the keyboard, over the connection the shell already has. The server
/// may be busy for a moment, so it is tried a few times. The shell itself has stopped long before this.
#[cfg(windows)]
fn report_stop(app: &AppHandle, reason: &str) {
    try_again(REPORT_TRIES, REPORT_PAUSE, || {
        let to = app.try_state::<crate::Shell>().and_then(|s| s.endpoint.lock().ok().and_then(|g| g.clone()));
        to.is_some_and(|(port, token)| post_stop(port, &token, reason))
    });
}
#[cfg_attr(not(windows), allow(dead_code))]
fn try_again(tries: u32, wait: Duration, mut once: impl FnMut() -> bool) -> bool {
    (0..tries).any(|i| {
        if i > 0 {
            std::thread::sleep(wait);
        }
        once()
    })
}
/// true = the server said that it has stopped.
#[cfg_attr(not(windows), allow(dead_code))]
fn post_stop(port: u16, token: &str, reason: &str) -> bool {
    use std::io::{Read, Write};
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&std::net::SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(500)) else { return false };
    let _ = s.set_write_timeout(Some(Duration::from_millis(500)));
    let _ = s.set_read_timeout(Some(Duration::from_millis(1000)));
    let body = format!("{{\"reason\":\"{reason}\"}}");
    let req = format!(
        "POST /api/royal-sky/stop HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-royalswarm-token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut head = [0u8; 12];
    s.write_all(req.as_bytes()).is_ok() && s.read_exact(&mut head).is_ok() && &head == b"HTTP/1.1 200"
}

#[cfg(windows)]
#[path = "royal_sky_win.rs"]
mod win;

#[cfg(test)]
#[path = "royal_sky_tests.rs"]
mod tests;
