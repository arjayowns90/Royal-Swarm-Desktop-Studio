# Royal-Sky design and safety limits

Royal-Sky lets the user talk or type a command and have it carried out in another Windows app, one approved step at a time.
It adapts ideas from Gerbzz/SkyStrike v0.3.0 through v0.5.0 (commit c1e98c2). The ideas were rebuilt for RSDS. No SkyStrike logo or icon is shipped; the credit is in THIRD_PARTY_LICENSES.md.

## 1. One path from words to a click

```
words -> server: fast path, typed DSL line, or AI plan -> SafetyGate -> card on screen
      -> user clicks Approve -> server signs a ticket for that one action
      -> native shell checks the ticket, the stop flag, the window and the picture again -> SendInput
```

- The **server** (`server/royal_sky*.mjs`) decides what an action is and how risky it is. It never touches the mouse.
- The **native shell** (`src-tauri/src/royal_sky.rs`) sees the screen and moves the mouse. It never decides alone: every
  action needs a ticket signed by the server, and it repeats the important checks itself.
- The **page** (`web/royal_sky.js`) shows everything and passes messages. It holds no signing key.

The signing key is a second random key per launch (`ROYALSWARM_SKY_KEY`). The shell gives it to the server only. The page,
the bees and every child process never see it. A ticket is an HMAC-SHA256 over the exact text of the action, works once,
expires after 20 seconds, and is void after any stop.

## 2. Rebuilt, reused, left out

| Part | Decision |
| --- | --- |
| Line parser, instant commands, drift guard, UIA delta, number badges, `{{field}}` workflows | Rebuilt in plain JavaScript for the server |
| Risk rules | Rebuilt and made stricter: SkyStrike's Turbo mode, app launching and PowerShell step do not exist here |
| Desktop Duplication, redaction, UIPI check, batched `SendInput`, double Esc | Rebuilt in Rust with the `windows` crate RSDS already uses |
| Speech in and out | Reused: the engines of `server/voice.mjs`, dictation and `speak()` of `web/voice.js` |
| Keys, providers, seat choice, usage caps | Reused: `pickForTask()` and `runners.startRun()`, read-only, like Fix grammar |
| Public-address check for links | Reused: `isPrivateOrLoopbackIp()` of `server/local_open.mjs` |
| Opening a link | Reused: the existing external-link route |
| Backup and data folder | Reused: `royal_sky.json` is registered in the backup manifest |
| Layered click-through overlay window | Left out: banned by GPU-01 and SKY-01 |
| QUIC, WebRTC, named pipes, shared memory, MCP client, own key vault, own voice models | Left out: RSDS has these jobs covered or does not need them |

## 3. Graphics cards and Windows versions

- `detect_gpu_adapters` asks DXGI for the real adapters and classifies them by PCI vendor id, never by assuming CUDA.

| Vendor | Shown backends | Example |
| --- | --- | --- |
| AMD | DirectML / Vulkan / CPU | Radeon RX 6950 XT, 16 GB |
| NVIDIA | CUDA / DirectML / CPU | GeForce RTX |
| Intel | DirectML / CPU | Arc, Iris Xe |
| Other or software adapter | CPU | Microsoft Basic Render Driver |

- The badge names what the card can use. Royal-Sky itself runs no model on the graphics card, so it works the same on all
  of them. Speech uses the engines chosen in Settings, which run on the processor today.
- Screen capture uses DXGI Desktop Duplication on Windows 10 22H2 and Windows 11. When that is refused (rotated screen,
  remote session, another program holds it) it falls back to GDI. Both give 8-bit BGRA, and any width works, also 5120 x 1440.
- Our own window is left out of the picture with `WDA_EXCLUDEFROMCAPTURE`, only for the moment of the capture, so the
  user's own screenshots of RSDS keep working.

## 4. GPU rules stay intact

- No new window at all. No `WS_POPUP`, no `UpdateLayeredWindowIndirect`, no `SetWindowRgn`, no `CS_DROPSHADOW`.
- Reticle, number badges, blackout marks and the preview are DOM elements over one image inside the main WebView2 page.
- The preview is a still picture taken on request. There is no video loop, so nothing draws while the user is away (GPU-13).
- The panel is loaded on first open and uses no `backdrop-filter`, no `will-change` and no hover layers (GPU-09).
- The double-Esc listener is a low-level keyboard hook on its own message thread. It has no window. It runs only while
  Approve Each is on, is set up again before every step, and is removed on stop, on a mode change and on exit. The mouse is
  hooked only while a step runs, so a game is never slowed down by a mode that is just switched on.

## 5. Safety limits

1. **Dry-Run is the default at every start.** The mode is never saved. In Dry-Run no ticket can be made.
2. **Approve Each** needs a click for each step. "Approve safe steps" covers only steps of low or medium risk
   in one shown plan. A step that turns riskier, or lands in another window, is asked again.
3. **Always asked one by one, never batched:** keys for a password field, payment and banking windows, admin windows,
   unknown apps, places without a known control, the desktop and the taskbar, terminals and code editors, links, Enter,
   destructive shortcuts, command-line text, and labels such as Pay, Send or Delete. A password field is never clicked.
   An approval belongs to one window, one control and one place.
4. **Blackout before encoding:** password managers, Windows sign-in prompts and password fields (plus 4 px) are painted
   `#000000` in the raw pixels before a PNG exists. A window that could not be checked for password fields, or has one
   without a known place, is blacked out whole. So is our own window when Windows could not leave it out of the picture.
5. **Checks in the shell right before input:** ticket, stop flag, same window in the same place, not RSDS itself, integrity
   level (UIPI), password focus before every piece of text, and the 240 x 108 patch around the target (at most 0.3 percent
   changed), once at the start and once after the window came to the front. The move and the click are one batch, and a mouse
   that was moved by hand ends the step.
6. **Emergency stop:** red button, `Esc` twice within 400 ms anywhere in Windows, or the user's own mouse or keyboard while
   a step runs. It cancels plans, cards and tickets, and stays on until the user clicks Resume. A step from before the stop
   never goes on after a Resume.
7. **Links:** `https://` to public hosts only. No other scheme, no IP in a private range, no local name, no login in the link.
   The name is also resolved, and a private answer is refused. These checks guard the address that is opened. When the site
   then forwards to another address, the user's browser handles that, and Royal-Sky does not see it.
8. **No new port.** Everything is under `/api/royal-sky/*` on the existing `127.0.0.1` server behind the launch token. Bee
   tokens and the phone gateway cannot reach it.
9. **What leaves the PC:** nothing for instant commands. A free-form task sends the request, the window title and the names
   of its controls to the user's own signed-in AI. The picture is never sent.

## 6. Commands and review

- Use `hover #2`, `drag #2 to #4` or `type #2 "hello"`. The quoted form makes a click and a separate typing step.
  A numbered drag follows both named controls when the screen is checked again.
- `where is Save` marks a location in the picture. `click Save` needs an exact name on a fresh screen.
  Several matching controls prompt a question. Missing names and incomplete lists fall back to planning.
  The planner uses the same summarize route. Long or multi-step tasks get medium effort and 90 seconds where supported.
- A typed or saved `stroke` takes 2 to 64 coordinate pairs in one window, up to 400 moves and ten seconds.
  It always needs its own approval. The planner cannot draw a stroke.
- Enter or speak another request while busy to queue it. Up to five wait in memory, in order.
  After a completed plan, a fresh picture comes before the next request. Each request still needs its own cards.
  Failure, rejection or Dry-Run pauses the queue until Run next. Stop, Resume, mode changes and closing clear it.
- The card shows the complete text or address and spells out hidden marks. F8 needs 150 ms on the same unlocked card.
  A click on a Document needs separate approval outside Notepad, WordPad, Word and OneNote.
- The shell rechecks signed controls at the pointer and refuses password hits. Classic Edit and RichEdit fields
  get one character at a time. The input timeout grows with text length.
- A changed window shows a visual difference only. Unchanged pixels and controls after clicking, dragging,
  drawing or typing pause the remaining approved steps. Missing pixel counts and clicks into text fields
  are inconclusive. No input is retried automatically.

## 7. Known limits

- "The window changed" compares the current picture with the previous picture, which may be older than the step.
- Moving pictures can fail the strict drift check. Games may also block simulated input.
- A cancelled drag releases where it stopped. Check where it landed. Escape is only attempted between signed controls
  with the window in front, all modifiers up and no physical Escape in the last second. Strokes never send Escape.
- Focus can find visible windows on other screens. Minimized windows cannot be restored. The picture follows the front window.
- A failed or empty window scan stops the picture. A signed control that cannot be confirmed stops input.

- A see-through layer over the whole screen (some game and recording tools draw one) is checked like any window. When it
  does not answer, everything it covers is black in the picture. Closing that tool helps.
- A program can draw its own glass inside a plain window. Windows has no way to ask for that, so such a window still counts
  as covering what is behind it.
- Windows does not let a normal app control an admin window. Royal-Sky says so and does not try.
- Apps that draw their own controls without UI Automation get no number badges. Coordinates still work.
- The secure desktop (UAC, lock screen) cannot be captured.
- After a step the other app stays in front. RSDS does not jump back by itself (GPU-01: no focus bouncing).
