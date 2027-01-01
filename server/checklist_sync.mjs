// v1.3.0 (docs/DESIGN_RULES.md MTH-15): deleted art and the art checklist. A merge or an accept that takes checklist pictures away asks the user
// first, and only that answer changes the checklist afterwards.
//
//  - previewDeleted() runs before anything is merged: which checklist files the work deletes, and what would happen to the list.
//  - askDeleted() is that look for one merge or accept. When it cannot be completed, nothing is merged. Its recheck() runs again inside the merge, behind
//    the project lock, on exactly the commit that is merged: the user's click counts for those files and that contract revision only.
//  - syncDeleted() runs after it: every file is looked at again on disk, and the result must be exactly what the user saw.
//
// Owns: the question, its token, and the check afterwards. Does NOT own: the merge (git_worktrees.mjs), the checklist itself (production_gate.mjs).
// Data flow: deleted files -> preview -> the user's click -> merge -> syncDeleted -> amendChecklist. A bee's deletion alone never changes anything.
// Partners: studio.mjs (Merge, Keep), index.mjs (a bee's own worktree), methods_upgrade.mjs (planArtChecklist), web/checklist_dialog.js.
import path from "node:path";
import { canonicalJson, sha256Hex } from "./db_store.mjs";
import { artChecklistOf, planArtChecklist } from "./methods_upgrade.mjs";

/** The refusal that carries the question: 409 { code, checklist }. */
export const CHECKLIST_CODE = "checklist_deletes";
/** The user's two answers. */
export const CHECKLIST_CHOICES = Object.freeze(["update", "merge_only"]);

const low = (f) => String(f).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

/** scanDir: the folder that looks like the project will look afterwards (the job's own copy). -> null, or { files, left, added, outcome, note, token, … } */
export function previewDeleted({ gate, projectId, deleted, scanDir, action = "merge" }) {
  const st = deleted?.length ? gate.status(projectId) : null;
  if (!st?.approved) return null;
  const gone = new Set(deleted.map(low));
  const before = artChecklistOf(st.contract).files;
  const files = before.filter((f) => gone.has(low(f)));
  if (!files.length) return null;
  const plan = planArtChecklist({ projectDir: scanDir, contract: st.contract, files: before.filter((f) => !gone.has(low(f))) });
  const token = sha256Hex(canonicalJson([st.revision, st.contractHash, files, plan.state])).slice(0, 32);
  return { action, files, left: plan.value.files.length, added: plan.on, outcome: plan.outcome, note: plan.note, token, state: plan.state, revision: st.revision, contractHash: st.contractHash };
}

/** What the dialog gets. */
export const previewView = ({ action, files, left, added, outcome, note, token }) => ({ action, files, left, added, outcome, note, token });

/** The look could not be completed: nothing is merged or accepted, and the user is told. */
export const UNREAD_CODE = "checklist_unread";
/**
 * look(): { files, cwd } = what this step deletes and the folder that looks like the project will, or null when it deletes nothing.
 * -> { seen, recheck(now?) }. recheck() throws unless now (default: a new look) leads to exactly what the user was asked about.
 */
export async function askDeleted({ gate, projectId, look, action = "merge" }) {
  const unread = (e) => Object.assign(new Error(`Nothing was ${action === "merge" ? "merged" : "accepted"}: it could not be checked whether this deletes pictures of the art checklist (${String(e?.message || e).split("\n")[0].slice(0, 200)}). Try again.`), { status: 409, code: UNREAD_CODE });
  const judge = (now) => { try { return now ? previewDeleted({ gate, projectId, deleted: now.files, scanDir: now.cwd, action }) : null; } catch (e) { throw unread(e); } };
  const read = async () => {
    let now = null;
    try { if (gate.status(projectId)?.approved) now = await look(); } catch (e) { if (e?.status === 404) throw e; throw unread(e); }
    return judge(now);
  };
  const seen = await read();
  return { seen, recheck: async (now = null) => {
    const again = now ? judge(now) : await read();
    if ((again?.token ?? null) === (seen?.token ?? null)) return;
    if (again) throw question(again, Boolean(seen));
    throw Object.assign(new Error("The work or the production contract changed since you were asked. Nothing was merged. Try again."), { status: 409, code: "checklist_changed" });
  } };
}

/** The user's answer, or the question as an error when there is none yet or the work changed since it was asked. -> "update" | "merge_only" | null */
export function checklistAnswer(seen, answer) {
  if (!seen) return null;
  const known = CHECKLIST_CHOICES.includes(answer?.choice);
  if (known && answer.token === seen.token) return answer.choice;
  throw question(seen, known);
}
function question(seen, changed) {
  const n = seen.files.length;
  return Object.assign(new Error(`${changed ? "The work changed since you were asked. " : ""}This deletes ${n} ${n === 1 ? "file" : "files"} of the art checklist. Choose whether the checklist is updated as well.`), { status: 409, code: CHECKLIST_CODE, checklist: previewView(seen) });
}

/** After the merge, on the user's click. It never throws: the merge is done, so a problem is only told. -> { updated, files, warning } */
export function syncDeleted({ gate, projectId, projectDir, seen }) {
  const no = (why) => ({ updated: false, files: [], warning: `The art checklist was not changed: ${why} You can do it in Audit & Upgrade Production Methods.` });
  try {
    const still = seen.files.filter((f) => !gate.isGone(path.join(projectDir, f)));
    if (still.length) return no(`${still.slice(0, 3).join(", ")} ${still.length === 1 ? "is" : "are"} still in the project.`);
    const st = gate.status(projectId);
    if (!st?.approved || st.revision !== seen.revision || st.contractHash !== seen.contractHash) return no("the contract changed meanwhile.");
    const gone = new Set(seen.files.map(low));
    const plan = planArtChecklist({ projectDir, contract: st.contract, files: artChecklistOf(st.contract).files.filter((f) => !gone.has(low(f))) });
    if (canonicalJson(plan.state) !== canonicalJson(seen.state)) return no("the result would not be the one you were shown.");
    const done = gate.amendChecklist({ projectId, contract: plan.contract, expectedRevision: seen.revision, expectedContractHash: seen.contractHash, source: "approved_deletion", userInitiated: true });
    return { updated: done.changed, files: seen.files, warning: done.warning };
  } catch (e) { return no(`${String(e?.message || e).split("\n")[0].slice(0, 240)}`); }
}
