# TICKETS.md — backlog, in order

Format: **#N Title** · why · steps · acceptance criteria. Done tickets move to the bottom.

**#02 Split lessons out of index.html** · file is ~1 MB; lessons are 300 KB of it.
Steps: 1) move `TRACKS` to `lessons.json`; 2) fetch on first use, cache; 3) APK bundles it in assets.
Accept: app opens faster; lessons still work offline in the APK and PWA.

**#03 Next 30 lessons per track** · owner asks for a refresh when tracks complete.
Steps: 1) read quiz scores and practice ratings; 2) revisit lowest-scored topics first; 3) deeper/case-based.
Accept: 30 new lessons each, appended, with apply-it actions.

**#04 Share progress with family** · optional rank comparison with Emeka/Chioma.
Steps: 1) "Share code" exports a compact base64 string of rank/level/skills/week XP; 2) "Add rival" pastes one; 3) Player tab shows side-by-side.
Accept: no server; two phones can compare by pasting a string.

**#05 Lesson-linked workouts/foods** · e.g. the AI lesson on vision links to a "scan a receipt" quest.
Accept: at least 10 lessons have a concrete in-app action beyond the apply-it text.

**#06 Mood correlation over 30+ days** · richer than the current with/without averages.
Accept: a 30-day chart of mood vs XP, steps, sleep (if added).

**#07 Sleep tracker via Health Connect** · Samsung Health records sleep.
Accept: last night's sleep hours shown in trackers; weekly goal.

**#08 Sleep and recovery into the weekly review** · pairs with #07.
Accept: review card shows average sleep and flags weeks under 7 h.

**#11 Restructure** · 1 MB single file, global CSS, full re-render on every tap.
Accept: modules bundled at build; lessons/images as separate assets; only the visible tab re-renders; schemaVersion migrations; delegated event handling.

## Done
- Muse link: live status file + daily backup in Google Drive (12-17) — covers #01 cloud backup
- Daily quests, trackers, skill tree, finite quests, projects (10-05)
- Train log, saved workouts, dungeon gates, 50+ exercises with descriptions (10-05 → 10-08)
- Boss, emergency quests, reward boxes, titles, shadow army (10-06)
- Food tracker, mood, journal, weekly review, spaced repetition, apply-it (10-07/08)
- Learning tracks 31 AI + 30 IFRS, practice modes, three-pass notes (10-07/08)
- APK pipeline, fixed key, Health Connect steps, camera, reminders, shortcuts/tiles (10-05 → 10-08)
- Signing key → GitHub secret; automated tests gate every build; screenshot artefacts (10-29)
- Day-judgement bug fixed + refund; random-time emergency quests with notifications (10-28)
- Update-available banner; simple mode; HP-tiered XP (10-23)
- Repo docs; UX audit fixes (touch targets, back button, keypads); morning mobility; to-do list (10-11 → 10-13)
- 2026-12-17 — Muse live connection (two-way MCP server in its own Firebase project the-system-8dcbf; app applies Muse's ticks, to-dos, water and quest steps).
- 2026-12-17 — Muse full control (workouts, food, quests, to-dos, saved workouts, goals, custom exercises, safe settings; skill and difficulty inference) and its own Firebase project.
- 2026-12-17 — Background sync every ~30 min (Muse works without opening the app); server shows a fresh day when the last sync was yesterday.
- 2026-12-17 — Muse: undo, sync health warning, briefing (quote + mission + XP) delivered by Saffron.
