// Local picture batches (v2.16.0, docs/DESIGN_RULES.md MED-02). Several pictures, strictly one after the other, under ONE GPU
// lease that is held from the first picture to the last. Only engines of this PC: a paid service can never be batched (MED-01).
// Stop ends the picture that is being made and drops the rest. END NOW does the same through stop().
import crypto from "node:crypto";
import { safeSlice } from "./context_meter.mjs"; // v1.1.11 (M2b): a cut never leaves half an emoji

export const BATCH_ENGINES = Object.freeze({ comfy: "ComfyUI", local: "Local picture generator" });
export const BATCH_LIMITS = Object.freeze({ perShot: 20, total: 40, failuresInARow: 2 });
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

/** The engine of a batch, or an error. A paid provider is refused by name and by default. */
export function batchEngine(raw) {
  if (typeof raw !== "string" || !Object.hasOwn(BATCH_ENGINES, raw)) throw err(400, "a batch only runs on this PC, never on a service that costs money", "paid_batch");
  return raw;
}
/** One entry per picture, shot by shot. */
export function batchItems({ shotIds, count = 1 }) {
  const ids = [...new Set(Array.isArray(shotIds) ? shotIds : [])]; const n = Number(count);
  if (!ids.length) throw err(400, "choose at least one shot", "empty_batch");
  if (!Number.isInteger(n) || n < 1 || n > BATCH_LIMITS.perShot) throw err(400, `choose 1 to ${BATCH_LIMITS.perShot} pictures per shot`, "bad_count");
  if (ids.length * n > BATCH_LIMITS.total) throw err(400, `one batch makes at most ${BATCH_LIMITS.total} pictures`, "too_many");
  return ids.flatMap((shotId) => Array.from({ length: n }, () => ({ shotId })));
}

/**
 * deps: { lease, render: async (item, { signal, held, batch }) => { status: "done" | "failed" | "stopped", message? },
 *         mayStart: () => void (throws when nothing new may start), onChange?: (projectId) => void }
 */
export function createMediaBatch({ lease, render, mayStart = () => {}, onChange = () => {} }) {
  let current = null; // the running batch, or the last one (for the line that says how it ended)
  const view = (b) => ({ id: b.id, projectId: b.projectId, engine: b.engine, state: b.state, active: b.active, total: b.items.length, at: b.at, done: b.done, failed: b.failed, left: b.items.length - b.done - b.failed, message: b.message });
  const changed = (b) => { try { onChange(b.projectId); } catch { /* display only */ } };

  /** `prepare(signal)` looks at everything that can be wrong before the first picture; it already counts as part of the batch. */
  async function start({ projectId, engine, items, options = {}, prepare = async () => {} }) {
    batchEngine(engine); if (!items?.length || items.length > BATCH_LIMITS.total) throw err(400, `one batch makes 1 to ${BATCH_LIMITS.total} pictures`, "too_many");
    if (current?.active) throw err(409, "a batch is still running", "busy"); mayStart();
    // On the books before the first wait, so a second click and END NOW both see it.
    const before = current; let finish; const b = { id: `mbt_${crypto.randomBytes(8).toString("hex")}`, projectId, engine, items, options, ac: new AbortController(), state: "starting", active: true, at: 0, done: 0, failed: 0, message: "", ended: new Promise((r) => { finish = r; }) };
    current = b; let got;
    try { await prepare(b.ac.signal); if (!b.ac.signal.aborted) mayStart(); got = await lease.acquire({ label: "The picture batch", signal: b.ac.signal }); if (!got.ok) throw err(b.ac.signal.aborted ? 499 : 409, got.reason, got.code); } catch (e) { b.active = false; current = before; finish(); changed(b); throw b.ac.signal.aborted ? err(499, "stopped", "stopped") : e; }
    b.state = "running"; void drive(b, got).finally(finish); return view(b);
  }
  async function drive(b, got) {
    let inARow = 0;
    try {
      for (const item of b.items) {
        if (b.ac.signal.aborted) break;
        try { mayStart(); } catch (e) { b.message = e.message; b.ac.abort(); break; }
        b.at++; changed(b);
        const r = await render(item, { signal: b.ac.signal, held: got, batch: b }).catch((e) => ({ status: "failed", message: e?.message || "it did not work" }));
        if (r.status === "done") { b.done++; inARow = 0; continue; }
        if (r.status === "stopped" || b.ac.signal.aborted) { b.ac.abort(); break; }
        b.failed++; b.message = safeSlice(r.message || "a picture failed", 0, 300);
        if (++inARow >= BATCH_LIMITS.failuresInARow && b.done + b.failed < b.items.length) { b.message = `Ended after ${inARow} failures in a row. ${b.message}`; break; }
      }
    } finally {
      got.release(); b.active = false; b.state = b.ac.signal.aborted ? "stopped" : b.done === b.items.length ? "done" : "failed"; changed(b);
    }
  }
  /** Drops everything that is still waiting and ends the picture that is being made. */
  function stop() { if (!current?.active) return false; current.state = "stopping"; current.ac.abort(); changed(current); return true; }
  return {
    start, stop,
    async stopAll() { const b = current; if (!stop()) return; await b.ended; },
    active: () => Boolean(current?.active),
    status: (projectId) => (current && current.projectId === projectId ? view(current) : null),
  };
}
