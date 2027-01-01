// v2.14.0: what the seats of the extra stages get: the mockup pictures of "Look and design" and the changes and bugs of
// "After release". Reads only. Anything that cannot be attached is an error with a sentence, never a silent gap.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "./checkpoints.mjs";
import { pictureType } from "./contact_sheet.mjs";
import { readableChange } from "./council_evidence.mjs";
import { DIFF_CONFIG, DIFF_FLAGS } from "./diff_parts.mjs";
import { ownedPrefix } from "./temp_owner.mjs";

export const MAX_MOCKUPS = 8;
const MAX_MOCKUP_BYTES = 12 * 1024 * 1024;
const RELEASE_DIFF_CHARS = 60_000;
const refuse = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const inside = (root, p) => { const r = path.relative(root, p); return Boolean(r) && !/^\.\.(?:[\\/]|$)/.test(r) && !path.isAbsolute(r); }; // "..mockup.png" is an ordinary name
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };

/** pictures: paths inside the project, or /api/attachments/<file>. -> [{ name, source, sha256, buffer }], checked by content. */
export function mockupPictures({ projectPath, dataDir = null, pictures = [] }) {
  const list = Array.isArray(pictures) && pictures.every((p) => typeof p === "string" && p.length <= 500) ? [...new Set(pictures.map((p) => p.trim()).filter(Boolean))] : refuse("pictures must be a list of paths");
  if (!list.length) refuse("Look and design needs the mockup pictures. Add at least one picture.");
  if (list.length > MAX_MOCKUPS) refuse(`Choose at most ${MAX_MOCKUPS} pictures.`);
  const root = real(path.resolve(projectPath));
  const attached = dataDir ? real(path.join(dataDir, "attachments")) : null;
  return list.map((source, i) => {
    const att = /^\/api\/attachments\/([\w.-]+)$/.exec(source)?.[1];
    const base = att ? attached : root;
    const file = base && real(path.resolve(base, att || source));
    const st = file && inside(base, file) ? fs.statSync(file) : null;
    if (!st?.isFile()) refuse(`The picture "${source}" was not found in this project.`);
    if (st.size > MAX_MOCKUP_BYTES) refuse(`The picture "${source}" is too big (${Math.ceil(st.size / 1e6)} MB).`, 413);
    const buffer = fs.readFileSync(file);
    const type = pictureType(buffer);
    if (!type) refuse(`"${source}" is not a PNG, JPEG or WebP picture.`);
    return { name: `mockup_${i + 1}.${type === "jpeg" ? "jpg" : type}`, source, sha256: crypto.createHash("sha256").update(buffer).digest("hex"), buffer };
  });
}
export const mockupText = (pictures, brief = "") => `MOCKUP PICTURES in your folder (open every one):\n${pictures.map((p, i) => `${i + 1}. ${p.name}, from ${p.source}, sha256 ${p.sha256.slice(0, 16)}`).join("\n")}${brief ? `\n\nDESIGN BRIEF\n${brief}` : ""}`;
/** A folder of its own that holds only these pictures. */
export function pictureFolder(pictures) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), ownedPrefix("hmd-look-")));
  for (const p of pictures) fs.writeFileSync(path.join(dir, p.name), p.buffer);
  return { dir, drop: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

/**
 * What a release changed, and the bugs since. release: a tag or commit; empty = the newest tag. bugs: the user's own list. A Git
 * command that failed is an error; only one that answered "nothing" counts as nothing. Files that can hold a secret are only named.
 * -> { text, release, from, bugCommits }
 */
export async function releaseEvidence({ cwd, release = "", bugs = "" }) {
  const run = async (...a) => { const r = await git([...DIFF_CONFIG, ...a], { cwd }); return r.ok ? r.stdout.trim() : null; };
  const must = async (what, ...a) => { const out = await run(...a); if (out === null) refuse(`${what} could not be read from Git. Nothing was started.`, 409); return out; };
  const name = String(release || "").trim() || await run("describe", "--tags", "--abbrev=0", "HEAD") || "";
  if (!name) refuse("This project has no release tag. Say which tag or commit was released.");
  const commit = await run("rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`);
  if (!commit) refuse(`"${name.slice(0, 80)}" is not a tag or commit of this project.`);
  const from = await run("describe", "--tags", "--abbrev=0", `${commit}^`) || await run("rev-parse", "--verify", "--quiet", `${commit}^`);
  const range = from ? [`${from}..${commit}`] : [commit];
  const log = await must("The commits of this release", "log", "--format=%h %s", "-n", "200", ...range, "--");
  const stat = await must("The changed files of this release", ...(from ? ["diff", "--no-color", "--stat", from, commit] : ["show", "--no-color", "--stat", "--format=", commit]), "--", ".");
  const diff = readableChange(await must("The difference of this release", ...(from ? ["diff", ...DIFF_FLAGS, from, commit] : ["show", ...DIFF_FLAGS, "--format=", commit]), "--", ".")).text;
  const since = await must("The commits since this release", "log", "--format=%h %s", "-n", "200", `${commit}..HEAD`, "--");
  const bugCommits = since.split("\n").filter((l) => /\b(?:fix|bug|regress|broke|crash|hotfix|revert)\w*/i.test(l));
  const own = String(bugs || "").trim();
  if (!own && !bugCommits.length) refuse("No bug is known since this release. Write down what was found, then ask again.", 409);
  const text = [
    `RELEASE ${name} (${commit.slice(0, 12)})${from ? `, compared with ${from}` : ""}`, `COMMITS OF THE RELEASE\n${log || "none"}`, `CHANGED FILES\n${stat || "none"}`,
    `BUGS FOUND SINCE, IN THE USER'S WORDS\n${own || "(none written down)"}`, `COMMITS SINCE THAT LOOK LIKE FIXES\n${bugCommits.join("\n") || "none"}`,
    diff.length > RELEASE_DIFF_CHARS ? `The full difference (${diff.length} characters) is not attached. Read the files in your folder and use the lists above.` : `THE DIFFERENCE\n${diff || "none"}`,
  ].join("\n\n");
  return { text, release: name, from, bugCommits };
}
