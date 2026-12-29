// v1.1.7: temp folders that go away again. No test in here.
// tempDir() makes one folder and remembers it. When the tests of the file are over, passed or failed, exactly those folders are removed, and
// once more when the process ends, because a store that still had something to save can make its folder again. No other folder is touched.
import { after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const made = new Set();
function sweep() {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* still held open: the next pass tries again */ }
  }
}
export function tempDir(prefix, base = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(base, prefix));
  made.add(dir);
  return dir;
}
process.on("exit", sweep); // also when the file itself fails to load
after(() => { sweep(); process.on("exit", sweep); }); // last in line, behind everything that saves on exit
