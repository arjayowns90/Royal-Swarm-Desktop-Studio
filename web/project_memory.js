// v1.2.0 (CTX-13): the Project Memory dialog. Lists, adds, edits, locks and deletes the facts every new session of a project gets.
// It opens inside the page through modal() (GPU-00). The server checks every rule again; this file only shows and sends.
// Pure helpers without a DOM come first, so Node can test them.

import { esc } from "./shared_utils.js";

export const MEMORY_KINDS = Object.freeze([["fact", "Fact"], ["decision", "Decision"], ["user_rule", "My rule"]]);
const KIND_LABEL = Object.freeze(Object.fromEntries(MEMORY_KINDS));
const SOURCE_LABEL = Object.freeze({ user: "You", queen: "Queen", sync: "Sync" });
const TABS = Object.freeze(["all", "locked", "history"]);
const icon = (path) => `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="${path}"/></svg>`;
export const LOCKED_ICON = icon("M5 7V5a3 3 0 0 1 6 0v2");
export const OPEN_ICON = icon("M5 7V5a3 3 0 0 1 5.8-1");

const kb = (n) => (Math.max(0, Number(n) || 0) / 1024).toFixed(1);
export const byteLength = (s) => new TextEncoder().encode(String(s ?? "").trim()).length;
/** "12 / 40 facts · 2.4 / 8.0 KB" */
export const budgetText = (d) => `${d.entries.length} / ${d.maxEntries} facts · ${kb(d.bytes)} / ${kb(d.maxBytes)} KB`;
const share = (d) => Math.min(100, Math.round(100 * Math.max(d.entries.length / d.maxEntries, d.bytes / d.maxBytes)));

/** The rows of one tab that match the search. */
export function visibleFacts(d, { tab = "all", query = "" } = {}) {
  const q = query.trim().toLowerCase();
  const list = tab === "history" ? d.history : tab === "locked" ? d.entries.filter((e) => e.locked) : d.entries;
  return q ? list.filter((e) => `${e.topic} ${e.text}`.toLowerCase().includes(q)) : list;
}

export function factRowHtml(e, { history = false, confirming = false } = {}) {
  const who = `${SOURCE_LABEL[e.source] || "Royal-Swarm"} · rev ${Number(e.rev) || 1}`;
  const lock = history
    ? `<span class="mem-lock">${e.locked ? LOCKED_ICON : OPEN_ICON}</span>`
    : `<button type="button" class="mem-lock" data-mem="lock" aria-pressed="${e.locked ? "true" : "false"}" aria-label="${e.locked ? "Unlock this fact" : "Lock this fact"}" data-tip="${e.locked ? "Locked: only you can change it" : "Not locked: Queen Bee may update it"}">${e.locked ? LOCKED_ICON : OPEN_ICON}</button>`;
  const end = history ? `<span class="mem-old">${e.deleted ? "Deleted" : "Older version"}</span>`
    : `<button type="button" class="btn sm" data-mem="edit">Edit</button><button type="button" class="btn sm${confirming ? " danger" : ""}" data-mem="delete">${confirming ? "Really delete" : "Delete"}</button>`;
  return `<li class="mem-row${e.locked ? " locked" : ""}" data-id="${esc(e.id)}">${lock}<div class="mem-main"><div class="mem-meta"><code>${esc(e.topic)}</code><span class="mem-kind">${esc(KIND_LABEL[e.kind] || e.kind)}</span><span class="mem-who">${esc(who)}</span></div><p>${esc(e.text)}</p></div><div class="mem-acts">${end}</div></li>`;
}

export function memoryFormHtml(e = null, { maxTextBytes = 400 } = {}) {
  return `<form class="mem-form" data-mem-form${e ? ` data-id="${esc(e.id)}"` : ""}>
    <div class="mem-form-row"><label class="field">Topic<input name="topic" required maxlength="64" spellcheck="false" placeholder="build-target" value="${esc(e?.topic || "")}"${e ? " readonly" : ""}></label>
    <label class="field">Kind<select name="kind">${MEMORY_KINDS.map(([v, l]) => `<option value="${v}"${(e?.kind || "fact") === v ? " selected" : ""}>${l}</option>`).join("")}</select></label></div>
    <label class="field">Fact<textarea name="text" required rows="3" placeholder="One short sentence">${esc(e?.text || "")}</textarea></label>
    <div class="mem-form-end"><label class="mem-check"><input type="checkbox" name="locked"${!e || e.locked ? " checked" : ""}> Locked (only I can change it)</label><span class="mem-size" data-mem-size>0 of ${esc(maxTextBytes)} bytes</span><button type="button" class="btn" data-mem="cancel">Cancel</button><button type="submit" class="btn primary">Save</button></div>
  </form>`;
}

/** The list part of the dialog. The search box is outside of it, so typing never loses the cursor. */
export function memoryListHtml(d, { tab = "all", query = "", confirming = null } = {}) {
  const rows = visibleFacts(d, { tab, query });
  const none = query.trim() ? "Nothing matches." : tab === "history" ? "No older versions yet." : tab === "locked" ? "No locked facts yet." : "No facts yet. Add what every new chat of this project must know.";
  const earlier = d.earlier && tab === "all" ? `<div class="mem-earlier">${esc(d.earlier.count)} fact${d.earlier.count === 1 ? "" : "s"} from an earlier entry of this same folder ${d.earlier.count === 1 ? "is" : "are"} still saved.<button type="button" class="btn sm" data-mem="attach">Use ${d.earlier.count === 1 ? "it" : "them"} here</button></div>` : "";
  return `${earlier}${rows.length ? `<ul class="mem-list">${rows.map((e) => factRowHtml(e, { history: tab === "history", confirming: confirming === e.id })).join("")}</ul>` : `<p class="mem-none">${none}</p>`}`;
}

export function memoryTabsHtml(d, tab) {
  const label = { all: "All", locked: `Locked (${d.entries.filter((e) => e.locked).length})`, history: "History" };
  return TABS.map((t) => `<button type="button" role="tab" data-mem-tab="${t}" aria-selected="${t === tab ? "true" : "false"}"${t === tab ? ` class="on"` : ""}>${label[t]}</button>`).join("");
}

export const memoryShellHtml = (project) => `<div class="modal small mem-modal" aria-label="Project Memory">
  <header class="mem-head"><h3>Project Memory</h3><span class="mem-project">${esc(project?.name || "Project")}</span><span class="mem-budget"><span data-mem-budget></span><i class="mem-meter"><b data-mem-meter></b></i></span><button type="button" class="mem-x" data-mem="close" aria-label="Close">×</button></header>
  <div class="mem-tools"><input type="search" data-mem-search placeholder="Filter facts or topic keys..." aria-label="Filter facts or topic keys" spellcheck="false"><div class="mem-tabs" role="tablist" data-mem-tabs></div><button type="button" class="btn primary" data-mem="add">+ Add fact</button></div>
  <div data-mem-edit></div><div class="mem-body" data-mem-list><p class="mem-none">Loading…</p></div>
  <span class="set-msg err" data-msg role="status"></span>
  <footer class="mem-foot">Locked facts survive every chat compact verbatim and cannot be changed by AI models.</footer></div>`;

/** Open the dialog for one project. deps: { modal, api, apiPatch, apiDelete, toast, onChange() }. */
export async function openProjectMemory(project, { modal, api, apiPatch, apiDelete, toast = () => {}, onChange = () => {} }) {
  if (!project?.id) return;
  const url = `/api/projects/${encodeURIComponent(project.id)}/memory`;
  let gone = false; let data = null; let tab = "all"; let query = ""; let confirming = null; let sending = false;
  const dlg = modal(memoryShellHtml(project), { onDismiss: () => { gone = true; } });
  const box = dlg.back.querySelector(".mem-modal"); const $ = (sel) => box.querySelector(sel);
  const say = (text) => { if (!gone) $("[data-msg]").textContent = text; };
  // v1.2.1: a redraw replaces its buttons, so the keyboard would lose its place. The same button gets the focus back, else the search box.
  const search = () => $("[data-mem-search]"); const rowId = (el) => el.closest("[data-id]")?.dataset.id;
  const placeOf = (el) => {
    if (!el || !$("[data-mem-tabs]").contains(el) && !$("[data-mem-list]").contains(el)) return null;
    return { tab: el.dataset.memTab, act: el.dataset.mem, topic: rowId(el) && el.closest("[data-id]").querySelector("code").textContent };
  };
  const focusPlace = ({ tab: t, act, topic }) => {
    const row = topic && [...box.querySelectorAll(".mem-row")].find((r) => r.querySelector("code").textContent === topic); // a changed fact has a new id
    const same = t ? $(`[data-mem-tab="${t}"]`) : row ? row.querySelector(`[data-mem="${act}"]`) : null;
    (same || search()).focus({ preventScroll: !same });
  };
  const paint = () => {
    if (gone || !data) return;
    const place = placeOf(document.activeElement);
    $("[data-mem-budget]").textContent = budgetText(data);
    $("[data-mem-meter]").style.width = `${share(data)}%`;
    $("[data-mem-tabs]").innerHTML = memoryTabsHtml(data, tab);
    $("[data-mem-list]").innerHTML = memoryListHtml(data, { tab, query, confirming });
    if (place) focusPlace(place);
  };
  let formTopic = null;
  const closeForm = () => {
    const mine = $("[data-mem-edit]").contains(document.activeElement);
    $("[data-mem-edit]").innerHTML = "";
    if (mine) { if (formTopic) focusPlace({ act: "edit", topic: formTopic }); else $("[data-mem=add]").focus(); }
  };
  const openForm = (entry) => {
    formTopic = entry?.topic || null;
    $("[data-mem-edit]").innerHTML = memoryFormHtml(entry, data);
    const f = $("[data-mem-form]"); const size = () => { const n = byteLength(f.text.value); $("[data-mem-size]").textContent = `${n} of ${data.maxTextBytes} bytes`; $("[data-mem-size]").classList.toggle("over", n > data.maxTextBytes); };
    f.text.oninput = size; size(); (entry ? f.text : f.topic).focus();
  };
  const load = async () => {
    try { data = await api(url); paint(); } catch (err) { say(err.message); if (!gone && !data) { $("[data-mem-list]").innerHTML = ""; $("[data-mem=add]").disabled = true; } }
  };
  /** One change at a time. The answer holds the whole notepad; after a conflict it is read again. */
  const send = async (call, done) => {
    if (sending || !data) return false;
    sending = true; say("");
    try {
      data = await call(); confirming = null; paint(); onChange();
      if (done) toast(done, { ms: 1600 });
      return true;
    } catch (err) {
      const why = err.message;
      if (err.status === 409) await load();
      say(why);
      return false;
    } finally { sending = false; }
  };
  box.addEventListener("input", (e) => { if (e.target.matches("[data-mem-search]")) { query = e.target.value; paint(); } });
  // a key that is held down clicks again and again: it must not answer "Really delete" by itself
  box.addEventListener("keydown", (e) => { if (e.repeat && e.key === "Enter" && e.target.closest("[data-mem=delete]")) e.preventDefault(); });
  box.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-mem-tab]");
    if (t) { tab = t.dataset.memTab; confirming = null; paint(); return; }
    const act = e.target.closest("[data-mem]")?.dataset.mem;
    if (!act) return;
    if (act === "close") return dlg.dismiss();
    if (act === "cancel") return closeForm();
    if (!data) return;
    if (act === "add") return openForm(null);
    if (act === "attach") return void send(() => api(`${url}/attach`, {}), "Earlier facts added");
    const entry = data.entries.find((x) => x.id === e.target.closest("[data-id]")?.dataset.id);
    if (!entry) return;
    if (act === "edit") return openForm(entry);
    if (act === "lock") return void send(() => apiPatch(`${url}/${encodeURIComponent(entry.id)}`, { locked: !entry.locked, ifRev: entry.rev }), entry.locked ? "Unlocked" : "Locked");
    if (act === "delete") {
      if (confirming !== entry.id) { confirming = entry.id; paint(); return; }
      await send(() => apiDelete(`${url}/${encodeURIComponent(entry.id)}?ifRev=${entry.rev}`), "Fact deleted");
    }
  });
  box.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target.closest("[data-mem-form]"); if (!f || !data) return;
    const entry = data.entries.find((x) => x.id === f.dataset.id); const body = { kind: f.kind.value, text: f.text.value, locked: f.locked.checked };
    if (f.dataset.id && !entry) return say("This fact was changed or deleted in the meantime.");
    if (await send(() => (entry ? apiPatch(`${url}/${encodeURIComponent(entry.id)}`, { ...body, ifRev: entry.rev }) : api(url, { ...body, topic: f.topic.value })), "Fact saved") && !gone) closeForm();
  });
  search().focus({ preventScroll: true });
  await load();
}
