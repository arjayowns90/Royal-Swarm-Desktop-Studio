// v1.2.34 Full State Memory. Everything the interface remembers lives in `hmd_*` browser storage, and browser storage
// belongs to one address. The desktop app falls back to another local port when its usual one is busy, so that storage
// is mirrored to the app's data folder (server/ui_memory.mjs) and brought back before app.js reads any of it.
//
// app.js imports this module FIRST and it awaits restoreUiMemory() at top level, so app.js only starts once the memory
// is in place. The wait is skipped when this address already has the newest copy (the normal start), and is capped.
import { api, authToken } from "./api.js";

export const MEM_AT = "hmd_mem_at";
export const MEM_KEY_RE = /^hmd_[\w.:@-]{1,160}$/;
/** v1.2.1 (U1): the keys the app's data folder is known to hold as they are here. Only such a key may be removed when the folder no longer has it. */
export const MEM_SYNCED = "hmd_mem_synced";
const LOCAL_ONLY = new Set([MEM_AT, MEM_SYNCED, "hmd_access_token"]);
export const isMemoryKey = (k) => typeof k === "string" && MEM_KEY_RE.test(k) && !LOCAL_ONLY.has(k);
const FLUSH_MS = 400;
const RESTORE_TIMEOUT_MS = 1500;
const VALUE_MAX = 2 * 1024 * 1024; // UI_VALUE_MAX of server/ui_memory.mjs: anything larger is skipped there without an error

/** Which copy wins at startup. "restore" = the saved file is newer (or this address is empty), "push" = this page is. */
export function memoryPlan({ localAt = 0, savedAt = 0, hasLocal = false } = {}) {
  if (!savedAt) return hasLocal ? "push" : "none";
  if (!localAt) return hasLocal ? "fill" : "restore"; // storage without a clock (older build): add what is missing only
  return savedAt > localAt ? "restore" : localAt > savedAt ? "push" : "none";
}

const readAt = (st) => { const n = Number(st.getItem(MEM_AT)); return Number.isFinite(n) && n > 0 ? n : 0; };
export function snapshotKeys(st) {
  const out = {};
  for (let i = 0; i < st.length; i++) { const k = st.key(i); if (isMemoryKey(k)) out[k] = st.getItem(k); }
  return out;
}

let started = null;
/** Bring the saved memory back (when it is newer) and start mirroring. Never throws, never blocks longer than 1.5 s. */
export function startUiMemory({ storage = null, savedAt = 0, fetchImpl = null } = {}) {
  if (started) return started;
  started = (async () => {
    let st; try { st = storage || localStorage; st.getItem(MEM_AT); } catch { return null; }
    const proto = Object.getPrototypeOf(st);
    const rawSet = proto.setItem; const rawRemove = proto.removeItem;
    const put = (k, v) => { try { rawSet.call(st, k, v); } catch { /* storage full */ } };
    const dirty = new Set(); let timer = 0;
    // Read from storage each time: a second window at this address changes the same list.
    const synced = () => { try { const l = JSON.parse(st.getItem(MEM_SYNCED) || "[]"); return new Set(Array.isArray(l) ? l.filter(isMemoryKey) : []); } catch { return new Set(); } };
    const saveSynced = (set) => { try { rawSet.call(st, MEM_SYNCED, JSON.stringify([...set])); } catch { rawRemove.call(st, MEM_SYNCED); } }; // storage full: no list is safe, an old one is not
    const plan = memoryPlan({ localAt: readAt(st), savedAt, hasLocal: Object.keys(snapshotKeys(st)).length > 0 });
    if (plan === "restore" || plan === "fill") {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), RESTORE_TIMEOUT_MS);
      const beforeAt = readAt(st); const beforeVals = snapshotKeys(st);
      try {
        const r = await api("/api/ui-memory", undefined, { signal: ac.signal });
        const curVals = snapshotKeys(st);
        const changedLocally = (k) => curVals[k] !== beforeVals[k];
        const anyLocalChange = readAt(st) > beforeAt || Object.keys({ ...beforeVals, ...curVals }).some(changedLocally);
        if (plan === "restore" && r?.values && typeof r.values === "object" && !Array.isArray(r.values) && r.at >= savedAt) {
          const list = synced(); let gone = false;
          for (const k of list) if (!Object.hasOwn(r.values, k) && !changedLocally(k)) { rawRemove.call(st, k); list.delete(k); gone = true; } // cleared at another address
          if (gone) saveSynced(list);
        }
        for (const [k, v] of Object.entries(r?.values || {})) if (isMemoryKey(k) && typeof v === "string" && !changedLocally(k) && (plan === "restore" || st.getItem(k) === null)) put(k, v);
        if (plan === "restore") { const list = synced(); for (const [k, v] of Object.entries(r?.values || {})) if (isMemoryKey(k)) { if (!changedLocally(k) && st.getItem(k) === v) list.add(k); else list.delete(k); } saveSynced(list); }
        if (!anyLocalChange) put(MEM_AT, String(r.at || savedAt));
      } catch { /* offline or slow: start with what this address has */ } finally { clearTimeout(t); }
    }
    const flush = ({ leaving = false } = {}) => {
      clearTimeout(timer); timer = 0;
      if (!dirty.size || !authToken()) return;
      const values = {}; for (const k of dirty) values[k] = st.getItem(k);
      const keys = [...dirty]; dirty.clear();
      const body = JSON.stringify({ at: readAt(st), values });
      const send = fetchImpl || fetch;
      // a closing window may only hand over 64 KB; anything bigger stays newest in this browser and is sent next start
      send("/api/ui-memory", { method: "POST", keepalive: leaving && body.length < 60_000, headers: { "content-type": "application/json", "x-royalswarm-token": authToken() }, body })
        .then((r) => {
          if (!r.ok) { if (r.status !== 413) for (const k of keys) dirty.add(k); return; }
          const list = synced(); let more = false;
          for (const k of keys) if (values[k] !== null && values[k].length <= VALUE_MAX && !dirty.has(k) && st.getItem(k) === values[k] && !list.has(k)) { list.add(k); more = true; } // not when it changed again meanwhile
          if (more) saveSynced(list);
        }).catch(() => { for (const k of keys) dirty.add(k); });
    };
    const touch = (k) => {
      dirty.add(k); const list = synced(); if (list.delete(k)) saveSynced(list); // from now on this browser has something the folder does not
      put(MEM_AT, String(Date.now()));
      if (!timer) timer = setTimeout(flush, FLUSH_MS);
    };
    proto.setItem = function setItem(k, v) {
      const mine = this === st && isMemoryKey(String(k)); const before = mine ? st.getItem(k) : null;
      rawSet.call(this, k, v);
      if (mine && before !== String(v)) touch(String(k));
    };
    proto.removeItem = function removeItem(k) {
      const had = this === st && isMemoryKey(String(k)) && st.getItem(k) !== null;
      rawRemove.call(this, k);
      if (had) touch(String(k));
    };
    if (plan === "push" || plan === "fill") { for (const k of Object.keys(snapshotKeys(st))) dirty.add(k); if (!readAt(st)) put(MEM_AT, String(Date.now())); timer = setTimeout(flush, FLUSH_MS); }
    // runs after the page's own pagehide savers (they write drafts / scroll positions in the capture phase)
    addEventListener("pagehide", () => flush({ leaving: true }));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush({ leaving: true }); });
    return { flush, plan };
  })();
  return started;
}

/** Bootstrap clock of the saved copy (the page itself never contains the values). */
function bootSavedAt() {
  try { return Number(JSON.parse(document.getElementById("hmdBootstrap")?.textContent || "{}").memAt) || 0; } catch { return 0; }
}
export const uiMemory = typeof window !== "undefined" && typeof document !== "undefined" ? await startUiMemory({ savedAt: bootSavedAt() }) : null;
