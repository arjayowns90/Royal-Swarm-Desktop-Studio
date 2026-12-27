---
name: burst-visual-verify
description: Use before saying that something moving or clickable looks right (animations, transitions, menus, camera and character motion, resizing). Takes a short burst of consecutive pictures, lets the Burst Motion Check find jumps and flicker, looks at one numbered contact sheet first and opens at most three pictures at full size.
---

# Burst Visual Verify

One screenshot shows one moment. Jumps, flicker and cut-off edges show up between moments and at other window sizes. This skill
takes a burst, measures what can be measured, and only then uses your eyes.

It is built on the Burst Motion Check of Royal-Swarm Desktop Studio: rule `MTH-06` in `docs/DESIGN_RULES.md` and `checkMotion()` in
`server/motion_check.mjs`.

## When to use it

- Something moves: an animation, a transition, a camera, a character, a drag, a resize.
- Something opens or closes: a menu, a dialog, a panel.
- A bug report says "it flickers", "it jumps" or "it is cut off".

Do not use it for work without a picture. Its tests are the proof there.

## Steps

1. **Freeze.** Note the commit you look at (`git rev-parse HEAD`). Every picture and every note names this commit. When the commit
   changes, the pictures are old and the burst starts again.
2. **Use a test copy.** Never the user's own window, profile or data. Keep it hidden and quiet, and close it when you are done. One
   heavy window at a time.
3. **Take the burst.** Consecutive frames in the order they were drawn, at most 60, as PNG files of one size. Name them so that they
   sort in order: `frame_0001.png`, `frame_0002.png`. Cover the whole action: a few frames before, all of it, a few frames after.
4. **Measure motion.** Run `checkMotion(files)` from `server/motion_check.mjs`. It looks for an area that jumps and snaps back within
   four frames, for flicker and for sudden one-tone pictures, and names up to 2 suspect frames. It is a warning, not a verdict. When
   it could not run, write "not checked", never "fine".
5. **Measure edges.** For a web page run `node scripts/clip_check.mjs <page or address>`. It fails when a visible control, text or
   panel is cut off by more than 1 px at 100% zoom, at 130% zoom or in a narrow window (`MNU-14`).
6. **Look at the contact sheet first.** Put the pictures on one numbered grid (`createContactSheet()` in
   `server/contact_sheet.mjs`). Judge the order, the big shapes and the outliers there.
7. **Open at most three originals.** Suspect frames from step 4 first, then what looked wrong on the sheet. If three are not enough,
   the burst is too long or the question too wide: take a shorter burst.
8. **Report.** Use the form below. Only the user says that it is verified.

## Report

```
Commit: <hash>
Burst: <number> frames, <what happens in them>
Motion check: <checked frames>, suspects <numbers or none>, or "not checked: <reason>"
Clip check: <passed, or what is cut off by how many px and in which view>, or "not checked: <reason>"
Opened at full size: <numbers>
Seen: <what is right and what is wrong, each with a picture number>
Not proven: <what still needs a person or a real run>
```

## Never

- Never judge motion from one picture.
- Never pick the nicest frames and leave out the rest.
- Never draw or change a picture to replace a missing one.
- Never call a check passed that did not run.
