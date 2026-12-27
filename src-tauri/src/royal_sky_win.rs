//! Royal-Sky, the Win32 half of royal_sky.rs: windows, pictures, UI Automation, rights, hooks and input.
//! Every step checks again what the server decided on, right before the input. When something cannot be checked, it fails.

use super::*;
use std::sync::mpsc;
use std::thread::JoinHandle;

use windows::core::{Interface, BOOL, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HMODULE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dwm::{DwmFlush, DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_UNSPECIFIED};
use windows::Win32::Graphics::Dxgi::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Security::{GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, GetCurrentThread, GetCurrentThreadId, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, SetThreadPriority,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, THREAD_PRIORITY_HIGHEST,
};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

/// Marks our own input in dwExtraInfo, so the hooks never take it for the user's hand.
const OWN_INPUT: usize = 0x5253_4B59;
const SCAN_LIMIT: Duration = Duration::from_millis(3500);
const MAX_ELEMENTS: i32 = 512;

// ==== Graphics cards ====

fn wide(s: &[u16]) -> String {
    String::from_utf16_lossy(&s[..s.iter().position(|c| *c == 0).unwrap_or(s.len())])
}
fn os<T>(r: windows::core::Result<T>, code: &'static str, what: &str) -> Res<T> {
    r.map_err(|e| SkyError { code, message: format!("{what} ({:#010x})", e.code().0) })
}

pub fn gpu_adapters() -> Res<Vec<GpuAdapter>> {
    let factory: IDXGIFactory1 = os(unsafe { CreateDXGIFactory1() }, "gpu", "Windows did not list the graphics cards")?;
    let mut out: Vec<GpuAdapter> = vec![];
    for i in 0..32 {
        let Ok(a) = (unsafe { factory.EnumAdapters1(i) }) else { break };
        let Ok(d) = (unsafe { a.GetDesc1() }) else { continue };
        let found = adapter(&wide(&d.Description), d.VendorId, d.DedicatedVideoMemory as u64, d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0);
        if !out.contains(&found) {
            out.push(found);
        }
    }
    out.sort_by_key(|a| (a.software, std::cmp::Reverse(a.vram_mb)));
    Ok(out)
}

// ==== Processes and rights ====

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}
fn process_name(pid: u32) -> String {
    let Ok(h) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else { return String::new() };
    let h = Owned(h);
    let mut buf = [0u16; 1024];
    let mut n = buf.len() as u32;
    if unsafe { QueryFullProcessImageNameW(h.0, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut n) }.is_err() {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..n as usize]).rsplit('\\').next().unwrap_or("").to_string()
}
/// The integrity level (0x2000 normal, 0x3000 administrator, 0x4000 system) of a process. None = could not be read.
fn integrity(process: HANDLE) -> Option<u32> {
    unsafe {
        let mut t = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut t).ok()?;
        let t = Owned(t);
        let mut buf = [0u64; 16]; // u64: aligned for the struct with a pointer inside
        let mut n = 0;
        GetTokenInformation(t.0, TokenIntegrityLevel, Some(buf.as_mut_ptr().cast()), size_of_val(&buf) as u32, &mut n).ok()?;
        let sid = (*buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let count = *GetSidSubAuthorityCount(sid);
        (count > 0).then(|| *GetSidSubAuthority(sid, u32::from(count) - 1))
    }
}
/// UIPI: may we send input to this process? Windows drops input to a higher level silently, so this is asked first.
/// Rights that cannot be read count as higher.
pub fn verify_uipi_target(pid: u32) -> bool {
    let own = integrity(unsafe { GetCurrentProcess() });
    let target = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok().map(Owned).and_then(|h| integrity(h.0));
    matches!((own, target), (Some(o), Some(t)) if t <= o)
}

// ==== Windows on the screen ====

struct Win {
    hwnd: HWND,
    pid: u32,
    title: String,
    class: String,
    process: String,
    rect: Rect,
    own: bool,
    /// Could be the window a command is meant for (has a title, is no tool window, no part of the desktop).
    main: bool,
    /// Hides what is behind it.
    solid: bool,
    elevated: bool,
}
fn pid_of(h: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
    pid
}
fn is_own(h: HWND) -> bool {
    let me = unsafe { GetCurrentProcessId() };
    pid_of(h) == me || pid_of(unsafe { GetAncestor(h, GA_ROOTOWNER) }) == me
}
fn bounds(h: HWND) -> Option<Rect> {
    let mut r = RECT::default();
    unsafe {
        if DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, (&raw mut r).cast(), size_of::<RECT>() as u32).is_err() {
            GetWindowRect(h, &mut r).ok()?;
        }
    }
    let r = Rect(r.left, r.top, r.right, r.bottom);
    (!r.empty()).then_some(r)
}
/// Every visible top-level window, front to back.
fn list_windows() -> Vec<Win> {
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        (*(l.0 as *mut Vec<HWND>)).push(h);
        BOOL(1)
    }
    let mut all: Vec<HWND> = vec![];
    let _ = unsafe { EnumWindows(Some(each), LPARAM(&raw mut all as isize)) };
    let mut names: HashMap<u32, (String, bool)> = HashMap::new();
    all.into_iter()
        .filter_map(|hwnd| unsafe {
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return None;
            }
            let mut cloaked = 0u32;
            let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4);
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let layered = ex & WS_EX_LAYERED.0 != 0;
            if cloaked != 0 || (layered && ex & WS_EX_TRANSPARENT.0 != 0) {
                return None; // on another desktop, or a see-through layer that lets clicks pass
            }
            let rect = bounds(hwnd)?;
            let mut buf = [0u16; 512];
            let n = GetWindowTextW(hwnd, &mut buf).max(0) as usize;
            let title = String::from_utf16_lossy(&buf[..n]);
            let n = GetClassNameW(hwnd, &mut buf).max(0) as usize;
            let class = String::from_utf16_lossy(&buf[..n]);
            let pid = pid_of(hwnd);
            let (process, elevated) = names.entry(pid).or_insert_with(|| (process_name(pid), !verify_uipi_target(pid))).clone();
            let desktop = matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd");
            let own = is_own(hwnd);
            let main = !own && !desktop && !title.is_empty() && ex & WS_EX_TOOLWINDOW.0 == 0;
            Some(Win { hwnd, pid, title, class, process, rect, own, main, solid: !layered, elevated })
        })
        .collect()
}
fn id_of(h: HWND) -> String {
    (h.0 as usize).to_string()
}
fn hwnd_of(id: &str) -> Option<HWND> {
    id.parse::<usize>().ok().filter(|v| *v != 0).map(|v| HWND(v as *mut _))
}
fn root_at(x: i32, y: i32) -> HWND {
    unsafe { GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) }
}
fn monitor_rect(h: Option<HWND>) -> Res<(HMONITOR, Rect)> {
    unsafe {
        let m = match h {
            Some(h) => MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST),
            None => MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY),
        };
        let mut i = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(m, &mut i).as_bool() {
            return fail("capture", "The screen could not be found.");
        }
        Ok((m, Rect(i.rcMonitor.left, i.rcMonitor.top, i.rcMonitor.right, i.rcMonitor.bottom)))
    }
}

// ==== Our own window stays out of the picture ====

/// Hides our windows from screen capture (not from the user) and puts the old setting back when dropped.
struct SelfHidden(Vec<(HWND, u32)>);
impl SelfHidden {
    fn new(windows: &[Win], screen: &Rect) -> Self {
        let me = unsafe { GetCurrentProcessId() };
        let mut done = vec![];
        for w in windows.iter().filter(|w| w.own && w.pid == me && !w.rect.cut(screen).empty()) {
            let mut old = 0;
            unsafe {
                if GetWindowDisplayAffinity(w.hwnd, &mut old).is_ok() && old != WDA_EXCLUDEFROMCAPTURE.0 && SetWindowDisplayAffinity(w.hwnd, WDA_EXCLUDEFROMCAPTURE).is_ok() {
                    done.push((w.hwnd, old));
                }
            }
        }
        if !done.is_empty() {
            for _ in 0..2 {
                let _ = unsafe { DwmFlush() }; // the picture without us must have reached the screen
            }
        }
        Self(done)
    }
}
impl Drop for SelfHidden {
    fn drop(&mut self) {
        for (h, old) in &self.0 {
            let _ = unsafe { SetWindowDisplayAffinity(*h, WINDOW_DISPLAY_AFFINITY(*old)) };
        }
    }
}

// ==== The picture ====

/// Desktop Duplication: one frame of one monitor.
fn grab_dxgi(monitor: HMONITOR, size: &Rect) -> windows::core::Result<Option<Frame>> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
        for a in 0..16 {
            let Ok(adapter) = factory.EnumAdapters1(a) else { break };
            for o in 0..16 {
                let Ok(output) = adapter.EnumOutputs(o) else { break };
                let d = output.GetDesc()?;
                if d.Monitor != monitor {
                    continue;
                }
                if d.Rotation != DXGI_MODE_ROTATION_IDENTITY && d.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED {
                    return Ok(None); // a turned screen: GDI gives it upright
                }
                let (mut device, mut ctx) = (None, None);
                D3D11CreateDevice(&adapter, D3D_DRIVER_TYPE_UNKNOWN, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut device), None, Some(&mut ctx))?;
                let (Some(device), Some(ctx)) = (device, ctx) else { return Ok(None) };
                let dup = output.cast::<IDXGIOutput1>()?.DuplicateOutput(&device)?;
                for _ in 0..6 {
                    let (mut info, mut res) = (DXGI_OUTDUPL_FRAME_INFO::default(), None);
                    match dup.AcquireNextFrame(150, &mut info, &mut res) {
                        Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => continue,
                        r => r?,
                    }
                    let Some(tex) = res.filter(|_| info.LastPresentTime != 0).and_then(|r| r.cast::<ID3D11Texture2D>().ok()) else {
                        dup.ReleaseFrame()?; // only the mouse moved
                        continue;
                    };
                    let frame = read_texture(&device, &ctx, &tex);
                    let _ = dup.ReleaseFrame();
                    return Ok(frame?.filter(|f| f.w as i32 == size.w() && f.h as i32 == size.h() && !f.all_black()));
                }
                return Ok(None);
            }
        }
        Ok(None)
    }
}
unsafe fn read_texture(device: &ID3D11Device, ctx: &ID3D11DeviceContext, tex: &ID3D11Texture2D) -> windows::core::Result<Option<Frame>> {
    let mut d = D3D11_TEXTURE2D_DESC::default();
    tex.GetDesc(&mut d);
    if d.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
        return Ok(None);
    }
    d.Usage = D3D11_USAGE_STAGING;
    d.BindFlags = 0;
    d.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
    d.MiscFlags = 0;
    let mut copy = None;
    device.CreateTexture2D(&d, None, Some(&mut copy))?;
    let Some(copy) = copy else { return Ok(None) };
    ctx.CopyResource(&copy, tex);
    let mut m = D3D11_MAPPED_SUBRESOURCE::default();
    ctx.Map(&copy, 0, D3D11_MAP_READ, 0, Some(&mut m))?;
    let line = d.Width as usize * 4;
    let mut px = Vec::with_capacity(line * d.Height as usize);
    for y in 0..d.Height as usize {
        px.extend_from_slice(std::slice::from_raw_parts(m.pData.cast::<u8>().add(y * m.RowPitch as usize), line));
    }
    ctx.Unmap(&copy, 0);
    Ok(Some(Frame { w: d.Width, h: d.Height, px }))
}

/// The older way. Works on turned screens, in remote sessions, and while another program holds Desktop Duplication.
fn grab_gdi(r: &Rect) -> Res<Frame> {
    let (w, h) = (r.w(), r.h());
    unsafe {
        let screen = GetDC(None);
        let mem = CreateCompatibleDC(Some(screen));
        let head = BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() };
        let mut bits = std::ptr::null_mut();
        let mut out = fail("capture", "Windows did not give a picture of the screen.");
        if let Ok(bmp) = CreateDIBSection(Some(mem), &BITMAPINFO { bmiHeader: head, ..Default::default() }, DIB_RGB_COLORS, &mut bits, None, 0) {
            let old = SelectObject(mem, bmp.into());
            if BitBlt(mem, 0, 0, w, h, Some(screen), r.0, r.1, SRCCOPY | CAPTUREBLT).is_ok() && !bits.is_null() {
                let _ = GdiFlush();
                out = Ok(Frame { w: w as u32, h: h as u32, px: std::slice::from_raw_parts(bits.cast::<u8>(), w as usize * h as usize * 4).to_vec() });
            }
            SelectObject(mem, old);
            let _ = DeleteObject(bmp.into());
        }
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        out
    }
}
fn grab(monitor: HMONITOR, r: &Rect, windows: &[Win]) -> Res<(Frame, &'static str)> {
    let _hidden = SelfHidden::new(windows, r);
    match grab_dxgi(monitor, r) {
        Ok(Some(f)) => Ok((f, "dxgi")),
        _ => grab_gdi(r).map(|f| (f, "gdi")),
    }
}

// ==== UI Automation ====

#[derive(Default, Clone)]
struct Scan {
    passwords: Vec<Rect>,
    elements: Vec<SeenElement>,
}
struct Com;
impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}
const ROLES: &[(UIA_CONTROLTYPE_ID, &str)] = &[
    (UIA_ButtonControlTypeId, "Button"),
    (UIA_SplitButtonControlTypeId, "SplitButton"),
    (UIA_HyperlinkControlTypeId, "Hyperlink"),
    (UIA_CheckBoxControlTypeId, "CheckBox"),
    (UIA_RadioButtonControlTypeId, "RadioButton"),
    (UIA_ComboBoxControlTypeId, "ComboBox"),
    (UIA_EditControlTypeId, "Edit"),
    (UIA_DocumentControlTypeId, "Document"),
    (UIA_ListItemControlTypeId, "ListItem"),
    (UIA_MenuItemControlTypeId, "MenuItem"),
    (UIA_TabItemControlTypeId, "TabItem"),
    (UIA_TreeItemControlTypeId, "TreeItem"),
    (UIA_SliderControlTypeId, "Slider"),
    (UIA_DataItemControlTypeId, "DataItem"),
    (UIA_SpinnerControlTypeId, "Spinner"),
];
/// A client whose calls into another program end by themselves.
fn automation() -> windows::core::Result<IUIAutomation2> {
    unsafe {
        let a: IUIAutomation2 = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        a.SetConnectionTimeout(800)?;
        a.SetTransactionTimeout(1500)?;
        Ok(a)
    }
}
fn scan_window(a: &IUIAutomation2, h: HWND, chromium: bool, with_elements: bool) -> windows::core::Result<Scan> {
    scan_window_with(a, h, chromium, with_elements, true)
}
fn scan_window_with(a: &IUIAutomation2, h: HWND, chromium: bool, with_elements: bool, on_screen_only: bool) -> windows::core::Result<Scan> {
    unsafe {
        let root = a.ElementFromHandle(h)?;
        let cache = a.CreateCacheRequest()?;
        for p in [UIA_NamePropertyId, UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId, UIA_IsEnabledPropertyId, UIA_IsPasswordPropertyId, UIA_IsOffscreenPropertyId] {
            cache.AddProperty(p)?;
        }
        if chromium {
            // A browser builds its tree on the first question. Without the page in it, a password field could be missed.
            let page = a.CreatePropertyCondition(UIA_ControlTypePropertyId, &UIA_DocumentControlTypeId.0.into())?;
            let mut there = false;
            for _ in 0..4 {
                there = root.FindFirst(TreeScope_Descendants, &page).is_ok();
                if there {
                    break;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            if !there {
                return Err(windows::core::Error::empty());
            }
        }
        let rect_of = |e: &IUIAutomationElement| e.CachedBoundingRectangle().map(|r| Rect(r.left, r.top, r.right, r.bottom));
        let mut out = Scan::default();
        let secret = a.CreatePropertyCondition(UIA_IsPasswordPropertyId, &true.into())?;
        let list = root.FindAllBuildCache(TreeScope_Subtree, &secret, &cache)?;
        for i in 0..list.Length()? {
            let r = rect_of(&list.GetElement(i)?)?;
            out.passwords.push(r); // also an empty one: it means "this window has a password field"
        }
        if with_elements {
            let mut any = a.CreatePropertyCondition(UIA_ControlTypePropertyId, &ROLES[0].0 .0.into())?;
            for (id, _) in &ROLES[1..] {
                any = a.CreateOrCondition(&any, &a.CreatePropertyCondition(UIA_ControlTypePropertyId, &id.0.into())?)?;
            }
            if on_screen_only {
                any = a.CreateAndCondition(&a.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &false.into())?, &any)?;
            }
            let list = root.FindAllBuildCache(TreeScope_Descendants, &any, &cache)?;
            for i in 0..list.Length()?.min(MAX_ELEMENTS) {
                let e = list.GetElement(i)?;
                let rect = rect_of(&e)?;
                if rect.empty() {
                    continue;
                }
                let kind = e.CachedControlType()?;
                let password = e.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(true);
                let name = if password { String::new() } else { e.CachedName().map(|n| n.to_string()).unwrap_or_default() };
                out.elements.push(SeenElement {
                    name: name.chars().take(160).collect(),
                    role: ROLES.iter().find(|(id, _)| *id == kind).map_or("Control", |(_, n)| n),
                    rect,
                    enabled: e.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(false),
                    password,
                });
            }
        }
        Ok(out)
    }
}
/// Scans windows on a thread of its own: a program that hangs can never hang us. A window without an answer is missing.
fn scan_all(jobs: Vec<(usize, bool, bool)>) -> HashMap<usize, Scan> {
    let (tx, rx) = mpsc::channel();
    let n = jobs.len();
    std::thread::spawn(move || {
        if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
            return;
        }
        let _com = Com;
        let Ok(a) = automation() else { return };
        for (h, chromium, elements) in jobs {
            if tx.send((h, scan_window(&a, HWND(h as *mut _), chromium, elements).ok())).is_err() {
                return; // nobody waits any more
            }
        }
    });
    let end = Instant::now() + SCAN_LIMIT;
    let mut out = HashMap::new();
    for _ in 0..n {
        match rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
            Ok((h, Some(s))) => drop(out.insert(h, s)),
            Ok((_, None)) => {}
            Err(_) => break,
        }
    }
    out
}
/// Is the control with the keyboard a password field? None = could not be asked.
fn focus_is_password() -> Option<bool> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
            return;
        }
        let _com = Com;
        let r = automation().and_then(|a| unsafe { a.GetFocusedElement()?.CurrentIsPassword() });
        let _ = tx.send(r.ok().map(|b| b.as_bool()));
    });
    rx.recv_timeout(Duration::from_millis(1500)).ok().flatten()
}

// ==== Look: windows, controls and blackout ====

struct Seen {
    windows: Vec<Win>,
    target: Option<usize>,
    scans: HashMap<usize, Scan>,
}
fn same_layout(a: &[Win], b: &[Win]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.hwnd == y.hwnd && x.rect == y.rect)
}
fn is_chromium(w: &Win) -> bool {
    w.class.starts_with("Chrome_WidgetWin")
}
/// Which windows show at least one pixel on this screen: (index, visible parts in screen coordinates).
fn shown_parts(windows: &[Win], screen: &Rect) -> Vec<(usize, Vec<Rect>)> {
    let mut above: Vec<Rect> = vec![];
    let mut out = vec![];
    for (i, w) in windows.iter().enumerate() {
        if w.own {
            continue; // left out of the picture, so it hides nothing
        }
        let r = w.rect.cut(screen);
        if r.empty() {
            continue;
        }
        let parts = visible_parts(r, &above);
        if !parts.is_empty() {
            out.push((i, parts));
        }
        if w.solid {
            above.push(r);
        }
    }
    out
}
fn see(windows: Vec<Win>, screen: &Rect) -> Seen {
    let target = windows.iter().position(|w| w.main);
    let jobs = shown_parts(&windows, screen)
        .into_iter()
        .filter(|(i, _)| !is_secret_window(&windows[*i].process, &windows[*i].title))
        .map(|(i, _)| (windows[i].hwnd.0 as usize, is_chromium(&windows[i]), Some(i) == target))
        .collect::<Vec<_>>();
    // The target first: it matters most when time runs out.
    let (mut first, rest): (Vec<_>, Vec<_>) = jobs.into_iter().partition(|j| j.2);
    first.extend(rest);
    let scans = scan_all(first);
    Seen { windows, target, scans }
}
/// Everything that must be black, in screen coordinates.
fn blackouts(seen: &Seen, screen: &Rect) -> Vec<Blackout> {
    let mut out = vec![];
    for (i, parts) in shown_parts(&seen.windows, screen) {
        let w = &seen.windows[i];
        let mut whole = |reason| out.extend(parts.iter().map(|r| Blackout { rect: *r, reason }));
        if is_secret_window(&w.process, &w.title) {
            whole("password_manager");
            continue;
        }
        match seen.scans.get(&(w.hwnd.0 as usize)) {
            None => whole("not_checked"),
            Some(s) => {
                for p in &s.passwords {
                    let r = p.grow(PASSWORD_MARGIN);
                    out.extend(parts.iter().map(|q| r.cut(q)).filter(|c| !p.empty() && !c.empty()).map(|rect| Blackout { rect, reason: "password_field" }));
                }
            }
        }
    }
    out
}

fn look_of(seen: &Seen, id: &str, screen: &Rect, black: Vec<Blackout>, image: Option<String>, source: &'static str, t0: Instant) -> Look {
    let (dx, dy) = (-screen.0, -screen.1);
    let target = seen.target.map(|i| &seen.windows[i]);
    let scan = target.and_then(|w| seen.scans.get(&(w.hwnd.0 as usize)));
    let in_front = target.is_some_and(|w| unsafe { GetForegroundWindow() } == w.hwnd);
    // A fully read window without any password field cannot have the focus in one.
    let focus_password = match scan {
        Some(s) if s.passwords.is_empty() => Some(false),
        _ if in_front => focus_is_password(),
        _ => None,
    };
    Look {
        capture_id: id.to_string(),
        width: screen.w() as u32,
        height: screen.h() as u32,
        windows: seen
            .windows
            .iter()
            .filter(|w| !w.rect.cut(screen).empty())
            .take(80)
            .map(|w| SeenWindow { hwnd: id_of(w.hwnd), title: w.title.clone(), process: w.process.clone(), rect: w.rect.shift(dx, dy), elevated: w.elevated, own: w.own })
            .collect(),
        target_hwnd: target.map(|w| id_of(w.hwnd)).unwrap_or_default(),
        elements: scan.map(|s| s.elements.iter().map(|e| SeenElement { rect: e.rect.shift(dx, dy), ..e.clone() }).collect()).unwrap_or_default(),
        elements_ok: scan.is_some(),
        focus_password,
        redacted: black.len(),
        redactions: black.into_iter().map(|b| Blackout { rect: b.rect.shift(dx, dy), ..b }).collect(),
        image,
        source,
        took_ms: t0.elapsed().as_millis() as u64,
    }
}

pub fn capture(sky: &RoyalSky, max_w: u32) -> Res<Look> {
    let Ok(_one) = sky.busy.try_lock() else { return fail("busy", "Royal-Sky is still busy with the last step.") };
    let t0 = Instant::now();
    for _ in 0..3 {
        let windows = list_windows();
        let target = windows.iter().find(|w| w.main).map(|w| w.hwnd);
        let (monitor, screen) = monitor_rect(target.or_else(|| windows.iter().find(|w| w.own).map(|w| w.hwnd)))?;
        let before = see(windows, &screen);
        let (mut frame, source) = grab(monitor, &screen, &before.windows)?;
        // A password field that appeared or left while the picture was taken is found by one of the two looks.
        let after = see(list_windows(), &screen);
        if !same_layout(&before.windows, &after.windows) {
            continue;
        }
        let mut black = blackouts(&after, &screen);
        for b in blackouts(&before, &screen) {
            if !black.iter().any(|x| x.rect == b.rect) {
                black.push(b);
            }
        }
        let rects: Vec<Rect> = black.iter().map(|b| b.rect.shift(-screen.0, -screen.1)).collect();
        rects.iter().for_each(|r| frame.blackout(*r)); // SKY-02: before encode_png(), and before the frame is kept
        let (w, h, rgb) = frame.to_rgb(max_w);
        let image = format!("data:image/png;base64,{}", crate::native_browser::base64(&encode_png(w, h, &rgb)?));
        let id = crate::random_token()[..24].to_string();
        let look = look_of(&after, &id, &screen, black, Some(image), source, t0);
        if let Ok(mut f) = sky.frame.lock() {
            *f = Some(KeptFrame { id, rect: screen, frame, black: rects });
        }
        return Ok(look);
    }
    fail("moving", "The windows on the screen keep moving. Please try again.")
}

pub fn observe(sky: &RoyalSky) -> Res<Look> {
    let Ok(_one) = sky.busy.try_lock() else { return fail("busy", "Royal-Sky is still busy with the last step.") };
    let t0 = Instant::now();
    let Some((id, screen)) = sky.frame.lock().ok().and_then(|f| f.as_ref().map(|k| (k.id.clone(), k.rect))) else { return fail("no_picture", "Take a picture of the screen first.") };
    let windows = list_windows();
    if let Some(w) = windows.iter().find(|w| w.main) {
        if monitor_rect(Some(w.hwnd))?.1 != screen {
            return fail("no_picture", "The window is on another screen now. Take a new picture.");
        }
    }
    let seen = see(windows, &screen);
    let black = blackouts(&seen, &screen);
    Ok(look_of(&seen, &id, &screen, black, None, "none", t0))
}

// ==== Double Esc and hands off: two hooks on one message thread ====

static HOOK_TX: Mutex<Option<mpsc::Sender<&'static str>>> = Mutex::new(None);
static ESC: Mutex<EscTwice> = Mutex::new(EscTwice { down: false, last: None });

fn hook_stop(reason: &'static str) {
    stop_now();
    if let Ok(g) = HOOK_TX.try_lock() {
        if let Some(tx) = g.as_ref() {
            let _ = tx.send(reason);
        }
    }
}
unsafe extern "system" fn on_key(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let k = &*(l.0 as *const KBDLLHOOKSTRUCT);
        if k.dwExtraInfo != OWN_INPUT {
            let injected = k.flags.0 & LLKHF_INJECTED.0 != 0;
            let down = matches!(w.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
            let twice = !injected && ESC.try_lock().is_ok_and(|mut e| e.key(k.vkCode == u32::from(VK_ESCAPE.0), down, now_ms()));
            if twice {
                hook_stop("esc");
            } else if down && is_takeover(DRIVING.load(Ordering::SeqCst), DRIVING_SINCE.load(Ordering::SeqCst), now_ms(), injected) {
                hook_stop("takeover");
            }
        }
    }
    CallNextHookEx(None, code, w, l) // the key always reaches its program
}
unsafe extern "system" fn on_mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && matches!(w.0 as u32, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN | WM_MOUSEWHEEL) {
        let m = &*(l.0 as *const MSLLHOOKSTRUCT);
        let own = m.dwExtraInfo == OWN_INPUT || m.flags & LLMHF_INJECTED != 0;
        if is_takeover(DRIVING.load(Ordering::SeqCst), DRIVING_SINCE.load(Ordering::SeqCst), now_ms(), own) {
            hook_stop("takeover");
        }
    }
    CallNextHookEx(None, code, w, l)
}

struct Hook(HHOOK);
impl Drop for Hook {
    fn drop(&mut self) {
        let _ = unsafe { UnhookWindowsHookEx(self.0) };
    }
}
/// The running listener. Dropping it ends its thread, and the thread takes the hooks with it.
pub struct Guard {
    thread_id: u32,
    thread: Option<JoinHandle<()>>,
}
impl Guard {
    pub fn start(report: impl Fn(&'static str) + Send + 'static) -> Res<Self> {
        let (tx, rx) = mpsc::channel::<&'static str>();
        if let (Ok(mut h), Ok(mut e)) = (HOOK_TX.lock(), ESC.lock()) {
            *h = Some(tx);
            *e = EscTwice::default();
        }
        // The network call never runs inside a hook: Windows removes a slow hook without a word.
        std::thread::spawn(move || rx.iter().for_each(|r| report(r)));
        let (ready_tx, ready_rx) = mpsc::channel();
        let thread = std::thread::spawn(move || unsafe {
            let mut msg = MSG::default();
            let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE); // makes the queue, so a quit message is never lost
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
            let module = GetModuleHandleW(None).ok().map(Into::into);
            let hooks = SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module, 0).map(Hook).and_then(|k| Ok((k, SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), module, 0).map(Hook)?)));
            let Ok(_hooks) = hooks else {
                let _ = ready_tx.send(None);
                return;
            };
            let _ = ready_tx.send(Some(GetCurrentThreadId()));
            while GetMessageW(&mut msg, None, 0, 0).0 > 0 {}
        });
        match ready_rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Some(thread_id)) => Ok(Self { thread_id, thread: Some(thread) }),
            _ => {
                if let Ok(mut h) = HOOK_TX.lock() {
                    h.take();
                }
                fail("guard", "The double-Esc stop could not be started, so nothing will be clicked.")
            }
        }
    }
    pub fn alive(&self) -> bool {
        self.thread.as_ref().is_some_and(|t| !t.is_finished())
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        let _ = unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        if let Ok(mut h) = HOOK_TX.lock() {
            h.take(); // ends the reporting thread
        }
    }
}
/// No step runs without a working double Esc.
pub fn ensure_guard(app: &AppHandle, sky: &RoyalSky) -> Res<()> {
    let Ok(mut g) = sky.guard.lock() else { return fail("guard", "The double-Esc stop is not ready.") };
    if g.as_ref().is_some_and(Guard::alive) {
        return Ok(());
    }
    g.take();
    let app = app.clone();
    *g = Some(Guard::start(move |reason| report_stop(&app, reason))?);
    Ok(())
}

// ==== Input ====

struct Driving;
impl Driving {
    fn start() -> Self {
        DRIVING_SINCE.store(now_ms(), Ordering::SeqCst);
        DRIVING.store(true, Ordering::SeqCst);
        Self
    }
}
impl Drop for Driving {
    fn drop(&mut self) {
        DRIVING.store(false, Ordering::SeqCst);
    }
}
fn key_input(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: OWN_INPUT } } }
}
fn mouse_input(dx: i32, dy: i32, data: i32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: OWN_INPUT } } }
}
/// The only place that sends input. The stop flag is looked at right before each batch.
fn send(batch: &[INPUT]) -> Res<()> {
    if STOPPED.load(Ordering::SeqCst) {
        return stopped();
    }
    send_always(batch)
}
fn send_always(batch: &[INPUT]) -> Res<()> {
    if unsafe { SendInput(batch, size_of::<INPUT>() as i32) } as usize == batch.len() {
        Ok(())
    } else {
        fail("refused", "Windows refused the input for this window.")
    }
}
fn move_to(x: i32, y: i32) -> INPUT {
    let (l, t, w, h) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)) };
    // the middle of the pixel, so rounding never lands on its neighbour
    let abs = |v: i32, from: i32, size: i32| ((i64::from(v - from) * 65536 + 32768) / i64::from(size.max(1))) as i32;
    mouse_input(abs(x, l, w), abs(y, t, h), 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)
}
fn pause(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}
/// Waits in small bites, so a stop ends it at once.
fn wait_for(limit_ms: u64, ok: impl Fn() -> bool) -> bool {
    let end = Instant::now() + Duration::from_millis(limit_ms);
    loop {
        if ok() {
            return true;
        }
        if Instant::now() >= end || STOPPED.load(Ordering::SeqCst) {
            return false;
        }
        pause(20);
    }
}
fn bring_to_front(h: HWND) -> Res<()> {
    if unsafe { GetForegroundWindow() } == h {
        return Ok(());
    }
    let _ = unsafe { SetForegroundWindow(h) };
    if !wait_for(700, || unsafe { GetForegroundWindow() } == h) {
        return fail("front", "Windows did not bring the window to the front. Click it once, then try again.");
    }
    pause(80); // the program restores its own focus
    Ok(())
}
/// The window under the point must be the one the user approved.
fn reach(h: HWND, x: i32, y: i32) -> Res<()> {
    if root_at(x, y) != h && is_own(root_at(x, y)) {
        bring_to_front(h)?; // only Royal-Swarm itself is in the way
    }
    if wait_for(400, || root_at(x, y) == h) {
        Ok(())
    } else {
        fail("covered", "Another window is in front of this place now.")
    }
}

pub fn execute(sky: &RoyalSky, t: &Ticket) -> Res<()> {
    let Ok(_one) = sky.busy.try_lock() else { return fail("busy", "Royal-Sky is still busy with the last step.") };
    let (Some(action), Some(rect), Some(h)) = (&t.action, t.rect, hwnd_of(&t.hwnd)) else { return fail("ticket", "This step is not complete.") };
    let _driving = Driving::start();
    // 1. The same window, in the same place, not ours, and with rights we may send input to.
    let screen = {
        let Ok(kept) = sky.frame.lock() else { return fail("no_picture", "Take a picture of the screen first.") };
        match kept.as_ref() {
            Some(k) if k.id == t.capture_id => k.rect,
            _ => return fail("no_picture", "The picture is out of date. Take a new one."),
        }
    };
    if !unsafe { IsWindow(Some(h)).as_bool() && IsWindowVisible(h).as_bool() } || bounds(h).map(|r| r.shift(-screen.0, -screen.1)) != Some(rect) {
        return fail("moved", "The window moved or was closed.");
    }
    if is_own(h) {
        return fail("own", "Royal-Sky never clicks or types into Royal-Swarm itself.");
    }
    if !verify_uipi_target(pid_of(h)) {
        return fail("uipi", "This window runs as administrator. Windows does not let other programs control it.");
    }
    // 2. The place still looks like the picture the user approved.
    let points: Vec<(i32, i32)> = match action {
        Action::Click { x, y, .. } | Action::Move { x, y } => vec![(*x, *y)],
        Action::Drag { x, y, x2, y2 } => vec![(*x, *y), (*x2, *y2)],
        Action::Scroll { x: Some(x), y: Some(y), .. } => vec![(*x, *y)],
        _ => vec![],
    };
    if !points.is_empty() {
        check_drift(sky, &screen, &points)?;
    }
    let abs = |(x, y): (i32, i32)| (x + screen.0, y + screen.1);
    for p in &points {
        let (x, y) = abs(*p);
        reach(h, x, y)?;
    }
    // 3. The input.
    match action {
        Action::Click { button, count, .. } => {
            let (x, y) = abs(points[0]);
            let (down, up) = match button.as_str() {
                "left" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
                "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
                "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
                _ => return fail("ticket", "This mouse button is not known."),
            };
            hands_off_keys()?;
            send(&[move_to(x, y)])?;
            pause(30);
            if root_at(x, y) != h {
                return fail("covered", "Another window is in front of this place now."); // a hover opened something
            }
            let mut batch = vec![];
            for _ in 0..(*count).clamp(1, 2) {
                batch.extend([mouse_input(0, 0, 0, down), mouse_input(0, 0, 0, up)]);
            }
            send(&batch)
        }
        Action::Move { .. } => {
            let (x, y) = abs(points[0]);
            send(&[move_to(x, y)])
        }
        Action::Drag { .. } => {
            let (a, b) = (abs(points[0]), abs(points[1]));
            hands_off_keys()?;
            send(&[move_to(a.0, a.1)])?;
            pause(30);
            send(&[mouse_input(0, 0, 0, MOUSEEVENTF_LEFTDOWN)])?;
            let mut moved = Ok(());
            for i in 1..=20 {
                pause(12);
                moved = send(&[move_to(a.0 + (b.0 - a.0) * i / 20, a.1 + (b.1 - a.1) * i / 20)]);
                if moved.is_err() {
                    break;
                }
            }
            send_always(&[mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP)])?; // also after a stop: a button is never left pressed
            moved
        }
        Action::Scroll { dx, dy, .. } => {
            let (x, y) = match points.first() {
                Some(p) => abs(*p),
                None => {
                    let c = rect.shift(screen.0, screen.1).cut(&screen);
                    ((c.0 + c.2) / 2, (c.1 + c.3) / 2)
                }
            };
            reach(h, x, y)?;
            hands_off_keys()?; // Ctrl + wheel would zoom
            send(&[move_to(x, y)])?;
            pause(20);
            for (total, flag) in [(*dy, MOUSEEVENTF_WHEEL), (*dx, MOUSEEVENTF_HWHEEL)] {
                let mut left = total.clamp(-30 * WHEEL_NOTCH, 30 * WHEEL_NOTCH);
                while left != 0 {
                    let part = left.clamp(-WHEEL_NOTCH, WHEEL_NOTCH);
                    send(&[mouse_input(0, 0, part, flag)])?;
                    left -= part;
                    pause(8);
                }
            }
            Ok(())
        }
        Action::Type { text } => {
            keyboard_ready(h, t)?;
            for chunk in utf16_chunks(text) {
                if unsafe { GetForegroundWindow() } != h {
                    return fail("front", "Another window came to the front, so typing stopped.");
                }
                let mut batch = Vec::with_capacity(chunk.len() * 2);
                for u in chunk {
                    let vk = match u {
                        10 => VK_RETURN.0,
                        9 => VK_TAB.0,
                        _ => 0,
                    };
                    let (scan, flags) = if vk == 0 { (u, KEYEVENTF_UNICODE) } else { (0, KEYBD_EVENT_FLAGS(0)) };
                    batch.extend([key_input(vk, scan, flags), key_input(vk, scan, flags | KEYEVENTF_KEYUP)]);
                }
                send(&batch)?;
                pause(12);
            }
            Ok(())
        }
        Action::Press { combo } => {
            let Some(keys) = combo_keys(combo) else { return fail("ticket", "This key is not known.") };
            keyboard_ready(h, t)?;
            let flag = |ext: bool| if ext { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) };
            // Down and up in one batch: a stop can never leave Ctrl or Alt pressed.
            let mut batch: Vec<INPUT> = keys.iter().map(|(k, e)| key_input(*k, 0, flag(*e))).collect();
            batch.extend(keys.iter().rev().map(|(k, e)| key_input(*k, 0, flag(*e) | KEYEVENTF_KEYUP)));
            send(&batch)
        }
        Action::Focus { .. } => {
            if STOPPED.load(Ordering::SeqCst) {
                return stopped();
            }
            bring_to_front(h)
        }
    }
}
/// SKY-03: a password field only ever gets keys when the user approved exactly this step with its red warning.
fn keyboard_ready(h: HWND, t: &Ticket) -> Res<()> {
    hands_off_keys()?;
    bring_to_front(h)?;
    if focus_is_password() != Some(false) && !(t.sensitive && t.confirmed) {
        return fail("password_focus", "A password field may have the focus. This step needs its own approval.");
    }
    if unsafe { GetForegroundWindow() } != h {
        return fail("front", "Another window came to the front.");
    }
    Ok(())
}
/// A held Ctrl, Alt, Shift or Win would change what our keys mean.
fn hands_off_keys() -> Res<()> {
    let free = || [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN].iter().all(|k| unsafe { GetAsyncKeyState(i32::from(k.0)) } >= 0);
    if wait_for(1200, free) {
        Ok(())
    } else if STOPPED.load(Ordering::SeqCst) {
        stopped()
    } else {
        fail("keys_held", "Please let go of Ctrl, Alt, Shift and the Windows key.")
    }
}
fn check_drift(sky: &RoyalSky, screen: &Rect, points: &[(i32, i32)]) -> Res<()> {
    let windows = list_windows();
    let monitor = unsafe { MonitorFromPoint(POINT { x: screen.0, y: screen.1 }, MONITOR_DEFAULTTONEAREST) };
    let (mut now, _) = grab(monitor, screen, &windows)?;
    let Ok(kept) = sky.frame.lock() else { return fail("no_picture", "Take a picture of the screen first.") };
    let Some(k) = kept.as_ref() else { return fail("no_picture", "Take a picture of the screen first.") };
    k.black.iter().for_each(|r| now.blackout(*r)); // the kept picture has the same places black
    for (x, y) in points {
        if k.black.iter().any(|r| r.has(*x, *y)) {
            return fail("blacked_out", "This place is blacked out in the picture, so it is never clicked.");
        }
        if !patch_matches(&k.frame, &now, *x, *y) {
            return fail("drift", "The screen changed at this place, so nothing was clicked. Take a new picture.");
        }
    }
    Ok(())
}

#[cfg(test)]
pub mod tests_support {
    use super::*;
    use windows::core::w;

    /// A window with a button and a password field, far outside every screen, never active.
    pub fn with_test_window(run: impl FnOnce(usize)) {
        let (tx, rx) = mpsc::channel();
        let t = std::thread::spawn(move || unsafe {
            let make = |class, text, style: WINDOW_STYLE, parent, y| CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, class, text, style, if y == 0 { -20000 } else { 10 }, if y == 0 { -20000 } else { y }, 300, if y == 0 { 200 } else { 30 }, parent, None, None, None).unwrap();
            let top = make(w!("STATIC"), w!("Royal-Sky test"), WS_VISIBLE, None, 0);
            make(w!("BUTTON"), w!("Send it"), WS_CHILD | WS_VISIBLE, Some(top), 10);
            make(w!("EDIT"), w!("hunter2"), WS_CHILD | WS_VISIBLE | WINDOW_STYLE(ES_PASSWORD as u32), Some(top), 60);
            tx.send((top.0 as usize, GetCurrentThreadId())).unwrap();
            let mut m = MSG::default();
            while GetMessageW(&mut m, None, 0, 0).0 > 0 {
                DispatchMessageW(&m);
            }
            let _ = DestroyWindow(top);
        });
        let (h, id) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        run(h);
        let _ = unsafe { PostThreadMessageW(id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        t.join().unwrap();
    }
    /// (number of password fields, [(role, name, password)])
    pub fn scan(h: usize) -> (usize, Vec<(&'static str, String, bool)>) {
        let _com = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok().then_some(Com);
        // without the off-screen filter this test window would have to be on the screen
        let s = scan_window_with(&automation().unwrap(), HWND(h as *mut _), false, true, false).unwrap();
        (s.passwords.len(), s.elements.into_iter().map(|e| (e.role, e.name, e.password)).collect())
    }
    pub fn grab_report() -> String {
        let t = Instant::now();
        let windows = list_windows();
        let (m, r) = monitor_rect(windows.iter().find(|w| w.main).map(|w| w.hwnd)).unwrap();
        let listed = t.elapsed();
        let d = grab_dxgi(m, &r).map(|f| f.map(|f| (f.w, f.h, f.all_black())));
        let dxgi = t.elapsed();
        let g = grab_gdi(&r).unwrap();
        let gdi = t.elapsed();
        let (w, h, rgb) = g.to_rgb(2560);
        let size = encode_png(w, h, &rgb).unwrap().len();
        format!("{} windows in {listed:?}; dxgi {d:?} at {dxgi:?}; gdi {}x{} black={} at {gdi:?}; {w}x{h} png {size} bytes at {:?}", windows.len(), g.w, g.h, g.all_black(), t.elapsed())
    }
}
