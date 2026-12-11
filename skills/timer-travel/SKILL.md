---
name: timer-travel
description: Open the interactive Timer Travel timeline to inspect the current workspace version, view diffs, rewind to any previous snapshot without touching Git, save manual checkpoints, or configure maxSnapshots.
---

# Timer Travel

Use this skill whenever the user asks to inspect snapshots, rewind/undo changes, save a manual checkpoint, or adjust the maximum number of snapshots (`maxSnapshots`).

## Workflow

1. **Show the timeline first:**
   - Call the MCP tool `timer_travel_list` (or run `timer-travel list` if MCP tools are unavailable).
   - Present the current live state (`● VERSIÓN ACTUAL`), storage usage (`X/maxSnapshots`), and the numbered snapshot list clearly to the user.

2. **Offer interactive choices:**
   - Ask the user what they want to do next:
     - Rewind to a specific snapshot number (`#N`)
     - Inspect the detailed diff of a snapshot (`timer_travel_diff`)
     - Save a manual named checkpoint (`timer_travel_snapshot`)
     - Change `maxSnapshots` or automation preferences (`timer_travel_config`)

3. **Before rewinding:**
   - Call `timer_travel_diff` on the chosen snapshot so the user sees which files will be restored, recreated, or deleted.
   - Ask for explicit confirmation (unless the user already asked directly to rewind to that exact snapshot).
   - Call `timer_travel_restore` (or `timer_travel_undo`) and report the exact counts and the safety backup snapshot number.
   - Remind the user that Git history was not modified.
