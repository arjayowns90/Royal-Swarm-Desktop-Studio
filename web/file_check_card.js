// v2.12.2 (HST-17): the one card about project files that are not in Git yet. In the chat before isolated bees start (Studio and plain
// bees), and as a dialog when a merge or an Ever-Buzz start needs the same answer. Plain DOM inside the app's own page.
//
// Its classes start with ufc- (uncommitted file check). The "files changed" card under an answer owns fc- (web/render_utils.js).
// Does NOT own: which files may be saved. The server checks every path again, so a changed page cannot save a blocked file.
import { esc } from "./api.js";

const arr = (v) => (Array.isArray(v) ? v : []);
const count = (n) => `${n} ${n === 1 ? "file" : "files"}`;
const TEXT = {
  studio: { save: "Save to Git First, Then Run Studio", why: (n) => `Studio bees work in an isolated copy that starts from your last commit. ${count(n)} would be missing or older in it.` },
  bees: { save: "Save to Git First, Then Start the Bees", why: (n) => `These bees work in isolated copies that start from your last commit. ${count(n)} would be missing or older in them.` },
  buzz: { save: "Save to Git First, Then Start Ever-Buzz", why: (n) => `Ever-Buzz works in an isolated copy that starts from your last commit. ${count(n)} would be missing or older in it.` },
  merge: { save: "Save to Git First, Then Merge", why: (n) => `${count(n)} in your project folder ${n === 1 ? "is" : "are"} not saved in Git. Save them first, so the merge cannot get mixed up with them.` },
};
const FOLDER_NOTE = {
  bees: "Project folder: the bees change your real files, one bee at a time. Royal-Swarm saves a checkpoint first.",
  studio: "Project folder: this project switches to the Checkpointed workspace. Bees change your real files, one at a time, with file copies made first. You can switch back in Studio Setup.",
};
const STATE = { new: "new", changed: "changed", deleted: "deleted" };
export function fileSize(n) {
  if (!(n > 0)) return "";
  return n >= 1048576 ? `${(n / 1048576).toFixed(n >= 104857600 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** The card's markup. It never depends on the ticks, so a tick does not redraw the list: applyTicks() puts them back after a redraw. */
export function fileCheckHtml({ id = "", kind = "bees", folder = true, project = "", check, error = "", busy = false }) {
  const t = TEXT[kind] || TEXT.bees;
  const files = arr(check?.files);
  const off = busy ? " disabled" : "";
  const unborn = Boolean(check?.startBlocked); // no first commit: only the project folder or Cancel is left, so nothing else is suggested
  const row = (f) => `<label class="ufc-row${f.locked ? " ufc-off" : ""}"><input type="checkbox" data-fc-path="${esc(f.path)}"${f.ticked && !f.locked && !unborn ? " checked" : ""}${f.locked || busy || unborn ? " disabled" : ""}><span class="ufc-main"><span class="ufc-path">${esc(f.path)}</span>${f.reason ? `<span class="ufc-why">${esc(f.reason)}</span>` : ""}</span><span class="ufc-tag">${esc([STATE[f.state] || "", fileSize(f.size)].filter(Boolean).join(" · "))}</span></label>`;
  const more = (check?.total || 0) - files.length;
  const barred = { save: check?.saveBlocked, without: check?.startBlocked };
  const none = check && !check.total; // e.g. "Check Again" after the user saved everything in another program
  const act = (choice, label, cls = "ghost") => `<button type="button" class="btn sm ${cls}" data-fc-choice="${choice}"${barred[choice] ? " disabled" : off}>${esc(label)}</button>`;
  return `<section class="perm-card ufc-card" role="group" aria-label="Files not saved in Git" data-fc-card="${esc(id)}"><div class="perm-head"><span class="perm-kind">Files not saved in Git</span>${project ? `<span class="perm-label">Project: ${esc(project)}</span>` : ""}</div>`
    + `<p class="perm-detail">${esc(unborn ? check.startBlocked : none ? "Everything is saved in Git now. Nothing is missing." : t.why(check?.total || 0))}</p>`
    + (check?.notice ? `<p class="ufc-err ufc-late" role="alert">${esc(check.notice)}</p>` : "")
    + `${unborn ? "" : `<label class="ufc-all"><input type="checkbox" data-fc-all${busy ? " disabled" : ""}> <span data-fc-count></span></label>`}<div class="ufc-files">${files.map(row).join("")}${more > 0 ? `<div class="ufc-row ufc-off">and ${more} more</div>` : ""}</div>`
    + `<p class="ufc-note">${unborn ? "Until then, saving files from this card and starting an isolated copy are not possible." : check?.saveBlocked ? `Saving is not possible right now: ${esc(check.saveBlocked)}` : `Saving makes a commit of the ticked files on ${check?.branch ? `the branch ${esc(check.branch)}` : "your branch"}, only on this PC. Nothing is pushed.`}</p>`
    + (folder && kind !== "merge" ? `<p class="ufc-note">${esc(FOLDER_NOTE[kind] || FOLDER_NOTE.studio)}</p>` : "")
    + (none || unborn ? "" : `<p class="ufc-note">${kind === "merge" ? "Leaving them: the merge goes on around them. It stops if it would change one of them." : "Starting without them: every bee is told which files it does not have, and merging later asks again."}</p>`)
    + (error ? `<p class="ufc-err" role="alert">${esc(error)}</p>` : "")
    + `<div class="perm-actions">${act("save", unborn ? t.save : `${t.save} (Suggested)`, unborn ? "ghost" : "primary")}${folder && kind !== "merge" ? act("folder", `Work in the Project Folder Instead${unborn ? " (Suggested)" : ""}`, unborn ? "primary" : "ghost") : ""}${act("without", kind === "merge" ? (none ? "Merge Now" : "Merge and Leave Them") : none ? "Start Now" : "Start Without Them")}${id && id !== "dialog" ? `<button type="button" class="btn sm ghost" data-fc-reload${off}>Check Again</button>` : ""}${act("cancel", "Cancel")}</div></section>`;
}

const tickable = (check) => arr(check?.files).filter((f) => !f.locked).map((f) => f.path);
/** Put the ticks, the counter and the save button of one drawn card in line with what the user picked. */
export function applyTicks(root, card) {
  if (!root || !card?.check) return;
  const can = tickable(card.check);
  for (const box of root.querySelectorAll("[data-fc-path]")) box.checked = card.selected.has(box.dataset.fcPath);
  const all = root.querySelector("[data-fc-all]");
  if (all) { all.checked = can.length > 0 && card.selected.size === can.length; all.indeterminate = card.selected.size > 0 && card.selected.size < can.length; }
  const label = root.querySelector("[data-fc-count]");
  if (label) label.textContent = `${card.selected.size} of ${card.check.total} ticked`;
  const save = root.querySelector('[data-fc-choice="save"]');
  if (save) save.disabled = Boolean(card.busy || card.check.saveBlocked || !card.selected.size);
}
export const startTicks = (check) => new Set(check?.startBlocked ? [] : arr(check?.files).filter((f) => f.ticked && !f.locked).map((f) => f.path));
/** Ticks the user made survive a new list, as far as those files are still in it. */
const keepTicks = (old, check) => {
  if (check?.startBlocked) return new Set();
  const seen = new Set(arr(old.check?.files).map((f) => f.path));
  return new Set(arr(check?.files).filter((f) => !f.locked && (seen.has(f.path) ? old.selected.has(f.path) : f.ticked)).map((f) => f.path));
};
function onTick(card, box) {
  if (box.dataset.fcAll !== undefined) card.selected = new Set(box.checked ? tickable(card.check) : []);
  else if (box.checked) card.selected.add(box.dataset.fcPath);
  else card.selected.delete(box.dataset.fcPath);
}
const answerOf = (card, choice) => ({ choice, fingerprint: card.check.fingerprint, ...(choice === "save" ? { paths: [...card.selected] } : {}) });

/**
 * deps: { api, toast(text, opts), modal(html, opts), rerender(), projectName(id) }.
 * Chat cards: open(slim) / closed(id) from the server's events, cards(threadId, projectId) for the list: the cards of this chat, and
 * the ones without a chat only in chats of their own project, sync() after a redraw.
 * withFileCheck(call, { kind }): run call(null); when the server answers with a list of files, ask, then call(answer). null = cancelled.
 */
export function createFileCheckCards({ api, toast, modal, rerender, projectName = () => "" }) {
  const open = new Map(); // checkId -> { id, kind, folder, threadId, projectId, check, selected, busy, error }
  const url = (id) => `/api/file-checks/${encodeURIComponent(id)}`;
  async function load(card) {
    try {
      const v = await api(url(card.id));
      card.selected = card.check ? keepTicks(card, v.check) : startTicks(v.check);
      card.check = v.check;
    } catch (e) {
      if (e.status === 404) open.delete(card.id);
      else card.error = `The files could not be listed: ${e.message}`;
    }
    rerender();
  }
  async function answer(card, choice) {
    if (card.busy) return;
    card.busy = true; card.error = ""; rerender();
    try {
      const r = await api(url(card.id), answerOf(card, choice));
      open.delete(card.id);
      if (r.warning) toast("Files saved, but Git's staged list is out of date. The card in chat says how to fix it", { ms: 9000 }); // the work asks again at once: that card shows check.notice
      else toast({ save: "Files saved in Git on this PC", folder: "Working in the project folder", without: "Starting without those files", cancel: "Cancelled" }[r.choice] || "Done", { ms: 2200 });
    } catch (e) {
      if (e.status === 404) open.delete(card.id);
      else if (e.data?.check) { card.selected = keepTicks(card, e.data.check); card.check = e.data.check; }
      card.error = e.message;
    }
    card.busy = false; rerender();
  }
  const cardAt = (el) => open.get(el.closest?.("[data-fc-card]")?.dataset.fcCard);
  const shown = (c) => (c.check ? fileCheckHtml({ ...c, project: projectName(c.projectId) }) : `<section class="perm-card ufc-card" role="status" data-fc-card="${esc(c.id)}"><p class="perm-detail">${esc(c.error || "Looking for files that are not saved in Git…")}</p>${c.error ? '<div class="perm-actions"><button type="button" class="btn sm" data-fc-reload>Try Again</button></div>' : ""}</section>`);

  function ask(check, { kind, error, before = null, onCard = () => {} }) {
    return new Promise((resolve) => {
      const card = { id: "dialog", kind, folder: check.folder === true, check, selected: before ? keepTicks(before, check) : startTicks(check), error, busy: false }; onCard(card);
      const { back, close } = modal(`<div class="modal small ufc-dialog" aria-label="Files not saved in Git">${fileCheckHtml(card)}</div>`, { onDismiss: () => resolve(null), overlay: true });
      const root = back.querySelector("[data-fc-card]");
      applyTicks(root, card);
      root.addEventListener("change", (e) => { if (e.target.matches("input")) { onTick(card, e.target); applyTicks(root, card); } });
      root.addEventListener("click", (e) => {
        const choice = e.target.closest("[data-fc-choice]")?.dataset.fcChoice;
        if (!choice) return;
        close();
        resolve(choice === "cancel" ? null : answerOf(card, choice));
      });
      root.querySelector('[data-fc-choice="save"]:not([disabled]), [data-fc-choice="cancel"]')?.focus();
    });
  }
  async function withFileCheck(call, { kind = "merge" } = {}) {
    let last = null; // the card before this one: its ticks count again when the list comes back
    for (let given = null; ;) {
      try { return await call(given); } catch (e) {
        if (!e?.data?.check) throw e;
        given = await ask(e.data.check, { kind, error: given || e.data.overlap ? e.message : "", before: last, onCard: (c) => { last = c; } });
        if (!given) return null;
      }
    }
  }
  return {
    withFileCheck,
    open(slim) {
      if (!slim?.checkId || open.has(slim.checkId)) return false;
      const card = { id: slim.checkId, kind: slim.kind, folder: slim.folder !== false, threadId: slim.threadId || null, projectId: slim.projectId || null, check: null, selected: new Set(), busy: false, error: "" };
      open.set(card.id, card);
      void load(card);
      return true;
    },
    closed(id) { if (open.delete(id)) rerender(); },
    clear() { open.clear(); },
    cards: (threadId, projectId = null) => [...open.values()].filter((c) => (c.threadId ? c.threadId === threadId : Boolean(c.projectId) && c.projectId === projectId)).map((c) => `<div class="msg perm-row">${shown(c)}</div>`),
    sync(root) { for (const el of root?.querySelectorAll?.("[data-fc-card]") || []) applyTicks(el, open.get(el.dataset.fcCard)); },
    onChange(e) {
      const card = cardAt(e.target);
      if (!card?.check) return false;
      onTick(card, e.target);
      applyTicks(e.target.closest("[data-fc-card]"), card);
      return true;
    },
    onClick(e) {
      const card = cardAt(e.target);
      if (!card) return false;
      const choice = e.target.closest("[data-fc-choice]")?.dataset.fcChoice;
      if (choice) void answer(card, choice);
      else if (e.target.closest("[data-fc-reload]")) { card.error = ""; void load(card); }
      return true;
    },
  };
}
