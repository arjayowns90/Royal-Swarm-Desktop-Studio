// Import of characters and scenes from a project or a chat (v2.16.0, docs/DESIGN_RULES.md MED-09).
//  - preview() reads and writes nothing: no row, no file, no setting. What it found waits in memory only.
//  - confirm() is the only step that saves, and it saves exactly the ticked entries of that preview.
//  - An entry that is already there is never touched: a taken name gets a number behind it, checked again while saving.
//  - Both start from a click. Nothing here runs on a timer, at startup or on behalf of a bee.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeSlice } from "./context_meter.mjs"; // v1.1.11 (M2b): a cut never leaves half an emoji
import { insideWithoutLinks } from "./local_open.mjs";
import { DIRECTOR, normalizeBibleEntry, normalizeShot } from "./media_prompt.mjs";
import { projectFiles } from "./project_files.mjs";
import { isUserVisibleThread } from "./state_store.mjs";

export const IMPORT_LIMITS = Object.freeze({ files: 80, fileBytes: 256 * 1024, totalBytes: 6 * 1024 * 1024, messages: 400, messageChars: 100_000, items: 200, ttlMs: 30 * 60_000, previews: 8 });
const TEXT_FILE = /\.(?:md|markdown|txt|fountain|json)$/i;
/** Read first when a project has more text files than the limit. */
const LIKELY = /character|cast|bible|scene|story|script|screenplay|shot|lore|design|treatment/i;
const NEVER = /(?:^|\/)(?:package(?:-lock)?|tsconfig|composer|manifest)\.json$|(?:^|\/)(?:\.[^/]+|vendor|build|out)\//i;
const ROLE = Object.freeze({ user: "You", queen: "Queen Bee", assistant: "Assistant", worker: "Bee" });
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

// ==== Reading a text ====
const plain = (s) => String(s || "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
const CHAR_LABEL = Object.freeze({ look: "look", looks: "look", appearance: "look", description: "look", outfit: "outfit", clothes: "outfit", clothing: "outfit", wears: "outfit", wardrobe: "outfit", voice: "voice", avoid: "avoid" });
const SCENE_LABEL = Object.freeze({ action: "action", description: "action", summary: "action", "what happens": "action", subject: "subject", setting: "setting", location: "setting", place: "setting", style: "style", dialogue: "dialogue", line: "dialogue", avoid: "negative", lighting: "lighting", light: "lighting", mood: "mood" });
const NAMED_CHARACTER = /^(?:character|role)(?:\s+\d{1,3})?\s*[:\u2013\u2014-]\s*(\S.*)$/i;
const NAMED_SCENE = /^(?:scene|shot)(?:\s+(\d{1,3}[a-z]?))?\s*[:.\u2013\u2014-]\s*(\S.*)$/i;
const NUMBERED_SCENE = /^scene\s+\d{1,3}[a-z]?$/i;
const SLUG = /^(?:INT|EXT|INT\.?\/EXT|I\/E)[. ]\s*\S.*$/;
const CHARACTER_LIST = /^(?:the\s+)?(?:main\s+|supporting\s+)?(?:characters?|cast)(?:\s+(?:list|bible|sheet))?:?$/i;
const SCENE_LIST = /^(?:the\s+)?(?:scenes|scene list|storyboard)(?:\s+list)?:?$/i;
/** Marks are looked for in the first characters of a line only, one step at a time, so a very long line costs no more than a short one. */
const LINE_MAX = 400;
const isBold = (s) => s === "**" || s === "__";
const dropLead = (s) => { const t = s.trimStart(); return isBold(t.slice(0, 2)) ? t.slice(2).trimStart() : t; };
const dropTail = (s) => { const t = s.trimEnd(); return isBold(t.slice(-2)) ? t.slice(0, -2).trimEnd() : t; };
/** "## Mara ##" -> { level: 2, text: "Mara" }. A line of more than LINE_MAX characters is no heading. */
function headingOf(raw) {
  const m = raw.length <= LINE_MAX ? /^\s{0,3}(#{1,6})\s/.exec(raw) : null; const all = m ? raw.slice(m[0].length).trim() : ""; if (!all) return null;
  let end = all.length; while (end > 0 && all[end - 1] === "#") end--;
  return { level: m[1].length, text: all.slice(0, end).trim() || all };
}
/** "- **Mara**: red hair" or "- Mara - red hair" -> ["Mara", "red hair"]. The text behind the mark may be long. */
function namedBullet(raw) {
  const m = /^\s{0,3}[-*+]\s/.exec(raw); if (!m) return null;
  const body = dropLead(raw.slice(m[0].length)); const at = /:|\s[\u2013\u2014-]\s/.exec(body.slice(0, LINE_MAX)); if (!at) return null;
  const name = dropTail(body.slice(0, at.index)); const rest = dropLead(body.slice(at.index + at[0].length));
  return name.length <= 60 && /^[^:*_]+$/.test(name) && rest ? [name, rest] : null;
}
/** "**Look:** red hair" -> ["look", "red hair"]. */
function labelled(raw) {
  const line = raw.trimStart(); const body = dropLead(/^[-*+]\s/.test(line) ? line.slice(2) : line); const at = body.slice(0, LINE_MAX).indexOf(":"); if (at < 0) return null;
  const label = dropTail(body.slice(0, at)); const rest = dropLead(body.slice(at + 1));
  return /^[A-Za-z][A-Za-z ]{2,14}$/.test(label) && rest ? [label.toLowerCase(), rest] : null;
}
const add = (o, key, text) => { const t = plain(text); if (t) o[key] = o[key] ? `${o[key]} ${t}` : t; };
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const words = (v) => (typeof v === "string" ? v : Array.isArray(v) ? v.filter((x) => typeof x === "string").join(", ") : "");
const firstOf = (o, ...keys) => { for (const k of keys) { const w = words(o[k]); if (w) return w; } return ""; };

/** Only words are taken over. Ids, pictures and settings of the source mean nothing in this project. */
const character = (r) => { const e = normalizeBibleEntry("character", { name: plain(r.name), look: firstOf(r, "look", "appearance", "description"), outfit: firstOf(r, "outfit", "clothes", "clothing", "wardrobe"), voice: firstOf(r, "voice"), avoid: firstOf(r, "avoid") }); return e.name ? e : null; };
const scene = (r) => {
  const director = Object.fromEntries(Object.keys(DIRECTOR).filter((k) => typeof r[k] === "string").map((k) => [k, r[k]]));
  const s = normalizeShot({ ...director, title: plain(firstOf(r, "title", "name", "heading")), action: firstOf(r, "action", "description", "summary"), subject: firstOf(r, "subject"), setting: firstOf(r, "setting", "location"), style: firstOf(r, "style"), dialogue: firstOf(r, "dialogue"), negative: firstOf(r, "negative", "avoid"), ...(r.durationSec === undefined ? {} : { durationSec: r.durationSec }) });
  return s.title || s.action ? s : null;
};
const SHOT_WORDS = Object.freeze(["title", "action", "subject", "setting", "style", "dialogue", "negative", "durationSec", ...Object.keys(DIRECTOR)]);

function fromJson(j, line) {
  const out = []; const take = (kind, list) => { for (const x of Array.isArray(list) ? list : []) { const e = isObj(x) ? (kind === "character" ? character(x) : scene(x)) : null; if (e) out.push({ kind, line, entry: e }); } };
  if (isObj(j)) { take("character", j.characters || j.cast); take("scene", j.scenes || j.shots); } else if (Array.isArray(j)) { take("character", j.filter((x) => isObj(x) && /^character$/i.test(String(x.kind || x.type || "")))); take("scene", j.filter((x) => isObj(x) && (/^(?:scene|shot)$/i.test(String(x.kind || x.type || "")) || (x.title && x.action)))); }
  return out;
}

/** Characters and scenes written in a text -> [{ kind, line, entry }]. `line` counts from 1. Text only; nothing in it runs. */
export function findEntries(text, { json = false } = {}) {
  const src = String(text ?? "").replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  if (json) { let j; try { j = JSON.parse(src); } catch { return []; } return fromJson(j, 1); }
  const out = []; const lines = src.split("\n"); let cur = null; let section = null; let fence = null; // section: { kind, level }
  const close = () => { if (cur) { const e = cur.kind === "character" ? character(cur.data) : scene(cur.data); if (e) out.push({ kind: cur.kind, line: cur.line, entry: e }); } cur = null; };
  const open = (kind, line, name, { level = 0, from = "line" } = {}) => { close(); cur = { kind, line, level, from, data: { [kind === "character" ? "name" : "title"]: plain(name) } }; };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]; const n = i + 1;
    if (fence) { if (raw.trim().startsWith(fence.mark)) { if (fence.json) { let j = null; try { j = JSON.parse(fence.text.join("\n")); } catch { /* not JSON */ } if (j) out.push(...fromJson(j, fence.line)); } fence = null; } else fence.text.push(raw); continue; }
    const f = /^\s*(```+|~~~+)\s*([\w-]*)/.exec(raw); if (f) { close(); fence = { mark: f[1], json: /^(?:json)?$/i.test(f[2]), line: n, text: [] }; continue; }
    const h = headingOf(raw); const t = plain(h ? h.text : raw); const level = h ? h.level : 0;
    if (h) {
      if (CHARACTER_LIST.test(t) || SCENE_LIST.test(t)) { close(); section = { kind: CHARACTER_LIST.test(t) ? "character" : "scene", level }; continue; }
      if (section && level <= section.level) section = null;
    }
    const c = NAMED_CHARACTER.exec(t); if (c && c[1].length <= 80) { open("character", n, c[1], { level, from: h ? "heading" : "line" }); continue; }
    const s = NAMED_SCENE.exec(t); if (s && s[2].length <= 160) { open("scene", n, s[2], { level, from: h ? "heading" : "line" }); continue; }
    if (NUMBERED_SCENE.test(t)) { open("scene", n, t, { level, from: h ? "heading" : "line" }); continue; }
    if (SLUG.test(t) && t.length <= 160) { open("scene", n, t, { from: "heading" }); cur.data.setting = t; continue; }
    if (h) { if (section && level === section.level + 1) open(section.kind, n, h.text.replace(/^\d{1,3}[.)]\s*/, ""), { level, from: "heading" }); else if (!cur || level <= cur.level || !cur.level) close(); continue; }
    if (!raw.trim()) { if (cur && cur.from !== "heading") close(); continue; }
    const l = cur && cur.from !== "bullet" ? labelled(raw) : null; const key = l && (cur.kind === "character" ? CHAR_LABEL : SCENE_LABEL)[l[0]];
    if (key) { add(cur.data, key, l[1]); continue; }
    const b = section && (!cur || cur.from === "bullet") ? namedBullet(raw) : null;
    if (b) { open(section.kind, n, b[0], { from: "bullet" }); add(cur.data, section.kind === "character" ? "look" : "action", b[1]); continue; }
    if (cur) add(cur.data, cur.kind === "character" ? "look" : "action", raw.replace(/^\s*(?:[-*+>]\s+)/, ""));
  }
  close(); return out;
}

/** "Mara" -> "Mara (2)" when the name is taken. `taken` holds lower-case names and learns the new one. */
export function freeName(name, taken, max) {
  const base = String(name || "").trim() || "Untitled"; let out = safeSlice(base, 0, max);
  for (let n = 2; taken.has(out.toLowerCase()); n++) { const tail = ` (${n})`; out = `${safeSlice(base, 0, max - tail.length).trim()}${tail}`; }
  taken.add(out.toLowerCase()); return out;
}

/** deps: { store, lib: createMediaStore(), now? } */
export function createMediaImport({ store, lib, isVisible = isUserVisibleThread, now = Date.now }) {
  const previews = new Map(); // id -> { at, projectId, items }
  const chatsOf = () => (store.state?.threads || []).filter((t) => isVisible(t) && !t.archived);
  const taken = (projectId) => ({ character: new Set(lib.bible.list(projectId).filter((b) => b.kind === "character").map((b) => String(b.name).toLowerCase())), scene: new Set(lib.shots.list(projectId).map((s) => s.title.toLowerCase()).filter(Boolean)) });

  /** What the two lists of the panel offer. */
  function sources({ projectId }) {
    lib.project(projectId);
    return { projects: (store.state?.projects || []).map((p) => ({ id: p.id, name: safeSlice(p.name || "Project", 0, 80), current: p.id === projectId })), chats: chatsOf().sort((a, b) => Number(b.projectId === projectId) - Number(a.projectId === projectId) || (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 200).map((t) => ({ id: t.id, title: safeSlice(t.title || "Chat", 0, 80), here: t.projectId === projectId })) };
  }
  async function readProject(p, projectId) {
    const found = []; const skipped = []; let files = 0; let bytes = 0;
    if (p.id !== projectId) { // what the other project already has in its own Media Studio
      for (const b of lib.bible.list(p.id)) { const e = b.kind === "character" ? character(b) : null; if (e) found.push({ kind: "character", entry: e, source: { type: "studio", label: `Bible of ${p.name}` } }); }
      for (const s of lib.shots.list(p.id)) { const e = scene(Object.fromEntries(SHOT_WORDS.map((k) => [k, s[k]]))); if (e) found.push({ kind: "scene", entry: e, source: { type: "studio", label: `Storyboard of ${p.name}` } }); }
    }
    let names; try { names = await projectFiles(p); } catch { throw err(404, "the folder of that project could not be read", "no_folder"); }
    const list = names.filter((n) => TEXT_FILE.test(n) && !NEVER.test(n)).sort((a, b) => Number(LIKELY.test(b)) - Number(LIKELY.test(a)) || (a < b ? -1 : 1));
    for (const rel of list) {
      if (files >= IMPORT_LIMITS.files || bytes >= IMPORT_LIMITS.totalBytes) { skipped.push(`${list.length - files} more files`); break; }
      const abs = path.join(p.path, ...rel.split("/")); let text;
      try { if (!insideWithoutLinks(p.path, abs)) continue; const st = await fs.promises.stat(abs); if (!st.isFile()) continue; if (st.size > IMPORT_LIMITS.fileBytes || bytes + st.size > IMPORT_LIMITS.totalBytes) { skipped.push(rel); continue; }
        const buf = await fs.promises.readFile(abs); if (buf.length > IMPORT_LIMITS.fileBytes || bytes + buf.length > IMPORT_LIMITS.totalBytes) { skipped.push(rel); continue; } // it may have grown since
        bytes += buf.length; text = buf.toString("utf8");
      } catch { skipped.push(rel); continue; }
      files++; for (const x of findEntries(text, { json: /\.json$/i.test(rel) })) found.push({ ...x, source: { type: "file", file: rel, line: x.line, label: `${p.name}: ${rel}, line ${x.line}` } });
    }
    return { found, scanned: { files }, skipped };
  }
  function readChat(t) {
    const all = store.getMessages(t.id) || []; const list = all.slice(-IMPORT_LIMITS.messages); const found = []; const skipped = all.length > list.length ? [`${all.length - list.length} older messages`] : [];
    list.forEach((m, i) => { const at = Number(m.ts ?? m.createdAt ?? m.at) || null; const who = ROLE[m.role]; if (!who || typeof m.text !== "string") return; if (m.text.length > IMPORT_LIMITS.messageChars) skipped.push(`the end of message ${all.length - list.length + i + 1} (only its first ${IMPORT_LIMITS.messageChars.toLocaleString("en-US")} characters were read)`); for (const x of findEntries(safeSlice(m.text, 0, IMPORT_LIMITS.messageChars))) found.push({ ...x, source: { type: "message", threadId: t.id, messageId: m.id, role: m.role, at, label: `Chat "${safeSlice(t.title || "Chat", 0, 60)}", message ${all.length - list.length + i + 1} from ${who}` } }); });
    return { found, scanned: { messages: list.length }, skipped };
  }
  /** Reads only. The answer lists every candidate with the exact place it comes from. */
  async function preview({ projectId, from, id }) {
    lib.project(projectId); let r; let name;
    if (from === "project") { const p = store.getProject(String(id || "")); if (!p) throw err(404, "unknown project"); name = p.name; r = await readProject(p, projectId); } else if (from === "chat") { const t = store.getThread?.(String(id || "")); if (!t || !isVisible(t)) throw err(404, "unknown chat"); name = t.title; r = readChat(t); } else throw err(400, "choose a project or a chat", "bad_source");
    const seen = new Set(); const items = [];
    for (const x of r.found) { const key = JSON.stringify([x.kind, x.entry]); if (seen.has(key)) continue; seen.add(key); if (items.length >= IMPORT_LIMITS.items) { r.skipped.push("more entries than one import can show"); break; } items.push({ id: `c${items.length + 1}`, ...x }); }
    const at = now(); for (const [k, v] of previews) if (at - v.at > IMPORT_LIMITS.ttlMs) previews.delete(k); while (previews.size >= IMPORT_LIMITS.previews) previews.delete(previews.keys().next().value);
    const previewId = crypto.randomBytes(16).toString("hex"); previews.set(previewId, { at, projectId, items }); const have = taken(projectId);
    return { previewId, from, name: safeSlice(name || "", 0, 80), scanned: r.scanned, skipped: r.skipped.length > 20 ? [...r.skipped.slice(0, 19), `${r.skipped.length - 19} more`] : r.skipped, items: items.map((x) => { const title = x.kind === "character" ? x.entry.name : x.entry.title || safeSlice(x.entry.action, 0, 60); return { id: x.id, kind: x.kind, name: title, detail: safeSlice((x.kind === "character" ? [x.entry.look, x.entry.outfit] : [x.entry.setting, x.entry.action]).filter(Boolean).join(". "), 0, 300), exists: have[x.kind].has(title.toLowerCase()), source: x.source }; }) };
  }
  /** The click on Import. Saves the ticked entries of this one preview, all or none, and only adds. */
  function confirm({ projectId, previewId, itemIds, boardId = null }) {
    lib.project(projectId); const p = previews.get(String(previewId || "")); if (!p || p.projectId !== projectId || now() - p.at > IMPORT_LIMITS.ttlMs) throw err(409, "this preview is too old; look again first", "stale_preview");
    const want = new Set(Array.isArray(itemIds) ? itemIds : []); const items = p.items.filter((x) => want.has(x.id)); if (!items.length || items.length !== want.size) throw err(400, "tick at least one entry of this preview", "nothing_ticked");
    const added = lib.addImported({ projectId, boardId, items, name: (kind, wanted, used) => freeName(wanted, used, kind === "character" ? 80 : 120) });
    previews.delete(previewId); return added;
  }
  return { sources, preview, confirm, cancel: ({ previewId }) => ({ cancelled: previews.delete(String(previewId || "")) }) };
}
