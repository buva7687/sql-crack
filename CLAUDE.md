# SQL Crack — Engineering Guide

SQL Crack is a TypeScript VS Code extension providing interactive SQL query flow diagrams, workspace dependency graphs, and column lineage tracing across 14 SQL dialects.

## Core Rules
- **Verify against real code:** Never trust prior session summaries or subagent reports without reading the actual source files and running checks.
- **No unrequested edits:** When asked to review or analyze, do not modify files until explicitly asked.
- **Keep fixes atomic and check siblings:** Grep for sibling implementations (e.g., all three fit-to-view paths, both minimaps, both webview panels) before closing a bug fix.
- **Release discipline:** Keep `CHANGELOG.md` dates synced before tagging; verify `package.json` version and third-party notices (`npm run notices`).

## Commands (Verified)
- `npm run typecheck` — Type-check both `src/` (`tsconfig.json`) and `tests/` (`tsconfig.tests.json`)
- `npm run lint` — ESLint 10 flat config (`eslint.config.js`), including custom rules in `scripts/eslint/`
- `npm test` — Run all unit and integration tests (excludes perf benchmarks)
- `npm run test:perf` — Run CI parse/layout performance gate with `--expose-gc`
- `npm run package` — Production webpack bundle (`dist/`)
- `npm run test:extension-host` — Run VS Code extension-host smoke tests
- `node scripts/sqlcrack.js parse <file|-> --dialect <dialect>` — Run SQL Flow + Workspace extraction directly on a SQL file or `--sql "<query>"` without a prior build
- `node scripts/differential-probe.js --output <snapshot.json>` — Snapshot parser & Workspace outputs across all `examples/*.sql` × 14 dialects
- `node scripts/drive-vscode.js --out <dir>` — Launch an isolated VS Code instance and capture light/dark screenshots

## Architecture

### Two Webview Panels
1. **SQL Flow** (`src/webview/`) — Per-file query visualization, layouts, column lineage, hints, stats, compare mode, exports.
2. **Workspace Dependencies** (`src/workspace/`) — Cross-file dependency graph, lineage explorer, impact analysis, and file watcher/index cache.

### Key Modules
- **Extension Host:** `src/extension.ts`, `src/visualizationPanel.ts`, `src/diagnostics.ts`, `src/diagnosticsClient.ts` (`diagnostics.worker.ts`), `src/exportPaths.ts`, `src/nonce.ts`
- **Shared (`src/shared/`):**
  - `dialect.ts` & `dialectProfile.ts` — Dialect normalization, grammar mapping, and per-dialect lexing rules (`DialectProfile`)
  - `stringUtils.ts` — Canonical HTML escaping (`escapeHtml`, `escapeForInlineScriptValue`), canonical SQL comment/string masking (`maskSqlCommentsPreservingPositions`, `stripSqlComments`)
  - `astUtils.ts`, `sqlScripts.ts`, `mergeSyntax.ts`, `queryScopes.ts`, `setOperations.ts`, `sqlIdentifiers.ts`
  - `theme.ts`, `themeTokens.ts`, `icons.ts`, `zIndex.ts`, `messages/`
- **Dialect Function Registry:** `src/dialects/functionRegistry.ts` + `src/dialects/functions.json` (data only — parser logic lives in `src/webview/parser/`)
- **SQL Flow (`src/webview/`):**
  - `index.ts` (bootstrap, messaging, compare state), `parserClient.ts` (`parser.worker.ts`), `sqlParser.ts`, `renderer.ts`
  - `parser/` — `dialects/`, `statements/`, `extractors/`, `hints/`, `lineage/`, `validation/`, `layout.ts`, `layeredLayout.ts`, `forceLayout.ts`
  - `rendering/`, `features/`, `interaction/`, `navigation/`, `panels/`, `state/`, `ui/`, `constants/`
- **Workspace (`src/workspace/`):**
  - `workspacePanel.ts`, `scanner.ts`, `indexManager.ts`, `diskIndexCache.ts`, `analysisClient.ts` (`analysis.worker.ts`), `dependencyGraph.ts`
  - `extraction/`, `lineage/`, `handlers/`, `panel/`, `ui/` (`sharedStyles.ts`, `clientScripts.ts`, `scripts/`, `styles/`)

## Non-Negotiable Engineering Invariants
1. **SQL lexing & comment masking:** Never regex-strip SQL comments (`sql.replace(/\/\*[\s\S]*?\*\//g, ...)` or `--[^\n]*`). Always use `maskSqlCommentsPreservingPositions()` or `stripSqlComments()` from `src/shared/stringUtils.ts` with the dialect's `DialectProfile` lexing options.
2. **Security (XSS / CSP / HTML):**
   - Never emit inline event handlers (`onclick=`, `onchange=`, etc.) in generated HTML; use `data-*` attributes with delegated event listeners.
   - Escape all user- or SQL-derived content via `escapeHtml()` before `innerHTML`, and embed inline `<script>` bootstrap JSON only via `escapeForInlineScriptValue()`.
   - Keep `script-src 'nonce-...'` strict with fresh per-render nonces from `createCspNonce()`.
3. **Cross-platform paths:** Never use `.split('/').pop()` — use `path.basename()` in Node/extension-host code and `split(/[\\/]/).pop()` in browser/webview code.
4. **Theming & light mode:** Never hardcode dark-only colors (`rgba(255,255,255,...)`, `fill: white`, `#f1f5f9`) outside token/CSS-variable definitions. Workspace uses CSS variables from `src/workspace/ui/styles/variables.ts`; SQL Flow uses `getComponentUiColors(isDark)` from `src/webview/constants/colors.ts`.
5. **Testing:**
   - Write behavioral tests against real modules. Do **not** add new source-text tests (`readFileSync` on `src/`); existing ones are tracked on a shrinking ESLint allowlist.
   - Do **not** assert wall-clock timings (`Date.now()` / `performance.now()`) in unit tests — use `growthAt8x` / `countSqlScans` in `tests/helpers/workBounds.ts` or put timing budgets in `tests/benchmark/`.
   - Always run `npm run typecheck`, `npm run lint`, and `npm test` before committing.
6. **Common webview/parser pitfalls:**
   - Clear all mutable renderer state on early-return paths in `render()` (`src/webview/renderer.ts`).
   - Keep fullscreen hide/restore IDs in sync (`src/webview/features/fullscreen.ts`).
   - Strip `<foreignObject>` and reset mainGroup `transform` on SVG clones before PNG/PDF rasterization (`src/webview/features/export/svgPreparation.ts`).
   - Guard `DOMContentLoaded` with `document.readyState === 'loading'` for `retainContextWhenHidden` webviews.
   - Normalize `sqlCrack.defaultDialect` via `normalizeDialect()` at every read site.
