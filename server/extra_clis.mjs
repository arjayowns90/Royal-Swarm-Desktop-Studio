// v2.0.0 Phase 3C: extra CLI adapter descriptors (opencode / cursor / grok). Zero dependencies.
//
// All three are EXPERIMENTAL. v2.4 Wave C2: cursor + grok are wired into server/runners.mjs (buildRunInvocation, runner
// "extra") and probed by server/discovery.mjs (discoverExtraClis / probeExtraCli) — only when the binary is really
// installed. None expose a quota readout we can trust, so supportsQuotaReadout is false (the UI must never fake a bar).
// Prompts never ride on argv (WRK-01): they are piped over stdin, or, for a CLI whose headless mode does not read stdin
// (`promptFlag`: Grok Build), server/runners.mjs writes them to a private temp file and passes its path. No shell, ever.
// Royal-Swarm never downloads or runs an installer for these CLIs: installHint is text for the user (MED-11).

function checkPrompt(prompt, max) {
  if (typeof prompt !== "string") throw new TypeError("prompt must be a string");
  if (Buffer.byteLength(prompt, "utf8") > max) {
    const e = new Error(`prompt exceeds ${max} bytes`);
    e.status = 413;
    throw e;
  }
}

function modelArg(model) {
  if (typeof model !== "string" || !model.trim()) return [];
  const m = model.trim();
  if (!/^[A-Za-z0-9._:/@-]{1,120}$/.test(m)) throw new TypeError("invalid model id");
  return ["--model", m];
}

function invocation(args, prompt, cwd) {
  return Object.freeze({
    args: Object.freeze(args),
    stdin: prompt,
    cwd: typeof cwd === "string" && cwd ? cwd : undefined,
    shell: false,
  });
}

function makeSpec(def) {
  const spec = {
    id: def.id,
    label: def.label,
    binaries: Object.freeze([...def.binaries]),
    promptMaxBytes: def.promptMaxBytes,
    supportsJsonStream: def.supportsJsonStream,
    supportsQuotaReadout: false,
    experimental: true,
    requiresSpike: true,
    stdinMode: "pipe",
    parser: def.parser || "text",
    /** v2.12.2: false = the CLI has no switch that stops it from writing, so nothing read-only is ever started on it. */
    supportsReadOnly: Array.isArray(def.readOnly),
    /** v2.17.0: the words the council list and the seat map use for it. */
    readOnlyReason: Array.isArray(def.readOnly) ? "" : "no verified read-only mode",
    /** v2.17.0: the flag that takes the path of a prompt file, for a CLI that ignores a piped prompt. */
    promptFlag: def.promptFlag || null,
    installHint: def.installHint || "",
    /** `cursor` (the IDE launcher) needs the `agent` subcommand; `cursor-agent` / `grok` take the flags directly. */
    subcommandFor(binPath) {
      const base = String(binPath || "").split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
      return def.launcherSubcommand && base === def.launcherBinary ? [def.launcherSubcommand] : [];
    },
    /** One invocation for a run: read-only or worker flags (+ validated --model), prompt over stdin only. */
    buildRunArgs(prompt, { readOnly = false, model, cwd, binPath } = {}) {
      const inv = readOnly ? spec.buildReadOnlyArgs(prompt) : spec.buildWorkerArgs(prompt, { model, cwd });
      const extraModel = readOnly ? modelArg(model) : [];
      return invocation([...spec.subcommandFor(binPath), ...inv.args, ...extraModel], prompt, cwd);
    },
    buildReadOnlyArgs(prompt) {
      if (!spec.supportsReadOnly) throw Object.assign(new Error(`${def.label} cannot run in read-only mode: it has no setting that stops it from changing files. Nothing was started. Pick another model, or allow file changes for this run.`), { status: 409, code: "read_only_unsupported" });
      checkPrompt(prompt, def.promptMaxBytes);
      return invocation([...def.readOnly], prompt);
    },
    buildWorkerArgs(prompt, { model, cwd } = {}) {
      checkPrompt(prompt, def.promptMaxBytes);
      return invocation([...def.worker, ...modelArg(model)], prompt, cwd);
    },
  };
  return Object.freeze(spec);
}

export const EXTRA_CLI_SPECS = Object.freeze({
  opencode: makeSpec({
    id: "opencode",
    label: "OpenCode",
    binaries: ["opencode"],
    promptMaxBytes: 128 * 1024,
    supportsJsonStream: true,
    readOnly: ["run", "--format", "json", "--agent", "plan"],
    worker: ["run", "--format", "json"],
  }),
  cursor: makeSpec({
    id: "cursor",
    label: "Cursor CLI",
    binaries: ["cursor-agent", "cursor"],
    launcherBinary: "cursor",
    launcherSubcommand: "agent",
    promptMaxBytes: 48 * 1024,
    supportsJsonStream: true,
    parser: "claude", // cursor-agent stream-json uses the Claude Code envelope (system / assistant / result)
    installHint: "Install the Cursor CLI (cursor-agent) from cursor.com/cli, then sign in with `cursor-agent login` or set CURSOR_API_KEY.",
    readOnly: ["--print", "--output-format", "stream-json", "--mode", "ask"],
    worker: ["--print", "--output-format", "stream-json"],
  }),
  grok: makeSpec({
    id: "grok",
    label: "Grok Build",
    binaries: ["grok"],
    promptMaxBytes: 48 * 1024,
    supportsJsonStream: true,
    parser: "grok", // streaming-json: text / thought / tool_call / end events
    promptFlag: "--prompt-file", // docs.x.ai: "Headless mode does not read piped stdin into the prompt"
    installHint: "Install Grok Build 2.0 yourself from x.ai/cli (Royal-Swarm never runs an installer), then run `grok` once to sign in or set XAI_API_KEY. An older Grok moves to 2.0 with `grok update --channel unified`.",
    readOnly: null, // stays null until a live Windows test proves a switch that blocks writes (MED-11)
    // "--deny MCPTool" wins over "--always-approve": a bee on Grok gets no MCP tool, so no paid one either (MED-05)
    worker: ["--no-auto-update", "--output-format", "streaming-json", "--always-approve", "--deny", "MCPTool"],
  }),
});

export function getExtraCliSpec(id) {
  return Object.prototype.hasOwnProperty.call(EXTRA_CLI_SPECS, id) ? EXTRA_CLI_SPECS[id] : null;
}

export function extraCliPromptMaxBytes(id) {
  const s = getExtraCliSpec(id);
  return s ? s.promptMaxBytes : null;
}
