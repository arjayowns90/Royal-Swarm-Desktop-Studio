// v2.12.2 (HST-17): the one card about project files that are not in Git yet. In the chat before isolated bees start (Studio and plain
// bees), and as a dialog when a merge or an Ever-Buzz start needs the same answer. Plain DOM inside the app's own page.
//
// Its classes start with ufc- (uncommitted file check). The "files changed" card under an answer owns fc- (web/render_utils.js).
// Does NOT own: which files may be saved. The server checks every path again, so a changed page cannot save a blocked file.
import { esc } from "./api.js";
import { askChecklist, checklistResult } from "./checklist_dialog.js";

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

/** v1.1.1: what a clicked button says until the answer is there. */
const DOING = { save: "Saving to Git…", folder: "Switching to the Project Folder…", without: "Starting…", cancel: "Cancelling…", reload: "Checking…" };
/** v1.1.7: every file on the card is locked, so there is nothing Save could ever do here. */
const nothingToSave = (check) => !check?.startBlocked && arr(check?.files).length > 0 && arr(check.files).every((f) => f.locked);
/** The Save button names what it waits for. ticked: how many files are ticked (unknown = the card was not drawn yet). */
export function saveLabel({ kind = "bees", check, writing = false, ticked = 1 }) {
  const t = TEXT[kind] || TEXT.bees;
  if (check?.startBlocked) return t.save;
  if (nothingToSave(check)) return "Save to Git: No File Can Be Saved";
  if (writing) return "Save to Git: Waiting for the Other Bee";
  if (check?.saveBlocked) return "Save to Git: Not Possible Right Now";
  return ticked ? `${t.save} (Suggested)` : "Save to Git: Tick a File First";
}

/** The card's markup. It never depends on the ticks, so a tick does not redraw the list: applyTicks() puts them back after a redraw. */
export function fileCheckHtml({ id = "", kind = "bees", folder = true, project = "", check, error = "", busy = false, doing = "", writing = false, who = [], again = false, info = "" }) {
  const t = TEXT[kind] || TEXT.bees;
  const files = arr(check?.files);
  const off = busy ? " disabled" : "";
  const unborn = Boolean(check?.startBlocked); // no first commit: only the project folder or Cancel is left, so nothing else is suggested
  const row = (f) => `<label class="ufc-row${f.locked ? " ufc-off" : ""}"><input type="checkbox" data-fc-path="${esc(f.path)}"${f.ticked && !f.locked && !unborn ? " checked" : ""}${f.locked || busy || unborn ? " disabled" : ""}><span class="ufc-main"><span class="ufc-path">${esc(f.path)}</span>${f.reason ? `<span class="ufc-why">${esc(f.reason)}</span>` : ""}</span><span class="ufc-tag">${esc([STATE[f.state] || "", fileSize(f.size)].filter(Boolean).join(" · "))}</span></label>`;
  const more = (check?.total || 0) - files.length;
  const stuck = nothingToSave(check); // then the way on is the suggested button, not a Save that can never work
  const barred = { save: check?.saveBlocked || stuck, without: check?.startBlocked };
  const none = check && !check.total; // e.g. "Check Again" after the user saved everything in another program
  const act = (choice, label, cls = "ghost") => `<button type="button" class="btn sm ${cls}" data-fc-choice="${choice}"${barred[choice] || (busy && (choice !== "cancel" || doing === "cancel")) ? " disabled" : ""}>${esc(doing === choice ? DOING[choice] : label)}</button>`; // Cancel stays open to a click while something else runs
  return `<section class="perm-card ufc-card" role="group" aria-label="Files not saved in Git" data-fc-card="${esc(id)}"><div class="perm-head"><span class="perm-kind">Files not saved in Git</span>${project ? `<span class="perm-label">Project: ${esc(project)}</span>` : ""}</div>`
    + `<p class="perm-detail">${esc(unborn ? check.startBlocked : none ? "Everything is saved in Git now. Nothing is missing." : t.why(check?.total || 0))}</p>`
    + (arr(who).length ? `<p class="ufc-note ufc-who">Waiting for your answer: ${esc(arr(who).join(", "))}</p>` : "")
    + (again ? '<p class="ufc-note ufc-again">The list of files changed after your last answer, so this is asked again.</p>' : "")
    + (check?.notice ? `<p class="ufc-err ufc-late" role="alert">${esc(check.notice)}</p>` : "")
    + `${unborn ? "" : `<label class="ufc-all"><input type="checkbox" data-fc-all${busy ? " disabled" : ""}> <span data-fc-count></span></label>`}<div class="ufc-files">${files.map(row).join("")}${more > 0 ? `<div class="ufc-row ufc-off">and ${more} more</div>` : ""}</div>`
    + `<p class="ufc-note">${unborn ? "Until then, saving files from this card and starting an isolated copy are not possible." : stuck ? "None of these files can be saved from here. The reason is under each name." : check?.saveBlocked ? `Saving is not possible right now: ${esc(check.saveBlocked)}${writing ? " This card updates by itself when that bee is done." : ""}` : `Saving makes a commit of the ticked files on ${check?.branch ? `the branch ${esc(check.branch)}` : "your branch"}, only on this PC. Nothing is pushed.`}</p>`
    + (folder && kind !== "merge" ? `<p class="ufc-note">${esc(FOLDER_NOTE[kind] || FOLDER_NOTE.studio)}</p>` : "")
    + (none || unborn ? "" : `<p class="ufc-note">${kind === "merge" ? "Leaving them: the merge goes on around them. It stops if it would change one of them." : "Starting without them: every bee is told which files it does not have, and merging later asks again."}</p>`)
    + (info ? `<p class="ufc-note ufc-info" role="status">${esc(info)}</p>` : "")
    + (error ? `<p class="ufc-err" role="alert">${esc(error)}</p>` : "")
    + `<div class="perm-actions">${act("save", saveLabel({ kind, check, writing }), unborn || stuck ? "ghost" : "primary")}${folder && kind !== "merge" ? act("folder", `Work in the Project Folder Instead${unborn ? " (Suggested)" : ""}`, unborn ? "primary" : "ghost") : ""}${act("without", kind === "merge" ? (none ? "Merge Now" : "Merge and Leave Them") : none ? "Start Now" : "Start Without Them", stuck ? "primary" : "ghost")}${id && id !== "dialog" ? `<button type="button" class="btn sm ghost" data-fc-reload${doing === "reload" ? " disabled" : off}>${doing === "reload" ? DOING.reload : "Check Again"}</button>` : ""}${act("cancel", "Cancel")}</div></section>`;
}

/** HST-34: what the box for all files ticks. A big file is only ever ticked by hand. */
const bulk = (check) => arr(check?.files).filter((f) => !f.locked && !f.big).map((f) => f.path);
/** Put the ticks, the counter and the save button of one drawn card in line with what the user picked. */
export function applyTicks(root, card) {
  if (!root || !card?.check) return;
  const can = bulk(card.check);
  for (const box of root.querySelectorAll("[data-fc-path]")) box.checked = card.selected.has(box.dataset.fcPath);
  const all = root.querySelector("[data-fc-all]");
  if (all) { all.checked = can.length > 0 && can.every((p) => card.selected.has(p)); all.indeterminate = card.selected.size > 0 && !all.checked; all.disabled = Boolean(card.busy) || !can.length; }
  const label = root.querySelector("[data-fc-count]");
  if (label) label.textContent = `${card.selected.size} of ${card.check.total} ticked`;
  const save = root.querySelector('[data-fc-choice="save"]');
  if (save) {
    save.disabled = Boolean(card.busy || card.check.saveBlocked || !card.selected.size);
    const says = card.doing === "save" ? DOING.save : saveLabel({ ...card, ticked: card.selected.size });
    if (save.textContent !== says) save.textContent = says;
  }
}
export const startTicks = (check) => new Set(check?.startBlocked ? [] : arr(check?.files).filter((f) => f.ticked && !f.locked).map((f) => f.path));
/**
 * Ticks survive a new list, as far as those files are still in it. HST-34: a file that has grown over 50 MB meanwhile starts without one,
 * because its tick may have come by itself. A tick a big file already had was made by hand (nothing else ticks one), so it stays.
 */
const keepTicks = (old, check) => {
  if (check?.startBlocked) return new Set();
  const seen = new Map(arr(old.check?.files).map((f) => [f.path, f]));
  return new Set(arr(check?.files).filter((f) => !f.locked && (seen.has(f.path) ? old.selected.has(f.path) && (!f.big || seen.get(f.path).big === true) : f.ticked && !f.big)).map((f) => f.path));
};
/** v1.1.7: keepTicks() never takes a tick away in silence. How many went, and why; "" when none did. */
function lostTicks(old, check) {
  if (check?.startBlocked) return "";
  const was = new Map(arr(old.check?.files).map((f) => [f.path, f]));
  const mine = arr(check?.files).filter((f) => old.selected.has(f.path) && was.has(f.path));
  const locked = mine.filter((f) => f.locked).length;
  const grown = mine.filter((f) => !f.locked && f.big && was.get(f.path).big !== true).length;
  const ticks = (n) => (n === 1 ? "its tick was removed" : "their ticks were removed");
  return [
    grown ? `${count(grown)} grew over 50 MB, so ${ticks(grown)}. Tick ${grown === 1 ? "it" : "them"} again yourself if ${grown === 1 ? "it" : "they"} should be saved.` : "",
    locked ? `${count(locked)} cannot be saved any more, so ${ticks(locked)}.` : "",
  ].filter(Boolean).join(" ");
}
function onTick(card, box) {
  if (box.dataset.fcAll !== undefined) {
    const all = new Set(bulk(card.check));
    card.selected = new Set([...(box.checked ? all : []), ...[...card.selected].filter((p) => !all.has(p))]); // a big file the user ticked by hand stays as it is
  }
  else if (box.checked) card.selected.add(box.dataset.fcPath);
  else card.selected.delete(box.dataset.fcPath);
}
/** "2 files are new. 1 file is gone.", or "" when the list is the same. */
function listChange(old, check) {
  const was = new Set(arr(old?.files).map((f) => f.path)); const now = new Set(arr(check?.files).map((f) => f.path));
  const fresh = [...now].filter((p) => !was.has(p)).length; const gone = [...was].filter((p) => !now.has(p)).length;
  const say = (n, word) => (n ? `${count(n)} ${n === 1 ? "is" : "are"} ${word}.` : "");
  return [say(fresh, "new"), say(gone, "gone")].filter(Boolean).join(" ");
}
const answerOf = (card, choice) => ({ choice, fingerprint: card.check?.fingerprint || "", ...(choice === "save" ? { paths: [...card.selected] } : {}) });

/** An answer that does not come is told, never waited for without end. A save has no limit: the project's own checks may take minutes. */
const ANSWER_MS = 30_000;
const LIST_MS = 90_000;
function inTime(ms, call) {
  const ac = new AbortController(); let timer = 0;
  const late = new Promise((_, reject) => { timer = setTimeout(() => { reject(new Error("The app has not answered yet. Click again to retry.")); ac.abort(); }, ms); });
  return Promise.race([call(ac.signal), late]).finally(() => clearTimeout(timer));
}

/**
 * deps: { api, toast(text, opts), modal(html, opts), rerender(), projectName(id) }.
 * Chat cards: open(slim) / changed(slim) / closed(id, data) from the server's events, keepOnly(ids) after a reconnect, cards(threadId, projectId)
 * for the list: the cards of this chat, and the ones without a chat only in chats of their own project. remember() before and sync() after a redraw.
 * Every click ends in something the user sees: the button's own words while it runs, then the result or the reason.
 * withFileCheck(call, { kind }): run call(null); when the server answers with a list of files, ask, then call(answer). null = cancelled.
 */
export function createFileCheckCards({ api, toast, modal, rerender, projectName = () => "" }) {
  const open = new Map(); // checkId -> { id, kind, folder, threadId, projectId, check, selected, busy, doing, error, info, writing, who, again, asked, at }
  const url = (id) => `/api/file-checks/${encodeURIComponent(id)}`;
  /** A redraw that fails must never swallow the user's answer. */
  const draw = () => { try { rerender(); } catch (e) { console.warn("[file card] redraw", e); } };
  const take = (card, slim) => { for (const k of ["writing", "who", "again"]) if (slim?.[k] !== undefined) card[k] = slim[k]; };
  const gone = (card) => {
    open.delete(card.id);
    toast("This card is not needed any more: it was answered already, or its bee was stopped", { ms: 5000 });
  };
  /** by: "user" = Check Again, "event" = a writer started or finished. Only the newest list counts. */
  async function load(card, by = "") {
    const turn = card.asked = (card.asked || 0) + 1;
    if (by === "user") { card.error = ""; card.info = ""; card.doing = "reload"; draw(); }
    try {
      const v = await inTime(LIST_MS, (signal) => api(url(card.id), undefined, { signal }));
      if (turn !== card.asked) return;
      const old = card.check; const wrote = card.writing; const lost = old ? lostTicks(card, v.check) : "";
      card.selected = old ? keepTicks(card, v.check) : startTicks(v.check);
      card.check = v.check; card.error = "";
      take(card, v);
      const diff = [old ? listChange(old, v.check) : "", lost].filter(Boolean).join(" ");
      if (by === "user") card.info = `Checked at ${new Date().toLocaleTimeString()}. ${diff || "The list is the same."}`;
      else if (wrote && !card.writing) card.info = `The other bee is done. ${diff}`.trim();
      else if (diff) card.info = `The list was updated. ${diff}`;
    } catch (e) {
      if (turn !== card.asked || !open.has(card.id)) return;
      if (e.status === 404) gone(card);
      else card.error = `The files could not be listed: ${e.message}`;
    }
    if (card.doing === "reload") card.doing = "";
    draw();
  }
  const SAID = { save: "Files saved in Git on this PC", folder: "Working in the project folder", without: "Starting without those files", cancel: "Cancelled: the waiting work does not start" };
  async function answer(card, choice) {
    if (card.busy && (choice !== "cancel" || card.doing === "cancel")) return;
    const turn = card.at = (card.at || 0) + 1; // Cancel may overtake a save that still runs
    card.busy = true; card.doing = choice; card.error = ""; card.info = ""; draw();
    try {
      const send = (signal) => api(url(card.id), answerOf(card, choice), { signal });
      const r = await (choice === "save" ? send() : inTime(ANSWER_MS, send));
      open.delete(card.id);
      if (r.warning) toast("Files saved, but Git's staged list is out of date. The card in chat says how to fix it", { ms: 9000 }); // the work asks again at once: that card shows check.notice
      else toast(SAID[r.choice] || "Done", { ms: 3200 });
    } catch (e) {
      if (turn !== card.at) return;
      if (e.status === 404) { if (open.has(card.id)) gone(card); }
      else if (e.data?.check) { card.asked = (card.asked || 0) + 1; card.info = lostTicks(card, e.data.check); card.selected = keepTicks(card, e.data.check); card.check = e.data.check; }
      card.error = e.message;
    }
    if (turn !== card.at) return;
    card.busy = false; card.doing = ""; draw();
  }
  const cardAt = (el) => open.get(el.closest?.("[data-fc-card]")?.dataset.fcCard);
  const shown = (c) => (c.check ? fileCheckHtml({ ...c, project: projectName(c.projectId) }) : `<section class="perm-card ufc-card" role="status" data-fc-card="${esc(c.id)}"><p class="perm-detail">${esc(c.error || "Looking for files that are not saved in Git…")}</p><div class="perm-actions">${c.error ? '<button type="button" class="btn sm" data-fc-reload>Try Again</button>' : ""}<button type="button" class="btn sm ghost" data-fc-choice="cancel"${c.doing === "cancel" ? " disabled" : ""}>${c.doing === "cancel" ? DOING.cancel : "Cancel"}</button></div></section>`);

  function ask(check, { kind, error, before = null, onCard = () => {} }) {
    return new Promise((resolve) => {
      const card = { id: "dialog", kind, folder: check.folder === true, check, selected: before ? keepTicks(before, check) : startTicks(check), error, busy: false, info: before ? lostTicks(before, check) : "" }; onCard(card);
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
    let checklist = null; // v1.3.0 (MTH-15): the answer about deleted checklist art, sent along with the other one
    for (let given = null; ;) {
      try {
        const r = await call(given, checklist);
        const said = checklistResult(r?.checklist); if (said) toast(said.text, { ms: said.error ? 9000 : 4000, ...(said.error ? { error: true } : {}) });
        return r;
      } catch (e) {
        if (e?.data?.checklist) {
          checklist = await askChecklist({ modal, check: e.data.checklist });
          if (!checklist) return null;
          continue;
        }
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
      const card = { id: slim.checkId, kind: slim.kind, folder: slim.folder !== false, threadId: slim.threadId || null, projectId: slim.projectId || null, check: null, selected: new Set(), busy: false, doing: "", error: "", info: "", writing: false, who: [], again: false };
      take(card, slim);
      open.set(card.id, card);
      void load(card);
      return true;
    },
    /** A bee started or finished writing in the card's folder, or another bee joined it: the card brings itself up to date. The ticks stay. */
    changed(slim) {
      const card = open.get(slim?.checkId);
      if (!card) return false;
      void load(card, "event");
      return true;
    },
    /** quiet: another window says it already. */
    closed(id, { why = "", who = [], quiet = false } = {}) {
      if (!open.delete(id)) return;
      if (why === "not_needed" && !quiet) toast(`The other bee is done, so ${arr(who).join(", ") || "the waiting bee"} can work in the project folder. No answer is needed any more`, { ms: 6000 });
      draw();
    },
    /** After a reconnect: ids = the cards the server still holds open. The others leave the page at once, and the ticks of the rest stay. */
    keepOnly(ids) {
      const live = new Set(arr(ids));
      if (!open.size) return;
      for (const id of [...open.keys()]) if (!live.has(id)) open.delete(id);
      draw();
      for (const card of open.values()) void load(card);
    },
    cards: (threadId, projectId = null) => [...open.values()].filter((c) => (c.threadId ? c.threadId === threadId : Boolean(c.projectId) && c.projectId === projectId)).map((c) => `<div class="msg perm-row">${shown(c)}</div>`),
    /** Before a redraw: where the file list is scrolled to, and which control has the keyboard. */
    remember(root) {
      for (const el of root?.querySelectorAll?.("[data-fc-card]") || []) {
        const card = open.get(el.dataset.fcCard);
        if (!card) continue;
        card.top = el.querySelector(".ufc-files")?.scrollTop || 0;
        const at = el.contains(document.activeElement) ? document.activeElement.dataset : null;
        card.focus = at ? ["fcChoice", "fcPath", "fcAll", "fcReload"].filter((k) => at[k] !== undefined).map((k) => [k, at[k]])[0] || null : null;
      }
    },
    sync(root) {
      for (const el of root?.querySelectorAll?.("[data-fc-card]") || []) {
        const card = open.get(el.dataset.fcCard);
        applyTicks(el, card);
        const files = card?.top ? el.querySelector(".ufc-files") : null;
        if (files && files.scrollTop !== card.top) files.scrollTop = card.top;
        if (card?.focus && !el.contains(document.activeElement)) [...el.querySelectorAll("button, input")].find((x) => x.dataset[card.focus[0]] === card.focus[1])?.focus({ preventScroll: true });
      }
    },
    onChange(e) {
      const card = cardAt(e.target);
      if (!card?.check) return false;
      onTick(card, e.target);
      applyTicks(e.target.closest("[data-fc-card]"), card);
      return true;
    },
    onClick(e) {
      const card = cardAt(e.target);
      if (!card) { // drawn, but not known any more: say so and take it away, never a dead button
        if (!e.target.closest?.("button")) return false;
        toast("This card is out of date. Nothing was started or changed by this click", { ms: 5000 });
        draw();
        return true;
      }
      const choice = e.target.closest("[data-fc-choice]")?.dataset.fcChoice;
      if (choice) void answer(card, choice);
      else if (e.target.closest("[data-fc-reload]")) void load(card, "user");
      return true;
    },
  };
}
