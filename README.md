<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=buvan.sql-crack"><img src="https://img.shields.io/visual-studio-marketplace/v/buvan.sql-crack?label=VS%20Code%20Marketplace&logo=visualstudiocode" alt="VS Code Marketplace"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=buvan.sql-crack"><img src="https://img.shields.io/visual-studio-marketplace/i/buvan.sql-crack?label=Installs" alt="Installs"></a>
  <img src="https://img.shields.io/badge/License-MIT-green" alt="License">
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey" alt="Platform">
</p>

<h1 align="center">SQL Crack</h1>

<p align="center">
  <strong>Transform SQL queries into interactive visual flow diagrams</strong>
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#supported-dialects">Dialects</a> •
  <a href="#installation">Installation</a> •
  <a href="#usage">Usage</a> •
  <a href="#configuration">Configuration</a> •
  <a href="#support">Support</a> •
  <a href="#contributing">Contributing</a>
</p>

---

SQL Crack visualizes the logical flow of SQL queries, table dependencies and column lineage in VS Code. Analysis runs locally without executing SQL or connecting to a database. Performance hints are heuristics to check against your database's execution plan.

> Inspired by [JSON Crack](https://jsoncrack.com/) and Snowflake Query Profile

![SQL Crack Demo](https://raw.githubusercontent.com/buva7687/sql-crack/main/assets/video_demo.gif)

## Quick Start

Open a `.sql` file containing a query such as:

```sql
SELECT customer_id, SUM(total) AS order_total
FROM orders
GROUP BY customer_id;
```

Run **SQL Crack: Visualize SQL Query**, or press `Cmd/Ctrl+K`, then `Q`. Press `C` and click an output column to inspect its sources, or `Cmd`-click a node (`Ctrl`-click on Windows/Linux) to jump to its SQL. To explore dependencies between files, right-click a SQL folder in Explorer and choose **Analyze Workspace Dependencies**.

## Features

### Query Visualization

| Feature | Description |
|---------|-------------|
| **Logical Query Flow** | Follow tables and operations through a static query diagram |
| **Multi-Query Support** | Visualize multiple statements with tab navigation (Q1, Q2, Q3...) |
| **Column Lineage** | Press `C`, then click an output column in the Column Lineage panel to trace its transformation path through JOINs, aggregations, and calculations |
| **Legend Bar (Default On)** | Bottom legend is visible on first open, dismissable, and remembers your preference |
| **Command Palette** | Press `Alt + P` (`Option + P` on macOS) inside the webview for quick action search |
| **CTE & Subquery Expansion** | Double-click to expand CTEs/subqueries in floating cloud panels with independent pan/zoom |
| **Undo / Redo Layout History** | Revert or re-apply drag, zoom, layout, and focus-mode changes with toolbar controls or keyboard shortcuts |
| **Query Compare Mode** | Compare baseline vs current query side-by-side with added/removed/changed node highlights and stats deltas |
| **Query Statistics** | Complexity score, CTE depth, fan-out analysis, and performance score (0-100) |

> **Large graph behavior**: For SQL Flow graphs with `100+` nodes, SQL Crack automatically enables clustering to keep rendering responsive. Search and keyboard navigation follow the currently rendered graph, so collapsed clusters behave differently from a fully expanded graph.

**Node Types**: Table (Blue) • Filter (Violet) • Join (Pink) • Aggregate (Amber) • Window (Fuchsia) • Sort (Green) • Limit (Cyan) • Select (Indigo) • Union/Set Op (Orange) • CTE (Purple) • Subquery (Sky) • Case (Yellow) • Result (Emerald)

**Operation Badges**: READ (Blue) • WRITE (Red) • DERIVED (Teal) • CTE (Purple) • SQ (Violet) • INSERT (Green) • UPDATE (Amber) • DELETE (Dark Red) • MERGE (Violet) • CTAS (Cyan)

---

### Workspace Analysis

Analyze cross-file dependencies across your entire SQL project with three main views:

#### Graph View
Dependency graph showing file and table relationships with color-coded edges for SELECT, JOIN, INSERT, UPDATE, and DELETE operations. Includes a selection panel with upstream/downstream context and trace actions, focus mode, and an index freshness badge, plus guided empty-state prompts when the graph is empty or search yields no matches.

#### Lineage View
Explore data lineage across tables, views, and CTEs with:
- **Interactive Graph** — Animated flow edges showing data direction
- **Legend Panel** — Collapsible reference for node types and column colors
- **Mini-Map** — Overview panel for navigating large graphs
- **Column Type Colors** — Primary (Gold), Numeric (Blue), Text (Green), DateTime (Purple), JSON (Teal)
- **Direction Controls** — Upstream, Both, and Downstream buttons in the lineage header; right-click a node to show only its upstream or downstream
- **Column Tracing** — Press `C` to show columns on every node, then click a column (or press `Enter` on it) to trace it across tables
- **Table Browser** — Search and browse all tables, views, and CTEs with schema details and cross-references

#### Impact Analysis
Analyze change impact (MODIFY/RENAME/DROP) with severity indicators, grouped transitive impacts, and source → target column paths.

**Common Features** (all views):
- Select a node to inspect actions; use Enter or double-click for its primary action (show a file's tables or trace an object's lineage)
- Pan/zoom navigation with search (regex and case-sensitivity options)
- Statistics panel showing files, tables, views, and references
- Orphaned/missing definition badges with click-to-navigate
- Incremental parsing with SHA-256 hashing and auto-update on save

---

### Smart Analysis

| Analysis | Description |
|----------|-------------|
| **Quality Warnings** | Unused CTEs, dead columns, duplicate subqueries, repeated table scans |
| **Performance Hints** | Filter pushdown, join order, index suggestions, non-sargable expressions |
| **Performance Score** | 0-100 score based on detected anti-patterns |
| **Inline Diagnostics** | SQL Crack hints surface as VS Code diagnostics with a quick fix to open SQL Flow |

### Parser Reliability

| Capability | Description |
|------------|-------------|
| **Partial Parse Fallback** | If AST parsing fails, SQL Crack falls back to regex extraction to still render best-effort tables/joins |
| **Auto-Retry Dialect** | Detects dialect-specific syntax patterns and retries parsing with the correct dialect when the selected one fails |
| **Nested CTE Hoisting** | Automatically rewrites Snowflake/Tableau-style `FROM (WITH ... SELECT ...)` subqueries to top-level CTEs for full visualization |
| **PostgreSQL Syntax Preprocessing** | Automatically rewrites `AT TIME ZONE`, `timestamptz '...'`, and other type-prefixed literals for full AST parsing, including during dialect auto-retry |
| **Safer Dialect Detection** | Reduces false positives in dialect pattern matching (for example time literals like `00:00:00`) so valid queries are less likely to fall back unnecessarily |
| **Large File Handling** | Parses within configurable file/statement limits and clearly reports truncation instead of failing hard |
| **Web Worker Parsing** | SQL parsing runs off the main thread via a dedicated Web Worker, keeping the UI responsive during large queries. Falls back to synchronous parsing when workers are unavailable. |
| **Timeout Protection** | Configurable parse timeout prevents UI hangs on pathological queries |
| **MERGE / UPSERT Coverage** | Supports MERGE-style visualization and dialect-native upsert patterns (`ON CONFLICT`, `ON DUPLICATE KEY`) |
| **TVF Awareness** | Recognizes common table-valued functions across PostgreSQL, Snowflake, BigQuery, and SQL Server |
| **DBT/Jinja Preprocessing** | Automatically rewrites `{{ ref() }}`, `{{ source() }}`, `{% if/else %}`, and other Jinja templates to valid SQL so DBT projects visualize correctly |
| **Actionable Parse Errors** | Parse diagnostics include source line context in the badge and canvas overlay, not just line/column numbers |

**Performance Icons**: Filter Pushdown (⬆) • Non-Sargable (🚫) • Join Order (⇄) • Index Suggestion (📇) • Repeated Scan (🔄) • Complex (🧮)

> **Note**: This is heuristic-based static analysis. For production optimization, validate with actual query plans (`EXPLAIN ANALYZE`).

---

### Interactive Navigation

- **Click to Navigate** — Click a node to select it; `Cmd`-click (`Ctrl`-click on Windows/Linux) to jump to its SQL in the editor. Click an edge to view its JOIN/WHERE clause and jump to it
- **Breadcrumb Trail** — Navigate through nested CTEs with clickable breadcrumbs
- **Search** — Find nodes by name with `Cmd/Ctrl + F`
- **Editor Sync** — Bidirectional highlighting between editor and flow diagram
- **Hover Tooltips** — Detailed information on hover for nodes and edges

---

### Layout & Export

- **Layout Picker** — Toolbar picker with SVG icons for vertical, horizontal, compact, force, and radial layouts
- **Layout Shortcuts** — Cycle layouts with `H` or jump directly with keys `1`-`5`
- **Auto-Refresh** — Updates automatically as you edit (configurable debounce)
- **Export Options** — SQL Flow exports PNG, SVG, and PDF (with preview) and Mermaid.js, and copies PNG or Mermaid to the clipboard. The Workspace graph exports PNG, SVG, Mermaid, DOT (Graphviz), and JSON; Lineage copies Markdown and Impact reports export Markdown or JSON
- **View Modes** — Display beside editor or in a new tab
- **Pin Visualizations** — Save snapshots as persistent tabs
- **Fullscreen** — Press `F` for distraction-free viewing

---

## Supported Dialects

MySQL • PostgreSQL • SQL Server • MariaDB • SQLite • Snowflake • BigQuery • Redshift • Hive • Athena • Trino • Oracle • Teradata • Databricks

SQL Server dependency analysis includes subqueries in variable initializers and static procedure bodies. Procedure graphs describe the body's dependencies; creating a procedure does not execute its statements. Unsupported `IF`/`WHILE` control flow uses partial analysis, and dynamic SQL dependencies are not inferred.

Databricks SQL parses through the Snowflake grammar after compatibility rewrites. Tables, joins and write targets are kept; storage options, sampling and time travel are left out of the graph, and time travel is listed on the table node. `MERGE` statements are mapped by a compatibility parser.

---

## Installation

### From VS Code Marketplace (Recommended)

1. Open VS Code
2. Go to Extensions (`Cmd+Shift+X` / `Ctrl+Shift+X`)
3. Search for **"SQL Crack"**
4. Click **Install**

Or install directly: [SQL Crack on Marketplace](https://marketplace.visualstudio.com/items?itemName=buvan.sql-crack)

### Cursor

1. Open Cursor
2. Go to Extensions (`Cmd+Shift+X` / `Ctrl+Shift+X`)
3. Search for **"buvan.sql-crack"** (use the publisher-qualified name for reliable results)
4. Click **Install**

Or install from [Open VSX Registry](https://open-vsx.org/extension/buvan/sql-crack).

### From Source

```bash
git clone https://github.com/buva7687/sql-crack.git
cd sql-crack
npm ci
npm run package
npx @vscode/vsce@3.9.2 package --no-dependencies
```

Install the generated `.vsix` file via **Extensions → ••• → Install from VSIX**.

---

## Usage

### Quick Start

1. Open any `.sql` file
2. Visualize using one of:
   - Click the **graph icon** in the editor title bar
   - Press `Cmd+K, then Q` (Mac) / `Ctrl+K, then Q` (Windows/Linux)
   - Right-click → **"SQL Crack: Visualize SQL Query"**

> Cursor note: Some Cursor builds do not render custom editor-title icons consistently. If the title icon is not visible, run **SQL Crack: Visualize SQL Query** from the Command Palette (`Cmd/Ctrl+Shift+P`) or use the context menu.

### Workspace Analysis

Analyze cross-file dependencies:
- Right-click folder → **"SQL Crack: Analyze Workspace Dependencies"**
- Command Palette → **"SQL Crack: Analyze Workspace Dependencies"**

> **Tip:** Re-open the panel anytime by running the same command from the Command Palette.

---

## Keyboard Shortcuts

### Query Visualization

| Shortcut | Action |
|----------|--------|
| `Cmd/Ctrl + K`, then `Q` | Open visualization |
| `Cmd/Ctrl + Click` on a node | Jump to the node's SQL in the editor |
| `Alt + P` | Open SQL Crack quick actions |
| `Cmd/Ctrl + F` or `/` | Search nodes |
| `Enter` | Next search result |
| `Shift + Enter` | Previous search result |
| `Escape` | Clear selection and fit to screen |
| `C` | Toggle column lineage |
| `L` | Toggle legend |
| `S` | Toggle SQL preview |
| `Q` | Toggle query stats |
| `O` | Toggle hints/optimization panel |
| `H` | Cycle layout (vertical → horizontal → compact → force → radial) |
| `1-5` | Jump directly to a specific layout option |
| `E` | Expand/collapse all CTEs |
| `U` / `D` / `A` | Focus mode: upstream / downstream / all |
| `T` | Toggle theme |
| `F` | Toggle fullscreen |
| `R` | Refresh visualization (re-parse the file) |
| `+` / `-` | Zoom in / out |
| `Cmd/Ctrl + Z` | Undo latest layout change |
| `Cmd/Ctrl + Shift + Z` | Redo layout change |
| `↑` / `↓` | Select the upstream / downstream node |
| `←` / `→` | Cycle sibling nodes at the same depth |
| `[` / `]` | Previous/next query |
| `?` | Show all shortcuts |

### Workspace Graph

| Shortcut | Action |
|----------|--------|
| `Cmd/Ctrl + F` | Focus graph search |
| `Alt + K` | Open Quick Find (all Workspace views) |
| `Enter` / `Shift+Enter` while searching | Next / previous search result |
| `Tab` / `Shift+Tab` | Select next / previous node |
| `Arrow keys` | Select the nearest node in that direction |
| `Enter` on a selected node | Show file tables or trace object lineage |
| `Shift + F10` | Open actions for the selected node |
| `Escape` | Clear search or selection |
| `F` | Toggle focus mode (neighbors only) |
| `U` / `D` | Trace upstream / downstream from the selected node |
| `L` | Toggle legend |
| `R` | Reset view (fit to screen) |
| `?` | Show the legend and shortcuts |

### Lineage View

| Shortcut | Action |
|----------|--------|
| `C` | Show or hide columns on all nodes |
| `L` | Toggle legend |
| `Arrow keys` | Move between columns and trace each one |
| `Enter` on a column | Trace that column |
| `Scroll` | Zoom in/out |
| `Drag` | Pan the view |

### Accessibility

All toolbar buttons have ARIA labels for screen readers. Graph nodes are keyboard-navigable:

| Key | Action |
|-----|--------|
| `Tab` | Focus next node |
| `Enter` / `Space` | Select focused node |
| `Arrow keys` | Navigate between nodes |
| `Escape` | Deselect and return to canvas |

UI transitions and entrance animations also respect `prefers-reduced-motion`.

---

## Configuration

### Core Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `sqlCrack.defaultDialect` | `MySQL` | SQL dialect for parsing |
| `sqlCrack.autoDetectDialect` | `true` | Auto-detect dialect from query content. Disable for single-dialect repos where auto-detection produces false positives. |
| `sqlCrack.viewLocation` | `tab` | Panel location: `beside`, `tab` |
| `sqlCrack.defaultLayout` | `vertical` | Initial SQL Flow graph layout: `vertical`, `horizontal`, `compact`, `force`, `radial`. Layout only; it does not change SQL execution semantics or lineage direction. |
| `sqlCrack.autoRefresh` | `true` | Auto-refresh on SQL changes |
| `sqlCrack.autoRefreshDelay` | `500` | Debounce delay in ms (100-5000) |
| `sqlCrack.gridStyle` | `lines` | Visual canvas background style: `dots`, `lines`, `none` |
| `sqlCrack.nodeAccentPosition` | `left` | Visual-only node accent strip position: `left`, `bottom` |
| `sqlCrack.showMinimap` | `auto` | Minimap visibility: `auto`, `always`, `never`. `auto` shows it only for multi-node graphs. |
| `sqlCrack.colorblindMode` | `off` | Color accessibility mode: `off`, `deuteranopia`, `protanopia`, `tritanopia` |

### Workspace Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `sqlCrack.workspaceAutoIndexThreshold` | `50` | Max files to auto-index (10-500) |
| `sqlCrack.workspaceLineageDepth` | `5` | Default lineage traversal depth (1-20) |
| `sqlCrack.workspaceGraphDefaultMode` | `tables` | Default Graph tab mode: `files`, `tables` |

### Custom File Extensions

| Setting | Default | Description |
|---------|---------|-------------|
| `sqlCrack.additionalFileExtensions` | `[]` | Additional file extensions to treat as SQL (e.g. `.hql`, `.bteq`, `.tpt`, `.dbsql`, `.sql.j2`). With or without the leading dot is accepted and normalized. Compound extensions like `sql.j2` are preserved. |

Files with these extensions will show the SQL Crack icon in the editor title bar and can be visualized like `.sql` files. They are also included in workspace analysis (find files, index), trigger incremental index updates on save/create/delete, and watcher patterns are refreshed when the extension setting changes. Workspace indexing intentionally skips dependency/build folders (`node_modules`, `.git`, `dist`, `build`).

### Custom Functions

| Setting | Default | Description |
|---------|---------|-------------|
| `sqlCrack.customAggregateFunctions` | `[]` | Custom aggregate function names (e.g., `["MY_SUM"]`) |
| `sqlCrack.customWindowFunctions` | `[]` | Custom window function names (e.g., `["MY_RANK"]`) |

### Advanced Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `sqlCrack.advanced.defaultTheme` | `auto` | Theme: `auto`, `dark`, `light` |
| `sqlCrack.advanced.showDiagnosticsInProblems` | `false` | Show SQL Crack hints/errors in VS Code Problems panel |
| `sqlCrack.advanced.showDeadColumnHints` | `true` | Show warnings for unused columns |
| `sqlCrack.advanced.combineDdlStatements` | `false` | Merge consecutive DDL into single tab |
| `sqlCrack.advanced.maxFileSizeKB` | `100` | Max SQL file size before truncation handling (10-10000) |
| `sqlCrack.advanced.maxStatements` | `50` | Max statements parsed per file (1-500) |
| `sqlCrack.advanced.deferredQueryThreshold` | `50` | Query count threshold before SQL Flow compacts non-active query graphs and hydrates them on demand (1-500) |
| `sqlCrack.advanced.parseTimeoutSeconds` | `5` | Parser timeout in seconds (1-60) |
| `sqlCrack.advanced.debugLogging` | `false` | Enable verbose SQL Crack output-channel logs |
| `sqlCrack.advanced.workspaceUxInstrumentation` | `false` | Enable local-only Workspace Graph UX metrics in the SQL Crack output channel; no external telemetry is sent |
| `sqlCrack.advanced.cacheTTLHours` | `24` | Workspace index cache duration in hours. `0` disables index caching, removes the saved index, and forces a rebuild when opening Workspace Dependencies (max 168) |

---

## Troubleshooting

### Common Issues

| Problem | Solution |
|---------|----------|
| **Icon not showing for custom extensions** | In Settings → **SQL Crack** → **Additional File Extensions**, add one item per extension (e.g. .hql, .tpt). With or without a leading dot is fine; the extension normalizes automatically. Reload the window if the icon still doesn’t appear. |
| **Parse error on valid SQL** | Try a different dialect from the dropdown. SQL Crack auto-retries when it detects a stronger dialect match, but some vendor-specific syntax may still require manually switching (PostgreSQL is usually the most permissive fallback). |
| **Graph is slow with large files** | SQL files over 100KB or 50+ statements may be slow. Try visualizing smaller sections by selecting text first. |
| **CTE/Subquery not expanding** | Double-click the node. If it has no children, it may be a simple reference. |
| **Workspace indexing stuck** | Cancel the scan, analyze a smaller folder, and inspect skipped files and parser warnings in the workspace panel or SQL Crack output. Refresh to retry after simplifying an expensive query. `workspaceAutoIndexThreshold` controls the automatic-indexing prompt, not parsing speed. |
| **Columns not highlighting** | Press `C` to open the Column Lineage panel, then click an output column in that panel. |

### Debug Mode

To see detailed logs:
1. Enable `sqlCrack.advanced.debugLogging` in VS Code settings
2. Open **View → Output** and select **SQL Crack** from the dropdown
3. Extension logs appear in the Output Channel as you interact

For lower-level diagnostics you can also open **Help → Toggle Developer Tools → Console** and filter by "SQL Crack".

### Resetting State

If the extension behaves unexpectedly:
1. Run **"Developer: Reload Window"** from Command Palette
2. If issues persist, disable/re-enable the extension
3. For workspace index issues, click **Refresh** in the workspace panel to rebuild. To disable and remove the saved index cache, set `sqlCrack.advanced.cacheTTLHours` to `0`, close the workspace panel, and run **SQL Crack: Analyze Workspace Dependencies** again. Restore the normal TTL afterward if you want cached startup.

Pinned SQL snapshots and panel preferences are stored in VS Code's local workspace state. Use the `×` on a pinned query tab to remove that snapshot; closing its panel alone does not unpin it. Each workspace can store up to 50 pinned snapshots. The entire collection, including SQL and metadata, must fit within 4 MiB when saved as UTF-8 JSON. The workspace index is kept in local workspace state, or in compressed files in the extension's workspace storage when it is large, and is rebuilt when its version, dialect, scope or source files change. No SQL Crack cloud account or server stores this data.

Workspace JSON, Markdown, Mermaid, DOT and SVG exports use project-relative paths so sharing them does not reveal the workspace location or OS user name. SQL names and other report content remain part of the export; review them before sharing.

---

## Analysis Limits

SQL Crack performs static analysis; it does not connect to a database or execute SQL. Unknown schemas, dynamic SQL, wildcard columns, and unsupported syntax can produce incomplete lineage. Parse warnings and partial-result hints identify these limits. Nested CTEs that cannot be flattened without changing scope return a partial visualization rather than inferred bindings. Review the SQL before using a dependency or impact result to make a production change.

| Result or limit | What to expect |
| --- | --- |
| AST analysis | Logical operations and lineage inferred from supported SQL syntax; no runtime plan or timings |
| Compatibility rewrite | A hint identifies syntax rewritten for parser compatibility; some dialect semantics may be omitted |
| Partial fallback | A warning identifies incomplete parsing; regex-derived relationships are best effort |
| SQL Flow defaults | 100 KiB, 50 statements and a 5-second parsing budget; configurable in Advanced settings |
| Workspace analysis | Files above 10 MiB are skipped; extraction runs in cancellable workers with a 10-second per-file deadline |
| Unknown schemas and dynamic SQL | Wildcard expansion and column resolution may be incomplete |
| Custom functions | Settings add classification rules, not new parser grammar. For example, the PostgreSQL parser currently falls back for a custom function with `OVER`; MySQL and Snowflake accept that syntax. |

Workspace parsing runs in bounded background workers. A file that exceeds the analysis timeout is skipped with an error so the remaining files can be indexed. SQL Flow follows the VS Code theme by default; choose an explicit theme in Settings to override it. File reading and visualization are available in Restricted Mode. Filesystem-backed local and remote workspaces are supported; virtual workspaces are not.

## Privacy

- **100% Local** — All processing happens in VS Code
- **No Network Calls** — Your SQL never leaves your machine
- **No Telemetry** — Zero data collection
- **Open Source** — Fully auditable code

---

## Support

SQL Crack supports the latest stable release on VS Code `1.85` or newer. When a Marketplace pre-release is available, it is intended for testing an upcoming version. SQL parsing and optimization guidance are static, best-effort analysis; vendor-specific syntax may use compatibility rewrites or partial fallback results, which are identified in the UI.

For ordinary bugs and feature requests, use [GitHub Issues](https://github.com/buva7687/sql-crack/issues) and include the extension version, VS Code version, selected dialect, reproduction steps, and a minimal redacted SQL sample. Report security-sensitive problems privately as described in [SECURITY.md](SECURITY.md).

See [SUPPORT.md](SUPPORT.md) for environment coverage, saved-data troubleshooting and recovery to a previous release.

---

## Development

```bash
npm install          # Install dependencies
npm run compile      # Build extension
npm run watch        # Watch mode
npm run typecheck    # Type check
npm run lint         # Lint code
```

Press `F5` to launch the Extension Development Host.

### Architecture Overview

```text
src/
├── extension.ts                 # Extension entrypoint, commands, lifecycle
├── visualizationPanel.ts        # SQL Flow webview panel orchestration
├── dialects/                    # Dialect registry/config
├── shared/                      # Cross-layer tokens/utils/messages
│   └── messages/                # Typed host/webview message contracts
├── webview/                     # Browser-side SQL Flow runtime
│   ├── index.ts                 # Webview bootstrap + wiring
│   ├── sqlParser.ts             # Parse orchestrator
│   ├── renderer.ts              # Render orchestrator
│   ├── parser/                  # Extracted parser modules (validation, dialects, hints, statements, extractors)
│   ├── rendering/               # Node/edge/cloud/viewport rendering modules
│   ├── features/                # Export, lineage, theme, minimap, focus, search, metadata
│   ├── interaction/             # Event listeners, drag/zoom/keyboard, pulse/selection
│   ├── navigation/              # Node/table/keyboard navigation helpers
│   ├── panels/                  # Info/stats/sql panel renderers
│   ├── state/                   # Renderer state factories
│   ├── constants/               # Color/theme constants
│   ├── types/                   # Webview runtime types
│   ├── ui/                      # Toolbar/context menu/tooltip/layout/command UI
│   │   └── toolbar/             # Extracted toolbar component modules
│   └── parser.worker.ts         # Off-main-thread SQL parse worker
└── workspace/                   # Extension-host workspace analysis runtime
    ├── workspacePanel.ts        # Workspace panel orchestrator
    ├── scanner.ts               # SQL file discovery/scanning
    ├── indexManager.ts          # Incremental index/cache/watcher
    ├── handlers/                # Message routing + command handlers
    ├── panel/                   # Workspace panel/page/export/stats modules
    ├── lineage/                 # Cross-file lineage graph + analyzers
    ├── extraction/              # Definition/reference extraction pipeline
    ├── graph/                   # Workspace graph build/filter/layout modules
    └── ui/                      # Workspace webview scripts/styles/views
```

**Data Flow**:
1. User opens `.sql` file → `extension.ts` creates `VisualizationPanel`
2. SQL text → `sqlParser.ts` (node-sql-parser) → AST → `FlowNode[]` + `FlowEdge[]`
3. Nodes/edges → `renderer.ts` → SVG with dagre layout (a faster layered layout above 1,000 nodes or edges)
4. User interactions → message passing between webview and extension host

---

## Roadmap

- ✅ **Phase 1** — Core visualization (logical query flow, CTE expansion, fullscreen)
- ✅ **Phase 2** — Developer productivity (quality warnings, column lineage, cloud panels)
- ✅ **Phase 3** — Performance analysis (filter pushdown, join order, anti-pattern detection)
- ✅ **Phase 4** — Workspace analysis (cross-file lineage, dependency graph, 3 view modes)
- ✅ **Phase 5** — Polish & accessibility (keyboard navigation, ARIA labels, cancellable indexing)
- ✅ **Phase 6** — Large-file modular refactor (parser/renderer/workspace UI split into focused modules)
- ✅ **Phase 7** — Export preview with PDF support

The 1.0 release focuses on accurate analysis, responsive workspace indexing, accessible navigation, secure local processing, and reproducible packaging. `1.1.0` adds the Databricks SQL dialect. See [CHANGELOG.md](CHANGELOG.md) for each release and [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md) for publication gates.

`0.9.0`: Security & reliability hardening — production dependency upgrades (`npm audit --omit=dev` reports 0 advisories), cryptographically strong CSP nonces and collision-free pin/tab IDs, stricter HTML-attribute / DOT / Mermaid export escaping, source-scoped auto-refresh and cursor-follow, a workspace index cache keyed by scope/dialect/config, and a non-blocking parser-worker timeout.

`0.7.0` shipped on `2026-03-23`: Web Worker parsing (off-main-thread for large files) and architecture debt remediation (pure computation extraction, fake DOM testing, integration test coverage) are now part of the released baseline.

---

## Contributing

Contributions are welcome!

1. **Fork** the repository
2. **Create** a feature branch (`git checkout -b feature/amazing-feature`)
3. **Commit** your changes (`git commit -m 'Add amazing feature'`)
4. **Push** to the branch (`git push origin feature/amazing-feature`)
5. **Open** a Pull Request

### Reporting Issues

Found a bug or have a feature request? [Open an issue](https://github.com/buva7687/sql-crack/issues) with:

- Clear description of the problem/feature
- Steps to reproduce (for bugs)
- SQL query example (if applicable)
- VS Code and extension version

---

## License

MIT License — see [LICENSE](LICENSE) for details.

---

## Acknowledgments

- [JSON Crack](https://jsoncrack.com/) — Visual inspiration
- [node-sql-parser](https://github.com/taozhi8833998/node-sql-parser) — SQL parsing
- [dagre](https://github.com/dagrejs/dagre) — Graph layout
- [jsPDF](https://github.com/parallax/jsPDF) — PDF export generation

---

<p align="center">
  Made with SQL for the SQL community
</p>
