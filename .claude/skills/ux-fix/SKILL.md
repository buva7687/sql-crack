---
name: ux-fix
description: Systematically investigate and fix batched UX bug reports in the SQL Flow or Workspace webviews, including sibling implementations, regression tests and a live check.
---
# UX Fix Skill

Systematically investigate and fix batched UX bug reports.

## Instructions

When the user provides UX issues to fix:

1. **Create a task list** from the reported issues
2. **Investigate all issues first** before making any changes:
   - For each issue, identify the relevant files using the Key File Map in CLAUDE.md
   - Read the specific code sections involved
   - Note the root cause (hardcoded color? missing element? layout overlap? state leak? stale captured state? async ordering? zoom clamp?)
   - Find every sibling implementation of the same behavior (for example the three fit-to-view implementations, the two minimaps, all export paths) and decide whether each needs the same fix
3. **Fix issues in dependency order** — if one fix affects another, do the foundational fix first
4. **After each fix:**
   - Add a regression test that fails without the fix
   - Run `npm run typecheck`
   - Mark the task as completed
5. **After all fixes:**
   - Run `npm run typecheck`, `npm run lint` and `npm test`
   - Grep for related patterns that might have the same bug elsewhere:
     - `rgba(255, 255, 255` for hardcoded white fills
     - `color: white` or `fill: white` outside colored backgrounds
     - `color: #f1f5f9` or `color: #e2e8f0` outside CSS variable definitions
     - the same clamp, guard or handler pattern you just fixed
   - Check each fix under: default settings, ≥50 nodes (virtualization), a narrow panel below 700px (compact layout), light and dark theme, and switching view or query mid-operation
   - Check adjacent features for regressions (selection restore, back button, drag, fullscreen, hints and stats panels)
   - Report any additional instances found
6. **Verify live** in an isolated real VS Code (`node scripts/drive-vscode.js` or `npm run test:extension-host`) for anything visual or timing-dependent, and share a screenshot. If you cannot, say so instead of listing manual test steps as if done
7. **Summarize** what was fixed, the evidence for each, and anything not verified live
