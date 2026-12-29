// /api/royal-sky/* (v1.1.0, docs/DESIGN_RULES.md SKY-03 and SKY-04). On the existing 127.0.0.1 server, behind its launch
// token. Every change needs that token in the X-RoyalSwarm-Token header; a token in the address can only read. Bee tokens
// and the phone gateway never get here.
import { LEGACY_BEE_HEADERS, windowToken } from "./brand_names.mjs";
import { LOCAL_IMAGE_TOKEN_HEADER } from "./local_image.mjs";

export const ROYAL_SKY_PREFIX = "/api/royal-sky";
const BEE_HEADERS = Object.freeze([LOCAL_IMAGE_TOKEN_HEADER, "x-royalswarm-browser-token", ...LEGACY_BEE_HEADERS]);
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

export function createRoyalSkyRoutes({ sky, readBody, send, authOn = undefined }) {
  const input = async (req, limit = 64 * 1024) => { const v = await readBody(req, limit); if (!v || typeof v !== "object" || Array.isArray(v)) throw err(400, "a JSON object is required"); return v; };
  const POST = {
    "settings": (b) => sky.settings(b), "observe": (b) => sky.observe(b), "forget-look": () => sky.forgetLook(), "command": (b) => sky.command(b),
    "queue/next": (b) => sky.queueNext(b), "queue/remove": (b) => sky.queueRemove(b), "queue/clear": () => sky.queueClear(),
    "approve": (b) => sky.approve(b), "next": () => sky.next(), "reject": (b) => sky.reject(b), "edit": (b) => sky.edit(b), "result": (b) => sky.result(b),
    "stop": (b) => sky.emergencyStop(b.reason), "resume": () => sky.resume(),
    "workflows": (b) => sky.workflows.save(b), "workflows/preview": (b) => sky.workflows.preview(b), "workflows/run": (b) => sky.workflows.run(b),
  };
  return async function handle(req, res, url) {
    if (url.pathname !== ROYAL_SKY_PREFIX && !url.pathname.startsWith(`${ROYAL_SKY_PREFIX}/`)) return false;
    if (BEE_HEADERS.some((h) => req.headers[h] !== undefined)) throw err(401, "bees cannot use Royal-Sky");
    const area = url.pathname.slice(ROYAL_SKY_PREFIX.length + 1);
    if (req.method === "GET" && (area === "" || area === "state")) { send(res, 200, sky.snapshot()); return true; }
    if (req.method === "GET") throw err(404, "not found");
    if (authOn !== false && !windowToken(req)) throw err(403, "this needs the Royal-Swarm window");
    const wf = /^workflows\/([\w-]{1,60})$/.exec(area);
    if (req.method === "DELETE" && wf) { send(res, 200, sky.workflows.remove(wf[1])); return true; }
    if (req.method !== "POST" || !Object.hasOwn(POST, area)) throw err(404, "not found");
    let out; try { out = await POST[area](await input(req, area === "observe" ? 512 * 1024 : undefined)); } catch (e) { if (!e?.status) throw e; send(res, e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }); return true; } // the page reacts to "changed" and "look_first"
    send(res, 200, out); return true;
  };
}
