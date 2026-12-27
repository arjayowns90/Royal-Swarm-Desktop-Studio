// Video export on the graphics card (v2.16.0, docs/DESIGN_RULES.md MED-10). H.264 and HEVC only; AV1 is refused.
//  - The one GPU lease (server/gpu_lease.mjs) is held for the encoder test and the export, and given back in `finally`.
//  - An encoder that FFmpeg lists may still not work with this card or driver, so each one first writes a few test frames.
//  - When the card cannot do it, the same export runs once more on the processor. Never twice, and never after a stop.
const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const short = (e) => String(e?.message || "unknown error").split("\n")[0].slice(0, 200);

/** Which encoders are tried, in this order. AMD, NVIDIA, Intel. */
export const GPU_ENCODERS = Object.freeze({ h264: Object.freeze(["h264_amf", "h264_nvenc", "h264_qsv"]), hevc: Object.freeze(["hevc_amf", "hevc_nvenc", "hevc_qsv"]) });
export const CPU_ENCODERS = Object.freeze({ h264: "libx264", hevc: "libx265" });
export const CODEC_NAMES = Object.freeze({ h264: "H.264", hevc: "HEVC" });
/** hvc1 is the mark Windows and Apple players look for in an MP4 file with HEVC. */
const TAG = Object.freeze({ h264: [], hevc: ["-tag:v", "hvc1"] });
const QUALITY = Object.freeze({
  amf: ["-usage", "transcoding", "-quality", "quality", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22"],
  nvenc: ["-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0"],
  qsv: ["-preset", "medium", "-global_quality", "21"],
});

/** "h264" or "hevc"; everything else, AV1 above all, is an error and never a silent switch to another format. */
export function exportCodec(raw = "h264") {
  const v = String(raw ?? "h264").trim().toLowerCase().replace(/[.\s]/g, "").replace(/^h?265$/, "hevc").replace(/^264$/, "h264");
  if (!Object.hasOwn(GPU_ENCODERS, v)) throw err(400, "only H.264 and HEVC can be exported", "bad_codec");
  return v;
}
export const gpuVideoArgs = (codec, encoder) => {
  if (!GPU_ENCODERS[codec]?.includes(encoder)) throw err(400, "only H.264 and HEVC can be exported", "bad_codec");
  return ["-c:v", encoder, ...QUALITY[encoder.split("_")[1]], "-pix_fmt", "nv12", ...TAG[codec]];
};
export const cpuVideoArgs = (codec) => ["-c:v", CPU_ENCODERS[codec], "-preset", "medium", "-crf", codec === "hevc" ? "23" : "20", "-pix_fmt", "yuv420p", ...TAG[codec]];
/** A few made-up frames into nothing: proof that driver and card accept this encoder. */
export const testEncodeArgs = (codec, encoder) => ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-frames:v", "12", ...gpuVideoArgs(codec, encoder), "-an", "-f", "null", "-"];

/** A stop is final, and a file that got too large would only get too large again. */
const mayRetry = (e) => !["stopped", "too_large"].includes(e?.code);

/** deps: { ffmpeg: createMediaFfmpeg(), lease: createGpuLease() } */
export function createGpuExport({ ffmpeg, lease }) {
  const working = new Map(); // "<ffmpeg path>|<codec>" -> encoder that passed its test

  /** The first encoder that really writes frames here, or null. Only ever called while the lease is held. */
  async function findEncoder(codec, signal) {
    const p = await ffmpeg.probe({ signal }); if (!p.ok) throw err(409, p.reason, p.code);
    const key = `${p.path}|${codec}`; if (working.has(key)) return { key, encoder: working.get(key) };
    for (const encoder of GPU_ENCODERS[codec].filter((e) => p.encoders.includes(e))) {
      const ok = await ffmpeg.trial(testEncodeArgs(codec, encoder), { signal }); if (signal?.aborted) throw err(499, "stopped", "stopped");
      if (ok) { working.set(key, encoder); return { key, encoder }; }
    }
    return { key, encoder: null };
  }
  /** `encode(videoArgs)` makes the whole file and throws when it fails. */
  async function onProcessor({ codec, encode, signal = null }) {
    const p = await ffmpeg.probe({ signal }); if (!p.ok) throw err(409, p.reason, p.code);
    if (!p.encoders.includes(CPU_ENCODERS[codec])) throw err(409, `This FFmpeg cannot write ${CODEC_NAMES[codec]} video on the processor (${CPU_ENCODERS[codec]} is missing). Use a full FFmpeg build.`, "no_encoder");
    return { ...(await encode(cpuVideoArgs(codec))), encoder: CPU_ENCODERS[codec], fellBack: false, why: "" };
  }
  async function run(got, { codec, encode, signal, onFallback }) {
    let why = "";
    try {
      const { key, encoder } = await findEncoder(codec, signal);
      if (encoder) {
        try { return { ...(await encode(gpuVideoArgs(codec, encoder))), encoder, fellBack: false, why: "" }; } catch (e) { working.delete(key); throw e; }
      }
      why = `no working ${CODEC_NAMES[codec]} encoder was found on the graphics card`;
    } catch (e) {
      if (signal?.aborted || !mayRetry(e)) throw e;
      why = short(e);
    } finally { got.release(); }
    try { onFallback?.(why); } catch { /* only a note */ } // the graphics card is free again; from here on only the processor works, and only once
    return { ...(await onProcessor({ codec, encode, signal })), fellBack: true, why };
  }
  return {
    onProcessor,
    /** Takes the GPU or says why not (the caller hears that at once), then works in the background: { done }. */
    async begin({ codec: raw, encode, signal = null, onFallback = null }) {
      const codec = exportCodec(raw);
      const got = await lease.acquire({ label: "The video export", signal }); if (!got.ok) throw err(409, got.reason, got.code);
      return { done: run(got, { codec, encode, signal, onFallback }) };
    },
  };
}
