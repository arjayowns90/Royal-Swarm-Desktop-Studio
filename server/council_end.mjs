// v1.1.10: a council or check that has ended leaves nobody "working". The one place that closes what was still open in a saved result.
const STILL = new Set(["running", "queued"]);
const list = (v) => (Array.isArray(v) ? v : []).filter((x) => x && typeof x === "object");

/**
 * Close every seat, answer, summary, checker and fix that still runs. status = "cancelled" (the user's Stop), "interrupted" (the app closed) or
 * "failed". Changes `result` itself and returns how many were closed.
 */
export function endOpenRecords(result, status, why = status) {
  if (!result || typeof result !== "object") return 0;
  let n = 0;
  const end = (x, reason = "error") => { if (!x || typeof x !== "object" || !STILL.has(x.status)) return; x.status = status; x[reason] ||= why; n++; };
  Object.values(result.seatStates && typeof result.seatStates === "object" ? result.seatStates : {}).forEach((s) => end(s));
  for (const r of list(result.rounds)) list(r.outputs).forEach((o) => end(o));
  end(result.summary); // Queen Bee's summary of a one-round council
  const qa = result.qa;
  if (qa && typeof qa === "object") {
    end(qa, "endedBy");
    for (const r of list(qa.rounds)) list(r.checkers).forEach((c) => end(c));
    end(qa.fix, "reason");
  }
  return n;
}
