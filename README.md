<div align="center">

# Royal-Swarm Desktop Studio

A Windows desktop app that runs the AI coding CLIs you already use as one coordinated team, from your own computer.

**Version 1.4.0 (RSDS)** · GPL-3.0-only

[Download](../../releases/latest) · [Tutorial](docs/TUTORIAL.md) · [FAQ](docs/FAQ.md) · [Changelog](CHANGELOG.md)

![Royal-Swarm Desktop Studio main window: projects and chats on the left, a Queen Bee conversation with an open question in the middle, and usage charts, protocol controls and running bees on the right](docs/screenshots/01-main-workspace.png)

</div>

## What it is

Royal-Swarm Desktop Studio (RSDS) brings command-line AI coding tools, such as Claude Code, Codex, Antigravity, Qwen
Code, GitHub Copilot CLI and Grok Build, and local models through Ollama or LM Studio, into one workspace. You describe
the work in a chat. A coordinating agent called Queen Bee plans it, gives each task to a worker agent (a "bee") on one of
your installed tools, and reviews the result before it is marked done. The app runs a local server on `127.0.0.1`, starts
only the official CLIs you have installed and signed in to, and tracks each provider's usage limits while it assigns work.

RSDS is the clean third-generation relaunch of the original multi-CLI studio engine.

## Features

### Orchestration

- **Queen Bee and worker bees.** Queen Bee plans each request, sends the tasks to bees on your installed CLIs and
  reviews every result; a short slash command such as `/a` sends a task straight to one model.
- **Hive Studio (3-tier departments).** Split a project across your own departments (Game Dev, Desktop App, Web App or
  Blank presets). Each has a Lead bee, owned folders, a Pollen Queue, a memory and a **Wax Seal** check before merging.
- **Guided Project Creator.** Go from an idea to a ready project in six steps, with concept art you approve, compared
  production methods and a Wave 0 Proof Gate for the hardest part.
- **Councils you can configure.** The Fast Action Council (FAC), High Council (HC) and Queen's Royal Council (QRC) run 1,
  3 or 5 rounds with the models you pick. HC and QRC end with **Shared-Plan Co-Editing**: every seat signs the same text.
- **Parallel Check and Live QA.** Several models check one frozen commit at the same time, a hidden browser tests the
  running app, and their findings become one list. A fix starts only when you ask for it.
- **Real activity monitoring.** The app looks at what a run really did: worker bees every 10 minutes (files, commands,
  tests and pictures), Queen Bee, Leads and councils every 2 minutes (new thinking counts too). There is no arbitrary
  default time limit: real work goes on for hours, and a run that is stuck is ended with the true reason.
- **Smart Routing commands.** `/review`, `/research`, `/image` and `/chart` pick a model that can do that job. Ordinary
  words never start anything.
- **Usage-aware protocols.** Weekly and 5-hour bars track each plan against its pace. Set a model to Burn, Normal or
  Save, and switch all work between Full Tilt, Normal, Wind Down and End Now, by hand or on a timer.

### Royal-Sky: your other Windows programs, by voice or typing

Built directly on [Gerbzz/SkyStrike](https://github.com/Gerbzz/SkyStrike) (MIT) — Royal-Sky is based directly on Gerbzz's work, adapted with minor tweaks and integrated into RSDS.

- **Say it, check it, approve it.** Royal-Sky clicks, hovers, drags, draws typed strokes, types, scrolls and opens web
  pages for you. Short commands such as "scroll down", "click 11" or an exact button name need no AI, and up to five
  requests can wait in a RAM-only queue; a free sentence becomes a list of steps from an AI you are signed in to.

It starts in Dry-Run, where nothing is clicked, and later every step waits for your approval. Payments, sign-ins, passwords,
links, Enter, Send and Delete are always asked one by one. If the screen changed, nothing is clicked, and `Esc` twice stops everything.
Password fields and password managers are painted black before the picture of the screen exists.

### Workspace

- **Bees panel in 4 bands.** Queen Bee, queued, active and finished bees, grouped by project, each with a live line
  about what it is doing now. Failed or silent bees are never hidden in a folded group.
- **Dockable layout.** Drag panels into any arrangement, collapse them into edge tabs, pop them out to other monitors,
  and save layout profiles. The `planned.md` checklist has its own panel.
- **Built-in interactive Browser.** Tabs that you and the models share, with page screenshots and notes sent to chat.
- **Quick Search and keybinds.** `Ctrl+K` finds any chat, project, panel or setting, every shortcut can be changed,
  and the app can run from the system tray and Start with Windows.
- **Clean Alt-Tab.** One drawing pipeline for the whole window, and every animation pauses when you switch away.

### Your tools and history

- **Local Media Studio v2.** Plan a film as a storyboard, make picture batches on your own GPU with ComfyUI, upscale them,
  join clips into a reel and export with FFmpeg on the processor or the graphics card.
- **Kling, Higgsfield, ComfyUI and Grok Build.** Built-in connections for each. A paid run always needs your own click.
- **Chat import and export.** Import Claude Code, Codex and Antigravity chats, keep them in sync, and Export as Markdown.
- **Extensions and chat tools.** Skills, rule files, MCP servers with masked secrets, themes and Cross-CLI Bridges, plus
  attachments, sketches, a context meter and voice input.

## Screenshots — Complete Visual Tour

Click any image to view full size. Every picture uses 100 % synthetic demo data.

### New in v1.4 — Codex Lightning Mode & Collapsible Bees
<table><tr>
    <td width="50%"><img src="docs/screenshots/58-v140-codex-lightning.png" alt="Routing and Queen Speed settings with the Fast Coordinator on a Codex model and the Lightning Mode switch turned on, labeled Up to 2x speed - Uses more Codex quota"><br><sub><b>Codex Lightning Mode:</b> Faster Codex replies where your Codex supports it, set per model, council seat, department Lead or for all worker bees. It uses more Codex quota and is off until you switch it on.</sub></td>
    <td width="50%"><img src="docs/screenshots/59-v140-collapsible-bees.png" alt="Main window with the Bees panel on the right: Queued Bees and Active Bees are folded, and the Active Bees heading still shows its count, one failed and one stalled bee"><br><sub><b>Bees bands that fold:</b> Queued Bees and Active Bees fold like Finished Bees and stay that way. A closed heading keeps its count and still warns about stalled or failed bees.</sub></td>
</tr></table>

### New in v1.3 — Smooth Rolling Messages & Working Copies in Your Project
<table><tr>
    <td width="50%"><img src="docs/screenshots/56-v130-rolling-messages.png" alt="Chat in which Queen Bee is thinking, with three queued messages marked Sent together and a fourth one on its own, each with the time it was sent"><br><sub><b>Smooth rolling messages:</b> Keep typing while Queen Bee answers. Messages sent close together get one reply, and every chip shows when you sent it. While only bees work, your message goes out at once.</sub></td>
    <td width="50%"><img src="docs/screenshots/57-v130-working-copies.png" alt="Storage settings with the Working Copies section: an open copy with its size and Git branch, and the choice to keep new copies inside or beside the project"><br><sub><b>Working copies in your project:</b> Bees that work side by side get their own copy. A finished copy is put away by itself, and its work stays on a Git branch.</sub></td>
</tr></table>

### New in v1.2 — Real Model Context Controls & Project Memory Notepad
<table><tr>
    <td width="50%"><img src="docs/screenshots/54-v120-context-popover.png" alt="Context Window popover showing live token usage, a numeric per-model context limit selector set to 400K, Project Memory count, and Compact now button"><br><sub><b>Real model-synced context limits:</b> Pick exact numeric limits (such as 32K, 64K, 200K, 400K, 872K or 1M) synced to each model's real window, with live token usage and no double-counted thinking or reasoning tokens.</sub></td>
    <td width="50%"><img src="docs/screenshots/55-v120-project-memory.png" alt="Project Memory modal listing locked and unlocked project facts with search, All, Locked and History filters, and Add fact, Edit and Delete controls"><br><sub><b>Smart Compact & Project Memory Notepad:</b> Keep up to 40 lasting facts per project in SQLite across every compact and Fresh Start. Locked facts stay verbatim and cannot be changed by any AI model.</sub></td>
</tr></table>

### New in v1.1 — Royal-Sky
<table><tr>
    <td width="60%"><img src="docs/screenshots/53-royal-sky.png" alt="Royal-Sky tab in Approve Each mode: an approval queue with a medium-risk and a high-risk step above a preview of an invented order program with numbered controls and a blacked-out password field"><br><sub><b>Royal-Sky:</b> The next step waits for your click, and the blue ring shows where it would land. "Send order" is marked High risk and is always asked alone. The password field is black.</sub></td>
    <td width="40%" valign="top"><sub><b>Numbers on everything:</b> Show Numbers puts a number on each button and field, so "click 11" is enough.<br><br><b>Dry-Run first:</b> Every start and every Resume begins in Dry-Run. You see the steps and nothing happens.<br><br><b>Drift guard:</b> Right before a click, the place is compared with the picture you approved. If it changed, nothing is clicked.<br><br><b>Programs with administrator rights:</b> Windows does not let other programs control them, so Royal-Sky says so and stops.<br><br><b>Your graphics card by name:</b> The badge shows the card Windows reports, AMD, NVIDIA or Intel.</sub></td>
</tr></table>

### New in v1.0 — Councils, Live Bees, Smart Routing & Media Studio v2
<table><tr>
    <td width="50%"><img src="docs/screenshots/34-studio-council.png" alt="Finished High Council run in Studio with rounds 1, 2, 3 Pass A and 3 Pass B, three signed seats, the votes, and an agreed decision, evidence, roadmap and risks"><br><sub><b>Shared-Plan Co-Editing:</b> The models answer, criticize each other, write one plan together and sign the same text. You see every vote and every answer.</sub></td>
    <td width="50%"><img src="docs/screenshots/52-councils.png" alt="Options page Councils with the three presets Fast Action Council, High Council and Queen's Royal Council and the seats of each"><br><sub><b>Councils you can configure:</b> Choose the models, the effort and the rounds of FAC, HC and QRC. Nothing runs before you click start.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/10-bees-live-status.png" alt="Bees panel with Queen Bee, one queued bee and four active bees grouped under their project, each with a live line such as Running tests or Reading session_verify.js"><br><sub><b>Bees panel in 4 bands:</b> Queen Bee, queued, active and finished bees, grouped by project, with what each bee does right now.</sub></td>
    <td width="50%"><img src="docs/screenshots/29-routing-models.png" alt="Options page Routing and Queen Speed with the smart capability switch, the four commands, remembered choices and model matching"><br><sub><b>Smart Routing:</b> Start a message with /review, /research, /image or /chart. Links and files go to a model that can open them.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/42-media-storyboard.png" alt="Media Studio storyboard with illustrated shots, their length and status, a picture batch bar and a box to ask Queen Bee for draft shots"><br><sub><b>Local Media Studio v2:</b> Plan a film shot by shot, import scenes from a project or a chat, and make picture batches on your own GPU.</sub></td>
    <td width="50%"><img src="docs/screenshots/46-media-connections.png" alt="Connections page with cards for Higgsfield credits, Kling units, ComfyUI on this PC, FFmpeg, picture upscaling and bee protection"><br><sub><b>Kling, Higgsfield and ComfyUI:</b> A tool gets its buttons only after its check passed. A paid run always needs your own click.</sub></td>
</tr></table>

### Fresh Start, Stuck Card, Motion Check & Blind Review
<table><tr>
    <td width="50%"><img src="docs/screenshots/47-fresh-start.png" alt="Fresh Start dialog with an editable note in four sections, Done, Left, Decided and Why, and Open, and the buttons Cancel and Apply"><br><sub><b>Fresh Start:</b> When a chat gets long, go on in the same chat from a short note. You read and edit the note first, and the old messages are archived before anything is replaced.</sub></td>
    <td width="50%"><img src="docs/screenshots/48-stuck-card.png" alt="Chat with a stuck card that names the task and its error and offers Fresh-Eyes Investigator, Ask a Council, Try a Different Approach and Leave It"><br><sub><b>Stuck card:</b> When Studio work fails again in the same way, Royal-Swarm stops and asks. Nothing starts until you click one of the four buttons.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/49-motion-warning.png" alt="Proof card with three passed pictures, a motion warning with the suspect frame, and two Godot error lines"><br><sub><b>Motion check:</b> Up to 60 frames of a Godot proof are checked for jumps, flicker and blank pictures. Errors that Godot printed are shown too, even when the run ended normally.</sub></td>
    <td width="50%"><img src="docs/screenshots/50-blind-review.png" alt="Finished job card with a leave-alone warning and two Blind Review findings above the merge buttons"><br><sub><b>Blind Review:</b> An AI from another maker checks a finished job. It sees your request, the changes and the check results, and no report from any bee.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/51-blind-review-setup.png" alt="Studio Setup with four switches, Blind Review turned on"><br><sub><b>Its switch:</b> Blind Review is off by default. Turn it on per project in Studio Setup. It works in the Isolated workspace.</sub></td>
    <td width="50%" valign="top"><sub><b>Files to leave alone:</b> A Lead can name files that a bee must not touch. In the Isolated workspace such a change is not taken over. In the Checkpointed workspace you get a warning, and nothing is put back.<br><br><b>Clear reports:</b> Every bee ends with what changed, its proof and what is still open. Royal-Swarm fills in the changed files itself.<br><br><b>Claude Sonnet 5.6:</b> The new default for the Scout, the Coordinator and light tasks on Claude Code, with room for 1,000,000 tokens. It needs Claude Code 2.1.358 or newer. Sonnet 5.5 stays in the list.</sub></td>
</tr></table>

### Media Studio
<table><tr>
    <td width="50%"><img src="docs/screenshots/43-media-shot.png" alt="One shot with its finished prompt and the ways to send it on top, the start frame with a motion sketch and a take below on the left, and the camera, lens, light and mood controls on the right"><br><sub><b>Shot page:</b> The prompt and every way to send it stand on top. Draw arrows, boxes and notes on a frame. The marks become words in the prompt, and your picture stays as it is.</sub></td>
    <td width="50%"><img src="docs/screenshots/44-media-bible.png" alt="Bible page with two characters and two color palettes, one of each locked"><br><sub><b>Bible:</b> Describe a character or a palette once, lock it, and use it in every shot.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/45-media-reel.png" alt="Reel page with trimmed clips, draft voice lines, export settings and two finished clips"><br><sub><b>Reel:</b> Trim and join clips, add music and a draft voice, and export with the FFmpeg on your PC. The graphics card is not used.</sub></td>
    <td width="50%" valign="top"><sub><b>Three ways to make a picture or clip:</b><br><br><b>By hand:</b> Open Kling or Higgsfield in the built-in Browser with the prompt copied and the frames ready in a folder, then import the result.<br><br><b>On your PC:</b> Send a shot to your own ComfyUI. Only one GPU job runs at a time. Video workflows are experimental.<br><br><b>With credits:</b> Sign in to Higgsfield and confirm one run at a time. A run without a clear answer is never sent again.<br><br>Finished clips stay on your PC and are not part of a Royal-Swarm backup. Reference pictures are.</sub></td>
</tr></table>

### Self-Aware Queen & 1-Click Chat Control
<table><tr>
    <td width="50%"><img src="docs/screenshots/41-app-action-card.png" alt="Chat with Queen Bee showing an action card that raises the Wave 0 proof budget with Dismiss and Apply buttons, and above it a finished spellcheck change with an Undo button"><br><sub><b>Ask in chat, confirm with 1 click:</b> Queen Bee suggests the change, the card shows the old and new value, and nothing changes until you click <b>Apply</b>. Most changes have <b>Undo</b>.</sub></td>
    <td width="50%" valign="top"><sub><b>Self-Aware Queen:</b> Queen Bee can look up the app's current settings and answer questions about them. Keys show only as set or not set.<br><br><b>Raise a proof limit in place:</b> Used launches, gates and approvals stay as they are.<br><br><b>Live quota for every subscription:</b> Limits refresh for all signed-in plans, plan upgrades are picked up, and Codex Pro works with its weekly-only limit.</sub></td>
</tr></table>

### Production Methods, Proof Gates & Model Matching
<table><tr>
    <td width="50%"><img src="docs/screenshots/39-method-step.png" alt="Guided Project Creator on Step 4 Method showing two compared production methods (Recommended vs Challenged Risk), Wave 0 Proof Gate summary, built-in exceptions, and Approve and Lock Method"><br><sub><b>Discover &amp; challenge methods first:</b> Step 4 compares at least two distinct method families with real asset math, challenges whether tests could false-pass, and locks approval to your concept art.</sub></td>
    <td width="50%"><img src="docs/screenshots/40-proof-gate-pivot.png" alt="Wave 0 Proof Gate and Pivot Card in Chat showing Wax Seal Passed beside Proof Seal Method Pivot, three captured game proof frames, active exceptions, Merge Systems Code Only, and Switch Method buttons"><br><sub><b>Prove the hardest case before scaling:</b> Independent visual critic + real captures gate scaling. Keep good systems code via separate Merge while switching methods with one click.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/37-studio-specialty.png" alt="Hive Studio Setup with the UI and HUD department open, showing its Specialty set to UI and UX, the automatic Claude Lead on Opus 5.6 and a suggested Codex Lead with its own quota"><br><sub><b>Department specialties:</b> Each department tries the models that suit its work first. Models on SAVE or out of quota are skipped, and a Lead you pick always wins.</sub></td>
    <td width="50%"><img src="docs/screenshots/38-model-matching.png" alt="Options page Routing and Queen Speed with two switches: Specialty first, fall back to quota order, and Match the Claude model to the difficulty"><br><sub><b>Match models to the work:</b> Sonnet 5.6 for light reading, Opus 5.5 for routine work, Opus 5.6 for hard work and every retry. Both switches can be turned off.</sub></td>
</tr></table>

### Guided Project Creator & Hive Studio
<table><tr>
    <td width="50%"><img src="docs/screenshots/35-guided-creator-concept-art.png" alt="Guided Project Creator on the concept art step for a synthetic game, showing three generated pictures with Approve, Reroll, Tweak and Upload Image buttons"><br><sub><b>Approve the look first:</b> Three concept pictures per project, made by Gemini or uploaded by you, with <b>Yeah</b>, <b>Reroll</b> and <b>Tweak</b>.</sub></td>
    <td width="50%"><img src="docs/screenshots/36-guided-creator-launch.png" alt="Guided Project Creator summary showing the new project folder, a three-wave plan, approved pictures and eight Studio departments with their folders"><br><sub><b>Ready to launch:</b> Folder, design bible, wave plan, first local commit and mapped Studio departments. No AI starts until you ask.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/31-studio-hive-view.png" alt="Hive Studio cutaway beehive floor plan showing Queen's Chamber, eight equal-sized departments with active rooms glowing in place, Wax Seal check status, and live Studio bees"><br><sub><b>Hive Studio — Hive View:</b> Cutaway beehive floor plan with Queen's Chamber, active department rooms glowing in place, and <b>Wax Seal</b> verification.</sub></td>
    <td width="50%"><img src="docs/screenshots/32-studio-department-room.png" alt="Inside a Hive Studio department room showing the Lead bee, buzzing worker bee, Pollen Queue checklist, and Selected Worker / Dept Lead & Memory inspector"><br><sub><b>Department Room &amp; Pollen Queue:</b> Enter any room to inspect its Lead bee, buzzing workers, structured task queue, and department memory.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/33-studio-setup.png" alt="Hive Studio Setup modal showing Game Dev, Web App, Desktop App and Blank presets, workspace isolation mode, opt-in Honey Climb and Ever-Buzz switches, and editable department owned folders"><br><sub><b>Studio Setup:</b> Presets, unlimited customizable departments, owned-folder routing, and opt-in <b>Honey Climb</b> &amp; <b>Ever-Buzz</b> switches.</sub></td>
</tr></table>

### Plugins & Skills Store and CLI & Model Updates
<table><tr>
    <td width="50%"><img src="docs/screenshots/13-plugins-skills-store.png" alt="Unified Plugins & Skills Store merging Claude Code, Antigravity, Codex and Royal-Swarm plugins, skills, connectors, themes and bridges into one searchable storefront"><br><sub><b>Plugins &amp; Skills Store:</b> Browse &amp; Installed tabs, Claude / Antigravity / Codex filters, reviewed shelves, and one-click skill sharing.</sub></td>
    <td width="50%"><img src="docs/screenshots/14-cli-model-updates.png" alt="CLI & Model Updates screen showing installed Claude Code, Codex and Antigravity CLIs, live lock states, Opus 5.6 model catalog and automatic update switches"><br><sub><b>CLI &amp; Model Updates:</b> Official CLI updates, live model discovery (Opus 5.6), and independent auto-refresh toggles.</sub></td>
</tr></table>

### Workspace, Orchestration & Stage Tabs
<table><tr>
    <td width="50%"><img src="docs/screenshots/11-first-time-setup.png" alt="First-Time Setup welcome screen: detected AI tools on the right, and a Smart Default card on the left that picks Fable 5.2 as Queen Bee with Claude Code, Codex and Google Claude as workers"><br><sub><b>First-Time Setup:</b> Auto-detected AI CLIs and one-click Smart Default routing.</sub></td>
    <td width="50%"><img src="docs/screenshots/08-plan-and-browser.png" alt="Plan checklist for planned.md next to the built-in Browser panel"><br><sub><b>Plan &amp; Built-In Browser:</b> Live <code>planned.md</code> checklist side by side with the native signed-in Browser.</sub></td>
  </tr><tr>
    <td width="50%"><img src="docs/screenshots/15-diffs-panel.png" alt="Diffs tab showing repository git diffs and review view inside the main workspace"><br><sub><b>Diffs &amp; Code Review:</b> Inspect live repository changes without leaving the app.</sub></td>
    <td width="50%"><img src="docs/screenshots/16-terminal-panel.png" alt="Integrated Terminal tab inside the Royal-Swarm Desktop Studio workspace"><br><sub><b>Integrated Terminal:</b> Run project commands directly inside a dockable workspace tab.</sub></td>
  </tr><tr>
    <td width="50%"><img src="docs/screenshots/17-board-graph.png" alt="Studio Graph tab visualizing Queen Bee and active worker coordination in a hex graph alongside the live worker table"><br><sub><b>Studio Graph:</b> Visual hex overview of Queen Bee and active worker tasks.</sub></td>
    <td width="50%"><img src="docs/screenshots/18-scheduled-tasks.png" alt="Scheduled tasks tab showing recurring automated runs and starter templates"><br><sub><b>Scheduled Tasks:</b> Recurring automated jobs and ready-to-use starter templates.</sub></td>
  </tr><tr>
    <td width="50%"><img src="docs/screenshots/19-sketchpad-annotate.png" alt="Sketchpad and image annotation canvas tab inside Royal-Swarm Desktop Studio"><br><sub><b>Sketchpad &amp; Annotations:</b> Draw mockups or annotate screenshots straight into chat.</sub></td>
    <td width="50%"><img src="docs/screenshots/20-arcade-games.png" alt="Built-in Arcade tab with Flappy Bee and mini-games to play while bees work"><br><sub><b>Built-In Arcade:</b> Quick break games right inside the workspace while long waves run.</sub></td>
  </tr><tr>
    <td width="50%"><img src="docs/screenshots/05-chat-import-modal.png" alt="Import chats window listing Claude Code, Codex and Antigravity chats"><br><sub><b>Chat Import:</b> One-click import and sync from Claude Code, Codex and Antigravity.</sub></td>
</tr></table>

### Layouts, Appearance & Customization
<table><tr>
    <td width="50%"><img src="docs/screenshots/02-minimal-usage-narrow.png" alt="Minimal Live Usage mode with hover pace tooltip and compact narrow right sidebar"><br><sub><b>Minimal Usage &amp; Narrow Rail:</b> Compact usage bars with instant pace hover tooltips.</sub></td>
    <td width="50%"><img src="docs/screenshots/03-horizontal-dock-custom.png" alt="Custom layout with System Metrics and Live Usage as strips along the top and Protocol and Wave along the bottom"><br><sub><b>Custom Edge Docking:</b> Drag any panel into horizontal strips, splits, or pop-out windows.</sub></td>
  </tr><tr>
    <td width="50%"><img src="docs/screenshots/07-zone-backgrounds.png" alt="Workspace with a different background image behind the left sidebar, the chat and the right sidebar"><br><sub><b>Per-Zone Backgrounds:</b> Independent images or slideshows behind left, chat, and right zones.</sub></td>
    <td width="50%"><img src="docs/screenshots/06-visual-customizer.png" alt="Appearance settings with the four UI styles, color themes, seasonal effects and panel glass options"><br><sub><b>Visual Customizer:</b> Four UI styles, accent themes, seasonal effects, and glass controls.</sub></td>
  </tr><tr>
    <td width="50%"><img src="docs/screenshots/09-background-settings.png" alt="Options showing the Global background page with the Image animation menu and the Pan speed slider, next to the Left Side Panel, Right Side Panel and Main Chat background pages"><br><sub><b>Background Controls:</b> Image animation, pan speed, dimness, and zone selectors.</sub></td>
    <td width="50%"><img src="docs/screenshots/28-ai-head-settings.png" alt="AI Head settings for the optional 3D/2D honeycomb AI head chat backdrop"><br><sub><b>Honeycomb AI Head:</b> Optional reactive 3D/2D AI head backdrop behind the chat.</sub></td>
</tr></table>

### Routing, Tools, Safety, Storage & Companion Settings
<table><tr>
    <td width="50%"><img src="docs/screenshots/27-rules-editor.png" alt="Global and project Rules editor with one-click import from Claude, Codex and Antigravity"><br><sub><b>User &amp; Project Rules:</b> Edit global rules and import existing rules from your other CLIs.</sub></td>
    <td width="50%"><img src="docs/screenshots/26-workflows.png" alt="Saved Workflows settings page for reusable multi-step prompts"><br><sub><b>Saved Workflows:</b> Reusable prompt workflows and templates.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/04-extensions-bridges.png" alt="Classic Extensions overview with skills, rules, masked MCP servers, themes and Cross-CLI Bridges"><br><sub><b>Skills, MCP &amp; Cross-CLI Bridges:</b> Share skills, rules and non-secret MCP servers across CLIs.</sub></td>
    <td width="50%"><img src="docs/screenshots/21-storage-cleanup.png" alt="Storage & Cleanup settings showing disk breakdown, backup rotation, 30-day attachment quarantine and custom voice models folder"><br><sub><b>Storage &amp; Cleanup:</b> Bounded backup rotation, 30-day self-healing attachment quarantine, and custom voice models folder.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/22-safety-permissions.png" alt="Safety & Permissions settings showing Agent Browser permissions, concurrency caps and hardware guards"><br><sub><b>Safety &amp; Browser Permissions:</b> Revocable per-site Agent Browser approvals, concurrency caps, and hardware guards.</sub></td>
    <td width="50%"><img src="docs/screenshots/12-browser-import-passwords.png" alt="Options showing Browser Import and Passwords: Chrome, Edge and Firefox detected for import, and a local password vault with masked logins and a duplicate tag"><br><sub><b>Browser Import &amp; Password Vault:</b> Import Chrome/Edge/Firefox profiles and manage encrypted local logins.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/23-voice-audio.png" alt="Voice & Read Aloud settings for dictation and speech playback engines"><br><sub><b>Voice &amp; Read Aloud:</b> Dictation and streaming voice playback (Edge Online, Piper, Kokoro, Whisper, Windows).</sub></td>
    <td width="50%"><img src="docs/screenshots/24-backup-sync-peers.png" alt="Backup, Sync & Peers settings for encrypted backups, sync folders and LAN peer collaboration"><br><sub><b>Backup, Sync &amp; LAN Peers:</b> Encrypted <code>.hmdbackup</code> archives, folder sync, and opt-in LAN collaboration.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/25-remote-companion.png" alt="Remote Companion settings for pairing a phone over local Wi-Fi to approve actions"><br><sub><b>Remote Companion:</b> Pair a phone over local Wi-Fi to monitor waves and approve cards.</sub></td>
    <td width="50%"><img src="docs/screenshots/30-keybinds-shortcuts.png" alt="Keybinds and shortcuts settings page"><br><sub><b>Keybinds &amp; Shortcuts:</b> Customize every keyboard shortcut and mouse gesture.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/01-main-workspace.png" alt="Full Royal-Swarm Desktop Studio main workspace showing chats, Queen Bee, live usage, model controls and bees"><br><sub><b>Main Workspace:</b> Everything coordinated in one single GPU-safe desktop window.</sub></td>
</tr></table>

<sub>All screenshots use 100 % synthetic demo data and pass an automated DOM privacy scan. Regenerate with <code>npm run docs:screenshots</code> and <code>node scripts/v250_gallery_screenshots.mjs</code>.</sub>

## Install

**Windows 10 or 11 (x64)**

1. Install [Node.js 22 or newer](https://nodejs.org) and at least one AI CLI, signed in with your own account. A local
   Ollama or LM Studio server also works.
2. Download `Royal-Swarm-Desktop-Studio-Setup.exe` from the [latest release](../../releases/latest) and run it. The installer is
   not code-signed, so Windows SmartScreen may warn you. The
   [FAQ](docs/FAQ.md#why-does-windows-smartscreen-warn-when-i-run-setupexe) explains how to verify the file.
3. On the setup pages, select your CLIs and, under Import Chats from Other CLIs, the chat folders to bring in. Start
   Royal-Swarm Desktop Studio, take the one-minute Quick Tour, add a project folder and send your first message.

**From source (any OS with Node.js 22+)**

```sh
git clone https://github.com/arjayowns90/Royal-Swarm-Desktop-Studio.git
cd Royal-Swarm-Desktop-Studio
npm start    # serves http://127.0.0.1:4789 (no npm install: there are no dependencies)
```

**Coming from Hivemind Desktop?** The Windows setup closes the old app and replaces it (from source: close it yourself first,
tray icon, Stop All & Exit). The first start copies your chats, settings, keys, attachments and Browser sign-ins into the new data
folder. From the old folder, only files whose copy was checked one by one are removed. What was not copied stays there: bee worktrees, older backups and AI models.

<details>
<summary>Developer commands</summary>

```sh
npm test                  # full test suite (node --test)
npm run check             # syntax check of every server, test, script and web module
npm run demo              # UI preview with synthetic data in a throwaway folder
npm run docs:screenshots  # regenerate docs/screenshots/*.png from synthetic data (headless Chrome or Edge)
npm run desktop:build     # build the Windows shell (cargo build --release)
```

On Windows PowerShell, use `npm.cmd` if the script execution policy blocks `npm`. App data is stored in
`%APPDATA%\RoyalSwarmDesktop` (macOS: `~/Library/Application Support/RoyalSwarmDesktop`, Linux:
`~/.config/RoyalSwarmDesktop`). Set `ROYALSWARM_DATA_DIR` to use another folder.

</details>

## Chat commands

Messages go to Queen Bee. A leading slash sends the task straight to one model, and Queen Bee still reviews the result.

| Command | Model | Command | Model |
|---|---|---|---|
| `/o` | Claude Code: Opus | `/n` | Antigravity: Gemini Neon |
| `/f` | Claude Code: Fable | `/q` | Qwen Code |
| `/a` | Codex: Astra | `/c` | GitHub Copilot CLI |
| `/g` | Antigravity: Google Claude Opus | `/d`, `/oc` | Aider, OpenCode |
| `/l` | Best local model | | |

Add `/low`, `/med`, `/high` or `/extra` to set the effort, `[context: path]` to point the model at files, or
`/<skill-name>` to load a skill. Example: `/a /high Add rate limiting to /v1/login [context: src/middleware/]`

## Privacy and account safety

- **Official CLIs only.** Royal-Swarm starts the unmodified vendor CLIs you installed and signed in to. It does not spoof tokens, patch binaries or send traffic through third-party relays.
- **Account safety guards.** A Claude concurrency cap and cooldown, a parallel-worker limit, staggered starts, and an optional official API-key mode.
- **Local only.** The server listens on `127.0.0.1`, refuses requests whose `Host` header is not a loopback address, and requires an access token that changes on every launch. Worker and terminal processes never receive that token.
- **Royal-Sky.** The picture of your screen stays in memory and is never saved or sent. For a free sentence, your AI gets the sentence, the title of the window and the names of its controls. Direct commands send nothing.
- **Encrypted secrets.** API keys are encrypted with Windows DPAPI, and MCP secrets are shown as `••••`.
- **No telemetry.** There are no analytics or crash reports. Besides your CLIs, the app only contacts Anthropic's and OpenAI's usage endpoints for live usage readings (with your existing sign-in), GitHub Releases for update checks (on by default, with a switch to turn them off), and the services behind features you choose to use.
- **Hardware guards.** Heavy jobs wait when free RAM, CPU, GPU or VRAM use passes the limits you set, so the PC stays responsive.

The [FAQ](docs/FAQ.md#account-safety--the-consumer-plan-ban-reports) covers account safety, including reported plan bans
around third-party wrappers. You are responsible for following each AI vendor's terms of service.

## Documentation

- [Tutorial](docs/TUTORIAL.md): a full walkthrough of setup and every feature.
- [FAQ](docs/FAQ.md): account safety, SmartScreen, privacy and security, hardware guards and chat import.
- [Changelog](CHANGELOG.md): what changed in each release.
- [Third-party licenses](THIRD_PARTY_LICENSES.md): Tauri and Rust crates, WebView2, the word lists, the SkyStrike notice and the vendor CLI notice.

## License

Royal-Swarm Desktop Studio (RSDS) is free software under the [GNU General Public License v3](LICENSE) (GPL-3.0-only).

Copyright (c) 2026 Rob (arjayowns90). All rights reserved. Royal-Swarm Desktop Studio™ and RSDS™ are trademarks of
Rob (arjayowns90). The app does not bundle or redistribute any vendor's AI CLI.

Built with **Claude**, **Gemini**, and **OpenAI Codex**.
