// Built-in ComfyUI workflows and the check every workflow passes before it is queued (v2.17.0, docs/DESIGN_RULES.md MED-07).
//  - Only ComfyUI's own nodes, and the model is one the user already has. Nothing is downloaded or installed.
//  - Checked against what the running ComfyUI says about itself (/object_info), so a missing piece is named in plain words
//    here instead of failing half-way in ComfyUI. No kind of graphics card is assumed.
// They run through startComfy() in server/media_studio.mjs like any other workflow: one GPU lease, END NOW, one job.
import { STARTER_IMAGE, checkNodes, checkpointsOf, choicesOf, parseWorkflow } from "./comfy_bridge.mjs";

const link = (id, n = 0) => [String(id), n];
/** The nodes every picture template shares; `latent` is what the sampler starts from. */
const picture = ({ text, avoid = "{{negative}}", latent, denoise, steps, prefix }) => ({
  1: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "{{checkpoint}}" } },
  2: { class_type: "CLIPTextEncode", inputs: { text, clip: link(1, 1) } },
  3: { class_type: "CLIPTextEncode", inputs: { text: avoid, clip: link(1, 1) } },
  ...latent,
  5: { class_type: "KSampler", inputs: { seed: "{{seed}}", steps, cfg: 6.5, sampler_name: "euler", scheduler: "normal", denoise, model: link(1), positive: link(2), negative: link(3), latent_image: link(4) } },
  6: { class_type: "VAEDecode", inputs: { samples: link(5), vae: link(1, 2) } },
  7: { class_type: "SaveImage", inputs: { filename_prefix: prefix, images: link(6) } },
});
export const COMFY_TEMPLATES = Object.freeze([
  Object.freeze({ ...STARTER_IMAGE, about: "Makes a new picture from the shot's description." }),
  Object.freeze({
    id: "starter_restyle", name: "Picture from start frame", about: "Repaints the shot's start frame to match the description. The layout stays close to the original.",
    graph: picture({
      text: "{{prompt}}", denoise: 0.6, steps: 28, prefix: "royal_swarm_restyle",
      latent: {
        8: { class_type: "LoadImage", inputs: { image: "{{start_frame}}" } },
        9: { class_type: "ImageScale", inputs: { image: link(8), upscale_method: "lanczos", width: "{{width}}", height: "{{height}}", crop: "center" } },
        4: { class_type: "VAEEncode", inputs: { pixels: link(9), vae: link(1, 2) } },
      },
    }),
  }),
  Object.freeze({
    id: "starter_character_sheet", name: "Character sheet", about: "One wide picture with the same character from the front, the side and the back, in the style of the shot.",
    graph: picture({
      text: "character reference sheet, the same single character shown three times side by side: front view, side view, back view. Full body, same face, same hair, same outfit, same art style in every view, neutral standing pose, even light, plain light gray background. {{prompt}}",
      avoid: "different people, different outfits, cropped body, busy background, text, watermark, {{negative}}", denoise: 1, steps: 30, prefix: "royal_swarm_sheet",
      latent: { 4: { class_type: "EmptyLatentImage", inputs: { width: 1216, height: 832, batch_size: 1 } } }, // wide enough for three bodies; about one megapixel
    }),
  }),
]);
export const templateById = (id) => COMFY_TEMPLATES.find((t) => t.id === id) || null;
export const templateList = () => COMFY_TEMPLATES.map((t) => ({ id: t.id, name: t.name, about: t.about, needsFrame: JSON.stringify(t.graph).includes("{{start_frame}}") }));

/** Where ComfyUI looks for a model file, by the input that names it. */
const FOLDERS = Object.freeze({ ckpt_name: "checkpoints", lora_name: "loras", vae_name: "vae", unet_name: "diffusion_models", clip_name: "text_encoders", clip_name1: "text_encoders", clip_name2: "text_encoders", clip_name3: "text_encoders", control_net_name: "controlnet", style_model_name: "style_models" });
const MODEL_FILE = /\.(?:safetensors|sft|ckpt|pth?|gguf|bin|onnx)$/i;
const some = (list, n = 5) => `${list.slice(0, n).join(", ")}${list.length > n ? ` and ${list.length - n} more` : ""}`;

/**
 * Would this workflow run on this ComfyUI? -> { ok, missing, custom, models, problems, needsCheckpoint, checkpoints }. `problems` are
 * whole sentences for the user. A built-in template is also checked input by input; for an imported one only node types
 * and model files are judged, because custom nodes describe their inputs in ways nobody can check from outside.
 */
export function checkWorkflow({ graph, classes, slots }, objectInfo, { template = false } = {}) {
  const n = checkNodes(classes, objectInfo); const problems = []; const models = []; const odd = new Set(); const needsCheckpoint = slots.includes("checkpoint");
  if (n.missing.length) problems.push(`This ComfyUI does not have the node${n.missing.length === 1 ? "" : "s"} ${some(n.missing)}. ${template ? "Update ComfyUI, then check again." : "Update ComfyUI or add the custom nodes this workflow was made with."}`);
  for (const { class_type: type, inputs } of Object.values(graph)) {
    const spec = Object.hasOwn(objectInfo || {}, type) ? objectInfo[type]?.input : null; if (!spec) continue;
    for (const [name, value] of Object.entries(inputs)) {
      const choices = choicesOf(spec.required?.[name] ?? spec.optional?.[name]); if (!choices || typeof value !== "string") continue;
      if (value.includes("{{") || choices.includes(value)) continue;
      if (MODEL_FILE.test(value)) { if (!models.some((m) => m.file === value)) models.push({ file: value, folder: type === "CLIPVisionLoader" ? "clip_vision" : FOLDERS[name] || "" }); } else if (template) odd.add(`${type} does not offer "${value}"`);
    }
    if (template) for (const name of Object.keys(spec.required || {})) if (!Object.hasOwn(inputs, name)) odd.add(`${type} also asks for "${name}"`);
  }
  const checkpoints = checkpointsOf(objectInfo); if (needsCheckpoint && !checkpoints.length && !n.missing.includes("CheckpointLoaderSimple")) models.unshift({ file: "", folder: "checkpoints" });
  for (const m of models) problems.push(m.file ? `The model file ${m.file} is missing.${m.folder ? ` It belongs in ComfyUI's models/${m.folder} folder.` : ""}` : "ComfyUI has no checkpoint model yet. Put one into its models/checkpoints folder, then check again.");
  if (odd.size) problems.push(`This ComfyUI version does not fit this template: ${some([...odd], 3)}.`);
  return { ok: problems.length === 0, missing: n.missing, custom: n.custom, models, problems, needsCheckpoint, checkpoints };
}

/** For "Check ComfyUI": which templates can run, and what exactly each of the others needs. */
export function templatesReady(objectInfo) {
  const templates = COMFY_TEMPLATES.map((t) => { const r = checkWorkflow(parseWorkflow(t.graph), objectInfo, { template: true }); return { id: t.id, ok: r.ok, problems: r.problems }; });
  return { templates, starter: templates.find((t) => t.id === STARTER_IMAGE.id).ok };
}
