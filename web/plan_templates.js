// Four-block plan and project templates (v2.16.0), drawn inside the Plan panel (web/plan_panel.js). The server checks the plan
// and writes the files: templates are shown first, only new files are made, and AGENTS.md is never touched.
const BLOCKS = Object.freeze([
  ["what", "What it is", "One or two sentences about the result", 2],
  ["must", "Must have", "One point per line. This block may not be empty", 5],
  ["leave", "Leave out", "One point per line: what is not part of it", 3],
  ["done", "Done when", "One point per line: how you will see that it is finished", 3],
]);
const FILES = Object.freeze([["handoff", "HANDOFF.md", "a short note for whoever continues"], ["plan", "PLAN.md", "the four blocks above as a file"], ["burst", "burst_check.gd", "Godot: films some frames and names blank or jumping ones"]]);

/** plan() -> { projectId, exists }; onSaved(answer, projectId); toEditor(text) opens the Markdown editor with it; redraw(). */
export function createPlanTemplates({ api, esc, toast, plan, onSaved, toEditor, redraw }) {
  const drafts = new Map(); let busy = false; // what was typed, per project, for as long as the window is open
  const draft = () => { const id = plan().projectId || ""; if (!drafts.has(id)) drafts.set(id, { title: "", what: "", must: "", leave: "", done: "", kinds: new Set(["handoff"]), preview: null, problem: "" }); return drafts.get(id); };
  const words = (d) => ({ title: d.title, what: d.what, must: d.must, leave: d.leave, done: d.done });

  const saveWords = () => (plan().exists ? { label: "Open in the editor", note: "This project already has a planned.md. The new plan opens above it in the editor, and you save it there." } : { label: "Save plan", note: "Saved as this project's planned.md. Every Must have line becomes a box to tick." });

  function html() {
    const d = draft(); const p = d.preview; const off = busy ? " disabled" : ""; const there = p ? p.files.filter((f) => f.exists) : [];
    return `<div class="plan-blocks">
      <label><span>Name of the plan</span><input type="text" data-plan-block="title" maxlength="120" value="${esc(d.title)}"${off}></label>
      ${BLOCKS.map(([k, name, hint, rows]) => `<label><span>${name}</span><textarea data-plan-block="${k}" rows="${rows}" maxlength="8000" placeholder="${hint}"${off}>${esc(d[k])}</textarea></label>`).join("")}
      ${d.problem ? `<div class="plan-conflict" role="alert" data-plan-problem><span>${esc(d.problem)}</span></div>` : ""}
      <div class="plan-raw-foot"><span class="muted" data-plan-blocks-note>${saveWords().note}</span><div class="plan-raw-btns"><button type="button" class="btn sm primary" data-plan-blocks-save${off}>${saveWords().label}</button></div></div>
      <b>Project templates</b>
      ${FILES.map(([k, name, what]) => `<label class="plan-tick"><input type="checkbox" data-plan-template="${k}"${d.kinds.has(k) ? " checked" : ""}${off}><span><code>${name}</code>, ${what}</span></label>`).join("")}
      <div class="plan-raw-foot"><span class="muted">You see the files first. A file that is already there is never replaced.</span><div class="plan-raw-btns"><button type="button" class="btn sm" data-plan-templates-look${off || (d.kinds.size ? "" : " disabled")}>Preview</button></div></div>
      ${p ? `<div class="plan-previews" data-plan-previews>${p.files.map((f) => `<div><b>${esc(f.name)}</b>${f.exists ? `<span class="plan-taken">Already in this project, it stays as it is</span>` : ""}<pre>${esc(f.content)}</pre></div>`).join("")}</div>
      <div class="plan-raw-foot"><span class="muted">${there.length ? `Untick ${esc(there.map((f) => f.name).join(" and "))} and press Preview again.` : "Nothing is written before you press Create."}</span><div class="plan-raw-btns"><button type="button" class="btn sm ghost" data-plan-templates-cancel>Cancel</button><button type="button" class="btn sm primary" data-plan-templates-create${off || (there.length ? " disabled" : "")}>Create ${p.files.length} file${p.files.length === 1 ? "" : "s"}</button></div></div>` : ""}</div>`;
  }
  async function run(d, fn) {
    if (busy) return; busy = true; d.problem = ""; redraw();
    try { await fn(); } catch (e) { d.problem = e?.message || "That did not work"; } finally { busy = false; redraw(); }
  }
  return {
    html,
    /** planned.md appeared or went away while the form is open: only the save button and its line change, never what the user types. */
    existsChanged(root) {
      const w = saveWords(); const b = root?.querySelector?.("[data-plan-blocks-save]"); const n = root?.querySelector?.("[data-plan-blocks-note]");
      if (b) b.textContent = w.label; if (n) n.textContent = w.note;
    },
    /** True when the click was meant for this part of the panel. */
    async click(e) {
      const hit = (name) => e.target.closest(`[data-plan-${name}]`); const d = draft(); const { projectId, exists } = plan();
      if (hit("blocks-save")) {
        await run(d, async () => {
          const { markdown } = await api("/api/v2/plan-templates/compose", { plan: words(d) }); if (plan().projectId !== projectId) return;
          if (exists) return void toEditor(markdown);
          const r = await api("/api/planned/save", { projectId, content: markdown, expectedRaw: "" }); drafts.delete(projectId || ""); toast("Plan saved", { ms: 2000 }); onSaved(r, projectId);
        }); return true;
      }
      if (hit("templates-look")) { await run(d, async () => { d.preview = null; const kinds = [...d.kinds]; const r = await api("/api/v2/plan-templates/preview", { projectId, kinds, plan: words(d) }); if (kinds.length === d.kinds.size && kinds.every((k) => d.kinds.has(k))) d.preview = r; }); return true; }
      if (hit("templates-cancel")) { d.preview = null; redraw(); return true; }
      if (hit("templates-create")) { await run(d, async () => { const r = await api("/api/v2/plan-templates/create", { projectId, previewId: d.preview?.previewId }); d.preview = null; toast(`Created ${r.created.join(", ")}`, { ms: 3000 }); }); return true; }
      return false;
    },
    input(e) {
      const k = e.target?.dataset?.planBlock; const t = e.target?.dataset?.planTemplate; if (!k && !t) return; const d = draft();
      if (k) { d[k] = e.target.value; return; } // a preview stays exactly what was shown; Preview again picks up new words
      if (e.target.checked) d.kinds.add(t); else d.kinds.delete(t); d.preview = null; redraw();
    },
  };
}
