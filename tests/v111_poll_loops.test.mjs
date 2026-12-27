// v1.1.1 (WRK-24): a shell loop that only looks and sleeps is waiting, like a plain "sleep 30". One word that is not on the
// short list of harmless commands makes the whole loop real work again: a bee that works is never judged as one that waits.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createActivityTracker, isPassivePoll, isPollLoop, toolKind } from "../server/run_watch.mjs";

const WAITS = [
  "for i in 1 2 3; do sleep 5; done",
  "for i in $(seq 1 30); do if grep -q \"done\" build.log; then break; fi; sleep 10; done",
  "for i in {1..60}; do [ -f out.png ] && break; sleep 2; done",
  "for ((i=0; i<30; i++)); do sleep 1; done",
  "while true; do sleep 30; tail -n 5 build.log | grep -q 'exit code' && exit 0; done",
  "while pgrep -f \"godot\" > /dev/null 2>&1; do sleep 2; done",
  "until [ -s result.json ]; do sleep 1; done",
  "until grep -q ok log 2>/dev/null; do\n  echo \"waiting $i\"\n  i=$((i+1))\n  sleep 5\ndone",
  "while ! test -f x; do (( n++ )); if [[ $n -gt 9 ]]; then echo late; exit 1; else sleep 3; fi; done",
  "while true; do timeout 5 grep -q ok log && break; sleep 1; done",
  "while ($true) { Start-Sleep -Seconds 5; if (Test-Path out.png) { break } }",
  "while (-not (Test-Path 'C:\\out dir\\a.png')) { Start-Sleep 2 }",
  "for ($i = 0; $i -lt 10; $i++) { $x = Get-Content log.txt -Tail 3; if ($x -match \"done\") { break }; Start-Sleep 5 }",
  "while ($true) { tasklist | Select-String game 2>$null | Out-Null; timeout /t 5 }",
];
const WORK = [
  // another command, wherever it stands
  "for i in 1 2 3; do npm test; sleep 5; done",
  "while ! npm test; do sleep 5; done",
  "if npm test; then sleep 5; done",
  "while true; do if node build.mjs; then break; fi; sleep 5; done",
  "for i in 1 2; do sleep 5; done; npm test",
  "for i in 1 2; do sleep 5; done; npm test; for i in 1; do sleep 1; done",
  "for i in 1; do sleep 1; done; for i in 1; do sleep 1; done",
  "while true; do timeout 60 npm test; sleep 1; done",
  "while true; do FOO=1 npm test; sleep 1; done",
  "while true; do 'npm' test; sleep 1; done",
  "while true; do curl -s localhost:3000; sleep 1; done",
  "while true; do sleep 1 & rm -rf build; done",
  "while true; do (rm x); sleep 1; done",
  // something is written or run inside a value
  "while true; do echo tick >> log.txt; sleep 1; done",
  "while true; do cat a > b; sleep 1; done",
  "while true; do cat a >/dev/nullx; sleep 1; done",
  "while true; do x=$(npm test); sleep 1; done",
  "while true; do echo \"$(npm test)\"; sleep 1; done",
  "while true; do echo `npm test`; sleep 1; done",
  "while true; do echo \"`npm test`\"; sleep 1; done",
  "for i in $(seq 1 $(npm test)); do sleep 1; done",
  "while true; do grep x <(npm test); sleep 1; done",
  "while true; do echo ${x:-$(npm test)}; sleep 1; done",
  "while true; do sleep 1 # don't\nnpm test\n# won't\ndone",
  "while true; do sleep 1; echo \"open; done",
  "while true; do sleep 1; echo $'a\\'b'; npm test; echo $'c\\'d'; done",
  // no loop, no sleep, too long, another shape
  "for f in *.png; do ls $f; done", "sleep 5 && npm test", "echo done", "done", "",
  `for i in 1; do sleep 1; echo ${"x".repeat(2000)}; done`,
  "for f in *.js; do echo sleep 5; done",
  // PowerShell
  "while ($true) { npm test; Start-Sleep 5 }",
  "while ($true) { & $tool; Start-Sleep 5 }",
  "while ($true) { & \"C:\\x\\tool.exe\"; Start-Sleep 5 }",
  "while ($true) { $x = npm test; Start-Sleep 5 }",
  "while ($true) { $p.Kill(); Start-Sleep 5 }",
  "while ($true) { [IO.File]::Delete('x'); Start-Sleep 5 }",
  "while ($true) { \"a $(npm test)\"; Start-Sleep 5 }",
  "while ($true) { Get-Content a > b; Start-Sleep 5 }",
  "while ($true) { Start-Sleep 5 }; Remove-Item x; while ($true) { Start-Sleep 5 }",
  "while ($true) { Get-Content a }",
];

describe("v1.1.1 poll loops", () => {
  test("a loop that only looks and sleeps is a poll, also inside a shell call", () => {
    for (const c of WAITS) { assert.equal(isPollLoop(c), true, c); assert.equal(isPassivePoll("Bash", { command: c }), true, c); assert.equal(toolKind("Bash", { command: c }), "poll", c); }
    assert.equal(isPassivePoll("command_execution", { command: "bash -lc 'for i in $(seq 1 9); do sleep 5; done'" }), true);
    assert.equal(isPassivePoll("command_execution", { command: 'powershell.exe -NoProfile -Command "while ($true) { Start-Sleep 5 }"' }), true);
  });
  test("anything else in it makes it a command", () => {
    for (const c of WORK) { assert.equal(isPollLoop(c), false, c); assert.equal(isPassivePoll("Bash", { command: c }), false, c); }
    assert.equal(toolKind("Bash", { command: WORK[0] }), "command");
    assert.equal(isPassivePoll("command_execution", { command: "bash -lc 'for i in 1 2; do npm test; sleep 5; done'" }), false);
  });
  test("an open loop is no command at work, so nothing holds back the end of a bee that only waits", () => {
    const t = createActivityTracker(); const before = t.snapshot();
    t.observe({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: WAITS[1] } }] } });
    const s = t.snapshot(); assert.deepEqual([s.commandsRun, s.commandOpen], [0, false]); assert.equal(t.diffSince(before).madeRealProgress, false);
    t.observe({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: WORK[0] } }] } });
    assert.equal(t.snapshot().commandOpen, true, "a loop that runs the tests is work");
  });
  test("an unusual command is judged at once, never by a slow pattern", () => {
    const t0 = performance.now();
    for (const c of [`while ${"( ".repeat(990)}`, `while ($x) { ${"$a -and ".repeat(200)}!`, `for i in ${"$((1".repeat(400)}; do sleep 1; done`, `while ${"a=".repeat(980)}; done`]) assert.equal(isPollLoop(c), false);
    assert.ok(performance.now() - t0 < 200);
  });
});
