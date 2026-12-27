// Made-up desktop for the Royal-Sky page tests and the README picture. Nothing of the real screen is ever read: the page
// gets a stand-in for the desktop shell that draws an invented order program on a canvas and writes down what it is told.
export const SKY_DEMO_KEY = "5a".repeat(32);
export const skyDemoOptions = (extra = {}) => ({ signKey: SKY_DEMO_KEY, openUrl: async () => ({ ok: true }), lookup: async () => [{ address: "93.184.216.34", family: 4 }], ...extra });

/** Runs inside the page before its own code. `window.__sky` holds the calls and lets a test change what the shell answers. */
export const SKY_SHELL_JS = `(() => {
  const W = 1920, H = 1080; const sky = window.__sky = { calls: [], fail: {}, slow: {}, guard: false, title: "Acme Orders - Order 1042", process: "excel.exe", focusPassword: false, n: 0 };
  const els = [["Orders", "TabItem", 330, 176, 440, 212], ["Customers", "TabItem", 446, 176, 580, 212], ["Invoices", "TabItem", 586, 176, 700, 212], ["Search orders", "Edit", 1180, 176, 1560, 212],
    ["Order 1042", "ListItem", 330, 250, 860, 304], ["Order 1041", "ListItem", 330, 312, 860, 366], ["Order 1040", "ListItem", 330, 374, 860, 428], ["Order 1039", "ListItem", 330, 436, 860, 490],
    ["Customer name", "Edit", 930, 312, 1540, 354], ["Delivery note", "Edit", 930, 406, 1540, 500], ["Save draft", "Button", 930, 760, 1090, 806], ["Print", "Button", 1106, 760, 1226, 806], ["Send order", "Button", 1380, 760, 1540, 806]];
  const secret = [930, 556, 1540, 598]; const black = { rect: [926, 552, 1544, 602], reason: "password_field" };
  const draw = () => { const c = document.createElement("canvas"); c.width = W; c.height = H; const g = c.getContext("2d"); const box = (x, y, w, h, f, r = 10) => { g.fillStyle = f; g.beginPath(); g.roundRect(x, y, w, h, r); g.fill(); }; const t = (s, x, y, f = "#1f2937", z = 20, b = "") => { g.fillStyle = f; g.font = b + " " + z + "px Segoe UI, sans-serif"; g.fillText(s, x, y); };
    const bg = g.createLinearGradient(0, 0, W, H); bg.addColorStop(0, "#1e3a5f"); bg.addColorStop(1, "#0f172a"); g.fillStyle = bg; g.fillRect(0, 0, W, H);
    box(300, 100, 1300, 780, "#f8fafc", 14); box(300, 100, 1300, 56, "#0f766e", 14); t(sky.title, 326, 136, "#fff", 21, "600"); t("x", 1562, 136, "#fff", 22);
    for (const [n, k, l, a, r, b] of els) { if (k === "TabItem") { box(l, a, r - l, b - a, n === "Orders" ? "#ccfbf1" : "#e2e8f0", 8); t(n, l + 16, b - 11, "#134e4a", 18); }
      if (k === "ListItem") { box(l, a, r - l, b - a, n === "Order 1042" ? "#d1fae5" : "#eef2f7", 8); t(n, l + 18, b - 19, "#0f172a", 19, "600"); t({ "Order 1042": "Blue kettle, 2 pieces", "Order 1041": "Desk lamp", "Order 1040": "Garden chairs, 4 pieces", "Order 1039": "Tea set" }[n], l + 170, b - 19, "#475569", 18); }
      if (k === "Edit") { box(l, a, r - l, b - a, "#fff", 8); g.strokeStyle = "#94a3b8"; g.lineWidth = 2; g.strokeRect(l, a, r - l, b - a); t(n === "Customer name" ? "Sample Customer" : n === "Delivery note" ? "Please ring twice." : "Search orders", l + 14, a + 28, n === "Search orders" ? "#94a3b8" : "#0f172a", 18); }
      if (k === "Button") { box(l, a, r - l, b - a, n === "Send order" ? "#0f766e" : "#cbd5e1", 8); t(n, l + 24, b - 16, n === "Send order" ? "#fff" : "#0f172a", 19, "600"); } }
    t("Customer name", 930, 298, "#475569", 17); t("Delivery note", 930, 392, "#475569", 17); t("Partner portal password", 930, 542, "#475569", 17); t("2 x blue kettle    48.00", 930, 668, "#0f172a", 19); t("Total    48.00", 930, 706, "#0f172a", 21, "600");
    g.fillStyle = "#000"; g.fillRect(black.rect[0], black.rect[1], black.rect[2] - black.rect[0], black.rect[3] - black.rect[1]); box(0, 1036, W, 44, "rgba(15,23,42,.9)", 0); return c.toDataURL("image/png"); };
  const look = (image) => ({ captureId: "demo" + sky.n, width: W, height: H, targetHwnd: "4242", focusPassword: sky.focusPassword, elementsOk: true, redacted: 1, redactions: [black], image, source: "demo", tookMs: 1,
    windows: [{ hwnd: "4242", title: sky.title, process: sky.process, rect: [300, 100, 1600, 880], elevated: Boolean(sky.elevated), own: false }], elements: [...els.map(([name, role, l, a, r, b]) => ({ name, role, rect: [l, a, r, b], enabled: true, password: false })), { name: "", role: "Edit", rect: secret, enabled: true, password: true }] });
  const does = {
    detect_gpu_adapters: () => [{ name: "AMD Radeon RX 6950 XT", vendor: "AMD", vramMb: 16337, backend: "DirectML / Vulkan / CPU", software: false }, { name: "Microsoft Basic Render Driver", vendor: "Other", vramMb: 0, backend: "CPU", software: true }],
    sky_capture: () => { sky.n++; return look(draw()); }, sky_observe: () => look(null), sky_guard: (a) => (sky.guard = a.on), sky_execute: () => null, sky_stop: () => null, sky_resume: () => null,
  };
  window.__TAURI_INTERNALS__ = { transformCallback: () => 1, invoke: async (cmd, args = {}) => { if (!does[cmd]) return null; sky.calls.push([cmd, args]); if (sky.slow[cmd]) { const ms = sky.slow[cmd]; delete sky.slow[cmd]; await new Promise((r) => setTimeout(r, ms)); } if (sky.fail[cmd]) { const e = sky.fail[cmd]; delete sky.fail[cmd]; throw e; } return does[cmd](args); } };
})();`;
