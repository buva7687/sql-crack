---
name: verify
description: Verify changes or a pasted report against the real code - uncommitted work, a commit range, or another session's claims. Reads the actual diff, re-checks every claim, runs the full gates, and looks for regressions and missed sibling implementations.
---
# Verify Skill

Thoroughly verify recent changes against regressions — never verify superficially.

## Instructions

When the user invokes `/verify` or asks to "verify this":

1. **Identify what to verify:**
   - Uncommitted work (the usual case): `git status --short`, `git diff`, `git diff --staged`, and read every untracked file
   - A commit or range: `git diff HEAD~1` by default, or the range the user gives
   - A pasted report from another session: list each claim (fixed X, added tests, N tests pass, "no files changed") and check every one. Counts, file names and "uncommitted" claims are claims too
2. **Read the actual code:**
   - Read the full diff, never just commit messages or summaries
   - Read enough surrounding code to know whether a guard already exists or the change is reachable
3. **For each changed function or behavior:**
   - Grep for all callers and check they still work with the new signature or behavior
   - **Sibling implementations:** find every other place that implements the same behavior, not just the same code pattern, and check whether it needs the same change. Known duplicates in this repo:
     - fit-to-view: `webview/navigation/nodeNavigation.ts`, `workspace/ui/scripts/lineageGraph.ts`, `workspace/ui/scripts/graphInteractions.ts`
     - zoom limits: the button, wheel and fit paths in each of those three
     - minimap: SQL Flow `features/minimap.ts` and workspace `#lineage-minimap`
     - export: every caller of `prepareSvgForExport`
     - SQL comment stripping regexes
   - Check the change under the conditions where this codebase breaks:
     - default settings and each non-default value of the settings involved
     - ≥50 nodes (virtualization removes off-screen nodes)
     - narrow panels below 700px (compact layout)
     - switching query, file or view while work is in flight
     - restored state from a previous session; light and dark theme
4. **Prove the claims:**
   - Prefer an executable reproduction over reading: a temporary Jest test that runs the real code, or a node script. For workspace client scripts, extract the function from the generated script fragment. Delete temporary files afterwards and confirm with `git status`
   - For new regression tests, confirm they would fail without the fix (reason it through or run them against `git show HEAD:<path>` copies — never `git stash pop`)
5. **Run the full gates** (all of them, not targeted subsets):
   - `npm run typecheck`
   - `npm run lint`
   - `npm test` — report suite and test counts and compare them with any counts claimed
6. **If UI or webview files changed:**
   - Check for hardcoded colors that break in light/dark theme and CSS variable use vs hardcoded values
   - Verify fullscreen hide/restore lists stay in sync (`features/fullscreen.ts`)
   - Offer, or run if asked, a live check in an isolated real VS Code (`node scripts/drive-vscode.js` or `npm run test:extension-host`) — Jest does not start an extension host
7. **If parser files changed:**
   - Test with edge cases: indented keywords, keywords after LOCKING/REPLACE VIEW, aliases containing keyword substrings
   - Verify dialect detection doesn't false-positive on other dialects
   - Use the verbatim SQL from the issue through `parseSqlBatch`, not a reduced sample
8. **Report findings** with specific file:line references:
   - Each claim: confirmed, wrong, or partly true, with the evidence
   - Behavior changes the change introduces beyond its stated purpose, even if tests pass
   - Sibling implementations still missing the change
   - Gate results with counts
   - What you did not check (for example no live run), stated plainly
