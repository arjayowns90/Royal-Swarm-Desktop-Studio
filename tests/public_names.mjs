// The owner's approved public names, shared by every privacy scan. Only these exact strings are let through; the same
// name, handle or account in any other place still fails a scan.
export const PUBLIC_NAMES = Object.freeze([
  "Rob (arjayowns90)",
  "arjayowns90/Royal-Swarm-Desktop-Studio",
  "arjayowns90.github.io/Royal-Swarm-Desktop-Studio",
  "com.arjayowns90.royalswarm.desktop",
  "Gerbzz/SkyStrike",
  "Gerbzz's",
]);

/** `text` with every approved public name taken out, so a scan sees only what was never approved. */
export const withoutPublicNames = (text) => PUBLIC_NAMES.reduce((s, n) => s.replaceAll(n, "your-org/Royal-Swarm-Desktop-Studio"), String(text ?? ""));
