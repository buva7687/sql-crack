---
name: deep-dive
description: SQL Crack-specific deep audit of the whole extension - bugs, logic holes, security, performance, packaging - with an inventory, end-to-end feature walks under stress conditions, known bug classes, sibling sweeps and reproduced findings. Report only; no fixes.
---
# Deep Dive Skill

Deep-dive audit of the SQL Crack extension. Find real bugs, logic holes, security issues, performance problems and UX defects. Do not fix anything and do not commit. Produce a verified report.

## Ground rules
- Follow CLAUDE.md. Verify every claim against the actual code. Anything from subagents, earlier sessions, memory or the changelog is a lead, never a fact.
- A finding counts only with proof. Prefer an executable reproduction: a temporary Jest test running the real code (extract workspace client-script functions from the generated fragments if needed) or a node script. Delete temporary files afterwards and confirm `git status` matches what it was before.
- Label each finding CONFIRMED (reproduced, with command and output) or PLAUSIBLE (code reading only, with why it could not be run).
- Say whether each finding is in the latest released build (`git show <release-tag>:<path>`) or only on the current branch.
- No style, naming or "could be cleaner" findings.

## Step 1: Inventory
From the code, list:
- every command, keybinding, menu and `when` clause in package.json, and every setting (where read, normalized, live vs reload)
- every host→webview and webview→host message for both panels: sender, handler, state touched
- every worker, cache (including the workspace index .json.gz), persisted state (webview setState, globalState, workspaceState) and timer

## Step 2: Walk each feature end to end under stress conditions
Features: flow render, layouts, CTE expand/collapse, column lineage and trace, hints, stats, search, focus mode, minimap, fullscreen, compare mode, pinned tabs, batch tabs, all exports, workspace Graph / Lineage / Impact / Table explorer, indexing and refresh.
Conditions:
- default settings and each non-default value of the settings involved
- tiny graphs, ≥50 nodes (virtualization) and 500+ nodes; empty, invalid and multi-statement SQL
- light and dark theme, theme hot-swap, narrow (<700px, compact layout) and wide panels, fullscreen
- switching query, file or view while work is in flight; close and reopen; restored state; Windows paths

## Step 3: Known bug classes (all have happened here)
1. Stale captured state: context objects or closures built once from module-level `let` values that are later reassigned (minimap drag kept empty node arrays). Grep for objects returning such values directly instead of via getters.
2. Partial DOM: features reading nodes or edges from the DOM (export, search, selection, keyboard nav, highlights, focus mode) while virtualization has removed off-screen ones.
3. Async ordering: for every response handler, check stale request ids, the active view having changed, disposed panels, changed or deleted documents, worker results for an older parse, overlapping index updates — both directions. Shared request scopes can drop responses another flow still needs (impact form vs impact result).
4. State leaks on query/file/view switch, `render()` early returns, compare-mode exit, dispose.
5. Geometry: overlays covering content after fit; zoom clamps that stop fit from fitting (all three fit implementations: nodeNavigation.ts, lineageGraph.ts, graphInteractions.ts); compact layout.
6. Sibling implementations: for EVERY finding, grep for other implementations of the same behavior and report all locations as one finding.
7. Parser and lineage correctness: realistic SQL per dialect through `parseSqlBatch` — detection false positives, comment and string masking, lossy preprocessing without a hint, CTE scoping, self-joins, UNION and subquery lineage, column attribution.

## Step 4: Security
- Webview CSP for both panels: nonce, no unsafe-inline or unsafe-eval in script-src, worker-src, allowed sources.
- Trace every innerHTML / setSafeHtml / insertAdjacentHTML sink to its source. File paths, table, column and file names, SQL text, error messages and hint text are attacker-controlled (a cloned repo can contain anything). Check context-correct escaping (text, attribute, style, URL) and the DOMPurify config.
- Inline event handlers or `javascript:` URLs in generated HTML.
- Host message handlers trusting webview input: opening or writing files (openFileAtLine, export saves), path traversal outside the workspace, command execution.
- Regex DoS on large or hostile SQL; parser time and memory limits.
- Untrusted workspace / restricted mode; index cache tampering; worker message validation.
- `npm audit`, bundled third-party code; confirm no SQL or file content leaves the machine.

## Step 5: Performance and packaging
- 10k-line SQL files and 5k-file workspaces: main-thread blocking, timeouts, memory growth across re-renders, leaked listeners and timers.
- .vscodeignore contents, VSIX size, activation events, compatibility with the `engines` minimum VS Code version.

## Step 6: Live check
For anything depending on real rendering or timing, run it in an isolated real VS Code (`node scripts/drive-vscode.js` or `npm run test:extension-host`). Never use the user's own VS Code profile.

## Subagents
Split by area if useful, but re-verify every subagent finding yourself before it goes in the report.

## Report
Write `docs/audits/deep-dive-<YYYY-MM-DD>.md` and summarize in chat. Per finding: ID, severity (P0–P3), CONFIRMED/PLAUSIBLE, released-or-branch-only, file:line (all sibling locations), trigger steps, actual vs expected, reproduction command and output, 1–2 sentence suggested fix.
End with:
- a severity × category table
- "Checked and found fine": areas examined with no issue, one line each
- "Not covered": what could not be tested, and why
