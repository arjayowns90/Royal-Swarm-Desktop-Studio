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
fn integrity_of(pid: u32) -> Option<u32> {
    unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok().map(Owned).and_then(|h| integrity(h.0))
}
/// UIPI: may we send input to this process? Windows drops input to a higher level silently, so this is asked first.
/// Rights that cannot be read count as higher.
pub fn verify_uipi_target(pid: u32) -> bool {
    matches!((integrity(unsafe { GetCurrentProcess() }), integrity_of(pid)), (Some(o), Some(t)) if t <= o)
}
/// Does this window need the administrator warning? Also when Royal-Swarm itself runs as administrator.
pub fn is_admin(pid: u32) -> bool {
    counts_as_admin(integrity(unsafe { GetCurrentProcess() }), integrity_of(pid))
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
    /// The desktop itself or a taskbar.
    desktop: bool,
    /// Could be the window a command is meant for.
    main: bool,
    /// Surely hides what is behind it.
    solid: bool,
    /// A see-through layer that lets clicks pass. It can show a secret all the same.
    through: bool,
    elevated: bool,
}
pub fn is_desktop(class: &str) -> bool {
    matches!(class, "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd")
}
/// A window a command can be meant for: it has a title, and it is no tool window and no helper that never takes the focus.
pub fn can_be_target(title: &str, ex: u32) -> bool {
    !title.is_empty() && ex & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) == 0
}
/// Only a plain window with a title bar and no cut-out shape is trusted to hide what is behind it. Everything else may
/// have holes or glass, so a secret behind it is made black too.
pub fn covers_fully(style: u32, ex: u32, shaped: bool) -> bool {
    style & WS_CAPTION.0 == WS_CAPTION.0 && ex & (WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0 | WS_EX_NOREDIRECTIONBITMAP.0) == 0 && !shaped
}
/// A layer with an opacity of zero shows nothing.
fn is_unseen(h: HWND) -> bool {
    let (mut alpha, mut flags) = (255u8, LAYERED_WINDOW_ATTRIBUTES_FLAGS(0));
    unsafe { GetLayeredWindowAttributes(h, None, Some(&mut alpha), Some(&mut flags)) }.is_ok() && flags.0 & LWA_ALPHA.0 != 0 && alpha == 0
}
fn class_of(h: HWND) -> String {
    let mut buf = [0u16; 256];
    let n = unsafe { GetClassNameW(h, &mut buf) }.max(0) as usize;
    String::from_utf16_lossy(&buf[..n])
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
fn list_windows() -> Res<Vec<Win>> {
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        (*(l.0 as *mut Vec<HWND>)).push(h);
        BOOL(1)
    }
    let mut all: Vec<HWND> = vec![];
    os(unsafe { EnumWindows(Some(each), LPARAM(&raw mut all as isize)) }, "windows", "Windows did not list its windows")?;
    let mut names: HashMap<u32, (String, bool)> = HashMap::new();
    let windows: Vec<_> = all.into_iter()
        .filter_map(|hwnd| unsafe {
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return None;
            }
            let mut cloaked = 0u32;
            let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4);
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let through = ex & WS_EX_LAYERED.0 != 0 && ex & WS_EX_TRANSPARENT.0 != 0;
            if cloaked != 0 || (through && is_unseen(hwnd)) {
                return None; // on another desktop, or fully see-through
            }
            let rect = bounds(hwnd)?;
            let mut buf = [0u16; 512];
            let n = GetWindowTextW(hwnd, &mut buf).max(0) as usize;
            let title = String::from_utf16_lossy(&buf[..n]);
            let class = class_of(hwnd);
            let pid = pid_of(hwnd);
            let (process, elevated) = names.entry(pid).or_insert_with(|| (process_name(pid), is_admin(pid))).clone();
            let desktop = is_desktop(&class);
            let own = is_own(hwnd);
            let main = !own && !desktop && !through && can_be_target(&title, ex);
            let shaped = GetWindowRgnBox(hwnd, &mut RECT::default()) != RGN_ERROR; // an "error" means: no shape was set
            let solid = covers_fully(GetWindowLongW(hwnd, GWL_STYLE) as u32, ex, shaped);
            Some(Win { hwnd, pid, title, class, process, rect, own, desktop, main, solid, through, elevated })
        })
        .collect();
    if windows.is_empty() {
        return fail("windows", "Windows did not list any visible windows.");
    }
    Ok(windows)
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
struct SelfHidden {
    done: Vec<(HWND, u32)>,
    /// Own windows that Windows did not leave out: they are in the picture and have to be made black there.
    exposed: Vec<Rect>,
}
impl SelfHidden {
    fn new(windows: &[Win], screen: &Rect) -> Self {
        let me = unsafe { GetCurrentProcessId() };
        let affinity = |h: HWND| {
            let mut now = 0;
            unsafe { GetWindowDisplayAffinity(h, &mut now) }.ok().map(|()| now)
        };
        let hidden = Some(WDA_EXCLUDEFROMCAPTURE.0);
        let (mut done, mut exposed) = (vec![], vec![]);
        for w in windows.iter().filter(|w| w.own && !w.rect.cut(screen).empty()) {
            let old = affinity(w.hwnd);
            if old == hidden {
                continue;
            }
            if w.pid == me && unsafe { SetWindowDisplayAffinity(w.hwnd, WDA_EXCLUDEFROMCAPTURE) }.is_ok() {
                done.push((w.hwnd, old.unwrap_or(0)));
            }
            if affinity(w.hwnd) != hidden {
                exposed.push(w.rect.cut(screen)); // asked Windows instead of trusting the call
            }
        }
        if !done.is_empty() {
            for _ in 0..2 {
                let _ = unsafe { DwmFlush() }; // the picture without us must have reached the screen
            }
        }
        Self { done, exposed }
    }
}
impl Drop for SelfHidden {
    fn drop(&mut self) {
        for (h, old) in &self.done {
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
                    return Ok(frame?.filter(|f| size.span() == (i64::from(f.w), i64::from(f.h)) && !f.all_black()));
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
    let Some((w, h)) = r.size() else { return fail("no_picture", "Windows reports no usable size for this screen.") };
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
/// The picture, how it was taken, and the places where our own window is still in it.
fn grab(monitor: HMONITOR, r: &Rect, windows: &[Win]) -> Res<(Frame, &'static str, Vec<Rect>)> {
    let hidden = SelfHidden::new(windows, r);
    let (frame, source) = match grab_dxgi(monitor, r) {
        Ok(Some(f)) => (f, "dxgi"),
        _ => (grab_gdi(r)?, "gdi"),
    };
    Ok((frame, source, hidden.exposed.clone()))
}

// ==== UI Automation ====

#[derive(Default, Clone)]
struct Scan {
    passwords: Vec<Rect>,
    /// There is a password field, but nobody knows where: the whole window has to be black.
    lost: bool,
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
            let e = list.GetElement(i)?;
            let r = rect_of(&e).unwrap_or(Rect(0, 0, 0, 0));
            let scrolled_away = e.CachedIsOffscreen().is_ok_and(|b| b.as_bool());
            out.lost |= !bounds(h).is_some_and(|w| password_placed(&r, &w, scrolled_away));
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
                    // The server checks 120 characters for risk, but signs only control_name's 60.
                    name: clean_control_name(&name, 120),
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
#[derive(Clone, Copy)]
struct Focus {
    password: bool,
    /// The keyboard went on to another text field since the first question.
    moved: bool,
}
/// Asks where the keyboard is, again and again, on one thread of its own. A program that hangs never hangs us.
struct FocusProbe {
    ask: mpsc::Sender<()>,
    answer: mpsc::Receiver<Option<Focus>>,
    dead: bool,
}
impl FocusProbe {
    fn start() -> Self {
        let ((ask, asked), (tell, answer)) = (mpsc::channel(), mpsc::channel());
        std::thread::spawn(move || {
            if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
                return;
            }
            let _com = Com;
            let Ok(a) = automation() else { return };
            let mut first: Option<(IUIAutomationElement, bool)> = None;
            for () in asked {
                let now = unsafe { a.GetFocusedElement() }.and_then(|e| unsafe {
                    let password = e.CurrentIsPassword()?.as_bool();
                    let field = [UIA_EditControlTypeId, UIA_DocumentControlTypeId].contains(&e.CurrentControlType()?);
                    // A list of suggestions may take the focus for a moment. Another text field may not.
                    let moved = match &first {
                        Some((f, true)) if field => !a.CompareElements(f, &e)?.as_bool(),
                        _ => false,
                    };
                    first.get_or_insert((e, field));
                    Ok(Focus { password, moved })
                });
                if tell.send(now.ok()).is_err() {
                    return;
                }
            }
        });
        Self { ask, answer, dead: false }
    }
    /// None = could not be asked.
    fn now(&mut self) -> Option<Focus> {
        if self.dead || self.ask.send(()).is_err() {
            return None;
        }
        let r = self.answer.recv_timeout(Duration::from_millis(1500));
        self.dead = r.is_err(); // a late answer would belong to an older question
        r.ok().flatten()
    }
}
/// Is the control with the keyboard a password field? None = could not be asked.
fn focus_is_password() -> Option<bool> {
    FocusProbe::start().now().map(|f| f.password)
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
fn is_chromium(class: &str) -> bool {
    class.starts_with("Chrome_WidgetWin")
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
        .map(|(i, _)| (windows[i].hwnd.0 as usize, is_chromium(&windows[i].class), Some(i) == target))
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
            Some(s) if s.lost => whole("not_checked"),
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
    let (width, height) = screen.size().unwrap_or_default();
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
        width: width as u32,
        height: height as u32,
        windows: seen
            .windows
            .iter()
            .filter(|w| !w.through && !w.rect.cut(screen).empty())
            .chain(seen.windows.iter().filter(|w| !w.through && w.rect.cut(screen).empty()))
            .filter_map(|w| Some((w, w.rect.on(screen)?)))
            .take(80)
            .map(|(w, rect)| SeenWindow { hwnd: id_of(w.hwnd), title: w.title.clone(), process: w.process.clone(), rect, elevated: w.elevated, own: w.own, desktop: w.desktop })
            .collect(),
        target_hwnd: target.map(|w| id_of(w.hwnd)).unwrap_or_default(),
        elements: scan.map(|s| s.elements.iter().filter_map(|e| Some(SeenElement { rect: e.rect.on(screen)?, ..e.clone() })).collect()).unwrap_or_default(),
        elements_ok: scan.is_some(),
        focus_password,
        redacted: black.len(),
        redactions: black.into_iter().map(|b| Blackout { rect: b.rect.on(screen).unwrap_or(EVERYWHERE), ..b }).collect(),
        image,
        source,
        changed_px: None,
        took_ms: t0.elapsed().as_millis() as u64,
    }
}

pub fn capture(sky: &RoyalSky, max_w: u32) -> Res<Look> {
    let Ok(_one) = sky.busy.try_lock() else { return fail("busy", "Royal-Sky is still busy with the last step.") };
    let t0 = Instant::now();
    let run = Run::begin();
    for _ in 0..3 {
        let windows = list_windows()?;
        let target = windows.iter().find(|w| w.main).map(|w| w.hwnd);
        let (monitor, screen) = monitor_rect(target.or_else(|| windows.iter().find(|w| w.own).map(|w| w.hwnd)))?;
        let before = see(windows, &screen);
        let (mut frame, source, exposed) = grab(monitor, &screen, &before.windows)?;
        // A password field that appeared or left while the picture was taken is found by one of the two looks.
        let after = see(list_windows()?, &screen);
        if !same_layout(&before.windows, &after.windows) {
            continue;
        }
        let mut black = blackouts(&after, &screen);
        let own = exposed.into_iter().map(|rect| Blackout { rect, reason: "own_window" });
        for b in blackouts(&before, &screen).into_iter().chain(own) {
            if !black.iter().any(|x| x.rect == b.rect) {
                black.push(b);
            }
        }
        let rects: Vec<Rect> = black.iter().map(|b| b.rect.on(&screen).unwrap_or(EVERYWHERE)).collect();
        rects.iter().for_each(|r| frame.blackout(*r)); // SKY-02: before encode_png(), and before the frame is kept
        let (w, h, rgb) = frame.to_rgb(max_w);
        let image = format!("data:image/png;base64,{}", crate::native_browser::base64(&encode_png(w, h, &rgb)?));
        let id = crate::random_token()[..24].to_string();
        let mut look = look_of(&after, &id, &screen, black, Some(image), source, t0);
        if !run.is_current() {
            return fail("cancelled", "Royal-Sky was stopped while the picture was taken.");
        }
        if let Ok(mut f) = sky.frame.lock() {
            if let (Some(old), Some(i)) = (f.as_ref().filter(|k| k.rect == screen), after.target) {
                look.changed_px = after.windows[i].rect.on(&screen).and_then(|area| frame_change(&old.frame, &old.black, &frame, &rects, area));
                look.took_ms = t0.elapsed().as_millis() as u64;
            }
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
    let windows = list_windows()?;
    if let Some(w) = windows.iter().find(|w| w.main) {
        if monitor_rect(Some(w.hwnd))?.1 != screen {
            return fail("no_picture", "The window is on another screen now. Take a new picture.");
        }
    }
    let seen = see(windows, &screen);
    let black = blackouts(&seen, &screen);
    Ok(look_of(&seen, &id, &screen, black, None, "none", t0))
}

// ==== Double Esc and hands off: each hook on a message thread of its own ====

static HOOK_TX: Mutex<Option<mpsc::Sender<&'static str>>> = Mutex::new(None);
static LAST_ESC: AtomicU64 = AtomicU64::new(0);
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
            if !injected && down && k.vkCode == u32::from(VK_ESCAPE.0) {
                LAST_ESC.store(now_ms(), Ordering::SeqCst);
            }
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
type HookProc = unsafe extern "system" fn(i32, WPARAM, LPARAM) -> LRESULT;
/// Runs one hook until WM_QUIT. When nobody waits for it any more, it ends at once and takes the hook with it.
pub fn hook_loop(kind: i32, on_event: HookProc, ready: &mpsc::Sender<Option<u32>>) {
    unsafe {
        let mut msg = MSG::default();
        let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE); // makes the queue, so a quit message is never lost
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        let module = GetModuleHandleW(None).ok().map(Into::into);
        let Ok(_hook) = SetWindowsHookExW(WINDOWS_HOOK_ID(kind), Some(on_event), module, 0).map(Hook) else {
            let _ = ready.send(None);
            return;
        };
        if ready.send(Some(GetCurrentThreadId())).is_err() {
            return;
        }
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {}
    }
}
/// A running hook. Dropping it ends its thread, and never waits longer than a second for that.
struct HookThread {
    id: u32,
    thread: Option<JoinHandle<()>>,
}
impl HookThread {
    fn start(kind: WINDOWS_HOOK_ID, on_event: HookProc) -> Res<Self> {
        let (tx, rx) = mpsc::channel();
        let thread = std::thread::spawn(move || hook_loop(kind.0, on_event, &tx));
        match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Some(id)) => Ok(Self { id, thread: Some(thread) }),
            _ => fail("guard", "The double-Esc stop could not be started, so nothing will be clicked."),
        }
    }
    fn alive(&self) -> bool {
        self.thread.as_ref().is_some_and(|t| !t.is_finished())
    }
}
impl Drop for HookThread {
    fn drop(&mut self) {
        let Some(t) = self.thread.take() else { return };
        let end = Instant::now() + Duration::from_secs(1);
        let mut asked = false;
        while !t.is_finished() {
            asked = asked || unsafe { PostThreadMessageW(self.id, WM_QUIT, WPARAM(0), LPARAM(0)) }.is_ok();
            if Instant::now() >= end {
                return; // closing the app matters more than this thread
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        let _ = t.join();
    }
}
/// The double-Esc listener. It hears the keyboard only: the mouse is watched while a step runs (see execute()), so a game
/// never has our hook in its mouse while Approve Each is just switched on.
pub struct Guard {
    keys: Option<HookThread>,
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
        let mut g = Self { keys: None };
        g.rearm()?; // when it fails, dropping g ends the reporting thread
        Ok(g)
    }
    /// Windows removes a hook that was slow once, and tells nobody. So every step starts with a new one; the old one
    /// listens until the new one does.
    pub fn rearm(&mut self) -> Res<()> {
        self.keys = Some(HookThread::start(WH_KEYBOARD_LL, on_key)?);
        Ok(())
    }
    pub fn alive(&self) -> bool {
        self.keys.as_ref().is_some_and(HookThread::alive)
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        self.keys.take();
        if let Ok(mut h) = HOOK_TX.lock() {
            h.take(); // ends the reporting thread
        }
    }
}
/// No step runs without a working double Esc. `fresh`: a step comes next, so the hook is set up again.
pub fn ensure_guard(app: &AppHandle, sky: &RoyalSky, fresh: bool) -> Res<()> {
    let Ok(mut g) = sky.guard.lock() else { return fail("guard", "The double-Esc stop is not ready.") };
    if let Some(guard) = g.as_mut().filter(|g| g.alive()) {
        return if fresh { guard.rearm() } else { Ok(()) };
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
/// The only place that sends input. The stop is looked at right before each batch.
fn send(run: Run, batch: &[INPUT]) -> Res<()> {
    run.check()?;
    send_always(batch)
}
fn raw_send(batch: &[INPUT]) -> usize {
    #[cfg(test)]
    if let Some(n) = tests_support::record_batch(batch) {
        return n;
    }
    unsafe { SendInput(batch, size_of::<INPUT>() as i32) as usize }
}

/// Releases for the accepted prefix, in reverse order. Never repeat a press or a move.
fn left_down(prefix: &[INPUT]) -> Vec<INPUT> {
    let mut ups: Vec<INPUT> = Vec::new();
    for input in prefix {
        if input.r#type == INPUT_KEYBOARD {
            let k = unsafe { input.Anonymous.ki };
            if k.dwFlags.contains(KEYEVENTF_KEYUP) {
                if let Some(i) = ups.iter().rposition(|u| u.r#type == INPUT_KEYBOARD && unsafe {
                    let other = u.Anonymous.ki;
                    (other.wVk, other.wScan, other.dwFlags) == (k.wVk, k.wScan, k.dwFlags)
                }) {
                    ups.remove(i);
                }
            } else {
                ups.push(key_input(k.wVk.0, k.wScan, k.dwFlags | KEYEVENTF_KEYUP));
            }
        } else if input.r#type == INPUT_MOUSE {
            let flags = unsafe { input.Anonymous.mi.dwFlags };
            for (down, up) in [(MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP), (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP), (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP)] {
                if flags.contains(down) {
                    ups.push(mouse_input(0, 0, 0, up));
                }
                if flags.contains(up) {
                    ups.retain(|u| u.r#type != INPUT_MOUSE || unsafe { u.Anonymous.mi.dwFlags != up });
                }
            }
        }
    }
    ups.reverse();
    ups
}

fn send_always(batch: &[INPUT]) -> Res<()> {
    let n = raw_send(batch);
    if n == batch.len() {
        return Ok(());
    }
    recover_short_send(batch, n)
}

fn recover_short_send(batch: &[INPUT], n: usize) -> Res<()> {
    let mut cleanup = left_down(&batch[..n]);
    // A held drag was pressed in an earlier batch. Its release may itself have been cut short.
    let left = |i: &INPUT, flag| i.r#type == INPUT_MOUSE && unsafe { i.Anonymous.mi.dwFlags == flag };
    if batch.last().is_some_and(|i| left(i, MOUSEEVENTF_LEFTUP)) && !batch.iter().any(|i| left(i, MOUSEEVENTF_LEFTDOWN)) {
        cleanup.push(mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP));
    }
    // Retry only the missing releases. Never replay a move, a press or an accepted release.
    let mut pending = cleanup.as_slice();
    for attempt in 0..=3 {
        if pending.is_empty() { break; }
        if attempt > 0 { pause(15); }
        pending = &pending[raw_send(pending)..];
    }
    let mut message = if !pending.is_empty() {
        String::from("Windows refused the input and could not release every key or button.")
    } else {
        String::from("Windows refused part or all of the input for this window.")
    };
    let units = batch[..n].iter().filter_map(|i| {
        if i.r#type != INPUT_KEYBOARD { return None; }
        let k = unsafe { i.Anonymous.ki };
        (k.dwFlags == KEYEVENTF_UNICODE).then_some(k.wScan)
    });
    let partial = char::decode_utf16(units).filter(Result::is_ok).count();
    if partial > 0 {
        message.push_str(&format!(" {partial} additional characters sent in the interrupted batch."));
    }
    fail("refused", message)
}

struct Held {
    esc: Option<HWND>,
    done: bool,
}
impl Held {
    fn start(esc: Option<HWND>) -> Self {
        Self { esc, done: false }
    }
    fn let_go(&mut self, end: Option<(i32, i32)>) -> Res<()> {
        if self.done {
            return Ok(());
        }
        let mut batch: Vec<INPUT> = Vec::with_capacity(3);
        if let Some((x, y)) = end {
            batch.push(move_to(x, y));
        } else if self.esc.is_some_and(|h| may_escape(unsafe { GetForegroundWindow() } == h, LAST_ESC.load(Ordering::SeqCst), now_ms(), modifiers_up())) {
            batch.push(key_input(VK_ESCAPE.0, 0, KEYBD_EVENT_FLAGS(0)));
            batch.push(key_input(VK_ESCAPE.0, 0, KEYEVENTF_KEYUP));
        }
        batch.push(mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP));
        self.done = true;
        send_always(&batch)
    }
    fn cancel(&mut self, mut error: SkyError) -> SkyError {
        if let Err(release) = self.let_go(None) {
            error.message.push(' ');
            error.message.push_str(&release.message);
        }
        error
    }
}
impl Drop for Held {
    fn drop(&mut self) {
        let _ = self.let_go(None);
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
/// Waits in small bites, so a stop ends it at once. false = the time is over.
fn wait_for(run: Run, limit_ms: u64, ok: impl Fn() -> bool) -> Res<bool> {
    let end = Instant::now() + Duration::from_millis(limit_ms);
    loop {
        run.check()?;
        if ok() {
            return Ok(true);
        }
        if Instant::now() >= end {
            return Ok(false);
        }
        pause(20);
    }
}
fn bring_to_front(run: Run, h: HWND) -> Res<()> {
    run.check()?;
    if unsafe { GetForegroundWindow() } == h {
        return Ok(());
    }
    let _ = unsafe { SetForegroundWindow(h) };
    if !wait_for(run, 700, || unsafe { GetForegroundWindow() } == h)? {
        return fail("front", "Windows did not bring the window to the front. Click it once, then try again.");
    }
    pause(80); // the program restores its own focus
    Ok(())
}
/// The window under the point must be the one the user approved.
fn reach(run: Run, h: HWND, (x, y): (i32, i32)) -> Res<()> {
    if root_at(x, y) != h && is_own(root_at(x, y)) {
        bring_to_front(run, h)?; // only Royal-Swarm itself is in the way
    }
    if wait_for(run, 400, || root_at(x, y) == h)? {
        Ok(())
    } else {
        fail("covered", "Another window is in front of this place now.")
    }
}
fn cursor() -> Res<(i32, i32)> {
    let mut p = POINT::default();
    os(unsafe { GetCursorPos(&mut p) }, "mouse_moved", "The place of the mouse is not known")?;
    Ok((p.x, p.y))
}
/// Name, kind, place and state of the control at each point. None = one of them is not known, or it is a password field.
type Control = (String, &'static str, Rect, bool);
fn controls_at(h: HWND, points: &[(i32, i32)]) -> Option<Vec<Control>> {
    let scan = scan_all(vec![(h.0 as usize, is_chromium(&class_of(h)), true)]).remove(&(h.0 as usize))?;
    points.iter().map(|p| control_in(&scan.elements, *p)).collect()
}
fn control_in(all: &[SeenElement], (x, y): (i32, i32)) -> Option<Control> {
    let e = all.iter().filter(|e| e.rect.has(x, y)).min_by_key(|e| e.rect.area())?;
    (!e.password).then(|| (e.name.clone(), e.role, e.rect, e.enabled))
}

fn matches_expected(want: &Expect, name: &str, role: &str, r: Rect) -> bool {
    let b = want.rect;
    want.name == control_name(name) && want.role == role && near((r.0, r.1), (b.0, b.1), 2) && near((r.2, r.3), (b.2, b.3), 2)
}

#[derive(Clone, Copy, PartialEq)]
enum Hit { Password, Match, Changed, Surface, Unknown }

fn point_hit(a: &IUIAutomation2, (x, y): (i32, i32), want: Option<&Expect>) -> windows::core::Result<Hit> {
    unsafe {
        let mut el = a.ElementFromPoint(POINT { x, y })?;
        let walker = a.RawViewWalker()?;
        let mut hit = Hit::Surface;
        for depth in 0..=16 {
            if el.CurrentIsPassword()?.as_bool() {
                return Ok(Hit::Password);
            }
            if let Some(want) = want.filter(|_| hit != Hit::Match) {
                let kind = el.CurrentControlType()?;
                if let Some((_, role)) = ROLES.iter().find(|(id, _)| *id == kind) {
                    let r = el.CurrentBoundingRectangle()?;
                    let name = control_name(&el.CurrentName()?.to_string());
                    if matches_expected(want, &name, role, Rect(r.left, r.top, r.right, r.bottom)) && el.CurrentIsEnabled()?.as_bool() {
                        hit = Hit::Match;
                    } else if *role != "Document" {
                        hit = Hit::Changed;
                    }
                }
            }
            if depth == 16 { break; }
            let Ok(parent) = walker.GetParentElement(&el) else { break };
            el = parent;
        }
        Ok(hit)
    }
}

fn accept_hit(hit: Hit, signed: bool, start: bool, approved_alone: bool) -> Res<()> {
    if hit == Hit::Password {
        return fail("password_field", "A password field is here now.");
    }
    if !signed && (!start || approved_alone) || signed && hit == Hit::Match {
        return Ok(());
    }
    if signed && hit == Hit::Changed {
        return fail("control_changed", "Another control is here now. Check the picture again.");
    }
    fail("control_unknown", "The approved control could not be confirmed.")
}

/// One deadline for both endpoints, including any fallback scan. Only owned values cross the thread boundary.
fn probe_targets(h: HWND, points: &[(i32, i32)], expect: Vec<Option<Expect>>, approved_alone: bool) -> Res<()> {
    let (tx, rx) = mpsc::channel();
    let end = Instant::now() + Duration::from_millis(1500);
    let id = h.0 as usize;
    let jobs = points.to_vec();
    let signed: Vec<_> = (0..points.len()).map(|i| expect.get(i).is_some_and(Option::is_some)).collect();
    std::thread::spawn(move || {
        if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() { return; }
        let _com = Com;
        let Ok(a) = automation() else { return };
        for (i, p) in jobs.into_iter().enumerate() {
            if Instant::now() >= end { return; }
            let want = expect.get(i).and_then(Option::as_ref);
            let mut hit = point_hit(&a, p, want).unwrap_or(Hit::Unknown);
            if Instant::now() >= end { return; }
            if let (Hit::Surface, Some(w)) = (hit, want) {
                hit = match controls_at(HWND(id as *mut _), &[p]).and_then(|mut v| v.pop()) {
                    Some((name, role, r, true)) if matches_expected(w, &name, role, r) => Hit::Match,
                    Some(_) => Hit::Changed,
                    None => Hit::Unknown,
                };
            }
            if tx.send(hit).is_err() { return; }
        }
    });
    for (i, known) in signed.into_iter().enumerate() {
        let hit = rx.recv_timeout(end.saturating_duration_since(Instant::now())).unwrap_or(Hit::Unknown);
        accept_hit(hit, known, i == 0, approved_alone)?;
    }
    Ok(())
}

/// One place in one window, approved by the user. Everything that has to be true right before a button goes down.
struct Aim {
    run: Run,
    h: HWND,
    /// Where the window has to be, on the screen.
    rect: Rect,
    /// Where the user's mouse was. When it is somewhere else, a hand moved it.
    hand: (i32, i32),
}
impl Aim {
    /// Compares the picture, clears the way, and compares again: the program had time to change while it came to the front.
    fn take(sky: &RoyalSky, run: Run, h: HWND, rect: Rect, screen: &Rect, points: &[(i32, i32)], look: bool, t: &Ticket) -> Res<Self> {
        if look {
            check_drift(sky, screen, points)?;
        }
        let covered = points.iter().any(|(x, y)| is_own(root_at(*x, *y)));
        let before = if look && covered { controls_at(h, points) } else { None };
        for p in points {
            reach(run, h, *p)?;
        }
        if matches!(t.action, Some(Action::Click { .. } | Action::Drag { .. } | Action::Stroke { .. })) {
            let mut expect = t.expect.clone();
            for e in expect.iter_mut().flatten() {
                let Some(rect) = e.rect.shift(screen.0.into(), screen.1.into()) else { return fail("ticket", "The place of this control is not valid.") };
                e.rect = rect;
            }
            probe_targets(h, points, expect, t.sensitive && t.confirmed)?;
        }
        hands_off_keys(run)?;
        let aim = Self { run, h, rect, hand: cursor()? };
        if look {
            match check_drift(sky, screen, points) {
                // We brought the window to the front ourselves, and that alone can change its colours. Then the control
                // at this place has to be the very same one as before.
                Err(e) if e.code == "drift" && before.is_some() && controls_at(h, points) == before => {}
                r => r?,
            }
        }
        aim.check(points)?;
        Ok(aim)
    }
    /// The last look, directly before the input. Quick, so nothing can slip in between.
    fn check(&self, points: &[(i32, i32)]) -> Res<()> {
        self.run.check()?;
        if !unsafe { IsWindow(Some(self.h)) }.as_bool() || bounds(self.h) != Some(self.rect) {
            return fail("moved", "The window moved or was closed.");
        }
        if points.iter().any(|(x, y)| root_at(*x, *y) != self.h) {
            return fail("covered", "Another window is in front of this place now.");
        }
        self.hand_is_still(HAND_SLACK)
    }
    fn hand_is_still(&self, slack: i32) -> Res<()> {
        self.run.check()?;
        if near(cursor()?, self.hand, slack) {
            Ok(())
        } else {
            fail("mouse_moved", "The mouse was moved, so this step was ended.")
        }
    }
    fn check_drop(&self, end: (i32, i32)) -> Res<()> {
        self.hand_is_still(DRAG_SLACK)?;
        let pid = pid_of(self.h);
        if pid == 0 || pid_of(unsafe { GetForegroundWindow() }) != pid || pid_of(root_at(end.0, end.1)) != pid {
            return fail("covered", "Another program is in front.");
        }
        self.run.check()
    }
    /// Checks everything, then sends the move and what belongs to it as ONE batch: no hand and no hover fits in between.
    fn fire(&mut self, points: &[(i32, i32)], then: &[INPUT]) -> Res<()> {
        self.check(points)?;
        let (x, y) = points[0];
        let mut batch = vec![move_to(x, y)];
        batch.extend_from_slice(then);
        send(self.run, &batch)?;
        self.hand = (x, y);
        Ok(())
    }
}

pub fn execute(sky: &RoyalSky, run: Run, t: &Ticket) -> Res<()> {
    let Ok(_one) = sky.busy.try_lock() else { return fail("busy", "Royal-Sky is still busy with the last step.") };
    run.check()?;
    let (Some(action), Some(rect), Some(h)) = (&t.action, t.rect, hwnd_of(&t.hwnd)) else { return fail("ticket", "This step is not complete.") };
    let _driving = Driving::start();
    let _mouse = HookThread::start(WH_MOUSE_LL, on_mouse)?; // for this step only
    // 1. The same window, in the same place, not ours, and with rights we may send input to.
    let screen = {
        let Ok(kept) = sky.frame.lock() else { return fail("no_picture", "Take a picture of the screen first.") };
        match kept.as_ref() {
            Some(k) if k.id == t.capture_id => k.rect,
            _ => return fail("no_picture", "The picture is out of date. Take a new one."),
        }
    };
    let Some(rect) = rect.shift(screen.0.into(), screen.1.into()) else { return fail("ticket", "The place of this window is not valid.") };
    if !unsafe { IsWindow(Some(h)).as_bool() && IsWindowVisible(h).as_bool() } || bounds(h) != Some(rect) {
        return fail("moved", "The window moved or was closed.");
    }
    if is_own(h) {
        return fail("own", "Royal-Sky never clicks or types into Royal-Swarm itself.");
    }
    if !verify_uipi_target(pid_of(h)) {
        return fail("uipi", "This window runs as administrator. Windows does not let other programs control it.");
    }
    if is_admin(pid_of(h)) && !(t.sensitive && t.confirmed) {
        return fail("admin", "This window runs as administrator. This step needs its own approval.");
    }
    // 2. The place still looks like the picture the user approved, and 3. the input.
    let abs = |x: i32, y: i32| (x.saturating_add(screen.0), y.saturating_add(screen.1)); // a place that does not exist is on no screen
    let take = |points: &[(i32, i32)], look: bool| Aim::take(sky, run, h, rect, &screen, points, look, t);
    match action {
        Action::Click { x, y, button, count } => {
            let (down, up) = match button.as_str() {
                "left" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
                "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
                "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
                _ => return fail("ticket", "This mouse button is not known."),
            };
            let at = [abs(*x, *y)];
            let press = [mouse_input(0, 0, 0, down), mouse_input(0, 0, 0, up)].repeat((*count).clamp(1, 2) as usize);
            take(&at, true)?.fire(&at, &press)
        }
        Action::Move { x, y } => {
            let at = [abs(*x, *y)];
            take(&at, true)?.fire(&at, &[])
        }
        Action::Drag { x, y, x2, y2 } => {
            let (a, b) = (abs(*x, *y), abs(*x2, *y2));
            let mut aim = take(&[a, b], true)?;
            aim.fire(&[a, b], &[mouse_input(0, 0, 0, MOUSEEVENTF_LEFTDOWN)])?;
            let mut held = Held::start((t.expect.len() == 2 && t.expect.iter().all(Option::is_some)).then_some(h));
            let mut pull = || {
                pause(16);
                for i in 1..=20 {
                    pause(12);
                    aim.hand_is_still(DRAG_SLACK)?;
                    let next = (a.0 + (b.0 - a.0) * i / 20, a.1 + (b.1 - a.1) * i / 20);
                    send(run, &[move_to(next.0, next.1)])?;
                    aim.hand = next;
                }
                pause(16);
                aim.check_drop(b)?;
                held.let_go(Some(b))
            };
            pull().map_err(|e| {
                let mut e = held.cancel(e);
                e.message.push_str(" The drag ended early. Check where it landed.");
                e
            })
        }
        Action::Stroke { points } => {
            if !(t.sensitive && t.confirmed) {
                return fail("alone", "A stroke needs its own approval.");
            }
            let path = stroke_path(points)?;
            {
                let kept = sky.frame.lock().map_err(|_| SkyError { code: "no_picture", message: "Take a new picture.".into() })?;
                let Some(k) = kept.as_ref() else { return fail("no_picture", "Take a new picture.") };
                let (w, h) = screen.size().unwrap_or_default();
                for &(x, y) in points.iter().chain(&path) {
                    if !Rect(0, 0, w, h).has(x, y) {
                        return fail("off_screen", "The stroke leaves the picture.");
                    }
                    if !rect.has(x + screen.0, y + screen.1) || k.black.iter().any(|r| r.has(x, y)) {
                        return fail("covered", "The stroke leaves the window or crosses a blacked out area.");
                    }
                }
            }
            let at = [abs(points[0].0, points[0].1)];
            let mut aim = take(&at, true)?;
            let deadline = Instant::now() + Duration::from_secs(10);
            aim.fire(&at, &[mouse_input(0, 0, 0, MOUSEEVENTF_LEFTDOWN)])?;
            let mut held = Held::start(None);
            let draw = || {
                for (x, y) in path {
                    pause(12);
                    let next = abs(x, y);
                    aim.hand_is_still(DRAG_SLACK)?;
                    aim.check(&[next])?;
                    if Instant::now() >= deadline {
                        return fail("timeout", "The stroke stopped after ten seconds.");
                    }
                    send(run, &[move_to(next.0, next.1)])?;
                    aim.hand = next;
                }
                pause(12);
                aim.check_drop(aim.hand)?;
                if Instant::now() >= deadline {
                    return fail("timeout", "The stroke stopped after ten seconds.");
                }
                held.let_go(Some(aim.hand))
            };
            draw().map_err(|e| held.cancel(e))
        }
        Action::Scroll { x, y, dx, dy } => {
            let (at, look) = match (x, y) {
                (Some(x), Some(y)) => (abs(*x, *y), true),
                _ => {
                    let windows = list_windows()?;
                    let Some(c) = shown_parts(&windows, &screen).into_iter()
                        .find(|(i, _)| windows[*i].hwnd == h)
                        .and_then(|(_, parts)| parts.into_iter().max_by_key(|p| p.area())) else {
                        return fail("covered", "No part of this window is visible.");
                    };
                    ((c.0 + c.w() / 2, c.1 + c.h() / 2), false)
                }
            };
            let mut aim = take(&[at], look)?; // it also waits for free keys: Ctrl + wheel would zoom
            for (total, flag) in [(*dy, MOUSEEVENTF_WHEEL), (*dx, MOUSEEVENTF_HWHEEL)] {
                let mut left = total.clamp(-30 * WHEEL_NOTCH, 30 * WHEEL_NOTCH);
                while left != 0 {
                    let part = left.clamp(-WHEEL_NOTCH, WHEEL_NOTCH);
                    aim.fire(&[at], &[mouse_input(0, 0, part, flag)])?;
                    left -= part;
                    pause(8);
                }
            }
            Ok(())
        }
        Action::Type { text } => {
            let chunks = typed_text(text)?;
            hands_off_keys(run)?;
            bring_to_front(run, h)?;
            let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
            let paced = unsafe { GetGUIThreadInfo(0, &mut info) }.is_ok() && {
                let class = class_of(info.hwndFocus).to_ascii_lowercase();
                class == "edit" || class.starts_with("richedit")
            };
            let chunks = if paced { one_by_one(chunks) } else { chunks };
            let mut focus = FocusProbe::start();
            let mut sent = 0;
            let result = (|| -> Res<()> {
                for chunk in chunks {
                    run.check()?;
                    keyboard_ready(h, t, focus.now())?;
                    let count = char::decode_utf16(chunk.iter().copied()).count();
                    let batch: Vec<INPUT> = chunk.into_iter().flat_map(|u| [key_input(0, u, KEYEVENTF_UNICODE), key_input(0, u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)]).collect();
                    send(run, &batch)?;
                    sent += count;
                    pause(if paced { 15 } else { 12 });
                }
                Ok(())
            })();
            result.map_err(|mut e| {
                e.message.push_str(&format!(" {sent} characters sent in completed batches."));
                e
            })
        }
        Action::Press { combo } => {
            let Some(keys) = combo_keys(combo) else { return fail("ticket", "This key is not known.") };
            hands_off_keys(run)?;
            bring_to_front(run, h)?;
            let focus = if NAV_KEYS.contains(&combo.as_str()) { Some(Focus { password: false, moved: false }) } else { FocusProbe::start().now() };
            keyboard_ready(h, t, focus)?;
            let flag = |ext: bool| if ext { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) };
            // Down and up in one batch: a stop can never leave Ctrl or Alt pressed.
            let mut batch: Vec<INPUT> = keys.iter().map(|(k, e)| key_input(*k, 0, flag(*e))).collect();
            batch.extend(keys.iter().rev().map(|(k, e)| key_input(*k, 0, flag(*e) | KEYEVENTF_KEYUP)));
            send(run, &batch)
        }
        Action::Focus { .. } => bring_to_front(run, h),
    }
}
/// SKY-03: a password field only ever gets keys when the user approved exactly this step with its red warning.
fn keyboard_ready(h: HWND, t: &Ticket, focus: Option<Focus>) -> Res<()> {
    if focus.is_none_or(|f| f.password) && !(t.sensitive && t.confirmed) {
        return fail("password_focus", "A password field may have the focus. This step needs its own approval.");
    }
    if focus.is_some_and(|f| f.moved) {
        return fail("focus_moved", "The keyboard moved to another field, so typing stopped.");
    }
    if unsafe { GetForegroundWindow() } != h {
        return fail("front", "Another window came to the front, so typing stopped.");
    }
    Ok(())
}
/// A held Ctrl, Alt, Shift or Win would change what our keys mean.
fn modifiers_up() -> bool {
    [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN].iter().all(|k| unsafe { GetAsyncKeyState(i32::from(k.0)) } >= 0)
}
fn hands_off_keys(run: Run) -> Res<()> {
    if wait_for(run, 1200, modifiers_up)? {
        Ok(())
    } else {
        fail("keys_held", "Please let go of Ctrl, Alt, Shift and the Windows key.")
    }
}
/// `points` are places on the screen; the pictures begin at the corner of their monitor.
fn check_drift(sky: &RoyalSky, screen: &Rect, points: &[(i32, i32)]) -> Res<()> {
    if points.iter().any(|&(x, y)| !screen.has(x, y)) {
        return fail("off_screen", "This point is outside the picture.");
    }
    let windows = list_windows()?;
    let monitor = unsafe { MonitorFromPoint(POINT { x: screen.0, y: screen.1 }, MONITOR_DEFAULTTONEAREST) };
    let (mut now, _, exposed) = grab(monitor, screen, &windows)?;
    let Ok(kept) = sky.frame.lock() else { return fail("no_picture", "Take a picture of the screen first.") };
    let Some(k) = kept.as_ref() else { return fail("no_picture", "Take a picture of the screen first.") };
    // The kept picture has the same places black. Our own window, when it could not be left out, never counts as a match.
    let own = exposed.iter().map(|r| r.on(screen).unwrap_or(EVERYWHERE));
    k.black.iter().copied().chain(own).for_each(|r| now.blackout(r));
    for (x, y) in points.iter().map(|(x, y)| (x - screen.0, y - screen.1)) {
        if k.black.iter().any(|r| r.has(x, y)) {
            return fail("blacked_out", "This place is blacked out in the picture, so it is never clicked.");
        }
        if !patch_matches(&k.frame, &now, x, y) {
            return fail("drift", "The screen changed at this place, so nothing was clicked. Take a new picture.");
        }
    }
    Ok(())
}

#[cfg(test)]
pub mod tests_support {
    use super::*;
    use windows::core::w;

    thread_local! {
        static ACCEPT: std::cell::RefCell<std::collections::VecDeque<usize>> = const { std::cell::RefCell::new(std::collections::VecDeque::new()) };
        static RECORDED: std::cell::RefCell<Option<Vec<Vec<INPUT>>>> = const { std::cell::RefCell::new(None) };
    }
    pub(super) fn record_batch(batch: &[INPUT]) -> Option<usize> {
        RECORDED.with_borrow_mut(|log| {
            log.as_mut()?.push(batch.to_vec());
            Some(batch.len().min(ACCEPT.with_borrow_mut(|counts| counts.pop_front().unwrap_or(usize::MAX))))
        })
    }

    #[test]
    fn release_once_even_with_drop() {
        RECORDED.with_borrow_mut(|log| *log = Some(vec![]));
        for explicit in [true, false] {
            let mut held = Held::start(Option::default());
            if explicit { held.let_go(None).unwrap(); }
        }
        let sent = RECORDED.take().unwrap();
        assert_eq!(sent.len(), 2);
        assert!(sent.iter().all(|b| b.len() == 1 && unsafe { b[0].Anonymous.mi.dwFlags == MOUSEEVENTF_LEFTUP }));
    }

    #[test]
    fn short_release_retries_only_the_missing_ups() {
        RECORDED.with_borrow_mut(|log| *log = Some(vec![]));
        ACCEPT.with_borrow_mut(|counts| counts.push_back(1));
        let mut held = Held::start(Option::default());
        assert_eq!(held.let_go(Some((4, 4))).unwrap_err().code, "refused");
        drop(held);
        let sent = RECORDED.take().unwrap();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[1].len(), 1);
        assert_eq!(unsafe { sent[1][0].Anonymous.mi.dwFlags }, MOUSEEVENTF_LEFTUP);
    }

    #[test]
    fn cleanup_retries_only_unreleased_inputs_and_stops_after_three_retries() {
        for (last, failed) in [(1, false), (0, true)] {
            RECORDED.with_borrow_mut(|log| *log = Some(vec![]));
            ACCEPT.with_borrow_mut(|counts| counts.extend([1, 0, 0, last]));
            let batch = [
                key_input(VK_CONTROL.0, 0, KEYBD_EVENT_FLAGS(0)),
                key_input(0, 97, KEYEVENTF_UNICODE),
                key_input(0, 97, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
                key_input(VK_CONTROL.0, 0, KEYEVENTF_KEYUP),
            ];
            let err = recover_short_send(&batch, 2).unwrap_err();
            assert_eq!(err.message.contains("could not release"), failed);
            let sent = RECORDED.take().unwrap();
            assert_eq!(sent.iter().map(Vec::len).collect::<Vec<_>>(), [2, 1, 1, 1]);
            assert!(sent[1..].iter().all(|b| unsafe {
                b[0].Anonymous.ki.wVk == VK_CONTROL && b[0].Anonymous.ki.dwFlags == KEYEVENTF_KEYUP
            }));
        }
    }

    #[test]
    fn cancelled_stroke_reports_a_failed_release() {
        RECORDED.with_borrow_mut(|log| *log = Some(vec![]));
        ACCEPT.with_borrow_mut(|counts| counts.extend([0; 5]));
        let mut held = Held::start(Option::default());
        let err = held.cancel(SkyError { code: "cancelled", message: "Cancelled.".into() });
        drop(held);
        assert_eq!(err.code, "cancelled");
        assert!(err.message.starts_with("Cancelled.") && err.message.contains("could not release"));
        assert_eq!(RECORDED.take().unwrap().len(), 5);
    }

    #[test]
    fn drift_refuses_outside_points_before_needing_a_picture() {
        let sky = RoyalSky::default();
        let screen = Rect(-20, 5, 10, 25);
        for p in [(-21, 5), (-20, 4), (10, 5), (0, 25)] {
            assert_eq!(check_drift(&sky, &screen, &[(-20, 5), p]).unwrap_err().code, "off_screen");
        }
    }

    #[test]
    fn signed_controls_allow_two_pixels_but_no_name_or_role_change() {
        let want = Expect { name: "Save".into(), role: "Button".into(), rect: Rect(-90, 5, -10, 50) };
        assert!(matches_expected(&want, "Save", "Button", Rect(-92, 4, -9, 52)));
        assert!(!matches_expected(&want, "Save", "Button", Rect(-93, 4, -9, 52)));
        assert!(!matches_expected(&want, "Buy", "Button", want.rect));
        assert!(!matches_expected(&want, "Save", "Edit", want.rect));
        let long = format!("{} Delete", "a".repeat(72));
        let cut = Expect { name: control_name(&long), ..want.clone() };
        assert!(matches_expected(&cut, &long, "Button", want.rect));
    }

    #[test]
    fn cleanup_of_each_accepted_prefix() {
        let input = [
            key_input(VK_CONTROL.0, 0, KEYBD_EVENT_FLAGS(0)),
            key_input(0, 97, KEYEVENTF_UNICODE),
            key_input(0, 97, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
            mouse_input(0, 0, 0, MOUSEEVENTF_RIGHTDOWN),
            mouse_input(0, 0, 0, MOUSEEVENTF_RIGHTUP),
            key_input(VK_CONTROL.0, 0, KEYEVENTF_KEYUP),
        ];
        for (n, count) in [0, 1, 2, 1, 2, 1, 0].into_iter().enumerate() {
            let releases = left_down(&input[..n]);
            assert_eq!(releases.len(), count);
            assert!(left_down(&[&input[..n], &releases].concat()).is_empty());
        }
    }

    #[test]
    fn a_known_start_and_an_empty_drop_are_allowed() {
        assert!(accept_hit(Hit::Match, true, true, false).is_ok());
        assert!(accept_hit(Hit::Unknown, false, false, false).is_ok());
        assert!(accept_hit(Hit::Unknown, false, true, false).is_err());
        assert!(accept_hit(Hit::Unknown, false, true, true).is_ok());
        assert!(accept_hit(Hit::Unknown, true, true, true).is_err());
        assert!(accept_hit(Hit::Password, false, false, true).is_err());
        assert!(accept_hit(Hit::Changed, true, true, true).is_err());
    }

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
    /// Asks for our own windows to be left out. (an own top window is, a window that cannot be is reported, and all is put back)
    pub fn left_out(h: usize) -> (bool, Vec<Rect>, bool) {
        let top = HWND(h as *mut _);
        let affinity = || {
            let mut a = 99;
            unsafe { GetWindowDisplayAffinity(top, &mut a) }.map(|()| a).unwrap_or(99)
        };
        let of = |hwnd, rect| Win { hwnd, pid: pid_of(hwnd), title: String::new(), class: String::new(), process: String::new(), rect, own: true, desktop: false, main: false, solid: false, through: false, elevated: false };
        let child = unsafe { GetWindow(top, GW_CHILD) }.unwrap(); // Windows refuses this for a child window
        let windows = [of(top, Rect(0, 0, 50, 50)), of(child, Rect(60, 60, 90, 90))];
        let hidden = SelfHidden::new(&windows, &Rect(0, 0, 80, 80));
        let (gone, exposed) = (affinity() == WDA_EXCLUDEFROMCAPTURE.0, hidden.exposed.clone());
        drop(hidden);
        (gone, exposed, affinity() == 0)
    }
    /// The blackout of one window whose scan gave this answer.
    pub fn black_for(lost: bool, passwords: Vec<Rect>) -> Vec<(Rect, &'static str)> {
        let w = Win { hwnd: HWND(7 as *mut _), pid: 1, title: "Site".into(), class: String::new(), process: "a.exe".into(), rect: Rect(0, 0, 100, 100), own: false, desktop: false, main: true, solid: true, through: false, elevated: false };
        let seen = Seen { windows: vec![w], target: Some(0), scans: HashMap::from([(7, Scan { passwords, lost, elements: vec![] })]) };
        blackouts(&seen, &Rect(0, 0, 100, 100)).into_iter().map(|b| (b.rect, b.reason)).collect()
    }
    /// A listener whose starter has given up. true = its thread ended by itself.
    pub fn orphan_hook_ends() -> bool {
        let (tx, rx) = mpsc::channel();
        drop(rx);
        let t = std::thread::spawn(move || hook_loop(WH_KEYBOARD_LL.0, on_key, &tx));
        let end = Instant::now() + Duration::from_secs(3);
        while !t.is_finished() && Instant::now() < end {
            pause(5);
        }
        t.is_finished()
    }
    pub fn same_control(a: &[SeenElement], b: &[SeenElement], p: (i32, i32)) -> bool {
        control_in(a, p).is_some() && control_in(a, p) == control_in(b, p)
    }
    /// keyboard_ready() for a window that is not in front: which check answers first?
    pub fn key_check(t: &Ticket, focus: Option<(bool, bool)>) -> &'static str {
        keyboard_ready(HWND::default(), t, focus.map(|(password, moved)| Focus { password, moved })).map_or_else(|e| e.code, |()| "ok")
    }
    pub fn grab_report() -> String {
        let t = Instant::now();
        let windows = list_windows().unwrap();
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
