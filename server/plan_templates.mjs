// Four-block plans and optional project templates (v2.16.0).
//  - A plan has four blocks: What it is, Must have, Leave out, Done when. An empty "Must have" is refused, when a plan is
//    saved and when Start Work wants to run it. A planned.md without these four headings is left alone.
//  - Templates (HANDOFF.md, PLAN.md, burst_check.gd): the preview writes nothing, creating needs that preview, only new files
//    are written, an existing file is never replaced, and AGENTS.md is never read, listed or written.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { insideWithoutLinks } from "./local_open.mjs";

export const PLAN_BLOCKS = Object.freeze([["what", "What it is"], ["must", "Must have"], ["leave", "Leave out"], ["done", "Done when"]].map((x) => Object.freeze(x)));
export const TEMPLATE_FILES = Object.freeze({ handoff: "HANDOFF.md", plan: "PLAN.md", burst: "burst_check.gd" });
export const NO_MUST_HAVE = "\"Must have\" is empty. Write down at least one thing the result must have, then try again.";
const BLOCK_MAX = 8000; const PREVIEW_TTL_MS = 30 * 60_000;
const err = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const clean = (v) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim() : "");
/** One entry per line, without the bullet or box the user may have typed. Placeholders such as "-" or "TBD" are no entry. */
const entries = (text) => clean(text).split("\n").map((l) => l.replace(/^\s*(?:(?:[-*+]|\d{1,3}[.)])(?:\s+|$))?(?:\[[ xX]?\]\s*)?/, "").replace(/^#+\s*/, "").trim()).filter((l) => /[\p{L}\p{N}]/u.test(l) && !/^(?:tbd|todo|none|n\/a|\.{3})[.!]?$/i.test(l));

/** The four blocks as lists. Throws when "Must have" is empty. */
export function checkPlan(raw = {}) {
  const r = raw && typeof raw === "object" ? raw : {}; for (const [key, label] of PLAN_BLOCKS) if (clean(r[key]).length > BLOCK_MAX) throw err(400, `"${label}" is longer than ${BLOCK_MAX.toLocaleString("en-US")} characters. Shorten it, or keep the details in a file of their own. Nothing was cut off or saved.`, "block_too_long");
  const plan = { title: clean(r.title).split("\n")[0].replace(/^#+\s*/, "").slice(0, 120) || "Plan", what: clean(r.what), must: entries(r.must), leave: entries(r.leave), done: entries(r.done) };
  if (!plan.must.length) throw err(400, NO_MUST_HAVE, "no_must_have");
  return plan;
}
/** The plan as Markdown. Each "Must have" line becomes a box, so the Plan panel and Start Work treat it as work to do. */
export function planMarkdown(raw) {
  const p = checkPlan(raw); const what = p.what.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).join("\n");
  const list = (l, box, none) => (l.length ? l.map((x) => `- ${box}${x}`) : [none]);
  return [`# ${p.title}`, "", "## What it is", "", what || "Not written down yet.", "", "## Must have", "", ...list(p.must, "[ ] ", ""), "", "## Leave out", "", ...list(p.leave, "", "Nothing was ruled out."), "", "## Done when", "", ...list(p.done, "", "Every point under \"Must have\" works and was checked."), ""].join("\n");
}
/** Why a saved text may not be used as a plan, or null. Only a text that has all four headings is judged. */
export function planTextProblem(text) {
  const blocks = new Map(); let cur = null;
  for (const line of String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/)) { const h = line.length <= 400 && /^#{1,6}\s+\S/.test(line); if (h) { const t = line.replace(/[#*_:]/g, "").trim().toLowerCase(); cur = PLAN_BLOCKS.find(([, name]) => name.toLowerCase() === t)?.[0] || (/^#{1,2}\s/.test(line) ? null : cur); if (cur && !blocks.has(cur)) blocks.set(cur, []); } else if (cur) blocks.get(cur).push(line); }
  return blocks.size === PLAN_BLOCKS.length && !entries(blocks.get("must").join("\n")).length ? NO_MUST_HAVE : null;
}

// ==== Templates ====
const HANDOFF = (name) => `# ${name}: handoff

Read this first when you pick up the work. Keep it short and replace old text instead of adding to it.

## Where it stands

- Works:
- Does not work yet:

## Last change

- What was changed:
- How it was checked:

## Next step

-

## Good to know

- Decisions that must stay, and why:
- Things that were tried and did not work:
`;
/** Films a short burst of frames and names blank, frozen and jumping pictures. Godot 4, no plugin. */
const BURST_CHECK = `# Burst check for Godot 4: films a short burst of frames of one scene and looks for blank, frozen and jumping pictures.
# It opens a window (a headless run draws nothing), saves the frames as PNG files and prints what it found.
#
#   godot --path . --script res://burst_check.gd -- res://main.tscn 60
#
# The scene is optional (the project's main scene is used), and so is the number of frames (2 to 240).
# Exit code: 0 = nothing found, 1 = look at the named frames, 2 = it could not run.
extends SceneTree

const OUT_DIR: String = "user://burst_check"
const WARM_UP_FRAMES: int = 30
const BLANK_SPREAD: float = 0.01
const SAME_PICTURE: float = 0.0002
const JUMP_FACTOR: float = 8.0
const JUMP_FLOOR: float = 0.04


func _initialize() -> void:
	_run()


func _run() -> void:
	var args: PackedStringArray = OS.get_cmdline_user_args()
	var scene: String = args[0] if args.size() > 0 else str(ProjectSettings.get_setting("application/run/main_scene", ""))
	var count: int = clampi(int(args[1]) if args.size() > 1 else 60, 2, 240)
	if DisplayServer.get_name() == "headless":
		printerr("Burst check needs a window. Start it in normal mode, not headless.")
		quit(2)
		return
	if scene.is_empty() or change_scene_to_file(scene) != OK:
		printerr("Burst check could not open the scene: ", scene)
		quit(2)
		return
	var made: Error = DirAccess.make_dir_recursive_absolute(ProjectSettings.globalize_path(OUT_DIR))
	if (made != OK and made != ERR_ALREADY_EXISTS) or not DirAccess.dir_exists_absolute(ProjectSettings.globalize_path(OUT_DIR)):
		printerr("Burst check could not create its folder: ", ProjectSettings.globalize_path(OUT_DIR))
		quit(2)
		return
	for i: int in range(WARM_UP_FRAMES):
		await process_frame

	var found: PackedStringArray = []
	var steps: Array[float] = []
	var before: Image = null
	for i: int in range(count):
		await RenderingServer.frame_post_draw
		var picture: Image = root.get_texture().get_image()
		if picture == null or picture.is_empty() or picture.save_png("%s/frame_%03d.png" % [OUT_DIR, i]) != OK:
			printerr("Burst check could not save frame %d in %s" % [i, ProjectSettings.globalize_path(OUT_DIR)])
			quit(2)
			return
		var small: Image = picture.duplicate() as Image
		small.convert(Image.FORMAT_RGB8)
		small.resize(64, 36, Image.INTERPOLATE_BILINEAR)
		if _spread(small) < BLANK_SPREAD:
			found.append("frame %d is one flat colour" % i)
		if before != null:
			steps.append(_difference(before, small))
		before = small

	var sorted: Array[float] = steps.duplicate()
	sorted.sort()
	var usual: float = sorted[sorted.size() / 2]
	if sorted[sorted.size() - 1] < SAME_PICTURE:
		found.append("nothing moved in %d frames" % count)
	for i: int in range(steps.size()):
		if steps[i] > maxf(JUMP_FLOOR, usual * JUMP_FACTOR):
			found.append("frame %d jumps away from the one before it" % (i + 1))

	print("Burst check: %d frames in %s" % [count, ProjectSettings.globalize_path(OUT_DIR)])
	for line: String in found:
		print("LOOK: ", line)
	if found.is_empty():
		print("Nothing was found. This does not replace looking at the frames.")
	quit(0 if found.is_empty() else 1)


func _spread(picture: Image) -> float:
	var low: float = 1.0
	var high: float = 0.0
	for y: int in range(picture.get_height()):
		for x: int in range(picture.get_width()):
			var light: float = picture.get_pixel(x, y).get_luminance()
			low = minf(low, light)
			high = maxf(high, light)
	return high - low


func _difference(a: Image, b: Image) -> float:
	var sum: float = 0.0
	for y: int in range(a.get_height()):
		for x: int in range(a.get_width()):
			var p: Color = a.get_pixel(x, y)
			var q: Color = b.get_pixel(x, y)
			sum += absf(p.r - q.r) + absf(p.g - q.g) + absf(p.b - q.b)
	return sum / float(a.get_width() * a.get_height() * 3)
`;

/** Refuses every name but the three templates. AGENTS.md is named on its own, so the reason is clear. */
export function templateName(kind) {
  if (/agents\.md/i.test(String(kind))) throw err(403, "AGENTS.md is never written by a template", "agents_md");
  if (!Object.hasOwn(TEMPLATE_FILES, String(kind))) throw err(400, "unknown template", "bad_template");
  return TEMPLATE_FILES[kind];
}

/** deps: { store } (getProject) */
export function createPlanTemplates({ store, now = Date.now }) {
  const previews = new Map(); // id -> { at, projectId, files: [{ kind, name, content }] }
  const folder = (projectId) => { const p = store?.getProject?.(String(projectId || "")); if (!p?.path) throw err(404, "open a project first", "no_project"); let ok = false; try { ok = fs.statSync(p.path).isDirectory(); } catch { /* gone */ } if (!ok) throw err(404, "the project folder was not found", "no_folder"); return p; };
  /** Any entry of that name counts, also a broken link; Windows and macOS ignore upper and lower case. */
  const taken = (dir, name) => fs.readdirSync(dir).some((n) => n.toLowerCase() === name.toLowerCase());
  const target = (p, name) => { const f = path.join(p.path, name); if (path.dirname(f) !== path.resolve(p.path) || !insideWithoutLinks(p.path, f)) throw err(409, "that place leads out of the project folder", "outside"); return f; };

  /** Reads which names are taken and builds the texts. Writes nothing. */
  function preview({ projectId, kinds, plan = null }) {
    const p = folder(projectId); const want = [...new Set(Array.isArray(kinds) ? kinds : [])]; if (!want.length) throw err(400, "choose at least one template", "nothing_chosen"); const name = String(p.name || "Project").replace(/\s+/g, " ").slice(0, 80);
    const files = want.map((kind) => { const file = templateName(kind); return { kind, name: file, content: kind === "handoff" ? HANDOFF(name) : kind === "burst" ? BURST_CHECK : planMarkdown({ title: name, ...(plan || {}) }) }; });
    for (const [k, v] of previews) if (now() - v.at > PREVIEW_TTL_MS) previews.delete(k); while (previews.size >= 8) previews.delete(previews.keys().next().value);
    const previewId = crypto.randomBytes(16).toString("hex"); previews.set(previewId, { at: now(), projectId: p.id, files });
    return { previewId, project: name, godot: taken(p.path, "project.godot"), files: files.map((f) => ({ ...f, exists: taken(p.path, f.name) })) };
  }
  /** Writes the files of one preview, exactly as they were shown. When one of the names is taken, nothing is written. */
  function create({ projectId, previewId }) {
    const p = folder(projectId); const v = previews.get(String(previewId || "")); if (!v || v.projectId !== p.id || now() - v.at > PREVIEW_TTL_MS) throw err(409, "look at the preview first", "no_preview");
    const there = v.files.filter((f) => taken(p.path, f.name)).map((f) => f.name); if (there.length) throw err(409, `${there.join(" and ")} already exist${there.length === 1 ? "s" : ""} in this project and will not be replaced. Nothing was written.`, "exists", { details: { exists: there } });
    const created = [];
    for (const f of v.files) { const file = target(p, templateName(f.kind)); try { fs.writeFileSync(file, f.content, { encoding: "utf8", flag: "wx" }); } catch (e) { throw err(e?.code === "EEXIST" ? 409 : 500, `${f.name} could not be written${created.length ? `; ${created.join(" and ")} was created` : ""}`, "not_written", { details: { created } }); } created.push(f.name); }
    previews.delete(previewId); return { created };
  }
  return { compose: ({ plan }) => ({ markdown: planMarkdown(plan) }), preview, create };
}

export const PLAN_TEMPLATES_PATH = /^\/api\/v2\/plan-templates\/(compose|preview|create)$/;
/** POST /api/v2/plan-templates/compose | preview | create. Answers false for any other address. */
export function createPlanTemplateRoutes({ store, readBody, send }) {
  const api = createPlanTemplates({ store });
  return async function handle(req, res, url) {
    const hit = PLAN_TEMPLATES_PATH.exec(url.pathname); if (!hit) return false;
    try { if (req.method !== "POST") throw err(404, "not found"); const b = await readBody(req, 128 * 1024); if (!b || typeof b !== "object" || Array.isArray(b)) throw err(400, "a JSON object is required"); send(res, 200, api[hit[1]](b)); } catch (e) { send(res, e?.status || 500, { error: e?.status ? e.message : "this did not work", ...(e?.status && e.code ? { code: e.code } : {}), ...(e?.details ? { details: e.details } : {}) }); }
    return true;
  };
}
