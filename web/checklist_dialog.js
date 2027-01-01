// v1.3.0 (MTH-15): the question before a merge or an accept that deletes pictures of the art checklist. Plain DOM inside the app's own modal().
// The server computes the list and the result; this page only shows them and sends back which button was clicked.
import { esc } from "./shared_utils.js";

const arr = (v) => (Array.isArray(v) ? v : []);
const count = (n) => `${n} ${n === 1 ? "file" : "files"}`;
const WORDS = { merge: { title: "This Merge Deletes Checklist Art", both: "Merge & Update Checklist", only: "Merge Only" }, accept: { title: "This Work Deletes Checklist Art", both: "Accept & Update Checklist", only: "Accept Only" } };
const list = (files) => `<ul data-ck-list style="margin:6px 0 10px 18px;padding:0;max-height:220px;overflow-y:auto;overflow-wrap:anywhere;">${files.map((f) => `<li><code>${esc(f)}</code></li>`).join("")}</ul>`;

/** The dialog as pure HTML. check: previewView() of server/checklist_sync.mjs. */
export function checklistDialogHtml(check) {
  const w = WORDS[check?.action] || WORDS.merge; const files = arr(check?.files); const added = arr(check?.added);
  const after = check?.note || `${count(check?.left || 0)} ${check?.left === 1 ? "stays" : "stay"} on the checklist.`;
  return `<form class="modal small" role="dialog" aria-modal="true" aria-label="${esc(w.title)}"><h3>${esc(w.title)}</h3>
    <div class="modal-text"><div>${count(files.length)} your production contract still asks for:</div>${list(files)}
    <div><b>If you update the checklist:</b> ${esc(after)}</div>${added.length ? list(added) : ""}
    <div style="margin-top:8px"><b>If not:</b> the contract keeps asking for the deleted ${files.length === 1 ? "file" : "files"}. Your proofs and permissions stay either way.</div></div>
    <div class="set-actions"><span class="set-msg"></span><button type="button" class="btn" data-ck="">Cancel</button><button type="button" class="btn" data-ck="merge_only">${esc(w.only)}</button><button type="submit" class="btn primary" data-ck="update">${esc(w.both)}</button></div></form>`;
}

/** Ask the user. -> { choice, token } for the server, or null when they cancelled. */
export function askChecklist({ modal, check }) {
  return new Promise((resolve) => {
    const { back, form, close } = modal(checklistDialogHtml(check), { onDismiss: () => resolve(null) });
    const end = (choice) => { close(); resolve(choice ? { choice, token: check.token } : null); };
    for (const b of back.querySelectorAll("[data-ck]")) if (b.type === "button") b.onclick = () => end(b.dataset.ck);
    form.onsubmit = (ev) => { ev.preventDefault(); end("update"); };
    back.querySelector('[data-ck="merge_only"]')?.focus(); // Enter never changes the checklist by accident
  });
}

/** What happened to the checklist, as one toast. result: { updated, files, warning } */
export function checklistResult(result) {
  if (result?.warning) return { text: result.warning, error: true };
  return result?.updated ? { text: `Art checklist updated: ${count(arr(result.files).length)} removed`, error: false } : null;
}
