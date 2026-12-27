// v2.12.0 (MNU-07): the popovers above the chat box stay inside the Chat pane on every side. The Context popover ran 12 px out
// of its left edge at 1440 x 900, because the shared column rule gave it the full width on top of its own offset. Headless only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const POPOVERS = ["#contextPop", "#slashPop", "#composerMenu"];

describe("composer popovers stay inside the Chat pane", { skip: findBrowser() ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo; let page;

  // Every ancestor that clips counts, so the check does not depend on which one it is.
  const measure = (sel) => page.evaluate(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const el = document.querySelector(${JSON.stringify(sel)}); const r = el.getBoundingClientRect();
    let left = 0, right = innerWidth;
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (getComputedStyle(p).overflowX === "visible") continue;
      const b = p.getBoundingClientRect(); left = Math.max(left, b.left + p.clientLeft); right = Math.min(right, b.right);
    }
    const wrap = el.closest(".composer-wrap").getBoundingClientRect();
    done({ left: r.left - Math.max(left, wrap.left), right: Math.min(right, wrap.right) - r.right, width: r.width, inner: el.scrollWidth - el.clientWidth });
  })))`);

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["alpha-app", "beta-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.waitFor(`!!document.querySelector("#btnContext .ctx-ring")`);
  });
  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  test("a click on the Context pill at 1440 x 900 shows the whole popover", async () => {
    await page.evaluate(`document.querySelector("#btnContext").click(), true`);
    await page.waitFor(`!document.querySelector("#contextPop").hidden && !!document.querySelector("#contextPop .ctx-legend")`);
    const m = await measure("#contextPop");
    assert.ok(m.left >= 0, `left edge is cut by ${-m.left}px`); assert.ok(m.right >= 0, `right edge is cut by ${-m.right}px`); assert.ok(m.inner <= 0, "no sideways overflow inside");
    await page.evaluate(`document.querySelector("#btnContext").click(), true`);
  });

  test("every popover fits at every window width, text size and look", async () => {
    // one long unbroken line, so the content pushes as hard as it can
    await page.evaluate(`(() => { const s = document.querySelector("#slashPop"); s.innerHTML = '<div class="slash-item"><span></span><b>/demo</b><span>' + "x".repeat(400) + '</span></div>'; return true; })()`);
    const bad = [];
    const check = async (where) => {
      for (const sel of POPOVERS) {
        await page.evaluate(`(() => { for (const s of ${JSON.stringify(POPOVERS)}) document.querySelector(s).hidden = s !== ${JSON.stringify(sel)}; return true; })()`);
        const m = await measure(sel);
        if (!(m.width > 100) || m.left < -0.5 || m.right < -0.5) bad.push(`${where} ${sel}: left ${m.left.toFixed(1)}, right ${m.right.toFixed(1)}, width ${m.width.toFixed(1)}`);
      }
    };
    for (const width of [2560, 1920, 1440, 1100, 820, 520, 360]) { await page.viewport(width, 900); await check(`${width}px`); }
    await page.viewport(1440, 900);
    for (const scale of ["1.2", "0.85", "1"]) { await page.evaluate(`document.documentElement.style.setProperty("--ui-scale", "${scale}"), true`); await check(`scale ${scale}`); }
    for (const style of ["codex", "claude"]) { await page.evaluate(`document.body.dataset.style = "${style}", true`); await check(`style ${style}`); }
    assert.deepEqual(bad, []);
    assert.deepEqual(page.errors, []);
  });
});
