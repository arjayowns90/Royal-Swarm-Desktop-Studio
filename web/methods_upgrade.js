// v2.9.0 Phase 7: Self-contained plain-DOM "Audit & Upgrade Production Methods" panel/drawer module.
// Strictly plain DOM (GPU-00/GPU-01/MNU-02/MNU-10): opened through the app's modal() as an overlay above the dialog it came
// from, and never written into the shared modal backdrop. Zero OS popups, zero compositor layer churn,
// zero file mutations on open. Exposes window.RoyalSwarmMethodsUpgrade.
(function initMethodsUpgradeModule(root) {
  "use strict";

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const arr = (v) => (Array.isArray(v) ? v : []);

  function getAuthToken() {
    try {
      if (typeof root !== "undefined" && typeof root.__ROYALSWARM_TOKEN__ === "string" && root.__ROYALSWARM_TOKEN__) {
        return root.__ROYALSWARM_TOKEN__;
      }
      if (typeof sessionStorage !== "undefined") {
        const stored = sessionStorage.getItem("hmd_access_token");
        if (stored) return stored;
      }
    } catch { /* storage unavailable in tests */ }
    return null;
  }

  async function postJson(url, body, fetchImpl) {
    const fn = fetchImpl || (typeof fetch === "function" ? fetch : null);
    if (!fn) throw new Error("fetch is unavailable");
    const token = getAuthToken();
    const headers = { "content-type": "application/json", ...(token ? { "x-royalswarm-token": token } : {}) };
    const res = await fn(url, { method: "POST", headers, body: JSON.stringify(body ?? {}) });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data });
    return data;
  }

  const SHELL = `<div class="modal hmd-methods-upgrade" role="dialog" aria-modal="true" aria-label="Audit and Upgrade Production Methods" style="max-width:740px;width:92vw;max-height:84vh;display:flex;flex-direction:column;background:#121318;border:1px solid rgba(212,175,55,0.38);border-radius:12px;color:#ece9e2;overflow:hidden;">`;

  /** v2.9.1: an approved contract with a broken part is repaired as it is; otherwise the audit's own proposal is saved. */
  const contractToSave = (audit) => (arr(audit?.repair?.changes).length ? audit.repair.contract : audit?.proposedContract);

  function repairHtml(audit) {
    const changes = arr(audit.repair?.changes); if (!changes.length) return "";
    return `<section data-mu-repair style="margin-bottom:12px;padding:10px 12px;border:1px solid rgba(212,175,55,0.45);border-radius:8px;background:rgba(24,22,18,0.92);">
          <div style="font-size:13px;font-weight:600;color:#f3d27a;">Repair Your Approved Contract (Revision ${esc(audit.existingContract?.revision ?? "?")})</div>
          <ul style="margin:6px 0 0 18px;padding:0;font-size:12px;">${changes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
          <p class="muted" style="margin:6px 0 0 0;font-size:12px;">Everything else stays as you approved it. ${audit.repair.checklistOnly === true ? "Only the art checklist changes, so your proofs, permissions and used tries stay as they are." : "This saves a new revision, so earlier proof pictures and permissions have to be renewed."}</p>
        </section>`;
  }
  // ==== The art checklist (MTH-15): every change is shown first, and only the second click saves it ====
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const ROW = "display:flex;align-items:center;gap:8px;padding:3px 0;";
  const pathList = (label, items) => (arr(items).length ? `<div style="margin-top:6px;font-size:12px;"><b>${label} (${items.length})</b><ul style="margin:2px 0 0 18px;padding:0;max-height:140px;overflow-y:auto;overflow-x:hidden;">${items.map((f) => `<li><code>${esc(f)}</code></li>`).join("")}</ul></div>` : "");
  function checklistPlanHtml(ck) {
    const p = ck.pending?.plan; if (!p) return "";
    const nothing = !["off", "on", "retire", "back"].some((k) => arr(p[k]).length);
    return `<div data-mu-ck-plan role="group" aria-label="What this changes" style="margin-top:10px;padding:8px 10px;border:1px solid var(--accent-border);border-radius:8px;">
        <div style="font-size:13px;font-weight:600;">${nothing ? "This changes nothing." : "This is what changes. Nothing is saved yet."}</div>
        ${pathList("Leave the checklist", p.off)}${pathList("Join the checklist", p.on)}${pathList("Retired from now on", p.retire)}${pathList("No longer retired", p.back)}${pathList("Other pictures this retires", p.covers)}
        ${p.note ? `<p style="margin:6px 0 0 0;font-size:12px;">${esc(p.note)}</p>` : ""}
        <p style="margin:6px 0 0 0;font-size:12px;">No file is deleted. Your proofs, permissions and used tries stay as they are.${arr(p.back).length ? " Brought back means it may be asked for again. It does not restore a deleted file." : ""}</p>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;"><button type="button" class="btn sm" data-mu-ck-cancel${ck.busy ? " disabled" : ""}>Cancel</button><button type="button" class="btn sm primary" data-mu-ck-apply${ck.busy || nothing ? " disabled" : ""}>${ck.busy ? "Saving…" : "Save This Change"}</button></div>
      </div>`;
  }
  function checklistHtml(state) {
    const list = state.audit?.checklist; if (!list) return "";
    const ck = state.ck || {}; const off = ck.busy || ck.pending || state.applying ? " disabled" : "";
    const files = arr(list.files); const retired = arr(list.retired); const missing = new Set(arr(list.missing));
    return `<section data-mu-checklist style="margin-bottom:12px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--text);">
          <div style="font-size:13px;font-weight:600;">Art Checklist (${count(files.length, "picture", "pictures")}, ${retired.length} retired)</div>
          <p style="margin:4px 0 6px 0;font-size:12px;">The contract lists these pictures. Some of them may be optional. Retire old art, and it is never asked for again.</p>
          ${files.length ? files.map((f) => `<div style="${ROW}"><code style="flex:1;min-width:0;overflow-wrap:anywhere;">${esc(f)}</code>${missing.has(f) ? `<b style="font-size:12px;">Not in the project</b>` : ""}<button type="button" class="btn sm" data-mu-retire="${esc(f)}" aria-label="Retire ${esc(f)}"${off}>Retire</button></div>`).join("") : `<p style="margin:0;font-size:12px;">No existing picture is on the checklist.</p>`}
          ${missing.size ? `<div style="margin-top:6px;"><button type="button" class="btn sm" data-mu-missing${off}>Remove Missing Files (${missing.size})</button></div>` : ""}
          <div style="${ROW}margin-top:6px;"><input type="text" data-mu-retire-text value="${esc(ck.text || "")}" placeholder="art/old or art/mack_" aria-label="Folder or start of file names to retire" style="flex:1;min-width:0;"${off}><button type="button" class="btn sm" data-mu-retire-add${off}>Retire Folder or Names</button></div>
          ${retired.length ? `<div style="margin-top:8px;font-size:12px;font-weight:600;">Retired</div>${retired.map((f) => `<div style="${ROW}"><code style="flex:1;min-width:0;overflow-wrap:anywhere;">${esc(f)}</code><button type="button" class="btn sm" data-mu-back="${esc(f)}" aria-label="Bring back ${esc(f)}"${off}>Bring Back</button></div>`).join("")}` : ""}
          ${ck.error ? `<div class="hs-err" role="alert">${esc(ck.error)}</div>` : ""}${ck.done ? `<p role="status" style="margin:6px 0 0 0;font-size:12px;">${esc(ck.done)}</p>` : ""}
          ${checklistPlanHtml(ck)}
        </section>`;
  }
  function proofSceneHtml(audit) {
    const p = audit.proofScene; if (!p) return "";
    const text = !p.ok ? `No proof scene yet: ${p.detail || "name one in the contract"}.` : p.scene ? `The proof picture films ${p.scene}.` : p.mainScene ? `The proof picture films the game's main scene (${p.mainScene}).` : "";
    return text ? `<p class="muted" data-mu-scene style="margin:6px 0 0 0;font-size:12px;">${esc(text)}</p>` : "";
  }

  /** The whole dialog as pure HTML. */
  const renderAuditUpgradeHtml = (state) => `${SHELL}${renderInner(state)}</div>`;

  /** Everything inside the dialog element: repainted on its own, so the element modal() knows stays the same. */
  function renderInner(state) {
    const projectName = esc(state.projectName || state.projectId || "Project");
    const audit = state.audit;
    const upgraded = state.upgraded;

    let bodyHtml = "";
    if (state.loading) {
      bodyHtml = `<div style="padding:18px 0;color:var(--muted,#a8a29e);">Running strictly read-only project audit (0 files modified)…</div>`;
    } else if (state.error && !audit) {
      bodyHtml = `<div class="hs-err" role="alert" style="margin:10px 0;">${esc(state.error)}</div>`;
    } else if (upgraded) {
      const files = arr(upgraded.filesWritten).map((f) => `<li><code>${esc(f)}</code></li>`).join("");
      bodyHtml = `
        <div style="padding:12px 14px;border:1px solid rgba(212,175,55,0.45);border-radius:10px;background:rgba(24,22,18,0.92);margin-bottom:12px;">
          <div style="font-weight:700;color:#f3d27a;margin-bottom:6px;">Production Methods Upgraded (Revision ${esc(upgraded.revision)})</div>
          <p class="muted" style="margin:0 0 8px 0;">Checkpoint created (${esc(upgraded.checkpoint?.kind || "backup")}: <code>${esc(upgraded.checkpoint?.tree?.slice(0, 12) || upgraded.checkpoint?.checkpointId || "saved")}</code>). ${upgraded.gateState === "kept" ? "Only the art checklist changed, so your proofs and permissions stay as they were." : "Wave 0 proof gate is now locked until proven."}</p>
          <div style="font-size:12px;font-weight:600;margin-bottom:4px;">Files written:</div>
          <ul style="margin:0 0 0 18px;padding:0;font-size:12px;">${files}</ul>
        </div>`;
    } else if (audit) {
      const det = audit.detected || {};
      const inv = audit.inventory || {};
      const debt = audit.baselineDebt || {};
      const plan = audit.preservationPlan || {};
      const contract = contractToSave(audit);
      const pillars = arr(contract?.pillars);
      const customRules = arr(contract?.rules).filter((r) => !/^MTH-/i.test(String(r.id)));
      const debtItems = arr(debt.items);
      const preserved = arr(plan.preservedSystems);

      const pillarsHtml = pillars.map((p) => {
        const chosen = arr(p.candidates).find((c) => c.id === p.methodId)?.title || p.methodId || "Undecided";
        const obs = arr(p.observables).map((o) => `<li><span class="hs-chip">${esc(o.level)}</span> ${esc(o.text)}</li>`).join("");
        return `<div style="padding:10px 12px;border:1px solid rgba(255,255,255,0.08);border-radius:8px;margin-bottom:8px;background:rgba(16,16,20,0.85);">
          <div style="font-weight:600;color:#f5e6b8;">${esc(p.title)} <span class="muted" style="font-weight:400;">(${esc(chosen)})</span></div>
          <ul style="margin:6px 0 0 18px;padding:0;font-size:12px;">${obs}</ul>
        </div>`;
      }).join("");

      const rulesHtml = customRules.map((r) => `<li><b>${esc(r.id)}</b>: ${esc(r.title)} <span class="muted">(${arr(r.exceptions).length} named exception${arr(r.exceptions).length === 1 ? "" : "s"})</span></li>`).join("");

      const debtHtml = debtItems.length
        ? `<ul style="margin:6px 0 0 18px;padding:0;font-size:12px;max-height:130px;overflow-y:auto;overflow-x:hidden;">${debtItems.slice(0, 25).map((d) => `<li><code>${esc(d.file)}${d.line ? `:${esc(d.line)}` : ""}</code> — ${esc(d.detail)} <span class="muted">(${esc(d.ruleId)})</span></li>`).join("")}${debtItems.length > 25 ? `<li class="muted">…and ${debtItems.length - 25} more</li>` : ""}</ul>`
        : `<p class="muted" style="margin:6px 0 0 0;font-size:12px;">No inherited placeholder debt detected.</p>`;

      const preservedHtml = preserved.length
        ? `<ul style="margin:6px 0 0 18px;padding:0;font-size:12px;">${preserved.map((s) => `<li><b>${esc(s.name)}</b> (${esc(s.fileCount)} file${s.fileCount === 1 ? "" : "s"}) — <span class="muted">${esc(s.reason)}</span></li>`).join("")}</ul>`
        : `<p class="muted" style="margin:6px 0 0 0;font-size:12px;">All existing project files stay intact.</p>`;

      bodyHtml = `
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;">
          <span class="hs-chip ok">Read-Only Audit · 0 Files Touched</span>
          <span class="hs-chip">Type: ${esc(det.kind || "custom")} (${esc(det.engine || "custom")})</span>
          <span class="hs-chip">${esc(inv.sourceCount || 0)} source · ${esc(inv.assetCount || 0)} assets · ${esc(inv.testCount || 0)} tests</span>
          <span class="hs-chip ${debt.totalHits ? "warn" : "ok"}">Inherited baseline.json debt: ${esc(debt.totalHits || 0)}</span>
        </div>
        ${state.error ? `<div class="hs-err" role="alert" style="margin-bottom:10px;">${esc(state.error)}</div>` : ""}
        ${repairHtml(audit)}
        ${checklistHtml(state)}
        <section style="margin-bottom:12px;">
          <h4 style="margin:0 0 6px 0;font-size:13px;color:#e8c56d;">Proposed Production Methods</h4>
          ${pillarsHtml}
          ${proofSceneHtml(audit)}
          ${rulesHtml ? `<ul style="margin:6px 0 0 18px;padding:0;font-size:12px;">${rulesHtml}</ul>` : ""}
        </section>
        <section style="margin-bottom:12px;padding:10px 12px;border:1px solid rgba(255,255,255,0.08);border-radius:8px;background:rgba(16,16,20,0.85);">
          <div style="font-size:13px;font-weight:600;color:#e8c56d;">Inherited Baseline Debt (${esc(debt.totalHits || 0)} item${debt.totalHits === 1 ? "" : "s"})</div>
          <p class="muted" style="margin:4px 0 0 0;font-size:12px;">Saved separately in <code>docs/production/baseline.json</code> so legacy issues do not break unrelated edits while any new placeholder regression is caught immediately.</p>
          ${debtHtml}
        </section>
        <section style="margin-bottom:8px;padding:10px 12px;border:1px solid rgba(255,255,255,0.08);border-radius:8px;background:rgba(16,16,20,0.85);">
          <div style="font-size:13px;font-weight:600;color:#e8c56d;">Systems Preservation Plan</div>
          <p class="muted" style="margin:4px 0 0 0;font-size:12px;">${esc(plan.summary || "Existing working code and tests remain untouched.")}</p>
          ${preservedHtml}
        </section>`;
    }

    const canApply = Boolean(audit && !upgraded && !state.loading && !state.applying);
    return `<div style="display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid rgba(255,255,255,0.08);">
        <div>
          <div style="font-weight:700;font-size:15px;color:#f3d27a;">Audit &amp; Upgrade Production Methods</div>
          <div class="muted" style="font-size:12px;">${projectName}</div>
        </div>
        <button type="button" class="btn sm" data-mu-close aria-label="Close">×</button>
      </div>
      <div style="padding:14px 16px;overflow-y:auto;overflow-x:hidden;flex:1;">${bodyHtml}</div>
      <div style="display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid rgba(255,255,255,0.08);">
        <button type="button" class="btn sm" data-mu-close>${upgraded ? "Done" : "Cancel"}</button>
        ${audit && !upgraded ? `<button type="button" class="btn sm" data-mu-reaudit${state.loading || state.applying ? " disabled" : ""}>Re-run Audit</button>` : ""}
        ${!upgraded ? `<button type="button" class="btn sm primary" data-mu-apply${canApply ? "" : " disabled"}>${state.applying ? "Creating Checkpoint &amp; Upgrading…" : "Create Checkpoint &amp; Upgrade"}</button>` : ""}
      </div>`;
  }

  let activeClose = null;

  /**
   * Open the dialog (never changes a file on open; runs the read-only audit first).
   * modal: the app's modal(), which owns the backdrop, Escape, Tab and the focus return. api: web/api.js, which knows the access token.
   * Without modal the dialog brings an overlay element of its own and removes it on close.
   */
  function openAuditUpgradeModal({ projectId, projectName = "", modal = null, api: send = null, fetchImpl = null, onUpgraded = null } = {}) {
    if (!projectId || typeof document === "undefined") return null;
    if (typeof activeClose === "function") { try { activeClose(); } catch { /* ignore */ } }

    const post = typeof send === "function" ? send : (url, body) => postJson(url, body, fetchImpl);
    const url = (action) => `/api/projects/${encodeURIComponent(projectId)}/methods/${action}`;
    const state = { projectId, projectName, loading: true, applying: false, error: "", audit: null, upgraded: null, ck: {} };
    let closed = false; let auditSeq = 0; // of several audits only the last one answers
    let root = null;
    let shut = () => {};

    /** The dialog is over, whoever closed it. */
    function end() {
      closed = true;
      if (activeClose === close) activeClose = null;
    }
    function close() {
      if (closed) return;
      end();
      shut();
    }

    function render() {
      if (closed || !root) return;
      const had = root.contains(document.activeElement);
      root.innerHTML = renderInner(state);
      if (had) root.querySelector("[data-mu-close]")?.focus(); // the focused button was painted again
    }

    /** A repaint makes a new field: what stands in the old one is kept first. */
    const keepTyped = () => { const field = root?.querySelector("[data-mu-retire-text]"); if (field) state.ck.text = field.value; };

    async function runAudit() {
      const seq = ++auditSeq;
      keepTyped();
      state.loading = true;
      state.error = "";
      render();
      let audit = null; let error = "";
      try { audit = await post(url("audit"), {}); } catch (e) { error = e?.message || "Read-only audit failed."; }
      if (seq !== auditSeq) return;
      if (audit) state.audit = audit;
      state.error = error;
      state.loading = false;
      render();
    }

    async function runUpgrade() {
      if (!state.audit || state.applying || state.loading) return;
      keepTyped();
      state.applying = true;
      state.error = "";
      render();
      try {
        state.upgraded = await post(url("upgrade"), {
          proposedContract: contractToSave(state.audit),
          baselineDebt: state.audit.baselineDebt,
          approvedBy: "user_click",
          expectedRevision: state.audit.existingContract?.revision ?? 0,
          expectedContractHash: state.audit.existingContract?.contractHash ?? "",
        });
      } catch (e) {
        state.error = e?.message || "Upgrade failed.";
      }
      state.applying = false;
      render();
      // also when the dialog was closed meanwhile: the project did change
      if (state.upgraded && typeof onUpgraded === "function") onUpgraded(state.upgraded);
    }

    /** Ask the server what a checklist change would do (no click is claimed yet). */
    async function planChecklist(change) {
      if (state.ck.busy || !state.audit?.existingContract) return;
      keepTyped();
      const { revision, contractHash } = state.audit.existingContract;
      const body = { ...change, expectedRevision: revision, expectedContractHash: contractHash };
      state.ck = { busy: true, text: state.ck.text };
      render();
      try {
        const r = await post(url("checklist"), body);
        state.ck = { text: state.ck.text, pending: { body, plan: r.plan, planHash: r.planHash } };
      } catch (e) { state.ck = { text: state.ck.text, error: e?.message || "That did not work." }; }
      render();
    }
    /** The user's second click: save exactly what is on the screen. */
    async function saveChecklist() {
      const pending = state.ck.pending;
      if (!pending || state.ck.busy) return;
      state.ck = { ...state.ck, busy: true };
      render();
      try {
        const r = await post(url("checklist"), { ...pending.body, planHash: pending.planHash, approvedBy: "user_click" });
        state.ck = { text: pending.body.retire?.[0] === state.ck.text?.trim() ? "" : state.ck.text, done: r.result?.warning || "The art checklist was saved." }; // saved words leave the field
      } catch (e) { state.ck = { text: state.ck.text, error: e?.message || "That did not work." }; }
      render();
      if (!state.ck.error && !closed) await runAudit();
    }

    function onClick(e) {
      const hit = (name) => e.target?.closest?.(`[data-mu-${name}]`) || null;
      const one = hit("retire"); if (one) { planChecklist({ retire: [one.getAttribute("data-mu-retire")] }); return; }
      const back = hit("back"); if (back) { planChecklist({ bringBack: [back.getAttribute("data-mu-back")] }); return; }
      if (hit("missing")) { planChecklist({ removeMissing: true }); return; }
      if (hit("retire-add")) { keepTyped(); const text = (state.ck.text || "").trim(); if (text) planChecklist({ retire: [text] }); return; }
      if (hit("ck-cancel")) { state.ck = { text: state.ck.text }; render(); return; }
      if (hit("ck-apply")) { saveChecklist(); return; }
      if (e.target?.closest?.("[data-mu-close]")) { close(); return; }
      if (e.target?.closest?.("[data-mu-reaudit]")) { runAudit(); return; }
      if (e.target?.closest?.("[data-mu-apply]")) { runUpgrade(); }
    }

    const html = renderAuditUpgradeHtml(state);
    if (typeof modal === "function") {
      const m = modal(html, { overlay: true, onDismiss: end });
      root = m.back.firstElementChild;
      shut = () => m.close();
    } else {
      const opener = document.activeElement;
      const host = document.createElement("div");
      host.className = "modal-back modal-overlay";
      host.innerHTML = html;
      document.body.appendChild(host);
      root = host.firstElementChild || host;
      const onKey = (e) => { if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); close(); } };
      host.addEventListener("mousedown", (e) => { if (e.target === host) close(); });
      if (typeof window !== "undefined") window.addEventListener("keydown", onKey, true);
      shut = () => {
        if (typeof window !== "undefined") window.removeEventListener("keydown", onKey, true);
        host.remove();
        if (opener?.isConnected) opener.focus?.({ preventScroll: true });
      };
    }
    activeClose = close;
    root.addEventListener("click", onClick);
    root.querySelector("[data-mu-close]")?.focus();
    void runAudit();
    return { close, rerunAudit: runAudit };
  }

  /** Mount the 1-click "Audit & Upgrade Production Methods" button inside a container element. */
  function mountAuditUpgradeButton(container, project, opts = {}) {
    if (!container || !project?.id || typeof document === "undefined") return null;
    const existing = container.querySelector?.("[data-mu-open-btn]");
    if (existing) existing.remove();
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn sm";
    btn.setAttribute("data-mu-open-btn", "1");
    btn.textContent = "Audit & Upgrade Production Methods";
    btn.addEventListener("click", () => {
      openAuditUpgradeModal({
        projectId: project.id,
        projectName: project.name || project.id,
        modal: opts.modal || null,
        api: opts.api || null,
        fetchImpl: opts.fetchImpl || null,
        onUpgraded: opts.onUpgraded || null,
      });
    });
    container.appendChild(btn);
    return btn;
  }

  const api = Object.freeze({
    openAuditUpgradeModal,
    mountAuditUpgradeButton,
    renderAuditUpgradeHtml,
  });

  if (typeof root !== "undefined") {
    root.RoyalSwarmMethodsUpgrade = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
