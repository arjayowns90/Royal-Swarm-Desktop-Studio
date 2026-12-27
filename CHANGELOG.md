# Changelog

All notable changes to Royal-Swarm Desktop Studio (RSDS). Build files are on the GitHub releases page.

## v1.0.0

**First release of Royal-Swarm Desktop Studio: the clean third-generation relaunch of the original multi-CLI studio engine**

**New name, new license**
- **Royal-Swarm Desktop Studio (RSDS):** new name, new splash picture with the regal crown and the crimson carpet, and a new home on GitHub.
- **Free software:** the app is now under the GNU General Public License v3 (GPL-3.0-only).
- **Your data comes along:** the first start copies chats, settings, keys, attachments, notes, Browser sign-ins and the newest backups from Hivemind Desktop. The copy happens once. From the old folder, only files whose copy was checked one by one are removed, and only after the copied database passed its full check. Everything that was not copied stays there: bee worktrees, older backups, AI models. A file that was locked is copied at the next start. If anything is in doubt, the old folder stays exactly as it was.
- **Replaces Hivemind Desktop by itself:** the setup closes the old app, removes it with its shortcuts, keeps your Start with Windows choice, and opens the new app after a silent update.
- **Light on the crown:** on the start screen a soft champagne glint wanders over the crown and its rubies. It is off with reduced motion.

**Bees and Queen Bee**
- **Real activity monitoring:** every 10 minutes the app checks what a bee really did. Work keeps it running for hours, and two empty checks in a row end it with the true reason.
- **Bees panel in 4 bands:** Queen Bee, queued, active and finished bees, grouped by project. Problems are never hidden in a folded group.
- **Smart Routing commands:** `/review`, `/research`, `/image` and `/chart` pick a model that can do the job. Ordinary words never start anything.

**Councils and checks**
- **Three councils you can configure:** Fast Action Council (FAC), High Council (HC) and Queen's Royal Council (QRC), with your own models, effort and rounds.
- **Shared-Plan Co-Editing:** the last round writes one plan together, and only a seat that approves the exact final text counts as signed.
- **Parallel Check and Live QA:** several models check one frozen commit at the same time while a hidden browser tests the running app. One list comes out, and a fix starts only on your click.
- **Blind Review leaves secrets out:** files and lines that look like keys or passwords are named, but never sent to the reviewing model. Councils already did this.

**Media**
- **Local Media Studio v2:** import characters and scenes from a project or a chat, make picture batches on your own GPU, upscale pictures, and export with the processor or the graphics card.
- **Connections:** Kling with your own API key, Higgsfield credits, ComfyUI on this PC, and Grok Build as a worker. A paid run always needs your own click.

**Window**
- **Clean Alt-Tab:** animations stop the moment another window comes to the front, and unused drawing layers are gone, so no stripe of an old picture stays on screen.
