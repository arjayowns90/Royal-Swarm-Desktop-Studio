// Kling with the user's own API key (v2.17.0, docs/DESIGN_RULES.md MED-11). Every paid run is one click on one price.
//  - The key lives in the encrypted key store only. It is sent to api-singapore.klingai.com and nowhere else.
//  - The one paid call is client.submit() inside submit(): approval used up, run saved, sent once, never sent again.
//  - Our own run number goes along as `external_task_id`, so a run whose answer was lost can be looked up afterwards.
// API facts: kling.ai/document-api (authentication, pricing, text-to-video, image-to-video, task query).
import crypto from "node:crypto";
import { safeSlice } from "./context_meter.mjs";
import { redactSecrets, validateKeyValue } from "./keystore.mjs";
import { requestHash } from "./media_spend.mjs";
import { openOutput } from "./provider_higgsfield.mjs";

export const KLING_API = "https://api-singapore.klingai.com";
export const KLING_KEY = "klingApiKey";
export const KLING_WEB = "https://app.klingai.com/";
export const KLING_KEYS_PAGE = "https://kling.ai/dev/api-key";
/** The day the price list below was read from Kling's own page. */
export const KLING_PRICES_SEEN = "2026-12-27";
const RATE = (id, units, usd) => Object.freeze({ id, units, usd }); // per second of video, list price
const WIDE = Object.freeze(["21:9", "16:9", "9:16", "1:1", "4:3", "3:4"]);
export const KLING_MODELS = Object.freeze([
  Object.freeze({ id: "kling-4.0-flash", name: "Kling 4.0 Flash", minSec: 3, maxSec: 20, aspects: WIDE, rates: Object.freeze([RATE("720p", 0.6, 0.094)]) }),
  Object.freeze({ id: "kling-3.0-turbo", name: "Kling 3.0 Turbo", minSec: 3, maxSec: 15, aspects: Object.freeze(["16:9", "9:16", "1:1"]), rates: Object.freeze([RATE("720p", 0.8, 0.112), RATE("1080p", 1, 0.14)]) }),
  Object.freeze({ id: "kling-4.0", name: "Kling 4.0", minSec: 3, maxSec: 30, aspects: WIDE, rates: Object.freeze([RATE("720p", 1, 0.157), RATE("1080p", 1.5, 0.235), RATE("4k", 3.5, 0.549)]) }),
]);
const PROMPT_MAX = 2500; const PICTURE_MAX = 30 * 1024 * 1024; const PICTURE_MIN_SIDE = 300; const JSON_MAX = 4 * 1024 * 1024;
const TASK_ID = /^[\w-]{4,120}$/;
const err = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const round2 = (n) => Math.round(n * 100) / 100;
const unitsText = (n) => `${n} Kling unit${n === 1 ? "" : "s"}`;

// ==== Price and request ====
const modelOf = (id) => KLING_MODELS.find((m) => m.id === id) || (() => { throw err(400, "choose one of the Kling models", "bad_model"); })();
const rateOf = (m, resolution) => m.rates.find((r) => r.id === resolution) || (() => { throw err(400, `${m.name} offers ${m.rates.map((r) => r.id).join(", ")}`, "bad_resolution"); })();

/** What the button and the card say. Units come from Kling's price list; the dollar figure is only ever a rough guide. */
export function klingPrice({ model, resolution, durationSec }) {
  const rate = rateOf(modelOf(model), resolution); const units = round2(rate.units * durationSec);
  return { kind: "list", units, credits: null, label: `Spend ${unitsText(units)}`, notice: `Uses ${unitsText(units)} of your own Kling account: ${rate.units} per second, ${durationSec} seconds (Kling's price list of ${KLING_PRICES_SEEN}). Roughly $${(rate.usd * durationSec).toFixed(2)} at list price. The dollar amount is approximate and depends on your plan; Kling's own bill counts.` };
}

/** Width and height of a PNG or JPEG, or null. Kling refuses small pictures, and that is better known before the click. */
export function pictureSize(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length < 4 || b.readUInt16BE(0) !== 0xffd8) return null;
  for (let at = 2; at + 9 < b.length && b[at] === 0xff;) {
    const mark = b[at + 1]; if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    at += 2 + b.readUInt16BE(at + 2);
  }
  return null;
}

/** Exactly what one click would send. What Kling cannot do is an error here; nothing is quietly changed to fit. */
export function buildKlingRequest({ prompt, negative = "", model, resolution, aspect, durationSec, picture = null }) {
  const m = modelOf(model); rateOf(m, resolution);
  if (!Number.isInteger(durationSec) || durationSec < m.minSec || durationSec > m.maxSec) throw err(400, `${m.name} makes clips of ${m.minSec} to ${m.maxSec} whole seconds; change the seconds of this shot`, "bad_duration");
  const avoid = negative ? `\nAvoid: ${negative}` : ""; const whole = `${prompt}${avoid}`; const text = whole.length <= PROMPT_MAX ? whole : safeSlice(prompt, 0, PROMPT_MAX);
  const options = { watermark_info: { enabled: false } }; const shortened = text !== whole;
  if (!picture) {
    if (!m.aspects.includes(aspect)) throw err(400, `${m.name} makes ${m.aspects.join(", ")}, not ${aspect}; change the format of this shot`, "bad_aspect");
    return { tool: "text-to-video", path: `/text-to-video/${m.id}`, prompt: text, shortened, body: { prompt: text, settings: { resolution, aspect_ratio: aspect, duration: durationSec }, options } };
  }
  if (!["image/png", "image/jpeg"].includes(picture.mime)) throw err(415, "Kling takes a PNG or JPEG start frame; replace this picture", "bad_picture");
  if (picture.bytes.length > PICTURE_MAX) throw err(413, "Kling takes a start frame of up to 30 MB; use a smaller picture", "bad_picture");
  const size = pictureSize(picture.bytes); const ratio = size ? size.width / size.height : 1;
  if (size && (Math.min(size.width, size.height) < PICTURE_MIN_SIDE || ratio < 0.4 || ratio > 2.5)) throw err(400, `Kling needs a start frame of at least ${PICTURE_MIN_SIDE} pixels on each side and no longer than 2.5 to 1; this one is ${size.width} x ${size.height}`, "bad_picture");
  // No aspect here: with a start frame Kling follows the picture.
  return { tool: "image-to-video", path: `/image-to-video/${m.id}`, prompt: text, shortened, body: { contents: [{ type: "prompt", text }, { type: "first_frame", url: picture.bytes.toString("base64") }], settings: { resolution, duration: durationSec }, options } };
}

// ==== The connection ====
/** Refusals that say for certain that nothing was started and nothing was charged. Everything else after the send is unclear. */
const NEVER_STARTED = new Set(["bad_key", "no_units", "not_allowed", "content", "limited"]);
/** Kling's own error numbers in plain words. Its message is added, never the key. */
function refusal(status, body, key) {
  const n = Number(body?.code) || 0; const said = safeSlice(redactSecrets(String(body?.message || "").split("\n")[0], [key]), 0, 200); const because = said ? `: ${said}` : "";
  if (status === 401 || (n >= 1000 && n <= 1004)) return err(401, "Kling did not accept the API key", "bad_key");
  if ([1100, 1101, 1102].includes(n)) return err(409, `This Kling account cannot pay for it right now${because}`, "no_units");
  if ([1202, 1203].includes(n) || status === 404) return err(404, `Kling does not know this${because}`, "not_found");
  if (n === 1103 || status === 403) return err(409, `This Kling account may not use this${because}`, "not_allowed");
  if ([1300, 1301].includes(n)) return err(409, `Kling refused the prompt or the picture${because}`, "content");
  if (status === 429) return err(409, `Kling is limiting this account right now${because}`, "limited");
  if (status >= 500) return err(502, `Kling has a problem on its side${because}`, "kling_down");
  return err(502, `Kling refused this${because || ` (HTTP ${status})`}`, "refused");
}
async function readJson(r) {
  const parts = []; let n = 0; for await (const c of r.body || []) { n += c.length; if (n > JSON_MAX) throw err(502, "Kling sent an answer that is too large", "bad_answer"); parts.push(c); }
  try { return JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { return null; }
}
/** One finished, running or failed task as Kling lists it. A state Royal-Swarm does not know is "unclear", never "failed". */
export function readTask(row) {
  const cost = (type) => round2((Array.isArray(row?.billing) ? row.billing : []).filter((b) => b?.charge_type === type).reduce((n, b) => n + (Number(b.amount) || 0), 0));
  return {
    id: String(row?.id ?? ""), state: { submitted: "running", processing: "running", succeeded: "done", failed: "failed" }[row?.status] || "unclear", message: safeSlice(String(row?.message || "").split("\n")[0], 0, 200),
    urls: (Array.isArray(row?.outputs) ? row.outputs : []).filter((o) => o?.type === "video" && /^https:\/\//i.test(String(o.url))).map((o) => o.url), units: cost("unit"), cash: cost("cash"),
  };
}
export function createKlingClient({ fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 20_000, sendMs = 90_000 } = {}) {
  /** One request, one try. `sent: false` stands only on an error that came before it left. */
  async function call(key, pathName, { body = null, guard = null, ms = timeoutMs } = {}) {
    const init = { method: body ? "POST" : "GET", redirect: "manual", headers: { authorization: `Bearer ${key}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(ms) };
    try { guard?.(); } catch (e) { throw Object.assign(e, { sent: false }); }
    let r; let j; try { r = await fetchImpl(`${KLING_API}${pathName}`, init); j = await readJson(r); } catch (e) { throw e?.status ? e : err(502, e?.name === "TimeoutError" ? "Kling did not answer in time" : "Kling could not be reached", "unreachable"); }
    if (!r.ok || (j && Number(j.code) !== 0)) throw Object.assign(refusal(r.status, j, key), { http: r.status });
    if (!j) throw err(502, "Kling sent an answer Royal-Swarm cannot read", "bad_answer");
    return j;
  }
  /** Read-only. By Kling's number, or by ours when Kling's was never received. Null: Kling lists nothing under it. */
  async function find(key, { id = null, externalId = null }) {
    let j; try { j = await call(key, `/tasks?${id ? "task_ids" : "external_task_ids"}=${encodeURIComponent(id || externalId)}`); } catch (e) { if (e.code === "not_found") return null; throw e; }
    const list = [j.data].flat().filter((x) => x && typeof x === "object"); const row = list.find((x) => (id ? String(x.id) === id : (x.external_id ?? x.external_task_id ?? x.task_info?.external_task_id) === externalId)); // a task without our number is somebody else's
    return row ? readTask(row) : null;
  }
  return {
    find,
    /** Does this key work? Asks for a task that does not exist: read-only, costs nothing. */
    look: (key) => find(key, { externalId: `royal-swarm-check-${crypto.randomBytes(6).toString("hex")}` }),
    /** The one paid call. */
    async submit(key, pathName, body, { guard }) {
      const j = await call(key, pathName, { body, guard, ms: sendMs }); const jobId = String(j.data?.id ?? "");
      if (!TASK_ID.test(jobId)) throw err(502, "Kling took the request but gave no number for it", "bad_answer");
      return { jobId };
    },
  };
}

// ==== Kling in the Media Studio ====
/** `studio` hands over its own library, spend gate, run rows and stop marks, so there is one set of each. */
export function createKlingStudio({ studio, keystore, refreshSecrets, fetchImpl, open = openOutput, now = Date.now }) {
  const { lib, gate, busy, own, compile, setRun, runOut, joinShot, watch, recover, mayStart, isClosed, changed, connectionsChanged, projectName, firstMs, maxBytes } = studio;
  const client = createKlingClient(fetchImpl ? { fetchImpl } : {}); let checked = null; // { ok, reason } of the last look with the saved key
  const hasKey = () => { try { return keystore.has?.(KLING_KEY) === true; } catch { return false; } };
  const keyNow = async () => { const k = hasKey() ? await keystore.getKey(KLING_KEY) : null; if (!k) throw err(401, "save your Kling API key under Connections first", "no_key"); return k; };
  const why = (e) => (e?.status ? safeSlice(e.message, 0, 300) : "something went wrong");
  const note = (v) => { checked = v; connectionsChanged(); };

  const status = () => ({ hasKey: hasKey(), checked: hasKey() ? checked : null, web: KLING_WEB, keysPage: KLING_KEYS_PAGE, pricesSeen: KLING_PRICES_SEEN, models: KLING_MODELS.map((m) => ({ id: m.id, name: m.name, minSec: m.minSec, maxSec: m.maxSec, aspects: m.aspects, resolutions: m.rates.map((r) => r.id) })) });
  /** The key is tried with a read-only question first. One that Kling refuses is not saved and does not replace a working one. */
  async function saveKey(raw) {
    let key; try { key = validateKeyValue(raw); } catch { throw err(400, "that does not look like a Kling API key; copy the whole key again", "bad_key"); }
    let seen = { ok: true, reason: "" }; try { await client.look(key); } catch (e) { if (e.code === "bad_key") throw err(400, "Kling did not accept this key, so it was not saved", "bad_key"); seen = { ok: false, reason: `The key is saved, but it could not be checked: ${why(e)}` }; }
    await keystore.setKey(KLING_KEY, key); await refreshSecrets(); gate.clear(); note(seen); return status();
  }
  async function clearKey() { gate.clear(); await keystore.clearKey(KLING_KEY); await refreshSecrets(); note(null); return status(); }

  /** Built from the saved shot every time, without a wait, so what is checked is what is sent. */
  function paidRequest({ projectId, shotId, model, resolution }, key) {
    const shot = own(lib.shots.get(shotId), projectId, "shot"); const c = compile(shot, "kling"); if (!c.prompt) throw err(400, "describe the shot first", "no_prompt");
    const picture = shot.startFrameId ? lib.assets.outboundImage(shot.startFrameId, projectId) : null;
    const r = buildKlingRequest({ prompt: c.prompt, negative: c.negative, model, resolution, aspect: shot.aspect, durationSec: shot.durationSec, picture }); const price = klingPrice({ model, resolution, durationSec: shot.durationSec });
    const account = crypto.createHash("sha256").update(`kling:${key}`).digest("hex"); // another key is another account
    return { ...r, price, shot, shortened: r.shortened || c.truncated, request: { account, projectId, shotId, shotRev: shot.rev, provider: "kling", tool: r.tool, model, settings: { resolution, aspect: picture ? null : shot.aspect, durationSec: shot.durationSec }, prompt: r.prompt, refHashes: picture ? [picture.sha256] : [], quantity: 1, price } };
  }
  /** A run whose outcome is unclear holds back the next one. A run of a deleted project cannot lock anybody out. */
  function noneUnclear() { const r = lib.runs.open().find((x) => x.provider === "kling" && x.status === "unknown" && projectName(x.projectId) !== null); if (r) throw err(409, `one Kling run in the project "${safeSlice(projectName(r.projectId), 0, 80)}" has no clear end and may have used units; check or close it there first`, "unknown_open"); }

  async function offer(input) {
    recover(); mayStart(); noneUnclear(); const key = await keyNow(); paidRequest(input, key);
    try { await client.look(key); } catch (e) { note({ ok: false, reason: why(e) }); throw e; } // a refused key is found out here, not after the click
    if (checked?.ok !== true) note({ ok: true, reason: "" });
    const r = paidRequest(input, key); const o = gate.offer(r.request); // the shot may have been edited while Kling was asked
    return { approval: o.token, expiresAt: o.expiresAt, price: r.price, prompt: r.prompt, truncated: r.shortened, model: modelOf(input.model).name, resolution: input.resolution, aspect: r.tool === "text-to-video" ? r.shot.aspect : "", durationSec: r.shot.durationSec, references: r.request.refHashes.length, quantity: 1, web: KLING_WEB };
  }
  /** The click. Used up before anything is sent; sent once; never sent again by the app. */
  async function submit({ approval, ...input }) {
    if (typeof approval !== "string" || !approval) throw err(403, "a paid Kling run starts only with your own click on its price", "needs_click");
    recover(); const key = await keyNow(); mayStart(); const r = paidRequest(input, key); const { projectId, shotId } = r.request;
    gate.consume(approval, r.request); // from here until the request leaves nothing waits, so two clicks can never both pass
    noneUnclear();
    const run = lib.runs.create({ projectId, shotId, provider: "kling", status: "submitting", label: `${modelOf(input.model).name} ${input.resolution}`, outputKind: "video", price: r.price, requestHash: requestHash(r.request) });
    const ac = new AbortController(); busy.set(run.id, ac); changed(projectId);
    const guard = () => { if (ac.signal.aborted || isClosed()) throw err(499, "It was stopped", "stopped"); };
    const end = (patch) => { busy.delete(run.id); return runOut(setRun(run.id, patch)); };
    let jobId = null;
    try {
      try { ({ jobId } = await client.submit(key, r.path, { ...r.body, options: { ...r.body.options, external_task_id: run.id } }, { guard })); } catch (e) {
        if (e?.sent === false) return end({ status: "stopped", message: `${why(e)}. The generation was not started.` });
        if (NEVER_STARTED.has(e?.code) && e.http < 500) return end({ status: "failed", message: `${why(e).replace(/[.\s]+$/, "")}. The generation was not started.` });
        const out = end({ status: "unknown", message: `${why(e)}. It is not sent again. Check the status here, or look at Kling's website.` }); watch(run.id, firstMs, now()); return out;
      }
      const out = end({ status: "submitted", jobId, message: "" }); watch(run.id, firstMs, now()); return out;
    } catch (e) { // the request may be out and its row could not be written: it must not look as if nothing had happened
      try { return end({ status: "unknown", ...(jobId ? { jobId } : {}), message: "The answer could not be saved. It is not sent again. Check the status here." }); } catch { throw e; } // the row says "submitting", which the next start turns into "unknown"
    } finally { busy.delete(run.id); }
  }

  const bill = (t) => (t.units ? `Kling took ${unitsText(t.units)}.` : t.cash ? `Kling charged ${t.cash} from your balance.` : "");
  /** Read-only look at one run, by hand or by the timer. Fetches the clip once it is there. */
  async function check(run) {
    if (!["submitted", "unknown"].includes(run.status) || busy.has(run.id)) return runOut(run);
    const ac = new AbortController(); busy.set(run.id, ac); const end = (patch) => { busy.delete(run.id); return runOut(setRun(run.id, patch)); };
    try {
      let t; try { t = await client.find(await keyNow(), run.jobId ? { id: run.jobId } : { externalId: run.id }); } catch (e) { end({ message: `The status could not be checked: ${why(e)}` }); throw e; } // with a message the user can also close it
      if (!t) return end({ status: "unknown", message: "Kling lists no generation for this run under the saved key. If Kling's website shows none either, close this entry." });
      const known = TASK_ID.test(t.id) ? { jobId: t.id } : {};
      if (t.state === "failed") return end({ ...known, status: "failed", message: ["Kling says this generation failed", t.message && `: ${t.message}`, ". ", bill(t)].filter(Boolean).join("").trim() });
      if (t.state === "running") return end({ ...known, status: "submitted", message: "" });
      if (t.state !== "done") return end({ ...known, status: "unknown", message: "Kling gave no clear status. Check again later or look at the website." });
      if (!t.urls.length) return end({ ...known, status: "unknown", message: "Kling says it is done but named no file. Get it from the website and import it." });
      try {
        const res = await open(t.urls[0], { signal: ac.signal, maxBytes }); await lib.needRoom(Number(res.headers?.["content-length"]) || 200 * 1024 * 1024);
        const a = await lib.assets.intake(res, { projectId: run.projectId, group: "render", name: "Kling video", origin: "Kling", kinds: ["video"], maxBytes, signal: ac.signal }); joinShot(run.shotId, a.id);
        return end({ ...known, status: "done", assetIds: [a.id], message: bill(t) });
      } catch (e) { return end({ ...known, status: "unknown", message: `It is finished at Kling, but the file could not be fetched: ${why(e)}. Check again, or get it from the website and import it.` }); }
    } finally { busy.delete(run.id); }
  }
  return { status, saveKey, clearKey, offer, submit, check };
}
