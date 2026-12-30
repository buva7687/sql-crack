# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.1] - 2026-12-29

### Fixed

- **Databricks `LATERAL VIEW` navigation**: Cmd/Ctrl+click on a `LATERAL VIEW` or `LATERAL VIEW OUTER` join node now jumps to its clause. These nodes had no source line, and in queries that mixed them with regular joins they took the next `JOIN`'s line, so the joins after them jumped to the wrong line or nowhere. Lateral views inside CTE bodies are covered too.
- **Backslash-escaped quotes in SQL Flow preprocessing**: Queries with backslash-escaped single quotes (such as `'it\'s'`) before nested CTEs or Snowflake `QUALIFY` clauses now keep their real source tables instead of misreading the following SQL in MySQL, MariaDB, BigQuery, Snowflake, Databricks, Hive, and Redshift.
- **Snowflake columns dropped before `FROM`**: A quoted name or literal at the end of a select list no longer makes the column before it disappear. `SELECT id, "name" FROM t` showed only `name`, because the comma was mistaken for a trailing comma and removed.
- **"Similar subqueries" hint**: Subqueries that read different tables are no longer reported as similar when the names are quoted (`"orders"` and `"refunds"`), share a schema (`sales.orders` and `sales.refunds`), or contain characters such as `-`, `$` or accented letters.
- **Teradata `CREATE TABLE` with quoted names**: Column lists containing types such as `DECIMAL(10,2)` and schema-qualified `CREATE TABLE ... AS` statements now parse fully instead of falling back to a partial graph.
- **Double-quoted CTE names in bulk statements**: When a bulk statement's query can only be approximated, CTEs with double-quoted names are no longer drawn as source tables.
- **Dialect detection with quoted backticks**: Backticks inside a double-quoted or bracketed name (``"`col`"``) no longer count as MySQL syntax when the dialect is auto-detected.
- **Dialect detection on very large scripts**: Scripts of several megabytes with a long quoted name, comment or unterminated quote no longer occasionally stop auto-detection with a stack overflow.
- **Impact report export buttons**: The Markdown and JSON buttons now match the other buttons in the report instead of showing as plain browser buttons.
- **Dependency advisory**: Updated minimatch to 11.0.25 in the development and release tooling to address GHSA-p9q2-3w37-w9wr. The packaged extension does not include it.
- **Test timing lint rule**: `local/no-wall-clock-timing` now also catches timing through a helper parameter (`elapsedSince(t0)`), a closure written before `beforeEach` sets its start, a start that a branch might overwrite, and `new Date()` readings. Fixture date math such as `Date.now() - DAY` and `new Date('2024-01-01').getTime()` stays allowed.

### Changed

- Unified dialect SQL lexing rules in `DialectProfile`, removed duplicate comment/string maskers and remaining unused SQL Flow/Workspace code, and wired UI component disposers into webview teardown. No intended behavior change for valid queries.

## [1.1.0] - 2026-12-17

### Added
- Databricks SQL dialect, with Spark aliases, in SQL Flow and Workspace extraction. Covers three-part Unity Catalog names, backtick identifiers, Delta tables (`USING DELTA`, table options, complex column types, identity columns), `MERGE` with `UPDATE SET *` / `INSERT *` / `WHEN NOT MATCHED BY SOURCE`, `INSERT OVERWRITE` and `REPLACE WHERE`, time travel (shown on the table node), `LEFT SEMI` / `LEFT ANTI` joins, `LATERAL VIEW`, `GROUP BY ALL`, `SELECT * EXCEPT`, streaming tables, materialized views, pipeline expectations, `read_files` and other table functions, and maintenance commands such as `OPTIMIZE` and `VACUUM`.
- Automatic detection of Databricks SQL, and a hint to switch to Databricks when its syntax appears under another dialect.

### Fixed
- Update DOMPurify, Terser and minimatch to address dependency advisories. Upgrade ESLint to remove the affected legacy glob dependency.
- Include scalar subqueries in T-SQL variable initializers in SQL Flow and Workspace dependencies. Parse static procedure bodies around transaction commands without losing read/write roles or source locations; unsupported IF/WHILE control flow now reports partial analysis.
- Keep large SQL Flow graphs responsive with a faster layered layout above 1,000 nodes or 1,000 edges, preserving layout direction, node spacing and cycles and keeping each table next to the join that uses it.
- Reduce Workspace worker transfers and cached indexes by omitting unused query input/output summaries while retaining column lineage. Reuse column-flow adjacency maps until the graph is rebuilt.
- Remove complete file URIs before embedded workspace paths in portable exports, including Windows UNC paths.
- Keep all SQL grammar parsing out of the Workspace lineage fallback on the extension host. Recover CTE declaration names without an unbounded grammar call.
- Preserve PostgreSQL quoting and array syntax when stripping comments, while applying MySQL and SQL Server quote rules only in their dialects.
- Parse SQL Server `CREATE VIEW` and `CREATE OR ALTER VIEW` in SQL Flow and Workspace, including column lists, `SCHEMABINDING` and CTEs. Views without `*`, expressions or aliases were dropped from Workspace without a warning. Triggers, `WITH ... INSERT ... VALUES` and `WITH ... INSERT ... OUTPUT` that the SQL Server grammar cannot read are now reported as partial.
- Link each `WITH ... INSERT` target in a SQL Server procedure body to its own sources. A later INSERT could be shown as fed by an earlier query.
- Preserve data statements after T-SQL session commands without semicolons or line breaks, parse T-SQL WITH ... INSERT, and visualize queries wrapped in EXPLAIN.
- Correct BigQuery DELETE targets and UPDATE FROM sources (including trailing semicolons and EXPLAIN-wrapped queries), PostgreSQL ONLY relations, scalar subquery sources in DML (including INSERT/REPLACE ... SET, ON DUPLICATE KEY UPDATE, and PostgreSQL/SQLite ON CONFLICT ... DO UPDATE SET/WHERE) and CASE, T-SQL procedures starting directly with DDL statements, Workspace REPLACE INTO, and additional ALTER VIEW, ARRAY and CREATE TABLE LIKE dependencies.
- Restore performance hints for function-wrapped WHERE columns and IN, EXISTS and NOT IN subqueries using the parser's current AST shapes.
- Avoid quadratic scans in Databricks compatibility rewrites, dialect detection, infix operator checks and PostgreSQL dollar-quote detection.
- Disable and remove saved Workspace indexes when the cache TTL is zero, reject invalid view-location messages, and use project-relative paths in Workspace JSON, Markdown, Mermaid, DOT and SVG exports.
- Update the development-only cross-spawn dependency to address its Windows command-injection advisory.
- SQL Flow: Keep MERGE keywords inside literals and CTEs from changing the statement, source, or action shown in the graph.
- Workspace Impact: Return to a fresh form and follow direct and transitive column dependencies.
- Preserve quoted MERGE source identities and navigate to the correct USING relation when CTEs read same-named tables.
- Workspace: read MERGE sources with the full parser, including quoted names, leading CTEs and subqueries in USING and WHEN. MERGE statements handled by this path no longer produce fallback warnings. A column named `merge` no longer creates a false write.
- Preserve identifiers named `variant` and comparison expressions when rewriting Databricks complex types.
- Keep Databricks semi/anti joins and time-travel details attached to the correct query and relation, including embedded INSERT queries. Exclude right-side semi/anti columns and `SELECT * EXCEPT` columns from wildcard lineage.
- Parse Databricks `DELETE` statements in SQL Flow. They fell back to a partial graph.
- Trace backtick column names in Databricks without treating a same-spelled string literal as a column. Preserve escaped quotes in column names.
- Connect tables read by Databricks `CACHE [LAZY] TABLE t [AS] SELECT ...` to the cached table in Workspace Dependencies and Lineage. Navigate to the original CACHE statement. A plain `CACHE TABLE t` remains a session command.
- Keep lambda parameters out of column lineage, Workspace transformations and indexing hints. Preserve real inputs inside lambda bodies, including Trino lambda expressions.
- Keep Databricks semi and anti join types when a `REPLACE WHERE` predicate contains a subquery. They were shown as inner joins.
- Parse Databricks `CREATE GLOBAL TEMPORARY VIEW`, and define global temporary views and tables in Workspace. `CREATE GLOBAL TEMPORARY TABLE` definitions in other dialects now navigate to their own line.
- Show the target table of Databricks pipeline `APPLY CHANGES INTO target FROM source` as written, and its source as read, in SQL Flow and Workspace.
- Parse Databricks columns named `regexp` or `rlike`. Only the `RLIKE` and `REGEXP` operators are rewritten.
- Keep Databricks rewrite time linear on files with many unclosed parentheses.
- Auto-detect Databricks for SQL whose only dialect signals are shared Hive and Databricks syntax, such as `LATERAL VIEW` with a `LEFT SEMI JOIN`. The Hive grammar cannot parse these.
- Ignore INSERT text inside CTE string literals when naming query tabs.
- Apply a qualified star exclusion such as `* EXCLUDE (a.id)` only to relation `a` in wildcard lineage. Snowflake previously dropped that column from every joined relation.
- Apply qualified star exclusions per relation in dead-column hints. `* EXCLUDE (a.id)` no longer marks `id` dead in other joined CTEs, and no longer treats `a` as an excluded column or the excluded `a.id` as a use.
- Show the full `catalog.schema.table` name for three-part `CREATE TABLE` and `CREATE VIEW` targets. They were labelled `catalog.table`.
- Stop describing semi and anti joins as outer joins in SQL Flow.
- Show `WITH ... INSERT OVERWRITE` as an overwrite of its target in Databricks and Hive. Hive previously fell back to a partial result. A query that has to be approximated no longer lists its CTE names as source tables.
- Read the target of `MERGE WITH SCHEMA EVOLUTION INTO`, and show the columns that a `LATERAL VIEW` generates on its table-function node.
- Label query tabs for streaming tables, materialized views, `INSERT OVERWRITE` and `WITH ... INSERT` by their target table.
- Preserve symbolic Databricks CREATE targets in Workspace and show typed timestamp literals and version parameters in time-travel details.
- Keep quoted relation names distinct in qualified Snowflake star exclusions. Excluded columns remain eligible for dead-column hints when a later CTE contains a WHERE or JOIN.
- Rebuild Workspace indexes on upgrade so unchanged SQL files pick up the revised analysis.
- Treat `->` as a lambda only in dialects that have lambdas. A PostgreSQL, MySQL, SQLite or Redshift JSON `->` inside `EXISTS (...)` no longer removes its column from indexing hints.
- Workspace: parse Databricks and Snowflake `DELETE` statements without a fallback warning, and list the columns their subqueries read.
- Workspace: show subquery column names instead of `[object Object]` in PostgreSQL, Redshift, Oracle, Trino and BigQuery.
- Workspace: record Databricks `COPY INTO` as a write to its target. `FILEFORMAT` was listed as a source table.
- Keep columns generated by Databricks `LATERAL VIEW` out of the base table's Workspace column list and out of indexing hints.
- Preserve SQL after escaped quotes and comment-like text inside quoted identifiers. Keep PostgreSQL array expressions and SQL Server bracket identifiers distinct in the partial parser.
- Skip oversized Workspace files even if they grow after the initial size check or exceed the limit when read through the editor's decoding fallback.
- Include dependencies reached through shorter routes when applying Workspace lineage depth limits. Preserve converging, parallel and cycle-closing edges in flow results and lineage export counts.
- Recover from idle Workspace parser failures and exits, reject malformed parser responses, and cancel pending analysis immediately when the client is disposed.
- Calculate SQL Flow metrics on deep and wide graphs without exceeding JavaScript call-stack or function-argument limits.
- Apply the undo-history limit when restoring SQL Flow layouts, preserve the selected snapshot when trimming, and retain existing history if restoration fails during serialization.

### Changed
- Exercise export-preview races, failure escaping, focus restoration, Workspace export controls and real PNG rasterization in the extension-host browser smoke test.
- Bound Workspace lineage traversal caching by both result count and retained graph items. Large results remain complete without being retained in the cache.
- Avoid repeated full edge scans when locating impacted objects, and use linear node-membership lookups in column-lineage fallbacks.
- Wait for the complete Tests workflow to pass before building a release, and check parser scaling by work done instead of elapsed time so slow CI runners no longer fail correct code.
- Remove unused SQL Flow and Workspace code, including Workspace message handlers the panel never used, and share the HTML-escaping, executable-SQL and table-key helpers that were copied between modules. Behaviour is unchanged.

## [1.0.2] - 2026-11-24

### Fixed
- Honor BigQuery `* EXCEPT` and Snowflake `* EXCLUDE` (including quote-sensitive Snowflake aliases and declared CTE column lists) in SQL Flow wildcard lineage, `UNION` column-count checks, and dead-column hints, while leaving BigQuery `* REPLACE` unexpanded.
- Navigate schema-qualified and quoted SQL Flow `SELECT INTO` write targets to their `INTO` line instead of `FROM` or earlier string literals.
- Keep quoted CTE bindings and `CROSS`/`NATURAL` join detection intact when queries reference keyword-named or prefixed columns such as `b.offset`, `src.select`, or `$select`.
- Resolve recursive self-references for later CTEs in `WITH RECURSIVE` clauses and parenthesized Snowflake `UNION` branches, and avoid repeated tokenization during dead-column detection on large CTE chains.
- Stop listing a later `WITH RECURSIVE` CTE, or a Snowflake / SQLite CTE with a parenthesized recursive `UNION` branch, as an external table in the Workspace graph.
- Resolve quoted SQL Flow column qualifiers to their source tables and keep case-distinct aliases attached to separate self-join instances.
- Navigate Workspace SELECT INTO definitions to their statement after leading comments.
- Parse SQL Server escaped bracket identifiers such as `[weird]]name]` in write targets, source tables and columns without inventing partial-graph reads.
- Keep quoted CTE bindings separate from physical relations, expand unquoted qualified stars regardless of case, and preserve quoted alias identities in wildcard lineage.
- Stop reporting columns selected through a quoted alias star as dead columns.
- Show CROSS and NATURAL joins correctly while preserving explicitly quoted keyword aliases.
- Exclude CTE references from Tables Used and repeated physical-table access hints.
- Keep qualified physical relations separate from same-named CTEs and respect declaration order in nonrecursive WITH clauses. Recursive CTEs written without the RECURSIVE keyword still resolve their self-reference in Snowflake, SQLite, SQL Server, and Oracle.
- Expand known CTE wildcard projections before mapping UNION outputs. Preserve explicit lineage where column positions are known.
- Show table writes for parsed PostgreSQL and SQL Server SELECT INTO statements, display Athena UNNEST aliases correctly, and preserve hash comments in formatted MySQL-family SQL.
- Stop recommending removal of intermediate columns used through qualified stars, later UNION branches, derived-table projections, consecutive JOIN conditions, or scalar subqueries inside a CTE.
- Keep editor cursor follow working on a stale SQL Flow panel when auto-refresh is off.
- Parse SELECT INTO with a schema-qualified target, and PostgreSQL TEMP, UNLOGGED, or TABLE modifiers, and show the written table.
- Stop flagging CTE columns used only as table-function arguments, and unnamed expressions, as dead columns.
- Treat an unquoted case change of a joined relation inside a PostgreSQL CTE as unchanged in Compare.
- Format `#` as SQL in the SQL preview unless the dialect uses hash comments.
- Stop listing a recursive CTE written without the RECURSIVE keyword as an external table in the Workspace graph for Snowflake, SQLite, and Oracle.
- Avoid repeated prefix scans in dense statement batches and repeated scans during OPENJSON error recovery.
- Keep edges and minimap markers aligned when changing layouts or moving nodes in SQL Flow. Fit to View restores the full graph after zooming into a node.
- Keep cursor and column-lineage highlights as offscreen nodes come back into view. Resolve editor cursor motion against the new statement ranges when a refresh finishes.
- Clear stale clause and lineage overlays when SQL Flow changes queries or encounters an error. Clear SQL Preview when its source is empty.
- Detect nested graph changes and distinguish quoted relation names in Compare. Allow Tab and Shift+Tab to leave the graph.
- Save the displayed export preview, preserve transparent backgrounds, and include expanded CTE and subquery diagrams in export bounds.
- Run SQL Flow parsing in its background worker again. The worker never started inside VS Code, so every parse ran on the panel's own thread, where a slow query froze the panel and the parse timeout could not stop it.
- Keep saving a pinned SQL Flow tab's layout, zoom and toggles after you refresh it.
- Jump to the correct source line when you click a node in a pinned tab made from a later statement in a file or from a selection. Pins created before this version still jump relative to the top of the file.
- Keep a pinned tab's "Pinned" time when you reopen it.
- Accept `sqlCrack.defaultDialect` values in any letter case, plus common names such as `postgres` and `mssql`; an unrecognised value now falls back to MySQL instead of failing every parse.
- Clamp `sqlCrack.autoRefreshDelay` (100–5000 ms) and `sqlCrack.advanced.cacheTTLHours` (0–168) to their documented ranges when settings.json holds a value outside them.
- Show Problems diagnostics only for editor documents, not for the copies VS Code opens in diff and source-control views.

### Changed
- Limit pinned SQL Flow tabs to 50 per workspace (4 MB of SQL in total). Pinning past the limit shows a message instead of growing workspace storage without bound.

### Removed
- Unused internal code: unreferenced renderer and layout helpers, message handlers nothing sent to, and the obsolete `.vsixignore` file. `noUnusedLocals` is now enforced for source files.

## [1.0.1] - 2026-11-16

### Fixed
- Keep explicit column lineage beside wildcard projections and map compound outputs when their positions are known.
- Preserve quoted CTE bindings and normalized CTE targets throughout Workspace column lineage, invalidating older cached analyses.
- Keep EXCEPT/INTERSECT filtering inputs as table dependencies without treating them as output value sources, and retain parenthesized UNION DISTINCT arms.
- Parse compound CREATE VIEW bodies in Workspace analysis and omit uncertain wildcard column mappings instead of inventing output ordinals.
- Connect CTE references in every compound-query branch and include parenthesized UNION contributors in SQL Flow column lineage.
- Apply dead-column hint settings consistently to Compare baselines.
- Apply global set-operation sorting and row limits after the merge, and preserve EXCEPT associativity, dialect precedence and supported parenthesized operands.
- Preserve schema-qualified and quoted identities in Workspace column lineage and tracing.
- Include column contributors from every UNION branch in Workspace lineage.
- Preserve each query's saved viewport when switching away during deferred hydration.
- Honor disabled dead-column hints for nested nodes and deferred/recovered query results.
- Keep the SQL Flow minimap from covering the last nodes after fit-to-view, such as the Result node in the horizontal layout.
- Keep the Performance Hints panel hidden after you hide it with **O**, instead of showing it again when the graph re-renders after a settings change or a CTE is expanded or collapsed.
- Fit the Workspace lineage graph above its zoom controls, overview box and legend, and allow fits below 30% for large graphs.
- Keep SQL Flow fit-to-view clear of the Query Stats panel at regular panel widths, by fitting the graph above or beside it.
- Stop SQL Flow **Zoom out**, the mouse wheel and pinch from zooming in after fitting a large graph below 20%.
- Clear the SQL Flow search highlights and result count when you delete the search text, as Escape already did.
- Reserve space for an always-visible SQL Flow minimap when fitting graphs in narrow panels.
- Include every graph node and edge in SVG, PNG, PDF and clipboard captures when viewport virtualization is active.
- Use the current graph for minimap clicks and drags, including when the minimap first appears automatically.
- Allow Workspace Graph fit-to-view and zoom-out below the old 30% floor.
- Ignore late Workspace navigation responses while preserving independent Impact form and report requests.
- Search the complete SQL Flow graph, including nodes outside the virtualized viewport, and restore match highlights as nodes return to view.
- Preserve focus dimming and zoom-to-node visibility when virtualized nodes and edges are redrawn.
- Resolve SQL Flow column sources within each SELECT branch and merge UNION output lineage by column position, preserving distinct aliases and table instances.
- Distinguish repeated table and operation instances in Compare, so added self-joins and removed instances receive the correct highlights and ghost nodes.
- Reject obsolete Workspace analysis completions before they change host navigation state, preventing old Lineage details or Impact reports from returning after newer navigation.

### Security and release tooling
- Update transitive development dependencies to clear npm audit findings in the build and test toolchain.

## [1.0.0] - 2026-10-22

### Fixed
- Preserve correct lineage across self-joins, repeated output names, per-file/per-statement CTE scopes, and mixed supported/unsupported statements.
- Decline nested CTE rewrites that could change bindings and clearly mark the result as partial.
- Apply custom aggregate/window functions in the webview parser worker and during configuration updates.
- Activate configured SQL file extensions without first opening a `.sql` file; recognize `.sql` files with other language IDs.
- Package walkthrough illustrations and show a useful partial card for unsupported CREATE TABLE syntax.
- Open export dialogs beside the SQL source or workspace and bound persisted panel state.
- Preserve the lineage panel and selected output when refreshing the same query.
- Treat a table joined to itself under distinct aliases as an informational hint rather than recommending removal of an intentional self-join. Separate UNION branches, CTEs and subqueries that read the same table still report a repeated scan.
- Keep the large-workspace **Start Analysis** choice in the panel, avoiding a notification that remains after analysis starts.
- Restore large workspace indexes from compressed extension storage instead of rebuilding them on each open.
- Stack statistics and hints in narrow SQL Flow panels and restore their saved widths when the view widens.
- Keep the SQL Flow minimap off the Performance Hints panel: it moves up when the panel reaches it, a minimap set to `always` stays visible in narrow panels that have room for it, and changing `sqlCrack.showMinimap` applies without re-running the query. Fit-to-view uses the larger free area around stacked panels instead of always squeezing the graph beside them.
- Return keyboard focus to the Export button when the export preview closes, name the Workspace panel's close button for screen readers, and raise muted text to at least 7:1 in the Workspace panel under high-contrast themes.
- Keep Tab and Shift+Tab inside Export Preview while controls change, and raise SQL Flow muted-label contrast in high-contrast themes, including live theme changes.
- Match hint severity labels, function badges, loading cards and clause-popup text to light and dark themes, including live high-contrast changes.
- In the SQL clause popup shown for a clicked edge, pick white or near-black badge text by contrast, name the close button for screen readers, and keep the popup above the legend bar.
- Use the current theme background on the Workspace loading, empty and manual-analysis pages, and render keys in the walkthrough as code instead of literal backticks.
- Stop repeating the joined table's name or alias as a third line on SQL Flow join nodes; the joined table already appears as its own node feeding the join.
- Save SQL Flow Mermaid exports through the VS Code save dialog beside the SQL file, like PNG, SVG and PDF, instead of a browser download into Downloads.
- Show **Visualize SQL Query** in the Explorer context menu for the clicked file's type rather than the active editor's, so a configured extension such as `.hql` gets the item and unrelated files do not. `.sql` and configured extensions of up to six letters match in any letter case, such as `.Sql` or `.Hql`; longer configured extensions match in lower case, upper case or with a capital first letter.
- Open files from the Workspace graph when the workspace is a drive or filesystem root such as `D:\` or `/`.
- Give the query-tab navigation buttons, query tabs (with their Q number and parse status), the Copy table names button and the SQL clause popup accessible names, so screen readers no longer announce glyphs such as ⏮ ◀ ▶ ⏭.

### Changed
- Default to the VS Code theme and use **Cmd/Ctrl+K, then Q** for Visualize SQL Query. Existing custom keybindings and explicit theme settings remain available.
- Parse workspace files and optional Problems diagnostics in background workers with cancellation, deadlines and memory limits; ignore diagnostics from superseded document versions.
- Reduce the webview bundle by excluding unused jsPDF HTML-rendering dependencies; preserve PDF graph export.
- Refresh repeated visualizations without rebuilding the same document's webview, and embed bootstrap SQL once.
- Improve keyboard and screen-reader controls for collapsible panels and hide development metrics unless instrumentation is enabled.

### Security and release tooling
- Update dependency tooling, enforce full dependency audits in the release build and report them as a separate CI job, pin VS Code types to the minimum supported API, and isolate release credentials from install/test/build steps.
- Declare Restricted Mode support, document static-analysis limits and private vulnerability reporting, and include third-party license notices.
- Test installed VSIX activation, packaged assets and worker responsiveness on VS Code 1.85 and stable on Linux, macOS and Windows, with Restricted Mode checks on stable.
- Update DOMPurify to 3.4.17 for three advisories published before release. It is an optional jsPDF dependency that the extension does not bundle, but the production and full dependency audits gate the release.
- Keep LF line endings in every checkout with `.gitattributes`, read sources line-ending-independently in source-reading tests, and run the unit tests on Windows in CI.

## [0.9.4] - 2026-10-01

### Added

- **Release channel metadata**: Added explicit stable/pre-release metadata. Version 0.9.4 is configured to publish as stable on GitHub, the VS Code Marketplace, and Open VSX. Targeted retries recover the channel from the requested tag, while older tags remain stable by default.
- **Support policy**: Documented the supported stable release, VS Code baseline, best-effort parser contract, and the information needed for actionable issue reports.

### Changed

- **Workspace Graph primary actions**: Enter and double-click now follow the node's advertised primary action: file nodes switch to Tables mode and show objects from that file, while table/view/CTE/external nodes open their lineage. Context-menu wording now matches the selection panel.
- **Release toolchain**: Release CI now runs on Node 22, validation covers Node 20 and Node 22, Marketplace/Open VSX commands pin current publisher versions without adding them to the extension dependency tree, and the parser memory gate explicitly runs garbage collection so it measures retained memory rather than arbitrary heap timing. Release CI also requires a valid dated changelog entry for the version being published.
- **Webview bundle budget**: The production performance budget now uses an exact 4 MiB threshold. This keeps warnings meaningful while reflecting the intended binary-size limit for the CSP-constrained parser bundle.
- **VSIX contents**: Removed legacy ignore metadata and test TypeScript configuration from the packaged extension while retaining the new support policy.

### Fixed

- **Production dependency advisory**: Updated the pinned DOMPurify release to 3.4.16, clearing the remaining production dependency audit finding.
- **Workspace self-joins and graph paths**: Qualified columns stay with their own table alias in a self-join. Switching graph modes clears saved path endpoints, and a rebuilt graph rejects endpoints whose nodes are absent.
- **Pinned tabs menu**: The Pins button appears when the first pin is created, and its dropdown follows later pin and unpin updates without reopening SQL Flow.
- **Deferred query restoration**: Closing SQL Flow while a saved query is still hydrating no longer overwrites its saved layout and viewport with defaults.
- **Dialect guidance**: Three-part table names no longer select Snowflake on their own. Warnings for Oracle-compatible functions, JSON `->>`, and `=>` named arguments return for selected unsupported dialects while remaining quiet where the syntax is valid.
- **Clustered graph positions**: Theme and appearance refreshes retain dragged positions for visible nodes and collapsed clusters. Expanding or collapsing a cluster still triggers layout in horizontal, compact, force, and radial modes.
- **Background query failures**: Query tabs refresh their error status when deferred parsing fails after switching to another query, keeping the tabs consistent with the batch counts and error badge.
- **Literal declaration text in fallback parsing**: SQL-looking declarations inside strings or quoted identifiers no longer hide real `SELECT ... INTO` table targets such as `archive`.
- **File-to-table navigation race**: Replaced the webview timer-based mode switch/search sequence with one host-side command that applies mode, search, and view state atomically before rebuilding the graph.
- **Index trust status**: Invalid, missing, or implausibly future index timestamps are shown as an unknown/stale age with refresh guidance instead of being labeled fresh.
- **Workspace indexing and extraction reliability**: Prevented queued file updates from deadlocking and kept large workspaces idle after indexing is declined, so the first save cannot launch an unrequested full scan. Once a build is authorized, its watcher starts with the initial scan so edits made during that scan are queued and reconciled. Function argument, CASE, and nested-expression AST shapes are normalized during reference extraction, eliminating parser fallbacks and phantom table references. A failure in a later statement now discards earlier AST output before whole-file regex fallback, and schema extraction reads inline and table-level foreign keys, including composite keys.
- **Dialect parsing and statement boundaries**: Preserved Oracle CTAS queries whose SELECT list begins with a function call, accepted PostgreSQL interval qualifiers, split SQL Server `GO` batches, recovered from unmatched closing parentheses, and kept Oracle `(+)` text inside string literals unchanged. Fallback extraction no longer treats `FROM` delimiters inside `EXTRACT`, `SUBSTRING`, `TRIM`, `POSITION`, or `OVERLAY` as table references, including when their arguments contain parenthesis characters in string literals.
- **Quoted statement boundaries and temp tables**: The splitter treats bracket identifiers as quoted content only for SQL Server, including escaped `]]`, and applies the selected dialect while validating statement counts. Backslash-escaped strings remain intact for MySQL, MariaDB, BigQuery, Snowflake, Hive, and Redshift, while PostgreSQL standard strings cannot merge later statements. Already-delimited `[#temp]`, `"#temp"`, and backtick temp names are preserved instead of being nested inside another quote pair.
- **SQL rendering and dialect detection**: CAST targets such as `VARCHAR(10)` and `DECIMAL(10,2)` render from parser-specific AST shapes instead of `[object Object]`. Named bind parameters no longer trigger Snowflake detection, and repeated nodes at a flow-depth boundary are emitted once.
- **Parse timeout setting in the parser worker**: `sqlCrack.advanced.parseTimeoutSeconds` now controls the worker execution watchdog and the worker's own per-query AST timeout. Previously both stayed at 5 seconds, so raising the setting (as the timeout message advises) had no effect.
- **Statement line ranges**: Statement start lines now come from the splitter's source offsets instead of re-matching statement text against source lines. A trailing comment after `;` or two statements on one line no longer shift every later statement's line range, node lines, click-to-source target, cursor-follow, and diagnostics. A comment trailing the previous statement on its line (`SELECT 1; -- note`) is no longer attached to the next statement, so query ranges do not overlap; comments on their own line still belong to the statement below them.
- **MySQL `DELIMITER` blocks**: Custom delimiters take precedence over comment and dollar-quote detection, so `END //` and `END $$` (with a space or newline before the delimiter) split stored-procedure scripts into separate statements instead of merging the rest of the file.
- **Procedure splitting after comments and qualified ends**: MySQL `DELIMITER` directives work after leading comments, and `$$` no longer hides later workspace definitions or references in MySQL and MariaDB scripts. T-SQL `@end` variables and qualified `END CASE`, `END REPEAT`, and `END FOR` no longer break procedure boundaries.
- **Escape and Fit to view no longer reload the visualization**: Escape, the ⊡ toolbar button, the context menu's Reset view, and the breadcrumb root fit the graph again instead of re-parsing the file, which had reset the active query, node positions, and undo history. `R` and the command bar's Refresh Visualization keep the explicit re-parse, and an Escape already consumed by an overlay no longer also clears graph state.
- **PostgreSQL `#` operators**: The statement splitter and workspace reference/schema extraction treat `#` as a line comment only in MySQL, MariaDB, and BigQuery, so the PostgreSQL `#` (XOR) operator no longer hides the rest of the line from the workspace graph. Lineage CTE discovery follows the workspace dialect as well, so a CTE declared later on the same line as a PostgreSQL `#` or a `'\'` literal is no longer omitted. The JSON path operators `#>` and `#>>` are never masked as comments in any dialect, so PostgreSQL JSON queries no longer merge with the next statement or produce false Cartesian-product hints, and `#>` again counts toward PostgreSQL dialect detection.
- **Backslashes in string literals**: Workspace masking honours `\` escapes only for dialects that support them (MySQL, MariaDB, BigQuery, Snowflake, Hive, Redshift, and PostgreSQL `E'...'` strings). A literal such as `'\'` in PostgreSQL, SQL Server, Oracle, or Teradata files no longer hides every later table reference and definition from the workspace graph.
- **Multi-table UPDATE and DELETE targets**: In MySQL `UPDATE a JOIN b ... SET a.x = b.y` (and the comma form), only tables named in `SET` are write targets; an unqualified `SET col = ...` keeps the primary table as a target, since the column's owner cannot be determined without a schema. In `DELETE t FROM a t JOIN b ...`, only the listed tables are deleted from. Joined tables are recorded as reads, so workspace lineage and impact analysis include the `b → a` table and column edges, and SQL Flow shows the source table instead of a second target.
- **IN / BETWEEN expressions**: CASE conditions, column expressions, and aggregate details render `status IN (a, b)` and `x BETWEEN 1 AND 5` instead of `[object Object]`.
- **Column lineage through JOINs**: Column flows that pass through a JOIN node now continue to their source table instead of stopping at the join.
- **Inline diagnostics for node hints**: Hints tied to a node (for example Unused CTE) no longer add the statement offset twice, so squiggles in later statements land on the node's line instead of further down the file.
- **SQL Server statement limit**: `sqlCrack.advanced.maxStatements` counts `GO`-separated batches the same way parsing splits them, so SSMS-style scripts without semicolons respect the limit.
- **Session Setup and Schema Changes nodes**: Merged session and DDL nodes are anchored to the file lines of their commands, so click-to-source and cursor-follow no longer jump to line 1.
- **Regex fallback tables**: The fallback parser ignores table keywords inside quoted text (single- and double-quoted strings or identifiers, backtick and bracket identifiers) and skips `FOR UPDATE`, `ON DUPLICATE KEY UPDATE`, and `ON UPDATE CASCADE`, removing phantom tables such as `SKIP` and `CURRENT_TIMESTAMP`. It also applies the dialect's `#` comment rule, so PostgreSQL `#` operators and Redshift `#temp` tables are kept.
- **Teradata CTAS columns**: `CREATE TABLE x AS (SELECT ...) WITH DATA` no longer gains a bogus `SELECT` column when a file falls back to regex schema extraction.
- **RENAME TABLE labels**: Renamed tables show `old → new` instead of `[object Object],[object Object]`.
- **Workspace file watcher under build/dist parents**: Incremental updates apply the `node_modules`/`.git`/`dist`/`build` ignore rule relative to the workspace folder, like the initial scan. Workspaces located under a folder such as `~/build/<repo>` no longer ignore every edit after the first index.
- **Closing the Workspace panel during setup**: Closing or re-scoping the panel while it is still counting files or loading the cache no longer fails the command with "IndexManager has been disposed", and a failed "Trace in workspace lineage" is logged instead of surfacing as an unhandled rejection.
- **Dialect changes in declined workspaces**: Changing the dialect no longer starts an unprompted full scan when indexing was declined or has not been started; the dialect is recorded for the next explicit build.
- **Stale impact report after re-index**: The Impact tab no longer restores a saved report once re-indexing has cleared the host's report, so export buttons are never shown for a report that no longer exists.
- **Deferred query loading during refresh**: A large-file query opened while a refresh is still parsing is no longer written into the refreshed result, which previously showed the wrong statement's graph permanently. Compare mode and error recovery apply the same guard.
- **Switching between loading queries**: In large files, going back to a query that is still loading details (for example Q2 → Q1 → Q2, or cursor-follow moving across statements) now shows that query once it loads, and a later switch to another query is no longer overridden when the earlier load finishes.
- **Graph state on theme and error renders**: Changing the color theme (or the grid style and node accent settings) no longer resets nodes you dragged in the horizontal, compact, force, or radial layouts. An open SQL preview now switches to the current statement when that statement renders an error or an empty graph, instead of keeping the previous query's SQL.
- **Batch status after errors and empty parses**: When a query that is loading details or being recovered turns into an error, the ok/failed/partial chips, the failed-query navigation, and the toolbar error badge now count it as failed. A refresh that parses no statements hides the previous result's query tabs instead of showing "N ok" beside the error.
- **Copy tables button**: Clicking the Query Stats "Copy" button again while it shows "Copied!" no longer leaves it stuck on "Copied!".
- **Compare while a query is loading**: Compare waits for a large-file query that is still loading details instead of diffing against an empty graph, and clicking Compare again while the baseline is parsing cancels it instead of opening Compare anyway.
- **Undo and reopened panels**: Undoing to a state where focus mode was on now updates the layout picker and Focus Direction button. Reopening a panel restores the saved zoom and pan instead of an older viewport from undo history or an automatic refit, and wheel zoom, panning, and node drags are saved periodically rather than only when the panel closes.
- **Saved view state when switching files quickly**: Zoom, pan, and query selection saved while the SQL Flow panel moves to another file are stored for the file they belong to. Previously a save still in flight from the previous file, or from the page being replaced, could be stored under the new file and restored there. Switching files saves the outgoing file's own selection and view first, and closing a panel before its saved state has been restored no longer overwrites that state with defaults.
- **Pinned panels**: A pinned snapshot keeps its own dialect when the theme or a `sqlCrack.*` setting changes, instead of re-parsing in the default dialect, and pinned panels receive pin and unpin updates, so Compare there sees queries pinned after the panel opened.
- **Visualized selections**: When only a selection is visualized, clicking a node or edge opens the matching document line, and cursor-follow maps document lines into the selection and ignores lines outside it.
- **Workspace startup races**: "Trace in workspace lineage" waits for a Workspace panel that is still initializing instead of replacing its loading page with an error. Changing the dialect while a cached index is being validated rebuilds for the new dialect instead of keeping, and later re-saving, the old dialect's analysis.
- **Selected query survives refresh**: Refreshing the same document, including auto-refresh while typing, keeps the selected query (clamped if statements were removed) instead of jumping back to Q1. Opening a different document still starts at Q1.
- **Compare baseline uses new pins**: Pins created or removed after the SQL Flow page loaded are now used for the Compare baseline, instead of showing "No baseline available" until the page was rebuilt.
- **Fullscreen panel state**: Fullscreen hides toolbar chrome and panels with an attribute and stylesheet rule instead of saving and restoring inline display. Panels toggled while fullscreen (for example stats with `Q`) keep that state on exit, query tabs and badges no longer reappear over the fullscreen canvas, and the filter bar no longer shows stale chips.
- **Toolbar toggles follow keyboard changes**: The focus-mode and column-lineage buttons read the renderer state, so they stay highlighted correctly after `C`, `U`/`D`/`A`, Escape, the command bar, or a query switch, and one click always flips the current state. Escape also removes the Focus chip. The layout picker icon follows `1`–`5`/`H`, and the Focus Direction icon and check mark follow `U`/`D`/`A`.
- **Compare mode toolbar**: While the compare view is open, toolbar controls that act on the hidden graph (zoom, fit, undo/redo, layout, focus, column lineage, SQL preview, hints, fullscreen, export) are disabled; Compare, Refresh, theme, help, and pin controls stay available.
- **Workspace graph keyboard trap**: Tab, Enter, and arrow keys only drive graph node navigation when focus is on the graph (Enter also works from the page for a selected node). Keyboard users can reach the view tabs, toolbar, and legend again, Enter activates focused buttons, and Tab leaves the graph after the last node. The graph area is now a labelled focus stop with a visible focus ring.
- **Toolbar menus from the keyboard**: The Export, Layout, Focus Direction, View Location, Pinned Tabs, and overflow menus move focus to their first item when opened, support ArrowUp/ArrowDown/Home/End, Enter/Space, and Escape (which closes the menu and returns focus without also clearing the graph), and expose `aria-haspopup`/`aria-expanded`. Pinned tabs can be removed with Delete.
- **Focus rings**: SQL Flow focus rings are regenerated when the theme changes, apply to every control under the webview root (toolbar action buttons previously fell back to the browser's default ring), and override inline `outline: none` on the search box, command bar, dialect select, and canvas. The zoom label also follows theme changes.
- **Light-theme menu accents**: The Focus Direction and View Location menus use theme accent tokens instead of dark-theme indigos, restoring readable shortcut badges and active rows in the light theme.
- **Workspace increased-contrast borders**: With the OS "increase contrast" setting, light-theme workspace borders use dark translucent borders instead of white ones that were nearly invisible.
- **Advertised shortcuts**: The export menu no longer shows an unbound `⌘C`/`Ctrl+C` for copying, a single `Shift+S`/`Shift+Q`/`Shift+L` reaches its toggle instead of a hidden key chord, the shortcut help lists `Shift+Enter` for the previous search result, and the README documents `Alt+P` and `Shift+Enter` instead of `Cmd/Ctrl+Shift+P` and arrow keys.
- **Line numbers for DDL nodes**: CREATE, DROP, ALTER, RENAME, TRUNCATE, and routine nodes now carry their statement's line, so clicking them jumps to the source instead of doing nothing.
- **Line numbers for outer-query nodes**: In queries with CTEs, derived tables, scalar subqueries, or window functions, outer WHERE, ORDER BY, GROUP BY, SELECT, JOIN, table, window, CASE, and Result nodes no longer point at a matching keyword inside a CTE body, subquery, or `OVER (...)`, so click-to-source lands on the clause the node represents. Every CTE now points at its own definition (previously only the first one had a line), derived tables point at their own SELECT, and two same-type nodes on one line both get that line. Comma-listed tables are matched only in FROM, JOIN, USING, UPDATE, and DELETE lists (not a SELECT list, column list, or `IN (...)` values), quoted and unquoted references to one table keep source order, and a derived table with its own `WITH` points at its SELECT rather than a nested CTE body. Parenthesized set-operation branches such as `(SELECT ...) UNION (SELECT ...)` and `CREATE VIEW v AS (SELECT ...)` count as part of the outer query.
- **Workspace definition names and locations**: Quoted view and CTAS names (``CREATE VIEW `active_users` AS``, `CREATE TABLE "daily_totals" AS`, `analytics."Revenue"`) are indexed under their own names instead of `AS`, so distinct quoted views are no longer merged into one graph node. Tables or views with the same name in different schemas (`staging.orders`, `mart.orders`) each keep their own line number and CREATE statement, so click-to-definition opens the right statement and CTAS lineage edges such as `mart.orders → raw_orders` are no longer dropped.
- **Source navigation for nested nodes, edges, and workspace references**: Nodes inside CTEs and derived tables carry their own source lines, and CTE and derived-table nodes span their body, so click-to-source, tooltips, and cursor-follow work inside them. JOIN, ON, and WHERE edges open their clause, comma joins point at the listed table, and a literal such as `LIKE 'http://x/*'` no longer hides the lines of later clauses. Workspace references are located per clause occurrence, so an INSERT target, a comma-listed table, and each use of a table within one statement keep their own lines.
- **Hints and error messages**: "Possible Cartesian product" is no longer reported for UNION branches, `INSERT ... SELECT`, or scalar subqueries. WHERE nodes list every AND predicate (previously only the last three of five or more) and include `EXISTS`, `NOT EXISTS`, and boolean-column conditions. Parse errors no longer blame INTERSECT/EXCEPT or recursive CTEs because a column is named `exception_id` or `is_recursive`. Shared `NVL`/`DECODE`, `->>`, and `=>` syntax is no longer universally attributed to Oracle, PostgreSQL, or Snowflake, and unrelated derived tables are no longer flagged as similar subqueries.
- **Oracle blocks, MySQL comments, and procedure variables**: Oracle procedures with `IS` declaration sections and anonymous `DECLARE ... BEGIN` blocks stay one statement instead of splitting into fragments that lose their tables. In MySQL and MariaDB, a `/*` inside a block comment (for example `/var/backups/*.sql`) no longer hides the rest of the file. The fallback parser no longer shows procedure variables and parameters targeted by `SELECT ... INTO` or `FETCH ... INTO` as tables; undeclared targets such as `SELECT * INTO #staging` still are.
- **Workspace names and exports**: Unquoted non-ASCII definition names such as `café` keep their full name instead of being cut at the first accented letter, SQL Server `db..table` references resolve to the table rather than the database, and Mermaid export writes valid node syntax for tables and views.
- **Table counts for single-table statements**: Query Stats counts the target of `UPDATE`, `DELETE`, `INSERT ... VALUES`, and `RENAME TABLE` instead of reporting 0 tables.
- **Column lineage for unqualified columns**: In a query that reads a single table (`SELECT id FROM orders`), plain columns now trace back to that table, including through WHERE and aggregates. Columns remain untraced when the source table is ambiguous or the column is computed.
- **PostgreSQL `DELETE ... USING` in the workspace**: When the parser falls back to regex extraction, tables in the `USING` list are recorded as reads, and a `DELETE FROM` target is no longer also recorded as a read.
- **PostgreSQL `#` in SQL Flow masking**: String and comment masking used during SQL Flow parsing and preprocessing applies the dialect's `#` comment rule, so the PostgreSQL `#` operator no longer hides the rest of its line from those helpers.
- **Shortcuts while a menu is focused**: Letter shortcuts (theme, fullscreen, refresh, query navigation, ...) no longer fire while keyboard focus is inside a toolbar menu.
- **Workspace lineage trace after closing the panel**: "Trace in workspace lineage" no longer warns that lineage is not ready when the Workspace panel was closed while lineage was building.
- **Parser worker concurrency**: Worker execution deadlines now begin after a `started` acknowledgement, queued requests do not consume their timeout while waiting, and requests stranded behind a timed-out parse are replayed on a replacement worker. Request-local parser errors preserve the healthy worker so queued requests continue and settle. Compare parsing uses an independent request so it does not cancel the active visualization.
- **Panel and index lifecycle concurrency**: Cancelled foreground parse sentinels are ignored, duplicate workspace build requests share one progress operation, and disposing a scoped Workspace panel flushes its last complete incremental index before cancelling work. Serialized cache writes prevent a retired scope from overwriting a newer scope.
- **Restored UI state**: Deferred default layouts initialize undo history only after their positions are applied. An explicitly selected restored dialect is reparsed at most once, while automatically detected dialects cannot enter a restore loop. Returning from Lineage or Impact to the Workspace Graph keeps the live document so zoom and pan can be restored.
- **Persisted query and error state**: State capture serializes the live viewport under the query actually being rendered without mutating per-query storage during asynchronous hydration. Initial restore does not overwrite query 1's saved viewport, layout history restore waits for the requested layout, and layout/column-lineage preferences survive error or empty renders. Error renders dismiss stale tooltips, context menus, and minimaps.
- **Webview UX regressions**: Added required walkthrough media, theme-aware selected-node borders, SELECT/contenteditable focus guards for graph and batch-navigation shortcuts, current fullscreen element IDs, and Unicode-safe label truncation. SQL Flow quick actions use the physical `Alt+P` key and Workspace Quick Find uses `Alt+K`, including macOS Option-key layouts, while avoiding VS Code's Command Palette and chord bindings. The shortcut legend now matches the active binding.

### Performance

- **Wide FROM lists in workspace extraction**: Column attribution builds each statement's alias map once instead of once per FROM/JOIN item, so a statement listing thousands of tables no longer takes quadratic time (10,000 tables: ~5 s → ~1 s). Extraction output is unchanged.
- **Large workspace SQL files**: Reference and schema extractors parse masked statement slices individually instead of sending the entire multi-statement file through node-sql-parser's quadratic batch path.
- **Schema dumps and large migrations no longer freeze the extension host**: Schema extraction scans CREATE headers once per file and resolves statement indexes and line numbers by binary search instead of re-slicing the file for every definition (2,000 `CREATE TABLE` statements: ~18 s → <0.1 s). Reference extraction uses the same line/statement lookups and scans only the owning statement when locating each reference (2,000 views: ~4.5 s → ~0.3 s). Lineage CTE discovery parses only statements containing `WITH`, one at a time, instead of re-parsing the whole file with up to five dialects (~20 s → <10 ms), and now recovers column-list CTEs such as `WITH q(a, b) AS (...)` from files where another statement fails to parse.
- **Lineage and impact analysis**: Critical-path calculation memoizes shared suffixes, impact analysis resolves columns through constructor-built indexes, and lineage detail rendering caps dagre input at 300 nodes. Capped graphs show the visible and available node counts and alternate upstream/downstream candidates so one side cannot consume the full budget.
- **Workspace graph scaling**: Cyclic graphs receive a finite nonzero critical-path estimate; lineage depth boundaries deduplicate nodes when several parents converge; lineage SQL preload reads only files missing query analysis; file removal updates only reference buckets used by that file; reference locations reuse one masked SQL/boundary cache; similar-subquery analysis groups precomputed signatures in linear time; lineage views reuse a warm flow analyzer and parent-column index; configured non-vertical layouts run before first-paint virtualization; and each non-virtualized query render fits the selected layout to the viewport.
- **Long single statements**: The statement splitter no longer trims the whole statement on every character, which made splitting quadratic in statement size and ran twice per parse. A single 300 KB `INSERT ... VALUES` statement splits in ~12 ms instead of ~5 s, so raising `sqlCrack.advanced.maxFileSizeKB` no longer turns large data dumps into parse timeouts or extension-host stalls when diagnostics are enabled.
- **CTE-heavy and UNION ALL queries**: Dead-column detection normalizes and masks the statement once instead of once per CTE SELECT, and a chain of UNION ALL branches merges into one union node that shows its branch count, so layout depth no longer grows with every branch (400 branches: ~695 ms → ~351 ms per parse).

### Tests

- Added regression coverage for cross-platform file-to-table routing, primary Graph actions, index timestamp validation, the 4 MiB bundle budget, pinned release tools, Node support, and stable release channel propagation.
- Added regressions for all audit findings above, including declined-workspace indexing, edits during the initial build, worker start/queue deadlines and replay, request-local worker errors, per-statement fallback reset, dialect-specific quotes and brackets, restored state, graph navigation, macOS Alt shortcuts, non-vertical fitting, panel-close persistence, literal-safe fallback function delimiters, watcher recreation, keyboard focus, high-fanout lineage rendering, foreign-key extraction, fullscreen coverage, and Unicode truncation.
- Added regressions for the second audit round: definition identity and per-statement locations, linear statement splitting, procedural and `DELIMITER` boundaries, clause-scoped line numbers for nested nodes and edges, Cartesian and WHERE hints, joined query switches, compare and pin updates, batch error counts, undo and viewport restore, and procedure variables in the fallback parser.
- Added follow-up regressions for literal declaration text, background hydration failures after switching queries, dragged positions in partially collapsed graphs, and one shared SQL mask across CTE analysis.
- Added regressions for self-join alias attribution, live Pins menu updates, graph path endpoint restoration, shared dialect syntax, and deferred saved-query hydration.
- Large workspace reference workloads run in the dedicated serial performance suite. Deterministic lookup and alias-map build counts replace machine-dependent wall-clock limits; unit tests retain the smaller structural regression checks.
- Branch validation: 301 suites and 4,106 tests pass, plus 20 performance tests; source and test type checks, lint, the production dependency audit, production build, VSIX packaging, and `git diff --check` pass.

## [0.9.3] - 2026-09-09

### Fixed

- **Restored view-state hardening**: Persisted webview state is validated on read against a schema that covers viewport geometry, the restored query index, and the layout-history stack, so a corrupt store cannot reach renderer state. Viewport bounds clamp a non-finite or non-positive zoom scale instead of dividing by it (which produced NaN/inverted bounds that either rendered every node or culled every node), and the SVG transform is sanitized before it is written, so a malformed layout-history snapshot replayed by restore or undo/redo can no longer emit `scale(NaN)` or mirror the graph. A non-integer query index is rejected rather than slipping past the range guard as `NaN` and crashing the next render. Relative timestamps report `unknown` for non-finite input rather than `NaNd ago`, and setting the additional-SQL-file context no longer leaves an unhandled promise rejection.
- **Release-audit UI and accessibility**: Batch-query labels now use comment-aware SQL stripping; workspace node/status badges and filled controls meet WCAG AA contrast; graph context menus support focus, keyboard activation/navigation, and Escape; and generated host markup shares one canonical HTML escaper.
- **Interaction and build resilience**: SQL Flow cancels stale drag state during rerenders, deferred viewport restores verify the active query, rapid layout switches discard older animation frames, and production builds clean obsolete webpack chunks without deleting current shared chunks. The unused duplicate workspace graph layer and its misleading tests were removed.
- **Workspace column lineage completeness**: Workspace scanning now carries query analysis from the reference AST pass into lineage construction, including DML transformations, target-column overrides, statement-specific source metadata, and recursively analyzed CTE transformations. CTE outputs are targeted from their own nested queries instead of assigning the outer SELECT to the first CTE.
- **SQL Flow interaction isolation**: Compare mode ignores graph keyboard shortcuts, SVG-focused Escape exits fullscreen correctly, same-query structural rerenders preserve selection/focus/search/column-lineage state, and cursor-follow cleanup restores selected and semantic node borders.
- **SQL source-location fidelity**: Successful parses and fallback visualizations assign node locations against the original SQL rather than compatibility-rewritten text, while dialect hints and advanced analysis inspect the original source.
- **Comment- and literal-safe analysis**: Duplicate-subquery detection ignores SQL-looking text in comments and literals, MySQL glued hash comments no longer create fallback JOIN tables, and workspace statement scoping handles dollar-quoted strings and bracketed identifiers containing semicolons.
- **Workspace dialect and identifier handling**: An open workspace panel rebuilds its index when the configured/requested dialect changes; SQL Server `database..table` definitions retain the database and table identity; UPDATE fallback alias scanning is statement-bounded and no longer matches `UPDATE` inside identifiers.
- **Nested CTE source metadata**: A CTE that reads only another CTE no longer inherits that CTE's upstream tables as its own direct sources; a CTE reading both a CTE and a table keeps just the real table.
- **Regex-fallback definition scoping**: `CREATE TABLE`/`CREATE VIEW` definitions recovered by the regex fallback now carry a statement index, counted against a view that masks semicolons inside string literals and quoted identifiers, so statement-scoped lineage resolution treats them like AST-derived definitions.
- **Projection and error readability**: Wide SELECT cards report the complete projected-column count even when labels are capped, and error guidance uses light/dark theme text tokens.
- **Release-audit edge cases**: SQL Flow search navigation preserves every match border, MERGE predicates are isolated from `JOIN ... ON` clauses inside `USING`, fallback JOIN statistics exclude CTE/MERGE flow edges, query-count truncation retains original source lines, INSERT query outputs follow explicit target columns, workspace extraction rejects T-SQL `SELECT ... INTO @variable` pseudo-definitions, and PostgreSQL/BigQuery array brackets cannot swallow later statement boundaries.

### Performance

- **Large fallback parsing**: Regex-fallback reference locations reuse one masked SQL/boundary index instead of rescanning the full file per match, eliminating the measured quadratic extension-host freeze.
- **Filter pushdown analysis**: Filter lineage tracing indexes nodes by id and edges by target once per run instead of rescanning both arrays for every filter node and traversal step.
- **Dialect preprocessing and lineage lookup**: Syntax rewrites assemble edits in one pass instead of repeatedly rebuilding the SQL string, and workspace column lineage resolves parent nodes through an index instead of scanning every node for each edge.
- **Index update coalescing**: Batched and debounced workspace index changes emit one consistent refresh and persist a cache format that includes the new query-analysis data. The cache schema is version 7, so any index built by an earlier build is rebuilt rather than reused.
- **Graph rendering and layout**: View fitting reuses rendered cloud geometry instead of rerunning dagre, non-vertical initial layouts avoid a redundant fit, minimap viewport updates coalesce per animation frame, dependency line-range filtering is lazy, and barycenter ordering uses indexed positions.
- **Lineage traversal reuse**: Directional flow results are cached per analyzer/options and the lineage landing page computes connection counts once for both popular and complete node lists.

### Security

- Updated the transitive `fflate` production dependency to 0.8.3, clearing the malformed-ZIP denial-of-service advisory from the production dependency audit.

### Tests

- Added regression coverage for comment-safe query labels, accessible surface contrast, keyboard-operable context menus, clean webpack output, shared escaping, drag cancellation, and stale deferred-frame guards.
- Added regression coverage for workspace query analysis/index batching, nested CTE analysis/lineage, explicit INSERT outputs, dialect-aware bracket boundaries, compare/fullscreen keyboard handling, interaction-state preservation, original SQL line locations, comment/literal masking, SQL Server omitted-schema names, dollar-quoted CTE scope, UPDATE identifier boundaries, wide projections, fallback hash comments, themed errors, cloud fitting, cached lineage traversal, search-match selection, nested-source MERGE predicates, fallback JOIN statistics, query-limit line mapping, and T-SQL `INTO` variables.

## [0.9.2] - 2026-08-19

### Fixed

- **Workspace relation and column identity**: Canonical keys now preserve SQL Server three-part names, escape dots inside identifier components, and apply dialect-aware case folding throughout extraction, indexing, graphs, lineage, impact analysis, exports, and cross-view navigation. PostgreSQL `"Users"` / `"users"`, quoted case-distinct or dotted column names, Snowflake quoted/unquoted case, case-sensitive BigQuery table names, and SQL Server `db1.sales.orders` / `db1.finance.orders` no longer collapse or split incorrectly.
- **Workspace DML extraction**: JOIN-condition subqueries retain their owning statement, legal one-character and quoted-reserved table names are preserved, `MERGE` targets/sources are indexed across supported dialects, and table-producing `SELECT INTO` statements are recognized for SQL Server, PostgreSQL, and Redshift without misclassifying MySQL file/variable forms. MERGE targets now participate as lineage outputs.
- **Workspace index resilience**: Cache reuse verifies content hashes even when mtimes are unchanged, with bounded read concurrency. Incremental and full rebuilds retain last-known-good dependencies during transient filesystem failures, cancelled rebuilds cannot replace a complete index with partial results, and filesystem error codes distinguish confirmed `FileNotFound`/`ENOENT` deletions from temporary provider failures across scanner, incremental, full-build, and cache-validation paths.
- **Workspace parser transparency**: Files analyzed through regex fallback now carry parser warnings, appear separately from fatal read/parse failures in graph issue counts, and are listed as fallback-parsed files in the Issues view instead of silently appearing fully parsed.
- **Workspace impact query counts**: Impact summaries count unique affected `(file, statement)` identities from data-flow edges rather than treating affected graph nodes as queries or guessing when statement identity is unavailable.
- **Workspace Markdown export safety**: Impact and lineage Markdown normalize repository-controlled line breaks, escape formatting/link/HTML controls, and use adaptive code-span delimiters so identifiers, paths, reasons, and suggestions cannot restructure exported reports.
- **Workspace lineage and impact completeness**: Transitive impacts now follow valid cross-file graph paths, repeated table references retain their statement-specific locations, and CTE/subquery aliases are scoped to the statement that declares them with quote-aware identity. Physical tables that reuse an earlier or case-distinct quoted CTE name are no longer hidden from lineage, and multiline block comments no longer shift table-reference locations or break line-proximity matching.
- **Workspace table dependencies**: Tables mode now includes same-file view dependencies and `CREATE TABLE AS SELECT` relationships while still suppressing true self-edges.
- **Workspace index delete races**: Files deleted during a full rebuild are reconciled through build-scoped tombstones, preventing stale analysis or parse errors from resurrecting deleted nodes and keeping index counts accurate.
- **Workspace schema extraction**: Explicit quoted PostgreSQL view columns are unwrapped correctly, and regex fallback table-body scanning is bounded to the current statement so CTAS definitions cannot inherit columns from later DDL, including parenthesized CTAS queries.
- **Workspace webview bootstrap security**: Search, graph, lineage, and restored-view state are escaped at the final inline-script boundary, preventing repository-controlled SQL identifiers from terminating the script and injecting HTML or CSS. Graph data remains structured until that boundary, and valid Unicode escapes protect HTML-comment/CDATA sequences without creating malformed JSON that can crash the panel.
- **Deferred query hydration**: Concurrent deferred-tab parses use independently scoped requests, cancellation sentinels are never cached as query failures, and token-owned loading state prevents stale hydrations from hiding an active loader.
- **SQL source and refresh fidelity**: Parser compatibility rewrites remain internal so preview, copy, pin, and compare use the original SQL. Manual and automatic refresh preserve the originating editor selection, selection offsets track document edits before or inside the range, and pinned panels refresh their own immutable snapshot instead of targeting the main panel.
- **SQL comment and statement parsing**: PostgreSQL nested block comments no longer create phantom statements. MySQL `#comment` text without whitespace is treated as a comment while contextual T-SQL/Redshift `#temp` and `##temp` table identifiers remain supported.
- **PostgreSQL dollar-quoted fallback parsing**: Comment markers inside `$$...$$` and `$tag$...$tag$` strings remain literal content across shared comment masking and lineage fallback scanning, so valid statements that require regex fallback no longer lose later table dependencies or invent CTEs.
- **Dollar-quote opening detection**: A `$` that continues an identifier (`my$$tbl`, `END$$`, including Unicode names) and MySQL's `DELIMITER $$` directive no longer open a dollar-quoted string. Unicode dollar-quote tags are recognized, arbitrarily aligned `DELIMITER` directives remain MySQL, and preprocessing, comment masking, statement splitting, schema/reference extraction, lineage fallback scanning, SQL formatting, and dialect detection share one guarded delimiter check.
- **Aggregate output details**: Repeated aggregate expressions projected under different aliases remain distinct outputs, while nested visits to the same aggregate are still deduplicated.
- **Workspace PNG export memory**: Rasterization now enforces both dimension and total-pixel limits and encodes through `toBlob()`, avoiding oversized synchronous data-URL allocations.
- **Quoted workspace schema fallback parsing**: Regex fallback extraction now supports double-quoted, backtick-quoted, bracketed, and schema-qualified table and column identifiers, including quoted foreign-key references. Parenthesis and comma scanning is quote-aware, so delimiters inside identifiers no longer corrupt definitions.
- **Comment/string-safe workspace extraction**: Schema and lineage fallback paths now use position-preserving masking before matching SQL structure, preventing commented examples or SQL-like string contents from creating phantom tables, CTEs, targets, or incorrect source locations. Comma-separated fallback CTEs are also recognized.
- **SQL Server global temporary tables**: Comment stripping, dialect preprocessing, and hash-temp rewriting now preserve `##global_temp` identifiers instead of treating them as comments or malformed names.
- **Workspace definition SQL boundaries**: Captured `CREATE TABLE` and `CREATE VIEW` SQL no longer stops at `create` text inside ordinary, sigil-prefixed, or quoted identifiers, preserving complete CTAS statements and their lineage.
- **Recursive CTE source locations**: Multiline `WITH RECURSIVE` declarations now report the actual CTE name line even for short names that also occur inside the `RECURSIVE` keyword.
- **T-SQL `OUTPUT` compatibility reporting**: `UPDATE` and `DELETE` compatibility paths no longer report successful `OUTPUT` handling when the rewritten statement still returns an error or partial parse.
- **Parameterized PostgreSQL limits**: `LIMIT $1` and equivalent wrapped AST values now render their parameter names instead of `[object Object]`.
- **Dialect detection and warnings**: A lone backtick is now a low-confidence MySQL signal, while combined MySQL syntax remains high confidence. Generic array subscripts such as `arr[5]` no longer produce PostgreSQL-specific warnings.
- **Dialect preprocessing delimiter handling**: Balanced-parenthesis scanning now handles doubled double-quote and backtick escapes, bracketed identifiers, and nested block comments.
- **PostgreSQL workspace lineage `CREATE TABLE` crash**: Shared AST identifier unwrapping now handles PostgreSQL's object-wrapped column identifiers, so ordinary PostgreSQL `CREATE TABLE` statements no longer crash lineage building with `columnName.toLowerCase is not a function`.
- **Workspace CTAS dependency extraction**: `CREATE TABLE AS SELECT` statements now inspect parser `query_expr` bodies, restoring source-table references that were previously missed.
- **T-SQL aliased update targets**: Workspace reference extraction now resolves `UPDATE <alias> ... FROM <table> AS <alias>` back to the real write target instead of recording only a read/reference from the FROM clause.
- **Window function details**: Window partition/order fields now read parser `as_window_specification.window_specification` nodes and unwrap PostgreSQL-style identifier objects, so window cards no longer render empty or `[object Object]` details.
- **Drag-path allocation**: SQL Flow drag edge updates now reuse a provided node map without allocating an unused fallback map on every mousemove.

- **Workspace Mermaid export safety**: Repository-controlled labels now collapse line breaks and encode Markdown fences, Mermaid shape delimiters, quotes, and HTML delimiters so exported diagrams cannot be fence-broken or inject rendered content.
- **Workspace export metadata safety**: Comment-block metadata now collapses CR/LF and Unicode line separators and encodes backticks, keeping unusual workspace paths, filters, and lineage names inside Mermaid and DOT export comments.
- **SQL formatter comment restoration**: Multiline block comments containing line-comment syntax are tokenized in one pass, preventing nested comment placeholders from leaking into formatted SQL.
- **Quoted SQL formatting**: The SQL preview preserves whitespace, commas, keywords, and line breaks inside string literals and quoted identifiers, including single, double, backtick, bracket, and PostgreSQL dollar-quoted forms, while formatting the surrounding SQL.
- **MySQL LIMIT details**: Both comma-form and OFFSET-form limits now render the actual row count and offset instead of displaying only the first AST value.

### Performance

- **Workspace impact analysis**: Direct targets, incoming edges, column target flows, and direct column edges are indexed once per analysis instead of repeatedly scanning the full graph for every node.
- **Workspace schema and CTE extraction**: Position-preserving SQL masks and CTE declaration locations are computed once per source instead of rescanning and remasking the entire file for every extracted definition or CTE.

### Security

- Updated the enforced DOMPurify production dependency to 3.4.13, clearing the transitive jsPDF sanitizer advisories reported by `npm audit --omit=dev`.

### Tests

- Added regression coverage for PostgreSQL column identifier unwrapping, quote-aware/dotted column IDs, case-distinct quoted CTEs, BigQuery table-name case, filesystem deletion codes and stale-cache rejection, workspace lineage `CREATE TABLE` safety, CTAS `query_expr` references, T-SQL update-alias writes, PostgreSQL-wrapped window identifiers, CASE/ELSE formatting variants, drag-path map reuse, quoted schema extraction, `CREATE` text inside identifiers, comment/string masking, fallback and recursive CTE locations, target resolution, global temporary tables, T-SQL `OUTPUT` partial parses, parameterized limits, dialect scoring and warnings, delimiter-aware preprocessing, indexed impact analysis, statement-scoped lineage, transitive impact, delete/build races, CTAS graph edges, safe bootstrap serialization, deferred hydration, source-preserving refresh, edit-adjusted source selections, nested/hash comments, aggregate aliases, and bounded PNG export.
- Added focused regression coverage for Mermaid fence-breaking labels and metadata, block comments containing line-comment markers, and MySQL LIMIT row-count/offset rendering.
- Added formatter regression coverage for string literals and quoted identifiers containing SQL keywords, commas, and repeated spaces.
- Branch validation: 281 suites, 3,741 tests passing. `npm run typecheck`, `npm run lint`, `npm run package`, and the production dependency audit pass.

## [0.9.1] - 2026-07-01

### Fixed

- **T-SQL `UPDATE <alias> ... FROM <table> <alias>`**: The update-target alias is now resolved back to its real FROM table instead of being counted as a separate table, so single-table aliased updates no longer produce a false "Possible Cartesian product" hint. WHERE predicates on `UPDATE`/`DELETE ... FROM` are now counted as filter conditions. (#88)
- **T-SQL `UPDATE ... OUTPUT [...] INTO`**: `UPDATE` statements with an `OUTPUT`/`OUTPUT ... INTO` clause now parse via a compatibility path (mirroring the existing `DELETE ... OUTPUT` handling) instead of failing with a syntax error, including issue samples where the preceding `INSERT` is not semicolon-terminated. The `OUTPUT INTO` target is rendered as a write node. (#87)

- **SQL Flow performance hints**: CROSS JOIN hints now read the normalized join type, GROUP BY / ORDER BY hint analysis handles object-form AST lists, and `COUNT(*)` detection recognizes parser `star` nodes.
- **ORDER BY ordinal labels**: `ORDER BY 2 DESC` now falls back to the numeric expression instead of rendering unresolved `? DESC` labels.
- **Workspace lineage invalidation**: Rebuilding or refreshing the workspace index now clears cached impact reports and lineage-detail state so stale or deleted-node details are not reused.
- **Cluster state isolation**: Large-graph cluster expand/collapse state is reset for each new SQL Flow render so cluster state no longer bleeds between queries.
- **Workspace graph tracing performance**: Lineage tracing and shortest-path lookup now use prebuilt adjacency maps instead of repeatedly scanning all SVG edges.
- **Workspace indexing performance**: Table reference line lookup now builds per-file lookup context once instead of splitting the full SQL text and recompiling regexes per reference.
- **Zero-gravity animation performance**: The animation loop now uses cached node maps and rendered element lookups instead of per-frame DOM queries and linear edge endpoint searches.
- **Lineage legend persistence errors**: Rejected workspace-state writes for lineage legend visibility are now logged instead of silently ignored.
- **Empty stacked-cloud offset input**: `calculateStackedCloudOffsets()` now returns before empty-input spread calculations.
- **Parser worker supersede cancellation**: Newer parse requests now terminate and respawn a busy parser worker after cancelling superseded in-flight work, preventing stale heavy parses from blocking the worker queue and causing false timeouts for the latest request.
- **Comments-only refresh loader cleanup**: SQL Flow now hides the global loading overlay before the comments-only early return, so a superseded parse cannot leave the loader stuck.
- **Workspace lineage view/CTE resolution**: Statement lineage edges now resolve existing `view:`, `cte:`, and `external:` nodes instead of checking only `table:`, preventing valid view references from falling through to stray external nodes.
- **Dead-column CTE output hints**: Dead-column detection keeps scoped CTE-body analysis while also recognizing downstream CTE output usage, including outer `SELECT` projections and table aliases.
- **Workspace index cache freshness**: Cached workspace indexes are validated against current file count, file stats, and content hashes before reuse, so offline file edits, additions, and deletions trigger a rebuild instead of serving stale definitions.
- **Release workflow ordering, concurrency, and recovery**: The release workflow creates the GitHub release/tag before external Marketplace/Open VSX publishing and serializes release attempts. Manual targeted retries now rebuild the exact tagged source and can resume GitHub, Marketplace, or Open VSX publication independently after a partial failure. The release checklist now documents the actual push-to-`main` automation instead of manual tag and duplicate-publish steps.
- **Performance baseline CI wiring**: Hard perf baseline suites are excluded from normal Jest/coverage runs and are executed through the dedicated `test:perf` script.
- **Validation byte counting**: SQL size-limit validation uses `TextEncoder` byte length instead of `Blob`, for correct sizing in Node-like contexts.
- **MySQL backslash escapes in statement splitting**: The statement splitter no longer splits on semicolons inside MySQL backslash-escaped string literals (`\'` / `\"`).
- **Batch statement line matching**: Statement-start line ranges are matched by exact normalized full-line equality instead of a substring/30-character-prefix heuristic, reducing mismatches on duplicated prefixes.
- **`resolveColumnName` expression coverage**: `CASE`, window, and other complex AST expression forms render readable labels instead of falling back to `?`.

### Changed

- **Hint analysis helpers**: Dead-column and related hint paths now reuse shared `stripSqlComments` / `maskStringsAndComments` helpers instead of ad-hoc inline regex normalization.
- **ESLint configuration**: Adopted `eslint:recommended` and `@typescript-eslint/recommended`, replaced the deprecated `@typescript-eslint/semi` rule with the base `semi` rule, and added documented opt-outs for rules incompatible with the parser's intentionally untyped AST handling (e.g. `no-explicit-any`). Converted never-reassigned `let` bindings to `const`.
- **Coverage configuration**: Tightened Jest coverage wiring and added direct unit coverage for previously integration-only modules (hint generation, workspace graph building, lineage).

### Tests

- Added regression coverage for worker supersede termination, comments-only loader cleanup, CTE output dead-column detection, workspace cache freshness, view-backed lineage edges, performance test wiring, release workflow ordering/concurrency, validation byte counting, backslash-escape statement splitting, full-line batch matching, `resolveColumnName` expression handling, SQL Flow hint AST variants, workspace reference line lookup performance, zero-gravity animation lookup performance, workspace graph adjacency reuse, lineage state invalidation, and stacked-cloud empty input.
- Branch validation: 279 suites, 3,585 tests passing. `npx tsc --noEmit` and `npm run lint` pass.

## [0.9.0] - 2026-06-16

### Security

- **Production dependency vulnerabilities**: Upgraded `jspdf` to `^4.2.1` and pinned `lodash` (`^4.18.1`) and `dompurify` (`^3.4.8`) via `overrides`, clearing the critical/high/moderate advisories. Added an `audit:prod` script and wired `npm run audit:prod` into the release workflow as a gate (`npm audit --omit=dev` now reports 0 vulnerabilities).
- **Cryptographically strong CSP nonces**: Centralized nonce generation in a Node-only helper (`crypto.randomBytes`, 128-bit), replacing three `Math.random()`-based generators; the helper is kept out of the webview/browser bundle.
- **HTML sanitizer URL hardening**: The extension-HTML sanitizer now strips `href`/`src`/`xlink:href` entirely (the rendered fragments need no URLs), removing the `javascript:`/`data:`/`vbscript:` attack surface instead of matching a single protocol; `on*` handlers and dangerous styles are still removed.
- **Collision-free identifiers**: Pin and tab IDs use `crypto.randomUUID()` (extension host) / Web Crypto with a fallback (webview) instead of `Date.now()`, which collided within the same millisecond.

### Fixed

- **View-location setting in empty windows**: Writes to the Workspace config target only when a workspace is open (otherwise Global), and surfaces update failures instead of throwing.
- **Line navigation validation**: `goToLine` now requires a finite integer and clamps to line 1 before constructing a `vscode.Position`.

- **Cross-document refresh isolation**: The active visualization now refreshes only when the changed document is its exact source document — both at change time and re-validated when the debounced timer fires — so editing or switching to another SQL file no longer hijacks the panel.
- **Cursor-follow scoping and mapping**: Cursor lines are forwarded only from the panel's source document and mapped through the webview parser's authoritative `queryLineRanges`, replacing a duplicate statement splitter in `extension.ts` that could select the wrong query. Rapid query switches are guarded by a request token.
- **Statement splitter preserves doubled delimiters**: `''`, `""`, and backtick escapes are kept intact in split statement text instead of being dropped, preventing identifier/literal corruption before parsing. Backticks are now treated as MySQL identifier-quote delimiters.
- **Workspace PNG export unblocked**: Added `img-src data: blob:` to the workspace panel CSP and replaced the CSP-blocked `fetch(dataURL)` clipboard path with `canvas.toBlob()`, with a save-dialog fallback that also handles synchronous clipboard errors.
- **Workspace index cache identity & state handling**: The cached workspace index carries a fingerprint of its scope, dialect, extension configuration, and schema version, and is rebuilt when any differ. Initialization now distinguishes missing, stale, version/identity-mismatched, oversized, and valid caches, so a valid cache renders immediately without re-prompting, and an oversized index records a marker instead of looking "missing" — the marker is honored even after the cache TTL expires, and the panel renders the manual-analysis page for it instead of re-prompting on every open.
- **Parser worker timeout no longer freezes the UI**: A timed-out worker parse returns a lightweight result instead of re-running the heavy parse synchronously on the webview thread.
- **Webpack production builds**: Function-form config detects production from webpack's resolved `argv.mode`, so `webpack --mode production` (space-separated) now correctly minifies and disables source maps — previously it silently shipped an unminified bundle with maps.
- **Runtime dialect setting no longer goes stale**: A genuine `defaultDialect` settings change updates the active visualization's dialect when the user hasn't explicitly chosen one, while an unrelated runtime-config or theme push now preserves an auto-detected dialect instead of resetting it to the configured default.
- **Per-document diagnostics debounce**: Diagnostics refresh timers are keyed by document URI, so concurrent edits across files no longer cancel each other's pending refresh.
- **Attribute-context escaping**: The column-trace `title` attribute uses the attribute-context escaper (`escapeHtmlAttr`) so quotes can't break out of the attribute.
- **DOT & Mermaid export escaping**: DOT node IDs and labels escape quotes, backslashes, and line breaks; Mermaid labels encode quotes and shape-delimiter brackets as HTML entities and collapse backslashes/line breaks.
- **File-extension setting validation**: `additionalFileExtensions` is validated/normalized in one shared helper that strips glob/path syntax (e.g. `*.hql`, `**/*.hql`) while preserving compound extensions such as `sql.j2`, so watcher globs and selectors no longer treat glob forms as literal extensions or collapse `*.sql.j2` to `j2`.

### Tests

- Added behavioral coverage for quote/backtick statement splitting, parser-worker timeout results, workspace cache-state distinction, CSP-safe PNG export (incl. synchronous clipboard failures), source-scoped auto-refresh/cursor-follow, webpack production detection, runtime dialect propagation, per-document diagnostics debounce, attribute-context escaping, DOT/Mermaid export escaping, file-extension normalization, crypto-backed CSP nonce generation, collision-free pin/tab IDs, view-location target selection, line-navigation validation, and the sanitizer's URL-attribute stripping.

## [0.8.2] - 2026-05-31

### Fixed

- **SQL Server `OPENJSON WITH` compatibility** ([#82](https://github.com/buva7687/sql-crack/issues/82)): TransactSQL preprocessing now strips `OPENJSON(...) WITH (...)` schema clauses before AST parsing while preserving the `OPENJSON` table-valued function node for visualization.

### Tests

- Added regression coverage for `OPENJSON WITH` schema clauses in SQL Server `CROSS APPLY` queries, including multiple typed output columns and compatibility-hint coverage.

## [0.8.1] - 2026-04-25

### Changed

- **Release workflow publishing**: Tagged releases now publish the packaged VSIX to the VS Code Marketplace when `VSCE_PAT` is configured and to Open VSX when `OVSX_PAT` is configured, while still creating the GitHub release artifact even when one or both publish tokens are absent.

### Fixed

- **SQL Server `AT TIME ZONE` compatibility** ([#76](https://github.com/buva7687/sql-crack/issues/76)): TransactSQL preprocessing now strips `AT TIME ZONE` projections before AST parsing, preventing parser failures on valid SQL Server timezone expressions.
- **SQL Server `TRY_CAST` compatibility** ([#77](https://github.com/buva7687/sql-crack/issues/77)): TransactSQL preprocessing now rewrites `TRY_CAST(...)` to parser-compatible `CAST(...)` during visualization so valid SQL Server casts no longer fail at the `AS` token.
- **Manual dialect override persistence** ([#78](https://github.com/buva7687/sql-crack/issues/78)): SQL Flow refreshes no longer clear an explicit toolbar dialect selection, so manual per-panel overrides persist across edit-triggered reparses instead of snapping back to the configured default.
- **Oracle extended `CAST` compatibility** ([#79](https://github.com/buva7687/sql-crack/issues/79)): Oracle preprocessing now strips optional format-model and `NLS` arguments from `CAST(expr AS type, fmt [, nlsparam])` before proxy parsing, preventing parser errors on valid Oracle numeric/date formatting casts.

### Tests

- Added regression coverage for the `preprocessTransactSqlSyntax()` compatibility path, Oracle extended `CAST` preprocessing, and refresh-time manual dialect persistence.
- Current branch validation: 263 suites, 3,466 tests passing with zero failures. `npm run typecheck` clean. `npm run test:perf` gate passing.

## [0.8.0] - Unpublished internal release branch snapshot

### Added

- **Actionable SQL Flow error guidance**: Parse timeouts, empty/non-executable SQL, deferred-query recovery failures, and column-lineage no-flow states now render next-step copy (narrow the slice, raise the `Parse Timeout Seconds` setting, switch dialect, switch to the failing tab) instead of a bare error string. Guidance is wired through `getErrorGuidanceLines()` in `src/webview/ui/errorRenderer.ts` so the SVG error view and the toolbar parse-error badge tooltip share the same copy.
- **Toolbar parse-error badge tooltip**: The toolbar error badge now exposes the same actionable guidance plus an explanation of its click-to-cycle behavior across multiple parse errors.
- **CI parse-performance gate**: Added `tests/benchmark/ciParsePerformance.test.ts` plus representative fixtures (`tests/fixtures/performance/small-query.sql`, `medium-query.sql`, `large-query.sql`, `dbt-model.sql`) and a `npm run test:perf` script wired into `.github/workflows/test.yml` and `.github/workflows/release.yml`. Runs assert wall-clock thresholds so parse regressions fail CI.
- **Shared `COLUMN_LINEAGE_BANNER_THEME` token**: Extracted the column-lineage banner colors from inline ternaries in `renderer.ts` into a single themed constant so future theme work touches one place.

### Changed

- **Dialect-switch rebuild coalescing**: `IndexManager.setDialect()` now bumps `_pendingDialectRebuildVersion` and schedules a single rebuild via `scheduleDialectRebuild()` / `runPendingDialectRebuilds()`, so rapid dialect toggles no longer queue redundant full rebuilds on top of an in-flight build.
- **File watcher subscription lifecycle**: Watcher recreation in `indexManager.ts` tracks `onDidChange` / `onDidCreate` / `onDidDelete` subscriptions in a disposables array and disposes the entire group on rebuild, preventing stale-closure event handlers on rapid `additionalFileExtensions` changes.
- **Update-queue preservation across full rebuilds**: File watcher events that land while a full index rebuild is in progress are now preserved (not dropped by `updateQueue.clear()`) so nothing is lost in the window between clear and loop exit.
- **Lineage rebuild retry cap**: `WorkspacePanel` now caps `_lineageBuildVersion` invalidation retries at `MAX_LINEAGE_BUILD_INVALIDATION_RETRIES = 3` and logs a warning on abort, replacing the unbounded spin loop that could freeze the UI under rapid invalidations.
- **Workspace tooltip sanitizer hardening**: `workspace/ui/scripts/tooltip.ts` now drops high-risk elements (script, style, iframe, object, embed, form, meta, link, svg with handlers) before rebuilding allowlisted markup, rather than relying solely on an allowlist regex over the rendered HTML.
- **Shared theme/color token dedup**: Duplicate color constants between `src/shared/theme.ts` and `src/webview/constants/colors.ts` are now wired through shared theme tokens (`UI_SURFACE` tokens including `textDim`). Follow-up cleanup in the banner/errorBadge paths continues the migration.
- **Settings contract and docs**: Tightened `package.json` descriptions for `sqlCrack.defaultLayout` (clarifies it sets initial node arrangement only, not execution/lineage direction), `sqlCrack.gridStyle` and `sqlCrack.nodeAccentPosition` (explicit "visual-only" language), `sqlCrack.advanced.cacheTTLHours` (documents `0` behavior), `sqlCrack.autoDetectDialect` (documents fallback when disabled), `sqlCrack.workspaceGraphDefaultMode`, and other settings. README settings section updated to match. Dialect aliases normalize through `normalizeDialect()` in `extension.ts` at every read site.
- **Workspace UX instrumentation setting**: Added `sqlCrack.advanced.workspaceUxInstrumentation` for local-only Workspace Graph interaction metrics (no external telemetry).

### Fixed

- **Error badge tooltip stale-closure**: `buildErrorBadgeTooltipText()` used the module-level `currentBadgeErrors` instead of its own `errors` parameter, so the tooltip could render stale badge content after rapid state updates. Now reads from the parameter.
- **Redundant tooltip sanitizer pre-pass**: Removed the redundant `querySelectorAll` pre-pass in the tooltip sanitizer — the `blockedTags` guard in `sanitizeNode()` already handles every blocked element, and the pre-pass was dead weight.

### Tests

- Added targeted coverage for the stabilization batch: `errorRenderer.test.ts`, `errorBadgeGuidance.test.ts`, `errorBadgeTheme.test.ts`, `errorSourceLineWiring.test.ts`, `columnLineageUx.test.ts`, `rendererBreadcrumbState.test.ts`, `performanceCiWiring.test.ts`, `indexManager.queueRace.test.ts`, `workspacePanel.lineageGuards.test.ts`, `tooltipSanitizer.test.ts`, `colorTokenDedup.test.ts`, `settingsDocsAudit.test.ts`, `review3-phase1-security.test.ts`, `review3-phase2-visual.test.ts`.
- Expanded `indexManager.test.ts` with `setDialect` coalescing and `additionalFileExtensions` configuration-change cases. Added `__resetFileSystemWatcherMock()` helper in `tests/__mocks__/vscode.ts` and invoked it in `beforeEach` so one test's `ControlledWatcher` factory no longer leaks into subsequent `createFileSystemWatcher` assertions (`jest.clearAllMocks()` only clears call history, not `mockImplementation`).
- Current branch validation: 262 suites, 3,456 tests passing with zero failures. `npx tsc --noEmit` clean. `npm run test:perf` gate passing.

## [0.7.0] - 2026-03-23

### Added

- **Pure rendering computations module**: Extracted `calculateEdgePath`, `contrastTextForBadge`, `computeCloudArrowPath`, `calculateQueryDepth`, `getQueryComplexityInfo`, and `calculateStackedCloudOffsets` from DOM-dependent rendering modules into a standalone `computations.ts` — zero DOM imports, directly testable in Jest.
- **Shared fake DOM test helper**: Added `tests/helpers/fakeDom.ts` providing lightweight `FakeElement` / `FakeDocument` objects that track `setAttribute`, children, style mutations, and event listeners without requiring jsdom. Enables direct-import testing of `nodeRenderer.ts`, `edgeRenderer.ts`, and `cloudRenderer.ts`.
- **Workspace pipeline integration test**: Test exercising SQL strings → SchemaExtractor + ReferenceExtractor → WorkspaceIndex → LineageBuilder → `buildDependencyGraph` → `GraphBuilder` with assertions on nodes, edges, upstream/downstream relationships, graph conversion, filtering, focus, and path highlighting.
- **Extension activation guards**: Validates `normalizeDialect()`, command declarations, keybindings, configuration schema, activation events, and message protocol type coverage via source-reading assertions. Runtime tests call real `activate()` with mock context and verify command registrations, event listeners, diagnostic collection, logger initialization, and VisualizationPanel wiring.
- **Message protocol tests**: Source-reading guards + runtime `MessageHandler.handleMessage()` dispatch tests validating state mutations, error resilience, and disposed-handler safety. Includes `messageMetadata` utility tests for requestId extraction/attachment and missing-data-reason inference.
- **Settings propagation tests**: Validates `normalizeDialect()` runtime behavior, `normalizeAdvancedLimit()` clamping (NaN, Infinity, boundary, fractional), custom function injection into `functionRegistry`, package.json declaration completeness, `SqlFlowRuntimeConfig` field coverage, and source-reading guards on `VisualizationPanel` and webview `Window` interface. Runtime tests call `activate()` to verify config loading and config-change handler reload behavior.
- **Web Worker parsing**: SQL parsing now runs off the main thread via a dedicated Web Worker (`parser.worker.ts`), keeping the UI responsive during large queries. Includes CSP unlock (`worker-src`), webpack worker bundle, `parserClient.ts` worker manager with timeout/respawn/cancellation, and URI injection via `visualizationPanel.ts`. Falls back to synchronous parsing when workers are unavailable.
- **Shared node border-state helper**: Added `nodeBorderState.ts` so renderer interaction paths can capture and restore semantic node border styling after transient search, selection, pulse, and lineage highlights.

### Changed

- **Edge renderer delegation**: `edgeRenderer.ts` now delegates `calculateEdgePath` and `contrastTextForBadge` to the pure `computations.ts` module instead of containing inline implementations.
- **Query complexity delegation**: `queryComplexity.ts` now delegates `calculateQueryDepth` and `getQueryComplexityInfo` to `computations.ts`.
- **Rendering barrel exports**: `rendering/index.ts` now re-exports pure computation functions for downstream consumers.
- **Large-graph clustering threshold**: SQL Flow now waits until a graph reaches `100` nodes before auto-enabling clustering, reducing premature clustering on medium-sized queries.
- **README large-graph note**: Documented the `100+` node clustering behavior and clarified that search and keyboard navigation follow the currently rendered graph when clusters are collapsed.

### Fixed

- **Query depth reconverging DAG bug**: `calculateQueryDepth()` used a single global `visited` set that prevented revisiting a shared ancestor through a longer path, undercounting depth for diamond-shaped DAGs. Replaced with per-node best-depth tracking and an `onStack` cycle guard so reconverging graphs report the true longest path.
- **Defensive AST null guard**: `parseSql` now filters null entries from the AST statements array before processing, preventing downstream errors if `node-sql-parser` emits `[null]`.
- **Delete handler dedup**: Workspace file watcher delete handler now skips duplicate events for the same file path while a removal is already in flight, preventing counter drift under rapid deletions.
- **Perf baseline threshold**: Bumped simple-query performance threshold from 50ms to 100ms to reduce false failures in slower CI environments.
- **CTE consumer wiring**: CTE nodes in SQL Flow now connect to the actual outer-query table/join reference nodes that consume them instead of always wiring to the first `FROM` table.
- **Inter-CTE dependency promotion**: Collapsed CTE containers now promote internal CTE references to top-level edges across `FROM`, `JOIN`, and nested expression subqueries (`WHERE`, `HAVING`, `JOIN ... ON`, scalar subqueries, and `ORDER BY`). JOIN-based references are deduplicated so repeated use of the same CTE does not emit duplicate container edges. This restores expected top-level connectivity for chained examples such as `examples/complex-analytics-queries.sql`.
- **Projected graph search/navigation consistency**: Search result activation, keyboard navigation, focus traversal, and virtualization toggles now operate on the clustered/projected render graph instead of the raw pre-cluster graph, preventing hidden-node mismatches and cluster search failures.
- **Search Enter debounce race**: Pressing Enter in the search box now clears any pending debounce timer and stops propagation, preventing double-advance behavior and later jumps back to the first result.
- **Semantic border restoration**: Selection, keyboard focus blur, search cleanup, pulse cleanup, and column-lineage cleanup now restore each node's base border styling instead of dropping semantic stroke metadata.
- **Collapse-button drag guard**: CTE/subquery drag suppression now checks the actual rendered `.collapse-btn` class, preventing accidental node drags when the collapse control is clicked.
- **Hover arrowhead theme mismatch**: The hover marker arrowhead now uses the active light/dark theme palette instead of a hardcoded dark-theme color.
- **Column-lineage DFS path poisoning**: Column-lineage path tracing now uses per-source visited state with backtracking so failed branches do not suppress valid downstream paths.
- **PostgreSQL dollar-quote dialect false positives**: Dialect detection now masks dollar-quoted bodies while still recognizing dollar-quoted literals as a PostgreSQL signal, preventing Snowflake scoring from tokens embedded inside `$$...$$` / `$tag$...$tag$` text.
- **Nested block comment stripping**: Shared SQL comment stripping now tracks nested `/* ... */` depth, preventing commented SQL from leaking back into executable-SQL checks and workspace extractors.
- **View-location dropdown stale state**: The toolbar `View Location` menu now updates its active row and checkmark immediately after the user changes the target location.
- **Floating toolbar menu theme sync**: Focus, view-location, and pinned-tab floating menus now reapply their theme-aware chrome and text colors on runtime theme toggles.

### Tests

- Added 296 new tests across 9 new debt-remediation files: `computations.test.ts` (53), `virtualization.test.ts` (29), `nodeRenderer.test.ts` (12), `edgeRenderer.test.ts` (19), `cloudRenderer.test.ts` (30), `workspacePipeline.test.ts` (32), `extensionActivation.test.ts` (28), `messageProtocol.test.ts` (42), `settingsPropagation.test.ts` (51). Includes reconverging DAG depth tests, layout function tests, stacked cloud offset computation, runtime activation wiring, normalizeAdvancedLimit clamping, config-change handler reload, runtime handler dispatch, and full pipeline graph conversion.
- Expanded worker/runtime regression coverage in `parser.worker.test.ts`, `parserClient.test.ts`, `parserWorkerMigrationPrep.test.ts`, `parserWorkerWiringPrep.test.ts`, `compareModeWiring.test.ts`, `visualizationPanel.test.ts`, and `runtimeConfigContract.test.ts` so the off-main-thread parsing path and webview bootstrap contract are explicitly guarded.
- Added regression coverage for CTE consumer wiring, projected render-graph search/navigation, search Enter/debounce behavior, semantic border restoration, collapse-button drag guarding, hover marker theme handling, and column-lineage path traversal.
- Added parser regression coverage for inter-CTE promotion through direct internal references, JOIN references, and nested subqueries in `WHERE` and `JOIN ... ON` clauses.
- Added regression coverage for PostgreSQL dollar-quoted dialect detection, nested block comment stripping, live view-location menu state, and floating-menu theme updates.
- Current branch validation: 254 suites, 3,431 tests passing with zero failures.

## [0.6.0] - 2026-03-15

### Added

- **SQL Flow export preview modal**: Added a preview-first export flow for PNG, SVG, and PDF with live option updates before saving.
- **PDF export support**: Added PDF export in SQL Flow using `jsPDF`, including page size/orientation handling through the preview workflow.
- **Cross-panel workspace trace**: Added `Show in Workspace Lineage` from SQL Flow table/view nodes to jump directly into the workspace lineage graph.
- **Lineage markdown copy**: Added `Copy as Markdown` for the current workspace lineage detail graph.
- **Workspace export metadata context**: Added shared workspace export metadata helpers so graph exports can carry consistent view/scope/filter/count information.

### Changed

- **SQL Flow export architecture**: Split export preparation, artifact generation, and PDF handling into modular helpers to keep the main export entry point smaller and reusable.
- **Workspace lineage resolution**: Extracted lineage node resolution into a dedicated helper so cross-panel tracing and workspace lineage actions share one normalization path.
- **Workspace graph export payloads**: Mermaid, JSON, DOT, SVG, and PNG save flows now use consistent export context and metadata-aware filenames/comments where appropriate.
- **Impact export context**: Impact report exports now include workspace scope context in their payload/markdown output.

### Fixed

- **PostgreSQL window-function compatibility retry**: Queries using PostgreSQL window functions unsupported by `node-sql-parser` (`PERCENT_RANK`, `CUME_DIST`, `STDDEV`, `STDDEV_POP`, `STDDEV_SAMP`, `VARIANCE`) now retry through a narrow PostgreSQL compatibility rewrite only after the native parse fails. The retry restores original function names onto the AST before extraction, so SQL Flow window details and function usage stats preserve the real PostgreSQL function names instead of compatibility stand-ins.
- **SQL Flow PNG preview/footer layout**: Export preview status chips and footer actions now remain visible when preview dimensions change.
- **Export preview tab sync**: Switching between PNG, SVG, and PDF preview tabs now keeps the selected format state in sync.
- **PDF orientation/render output**: Corrected PDF generation issues during the export-preview rollout and moved final output generation onto the `jsPDF` backend.
- **Dark export contrast**: Dark-background SQL Flow exports now keep flow arrows/edges visible with stronger export-time contrast overrides.
- **Workspace share/export completeness**: Workspace graph exports now include metadata blocks/comments instead of exporting context-free payloads.
- **Edge rendering layout support**: Edges now render with the active layout type (horizontal, force, radial) instead of always using vertical geometry.
- **Dead column detection SQL scope**: Dead column analysis now scopes to the owning CTE body instead of matching the first `SELECT...FROM` in the entire query.
- **Alias normalization regex**: The duplicate-subquery alias normalizer no longer strips SQL keywords (`INNER`, `LEFT`, etc.) as table aliases.
- **Column lineage payload consistency**: `columnLineageResult` now uses a single normalized payload shape from both lineage request and column selection handlers.
- **Impact analyzer null safety**: Column rename/drop analysis no longer crashes when `tableName` is undefined.
- **Batch line matching**: Statement start-line recovery uses full first-line matching with second-line verification for short statements instead of a fragile 30-char prefix.
- **Performance score for clean queries**: Queries with zero performance issues now receive a score of 100 instead of `undefined`.
- **Column name resolution**: `resolveColumnName` now handles function calls, aggregates, binary expressions, casts, and column refs instead of returning `?`.
- **Synchronous fs in lineage builder**: Workspace lineage build path now preloads SQL asynchronously instead of blocking with `readFileSync`.
- **Statement splitting quote handling**: `splitting.ts` now handles SQL-standard doubled-quote escaping (`''`/`""`) instead of relying on backslash detection.
- **Stale document reference**: `lastActiveSqlDocument` is now cleared when the document is closed, preventing stale refresh.
- **Auto-refresh whitespace guard**: Debounced auto-refresh now checks `hasExecutableSql()` before sending comment-only/whitespace-only content to the webview.
- **Async parser cancellation**: `parserClient.ts` now cancels stale queued parse requests before synchronous parsing begins.
- **Logger idempotency**: `Logger.initialize()` no longer creates duplicate OutputChannels on repeated calls; pre-init messages are buffered and flushed on initialization.
- **Multi-definition lineage resolution**: Files with multiple `CREATE VIEW`/`CREATE TABLE` definitions now resolve lineage targets by statement proximity instead of first match.
- **DELETE dialect handling**: `delete.ts` `parseSelectAst` now accepts the active context dialect instead of hardcoding PostgreSQL.
- **MySQL backtick splitting**: `splitSqlStatements` now recognizes backtick-quoted identifiers, preventing incorrect splitting on embedded semicolons.
- **Diagnostics line-zero handling**: Parse error line mapping now uses nullish coalescing instead of a truthy check, correctly handling line 0.
- **Workspace alerts event guard**: `viewAlerts.ts` click handler now guards `event.target instanceof Element` before calling `closest()`.
- **Shape safety guards**: Added `Array.isArray` guards for `ast.from` in column extraction and `stmt.with` in reference extraction to handle singular AST objects.
- **Global parser context**: Removed module-global mutable `ctx` from `sqlParser.ts`; parser context is now passed explicitly, eliminating reentrancy hazards.
- **Condition formatting**: `formatCondition` now renders `EXISTS`, `BETWEEN`, `IS NULL`, `IN`, and `NOT` conditions with proper detail instead of a generic label.
- **Nested block comment scanning**: `extractLeadingCommentDialect` now tracks comment depth for nested `/* ... /* ... */ ... */` blocks.
- **Dialect detection confidence**: Lone `MINUS` and `SAMPLE` heuristic signals no longer trigger high-confidence Oracle/Teradata dialect detection.
- **Operation node type model**: `'operation'` is now a formal member of the `NodeType` union with proper color/icon wiring, replacing `as any` casts in warehouse DDL parsing.
- **Batch tabs HTML escaping**: `escapeHtml` in `batchTabs.ts` now includes single-quote replacement (`'` → `&#039;`).
- **Issues page CSS class safety**: `item.type` in `issuesPage.ts` is now allowlisted to known values (`table`/`view`) for CSS class context and escaped for text content.
- **Merge stats accuracy**: `buildStats()` in `merge.ts` now masks string literals before running keyword regexes, preventing overcounting from values like `'COUNT of SUM items'`.
- **Merge ID generation**: `merge.ts` now uses a monotonic counter (`mergeGenId`) for node/edge IDs instead of depending on `nodes.length` insertion order.
- **Jinja MySQL quote handling**: `createCommentMask` in `jinjaPreprocessor.ts` now handles MySQL backslash-escaped single quotes (`\'`).

### Config

- **tsconfig outDir alignment**: Changed `outDir` from `"out"` to `"dist"` to match webpack output directory.
- **ts-jest version range**: Updated to `"^29.4.6 || ^30.0.0"` to auto-upgrade when ts-jest v30 ships.
- **Jest tsconfig**: `jest.config.js` now uses `tsconfig.tests.json` which includes test files.

### Tests

- Added PostgreSQL regression coverage for unsupported native window-function parsing, compatibility retry with preserved function names, and Query 1 from `examples/complex-analytics-queries.sql`.
- Added regression coverage for export preview wiring, PDF artifact generation, cross-panel workspace trace resolution, workspace graph export metadata, lineage markdown export, and lineage header export actions.
- Added 33 source-reading regression anchors in `archiveConfirmedBugs.regressions.test.ts` covering all audit fixes.
- Added behavioral tests for logger pre-init buffering, logger idempotency, edge layout routing, impact analyzer null safety, multi-definition lineage proximity, and async parser cancellation.

## [0.5.6] - 2026-03-10

### Fixed

- **Redshift PostgreSQL-derived time/literal syntax compatibility** ([#71](https://github.com/buva7687/sql-crack/issues/71)): Redshift queries now reuse the PostgreSQL-compatible preprocessing path for `AT TIME ZONE` and type-prefixed literals before parsing, preventing `Failed to recover query visualization` for statements like `CURRENT_TIMESTAMP AT TIME ZONE 'Antarctica/South_Pole'` and improving compatibility for `TIMESTAMP '...'` / `DATE '...'` literals. Added release guards for adjacent PostgreSQL-derived Redshift syntax including `::` casts and mixed time-expression queries so this patch covers the immediate follow-on compatibility family.

### Tests

- Added Redshift regression cases covering `AT TIME ZONE` and type-prefixed literal parsing, and updated the Redshift example fixture with the reported repro query.

## [0.5.5] - 2026-03-10

### Added

- **Redshift SELECT INTO support** ([#68](https://github.com/buva7687/sql-crack/issues/68)): `SELECT ... INTO schema.table FROM ...` is now rewritten to CTAS before parsing, enabling full SQL Flow visualization and workspace lineage for Redshift SELECT INTO statements. CTE-based SELECT INTO (`WITH ... SELECT INTO`) correctly hoists the CTE after `AS`.
- **Redshift CTAS with physical options**: `CREATE TABLE ... DISTSTYLE KEY DISTKEY(col) SORTKEY(col) AS SELECT ...` now parses and visualizes correctly, with distribution and sort key details shown in the result node.
- **Redshift Spectrum external tables**: `CREATE EXTERNAL TABLE ... STORED AS PARQUET LOCATION 's3://...'` is now parsed via a dedicated Redshift compatibility handler, showing column count, format, partitions, and S3 location.
- **Redshift late-binding views**: `CREATE VIEW ... WITH NO SCHEMA BINDING` is stripped before parsing so the underlying view definition visualizes normally.
- **Redshift VACUUM/ANALYZE**: `VACUUM [FULL|SORT ONLY|DELETE ONLY|REINDEX]` and `ANALYZE` are now recognized as session commands for Redshift (previously PostgreSQL-only).
- **Redshift ALTER TABLE APPEND**: `ALTER TABLE target APPEND FROM source` is now recognized as a Redshift session command.
- **Redshift DDL type compatibility**: `SUPER`, `HLLSKETCH`, and `TIMETZ` column types in CREATE/ALTER TABLE statements are rewritten to parser-compatible equivalents so DDL visualizes without errors.

### Fixed

- **Workspace SELECT INTO lineage**: Schema-qualified SELECT INTO targets and INSERT INTO targets are now correctly resolved in workspace dependency extraction, including `#temp` table names.

## [0.5.4] - 2026-03-08

### Added

- **Workspace command/search entry point**: Added a shared `Quick Find` command bar for the workspace panel with view switching and search-focus shortcuts across Graph, Lineage, and Impact.
- **Workspace state bootstrap helpers**: Added shared request/recovery types plus host/client bootstrap helpers for rebuild-safe workspace view restore.

### Changed

- **Workspace panel resilience and restore behavior**: Workspace requests now use scoped last-request-wins handling, and the panel restores persisted Impact results, Impact form draft state, graph UI state, lineage search state, and per-view scroll/zoom state across rebuilds and theme refreshes.
- **Workspace missing-data guidance**: Lineage and Impact recovery states now render reason-aware alert cards with actionable next steps instead of raw inline error blocks.
- **Lineage and Impact tab UX**: Normal tab landing views were simplified so recovery actions only appear in true empty/error states, while healthy states keep the focus on search and analysis workflows.
- **Lineage search behavior**: Main Lineage filtering now uses direct exact/prefix/substring matching instead of broad fuzzy subsequence matching, keeping results more predictable and less noisy.
- **Graph search navigation polish**: Graph search now conditionally centers and zooms to a single match or a compact small cluster, while avoiding aggressive auto-zoom for larger result sets.

### Fixed

- **Dialect state mismatch after webview restore**: When persisted UI state restored a dialect different from the one used for parsing, the dropdown showed the wrong dialect while results came from another parser. "Switch to X" hint buttons also silently no-oped. The webview now detects the mismatch and re-parses with the correct dialect.
- **Parse dialect race condition**: `currentDialect` could be mutated by an incoming `handleRefresh` message during the `await` between dialect selection and parsing, causing the parse to use a stale dialect value.
- **Auto-detect disabled hint**: When dialect auto-detection is disabled and a query looks like a different dialect than the current parser, an info hint now suggests enabling `sqlCrack.autoDetectDialect`.
- **Cached Impact view replay dropped as stale**: `switchToImpactView` now tracks both form and result request scopes, so a cached impact report can reopen correctly after a rebuild.
- **Impact tab empty target state**: When no indexed tables or views are available, the Impact tab now shows a proper guided empty state instead of an empty typeahead.
- **Workspace command bar layering**: Quick Find now renders above Lineage and Impact overlays instead of opening underneath them.
- **Impact report back navigation**: Returning from an Impact report now goes back to the Impact form instead of incorrectly jumping to Graph.
- **Breadcrumb root navigation in detail views**: Clicking `Lineage` or `Impact` in the breadcrumb now returns to the tab root when viewing a detail graph/report.
- **Quick Find search focus from detail states**: `Focus Lineage search` and `Focus Impact target` now correctly restore the tab root first, then focus the appropriate field.
- **Workspace response payload duplication in host handler**: Extracted impact payload serialization into a dedicated helper to keep the main workspace message handler smaller and easier to maintain.
- **Redshift/SQL Server `#temp` tables still failed after the initial hash-comment fix** ([#65](https://github.com/buva7687/sql-crack/issues/65)): Completed the temp-table hardening by fixing the remaining `#` comment stripping in the regex fallback parser and advanced-issue hint analyzer, updating fallback identifier matching to recognize `#`-prefixed table names, and rewriting `#temp` / `##temp` identifiers before AST parsing for Redshift and TransactSQL. This fixes the `examples/redshift.sql` repro where `DROP TABLE IF EXISTS #mytable` and `CREATE TABLE #mytable AS ...` could still degrade into partial parsing or "Failed to recover query visualization".

### Removed

- **`sqlCrack.flowDirection` setting**: Flow direction is now always top-down. The setting added complexity for a rarely changed preference; layout direction can still be switched via the toolbar at runtime.
- **`sqlCrack.syncEditorToFlow` setting**: Editor-to-flow cursor sync is now always enabled. There was no practical reason to disable it.
- **`sqlCrack.advanced.clearCacheOnStartup` setting**: Redundant with setting `cacheTTLHours` to `0`, which already disables caching and forces a rebuild.

### Tests

- Added regression coverage for workspace request tracking, rebuild-safe view restore, breadcrumb/detail navigation, command-bar overlay layering, Impact draft/result persistence, and Graph/Lineage search behavior.

## [0.5.3] - 2026-03-06

### Fixed

- **Redshift/SQL Server `#temp` table names parsed as comments** ([#63](https://github.com/buva7687/sql-crack/issues/63)): The `#` character was unconditionally treated as a MySQL-style line comment, breaking parsing of temp tables like `#mytable`. Now `#` is only a comment when not followed by an identifier character. Applied across all comment-stripping code paths (splitting, preprocessing, line tracking, Jinja preprocessor).
- **Impact analysis broken for views**: The impact form always sent `type: 'table'` regardless of the selected item. Views in the lineage graph have `view:` prefixed IDs and were never found. The form now reads the actual `data-type` attribute, and the impact analyzer resolves both `view:` and `table:` node IDs with fallback.
- **Table-mode cross-contamination between views in same file**: When a file defines multiple views, all views were linked to all referenced tables from the entire file. References are now scoped per view using `statementIndex` matching (with line-range fallback).
- **Reference dedup drops schema-distinct refs on same line**: Dedup key was `tableName|referenceType|lineNumber`, so `dbo.users` and `public.users` on the same line were treated as duplicates. Key now includes schema.
- **Line-number assignment anchors to block-comment lines**: Multiline block comments containing SQL keywords caused nodes to anchor to comment lines. `extractKeywordLineNumbers()` now strips multiline comments while preserving line structure.
- **Force layout treats `node.x === 0` as unset**: `||` treated `0` as falsy, replacing valid zero positions with random values. Changed to `??`.
- **Division by zero in edge path calculation**: When source and target nodes overlap (`dist === 0`), perpendicular offset calculation produced `NaN`. Added `|| 1` guard matching the existing pattern in workspace `layoutEngine.ts`.
- **Tooltip SQL snippet hardcoded dark-only colors**: Background, border, and text colors in the SQL code snippet tooltip now use theme-aware values via `isDarkTheme`.
- **Query index heuristic false matches**: `getQueryIndexForLine()` used a 30-character substring `.includes()` search that could match the wrong statement when queries share a prefix. Replaced with character-offset `indexOf()` search.
- **Lineage edge dedup O(n²)**: Replaced `edges.find()` / `columnEdges.some()` linear scans with `Set<string>` for O(1) edge ID dedup in `lineageBuilder.ts`.
- **Collapse/expand button invisible on light theme**: Button background and icon color now use `isDarkTheme` for proper contrast on both themes.
- **Column lineage edge badge stroke invisible on light theme**: Badge stroke changed from hardcoded `white` to `config.color` (the badge's own fill color).
- **Mermaid export embeds theme-dependent text color**: Exported Mermaid classDef styles now always use `#fff` text on saturated node fills, instead of baking in the editor's current theme (which produced invisible white-on-white text when exported from dark mode).
- **SVG export overrides all edge colors**: Removed hardcoded `#64748b` stroke override from SVG export stylesheet so edges retain their semantic/clause-based colors.
- **Webview message listener has no error boundary**: Wrapped the SQL Flow message handler in try-catch so a single handler error doesn't kill all subsequent message processing.
- **Radial layout disconnected nodes overlap root**: Disconnected nodes now go to `maxLayer + 1` (outer ring) instead of layer 0 where they overlap root nodes.
- **Deprecated `unescape()` in SVG export**: Replaced `btoa(unescape(encodeURIComponent(...)))` with `TextEncoder`-based base64 conversion.
- **Subquery alias-stripping regex too greedy**: Narrowed to only match aliases after FROM/JOIN/comma context, preventing arbitrary word-pair collapse.
- **SQL truncation cuts at character boundary**: Now uses `TextEncoder`/`TextDecoder` to truncate at byte boundaries, fixing multi-byte content mismatch with `Blob.size` validation.
- **Undefined operator crash in `classifyBinaryExpression`**: Added guard against undefined operator before calling `.toUpperCase()`.
- **Hint category/severity fields missing**: All `generateHints()` hints now include category and severity fields so performance scoring can see them.
- **Badge positioning overlap**: Uses cumulative `badgeOffset` instead of `index * currentBadgeWidth` which caused overlap when badges differ in length.
- **Diagnostics line offset for multi-statement files**: `parsedMessageLine` now offsets by `queryStartLine` so diagnostics point to the correct line.
- **Theme/config changes rebuild full webview HTML**: Theme and config changes now send a `runtimeConfig` message instead of rebuilding HTML, preserving scroll position, expanded nodes, and client-side state.
- **Code action provider missing additional-extension selectors**: Now includes additional extensions and re-registers on config changes.
- **UNION/INTERSECT/EXCEPT node disconnected**: `processStatement` now returns the union node ID instead of the first branch's result ID.
- **dispose() re-entrancy crash**: Added early-return guard for double-dispose.
- **`_isFirstRun()` side effect on second call**: Result cached in local variable so globalState flip only fires once.
- **`startLine: 0` treated as falsy**: Changed `||` to `??` for diagnostic positioning.
- **Edge dash pattern lost after selection**: Connected-edge highlighting now restores `stroke-dasharray` on unhighlight.
- **Column lineage payload shape mismatch**: `handleGetColumnLineage` now sends full `LineagePath` objects (with nodes/edges/depth) instead of summaries.
- **`isFunctionFrom` index misalignment**: Slicing now uses comment-stripped SQL so regex match indices align correctly, preventing `EXTRACT(YEAR FROM ...)` from being treated as a table reference.
- **Column lineage alias matching too loose**: Replaced `includes()`/`startsWith()` heuristics with exact identifier matching. Alias `'o'` no longer falsely matches `'orders'` against `'output'`.
- **`findSourceColumn` phantom lineage**: Removed default passthrough fallback that created phantom lineage paths through unrelated nodes.
- **CTE column lineage not traceable**: `parseCteOrSubqueryInternals` now creates a SELECT projection node with extracted columns, enabling column flow tracing through CTEs.
- **Dead code**: Removed unused `getGraphViewHtml()`, empty `if (edgesAdded > 0) {}` block, and unreachable `set_op` processing block.
- **Workspace column lineage overstates dependencies**: Tracing a single column visually marked every column in related nodes as in-path and drew edges to all of them. Now uses edge metadata (`sourceColumn`/`targetColumn`) to highlight and connect only the specific columns involved in the lineage, dimming unrelated columns.
- **Lineage graph errors silently discarded**: When no lineage graph is available, the host sends an error-only `lineageGraphResult` message. The client only checked for `data.html` and ignored error payloads. Now displays the error message to the user.
- **Lineage graph re-render leaks document listeners**: `setupLineageGraphInteractions()` added anonymous `mousemove`, `mouseup`, and `click` listeners to `document` on each render without removing the old ones. Now stores handler references and removes them before re-adding, matching the existing `keydown` handler pattern.
- **Upstream/downstream cards navigate to line 0**: File-level upstream/downstream aggregation dropped `lineNumber` from nodes, so clickable result cards fell back to `data-line="0"`. Now preserves `lineNumber` in both `handleGetUpstream` and `handleGetDownstream`.
- **Theme toggle resets all user interaction state**: `toggleTheme()` called `render()` which unconditionally cleared selection, focus mode, column lineage, search, and breadcrumbs. Now uses `preserveInteractionState` option to snapshot and restore all interaction state across theme-triggered re-renders.

### Improved

- **ESLint** ecmaVersion upgraded from 6 to 2020.
- **Sourcemaps** enabled for dev builds in both webpack configs.
- **Type dependencies** `@types/d3-force` and `@types/dagre` moved to devDependencies.
- **Test infrastructure** added `tsconfig.tests.json` for test typechecking; tests included in lint and typecheck flow.

### Tests

- Added 100+ regression tests across all fix areas including: statement splitting with `#temp` tables, impact analysis view routing, per-view statement scoping, schema-aware dedup, multiline block comment handling, force layout zero positions, edge path division-by-zero guard, tooltip/collapse button/badge theme awareness, query index offset search, lineage edge dedup, Mermaid export, column lineage matching, CTE internal pipelines, and message handler routing.

## [0.5.2] - 2026-03-04

### Added

- **DBT/Jinja template support** ([#57](https://github.com/buva7687/sql-crack/issues/57)): SQL files containing Jinja templates (`{{ ref() }}`, `{{ source() }}`, `{% if %}`, `{# comments #}`) are now preprocessed before parsing. Template expressions are rewritten to parser-friendly SQL identifiers so both SQL Flow and Workspace extraction produce correct visualizations for DBT projects.
  - `{{ ref('model') }}` → `model`, `{{ source('schema', 'table') }}` → `schema.table`
  - `{{ config(...) }}` stripped, `{{ var('name') }}` → placeholder, `{{ this }}` → `__dbt_this`
  - `{% if/elif/else/endif %}` keeps first branch only (stack-based block parser handles nesting)
  - `{% for %}` keeps loop body once, `{% macro %}` blocks stripped entirely
  - `{# Jinja comments #}` stripped; Jinja inside SQL comments left untouched
  - Newline and character offsets preserved for accurate error line mapping
  - Info hint displayed when Jinja templates are detected and simplified

### Fixed

- **CTE name shadowing real tables in workspace extraction**: When a CTE has the same name as a real table (e.g., `WITH orders AS (SELECT * FROM orders)`), the real table reference inside the CTE body is now correctly extracted. Previously, all references matching a CTE name were filtered out globally, causing the real table to be missed.
- **Workspace schema extraction missing CREATE VIEW names**: `SchemaExtractor` now handles `stmt.view` AST variants (array, object, string) in addition to `stmt.table`, fixing cases where CREATE VIEW definitions returned `name: 'unknown'`.

### Tests

- Added Jinja preprocessor unit tests (14 cases): expression rewrites, block tag handling, nested if/elif, macro removal, SQL comment skipping, newline preservation, detection heuristic.
- Added Jinja integration tests (5 cases): full DBT model parsing, regex fallback path, workspace reference extraction, schema extraction with Jinja in CREATE VIEW, executable SQL detection for config-only files.
- Added workspace reference extractor DBT tests (2 cases): AST and regex fallback paths for `ref()`/`source()` extraction.
- Added CTE scoping regression tests (3 cases): CTE shadowing real table, CTE names not leaked as real tables, multiple shadowing CTEs.
- Added source-reading wiring test for `hasExecutableSql` Jinja preprocessing in webview `index.ts`.

## [0.5.1] - 2026-03-03

### Added

- **Disable automatic dialect detection** ([#56](https://github.com/buva7687/sql-crack/issues/56)): New `sqlCrack.autoDetectDialect` setting (default `true`). When disabled, SQL Flow always uses the configured default dialect without auto-detecting or auto-retrying with a different dialect on parse failure. Useful for single-dialect repositories (e.g., Redshift-only DBT projects) where auto-detection produces false positives.

### Fixed

- **JOIN subqueries double-processed**: Fixed `parseCteOrSubqueryInternals` processing JOIN subqueries twice by adding a `!fromItem.join` guard, preventing duplicate child nodes for tables inside JOIN subqueries.
- **Scalar subqueries breaking pipeline chain**: Scalar subqueries in SELECT expressions no longer overwrite the main pipeline's `previousId`, so outer FROM tables correctly connect to the outer WHERE clause instead of being hijacked by the scalar subquery's internal flow.
- **Cloud subflow layout using wrong edges**: `updateCloudAndArrowFeature` and `calculateStackedCloudOffsetsFeature` now use `node.childEdges` instead of filtering the top-level `currentEdges` array, which contained no matching child edges.
- **GROUP BY / ORDER BY object-form not detected**: Added handling for parser AST variants where `stmt.groupby` and `stmt.orderby` are objects with a `.columns` property instead of plain arrays.
- **HAVING conditions not counted in stats**: `stats.conditions` now includes conditions extracted from `stmt.having` in both top-level queries and CTE internals.
- **Subquery aliases appearing as real tables in UNION details**: `extractTablesFromStatement` now skips FROM items with `expr.ast` (subquery sources) so their aliases are not reported as table names.
- **UNION node depth inconsistent with siblings**: UNION nodes inside CTEs/subqueries now use `depth + 1` (matching sibling table/filter nodes) instead of `depth`.
- **Line number assignment collisions**: Refactored `assignLineNumbers()` with a `claimNextLine()` helper using a `usedLines` tracker, so multiple nodes of the same type each get a distinct source line. Added missing cases for `subquery`, `window`, and `case` node types.
- **Dead code in referenceExtractor**: Removed unreachable `set_op` processing block that could never execute due to an earlier guard clause.
- **Cloud drag not working (reference capture bug)**: `restoreLayoutHistorySnapshot()` now clears and repopulates the existing `cloudOffsets` Map instead of reassigning it to a new Map, so drag listeners that captured the original reference continue to read/write the same object.
- **Cloud drag mousedown not reaching cloudGroup**: Moved the cloud drag mousedown listener from the cloud `<rect>` to the parent `cloudGroup` `<g>` element, since the rect is covered by title text, close button, and nestedSvg in SVG stacking order. Added guards to exclude clicks on `.cloud-content` and `.cloud-close-btn`.
- **Cloud positioning uses group transform**: Cloud updates now set a single `transform` on the cloud group element instead of individual `x`/`y` attributes on each child, preventing coordinate mismatches during drag.
- **Cloud drag delta tracking**: Replaced absolute-origin delta calculation (`mouseX - dragMouseStartX`) with incremental per-frame deltas (`clientX - lastClientX`) to avoid stale reference issues.
- **GROUP BY / ORDER BY `[object Object]` in details**: PostgreSQL dialect wraps column names as `{ expr: { value: "name" } }` objects instead of strings. Added `resolveColumnName()` helper to unwrap these in both GROUP BY and ORDER BY detail generation, fixing `Columns: [object Object], ...` display.

### Tests

- Added parser audit regression tests for JOIN subquery deduplication, scalar subquery pipeline isolation, GROUP BY/ORDER BY object-form handling, HAVING condition counting, subquery alias exclusion from UNION details, and UNION node depth consistency.
- Added line number tracking tests for unique line assignment across same-type nodes and coverage for subquery, window, and case node types.
- Added cloud positioning child-edge regression tests verifying `node.childEdges` usage.
- Added reference extractor dead-code regression test confirming `set_op` block removal.
- Added interaction regression characterisation tests for cloud drag mousedown target, content/close-button exclusion guards, and node drag not calling `updateCloudAndArrow`.
- Added PostgreSQL GROUP BY `[object Object]` regression test verifying CTE-internal GROUP BY details resolve column names correctly.
- Removed debug probe test file (`_debug_structure.test.ts`).

## [0.5.0] - 2026-03-02

### Added

- **MERGE compatibility parser**: Added a structured MERGE statement parser (`src/webview/parser/statements/merge.ts`) for TransactSQL, Oracle, Snowflake, BigQuery, Teradata, and PostgreSQL. Extracts target table, source tables (including subquery sources), WHEN branches, SET/INSERT columns, and ON condition, producing real `merge_source`/`merge_target` edges and non-partial result nodes. Wired ahead of AST parsing in sqlParser.ts so MERGE statements no longer fall through to the generic regex fallback.
- **First-class UPSERT visualization**: INSERT statements with conflict handling now render explicit UPSERT result nodes with conflict semantics in the description, instead of generic INSERT nodes.
  - PostgreSQL and SQLite `ON CONFLICT ... DO NOTHING/DO UPDATE` — extracts conflict target columns and SET columns.
  - MySQL and MariaDB `ON DUPLICATE KEY UPDATE` — extracts SET columns.
  - SQLite `INSERT OR REPLACE` and `INSERT OR IGNORE` — renders conflict resolution action.
  - INSERT...SELECT source flow is preserved when conflict clauses are attached.
  - Dialect-specific info hints explain the conflict handling model.
  - SQLite `ON CONFLICT` proxies through the PostgreSQL grammar when the bundled SQLite grammar rejects it.
- **DELETE join and USING visualization**: Added a DELETE compatibility parser (`src/webview/parser/statements/delete.ts`) and enhanced `dml.ts` to correctly visualize joined DELETE statements across dialects.
  - PostgreSQL `DELETE ... USING` — compatibility parser builds source flow via synthetic SELECT AST, with regex fallback for unparseable USING clauses.
  - PostgreSQL `DELETE ... USING (SELECT ...)` — extracts subquery sources from USING clause.
  - PostgreSQL `DELETE ... RETURNING` — annotates RETURNING columns on the DELETE result node.
  - MySQL/MariaDB/TransactSQL joined DELETE (`DELETE alias FROM ... JOIN ...`) — resolves alias targets to actual table names so write nodes display real table names, not aliases.
  - MySQL multi-table DELETE (`DELETE a, b FROM ... JOIN ...`) — each target resolved independently.
  - TransactSQL `DELETE ... OUTPUT` — strips OUTPUT clause, re-parses sanitized SQL, annotates OUTPUT columns on result node.
  - TransactSQL `DELETE ... OUTPUT INTO` — creates an additional write-target table node for the output sink.
  - `getDeleteSourceFromItems` now filters out target tables from source items (matching the UPDATE equivalent) to prevent duplicate read nodes.
- **Rich DDL visualization**: Expanded `tryProcessDdlStatement` (renamed from `tryProcessCreateStatement`) to produce structured flow graphs for ALTER, DROP, and TRUNCATE in addition to CREATE.
  - CREATE TABLE with column definitions, constraint details (PK, UNIQUE, NOT NULL), and foreign-key reference flow edges to referenced tables.
  - CREATE TABLE option details (PARTITION BY, CLUSTER BY, etc.) surfaced from `stmt.table_options`.
  - ALTER TABLE with per-expression detail extraction (ADD/DROP/RENAME COLUMN, ADD CONSTRAINT) and FK reference edges.
  - DROP TABLE/INDEX with multi-target support and IF EXISTS / ON table details.
  - TRUNCATE TABLE with suffix options (RESTART IDENTITY, CASCADE).
  - TRUNCATE recognized by `getDdlStatementInfo` and included in merged DDL batches (label changed to "Schema Changes").
  - Expanded CREATE regex to recognize EXTERNAL TABLE, STAGE, STREAM, TASK, PIPE.
  - New operation type badges: CREATE_TABLE, CREATE_VIEW, CREATE_OBJECT, ALTER, DROP, TRUNCATE with distinct colors.
- **Warehouse/external DDL parser**: Added a dialect-gated warehouse DDL compatibility parser (`src/webview/parser/statements/warehouseDdl.ts`) for cloud-native DDL that the AST parser cannot handle.
  - Hive/Athena `CREATE EXTERNAL TABLE` — columns, STORED AS, ROW FORMAT, LOCATION, TBLPROPERTIES.
  - BigQuery `CREATE EXTERNAL TABLE ... OPTIONS(...)` — format, uris extraction.
  - Trino `CREATE TABLE ... WITH (...)` — WITH block options, external_location flow.
  - Snowflake `CREATE STAGE` — URL source flow.
  - Snowflake `CREATE STREAM ... ON TABLE/VIEW` — source table read flow.
  - Snowflake `CREATE TASK` — warehouse, schedule, body summary.
  - Redshift `CREATE TABLE` with DISTSTYLE, DISTKEY, SORTKEY physical options.
  - Wired before session-command classifier in the parser pipeline.
- **Bulk data operation parser**: Added a dedicated bulk-operation compatibility parser (`src/webview/parser/statements/bulk.ts`) that renders real source/target flow graphs instead of collapsing bulk statements into utility-command boxes.
  - PostgreSQL/Redshift `COPY ... FROM` and `COPY ... TO` (file, S3, STDOUT).
  - PostgreSQL `COPY (SELECT ...) TO` — preserves inner SELECT flow graph.
  - Snowflake `COPY INTO <table> FROM <stage>` and `COPY INTO <stage> FROM (SELECT ...)`.
  - Redshift `UNLOAD ('SELECT ...') TO` — preserves embedded SELECT flow.
  - BigQuery `EXPORT DATA OPTIONS(...) AS SELECT` — extracts URI destination and SELECT source.
  - MySQL `LOAD DATA [LOCAL] INFILE` and Hive `LOAD DATA INPATH`.
  - Hive `INSERT OVERWRITE TABLE ... SELECT` and `INSERT OVERWRITE DIRECTORY ... SELECT`.
  - Removed overlapping `COPY`, `EXPORT DATA`, and `LOAD DATA` patterns from session-command classifier so batch parsing no longer merges these as "Session Setup".
- **Typed SQL Flow bootstrap contract**: Introduced `window.sqlCrackConfig` to carry webview bootstrap settings in a structured object while retaining legacy `window.*` fields for backward compatibility.
- **Workspace parser boundary adapter**: Added `src/workspace/parserConfig.ts` so workspace extraction modules consume a single workspace-facing parser bridge rather than importing deep webview parser internals directly.
- **Parser worker migration prep coverage**: Added characterization tests for parser worker migration paths (supersession/timeout/cancellation contracts and CSP/URI wiring expectations).
- **Dialect-switch smoke examples**: Added U6-focused example coverage to exercise one-click dialect-switch hint actions.
- **Configurable deferred query hydration threshold**: Added `sqlCrack.advanced.deferredQueryThreshold` (default `50`) to control when SQL Flow compacts non-active batch queries and hydrates them on demand.
- **Workspace Issues search**: Added a filter-as-you-type search box to the Workspace Issues page with match count status, clear button, section auto-hide when all items are filtered, and empty-state messaging.

### Changed

- **Issue banner wording**: Changed "Graph may be partial" to "Results may be incomplete" so the banner reads correctly across Graph, Lineage, and Impact tabs.

- **Shared SQL comment stripping**: Consolidated multiple `stripSqlComments` implementations to a single shared, quote-aware implementation in `src/shared/stringUtils.ts`.
- **Webview state persistence behavior**: Persist interval now uses dirty-flag gating to avoid redundant `postMessage` churn; renderer keyboard-driven state changes now dispatch persistence events.
- **Workspace extraction keyword management**: Moved reserved-word sets into shared extraction constants used by both reference and schema extractors.
- **Timer test determinism**: Replaced wall-clock watcher sleeps with fake-timer driven flows and isolated timer scopes to reduce suite-order coupling.

### Fixed

- **BigQuery ARRAY type detection regex hardening**: Replaced greedy `ARRAY<.*>` pattern with `ARRAY<[^>]*>` in dialect detection to prevent regex backtracking on nested angle brackets (e.g., `ARRAY<STRUCT<ARRAY<INT64>>>`).
- **Workspace UPDATE...FROM alias leakage**:
  - `extractUpdateFromAliases` now handles mixed/lowercase `UPDATE/FROM` detection.
  - Subquery aliases are captured with or without `AS`, preventing false table-reference leakage.
- **Workspace index race conditions**:
  - `buildIndex()` now waits for in-flight queued incremental updates before full rebuild.
  - Queue processing is serialized and safely re-runs if new updates arrive mid-flight.
- **Workspace disposal races**:
  - Added disposal guards in `WorkspacePanel` and `MessageHandler` to prevent post-dispose HTML writes and message posts from async callbacks.
  - Panel teardown now detaches index update callbacks and marks handler disposed.
- **Lineage read-failure visibility**: `LineageBuilder` now logs warning-level diagnostics when SQL file reads fail during CTE/alias extraction, instead of silently swallowing failures.
- **Runtime config normalization compatibility**: Webview runtime limit normalization now prefers typed config values with fallback to legacy window fields.
- **Deferred-query hydration line mapping**:
  - Hydrated deferred queries now apply the statement's absolute file-line offset from `queryLineRanges` after standalone re-parse.
  - Restores correct cursor sync and Cmd/Ctrl+click navigation for deferred queries in large SQL files.
- **Fallback navigation line metadata**:
  - Added `assignLineNumbers(...)` to all regex-fallback early-return paths (Teradata MERGE compatibility, timeout fallback, and parse-error fallback) so editor sync and node navigation retain source line mapping.
  - Extended line-number assignment heuristics for fallback/DML contexts (`MERGE`, `INTO`, `USING`, `INSERT`, `UPDATE`, `DELETE`) to improve non-SELECT node mapping.
- **Session/utility command dialect gating**: `tryParseSessionCommand()` and `getSessionCommandInfo()` now enforce the `dialects` restriction on session command patterns. Previously, dialect-scoped commands (e.g., Snowflake `USE WAREHOUSE`) matched on all dialects. Non-matching patterns now fall through to generic handlers instead of silently dropping the command.
- **Mixed-dialect batch query visualization**:
  - `parseSqlBatch()` now honors per-statement `-- Dialect: ...` directives during batch parsing instead of forcing the file-level dialect across all statements.
  - Session and merged-DDL batch grouping now flush on dialect boundaries so mixed files do not incorrectly merge statements across dialect scopes.
  - Plain non-CTAS `CREATE TABLE` now renders as a single created-table result node with foreign-key reference flow, instead of showing a duplicate target-to-result chain.
- **Redshift generic DDL compatibility fallback**: Redshift now proxies generic `CREATE`, `ALTER`, `DROP`, and `TRUNCATE` statements through the PostgreSQL grammar when the bundled Redshift grammar rejects structurally compatible DDL. This fixes example-file cases such as multi-target `DROP TABLE IF EXISTS ...` rendering as empty partial results.
- **Empty executable query recovery in SQL Flow**: When a batch query tab contains executable SQL but reaches the renderer with `nodes.length === 0`, the webview now reparses the stored statement payload before showing an empty-state error. Unrecoverable reparses now degrade to an explicit query error instead of the generic "No visualization data" blank state.
- **Lineage tooltip/context-menu overlap**: Right-clicking a lineage node now hides the tooltip before showing the context menu, and tooltip hover is suppressed while the context menu is open.
- **External node "Open file" in lineage context menu**: The "Open file" menu item is now hidden for external reference nodes (which have no file path), and the tooltip hint text is contextual per node type instead of always showing "Double-click to open file".
- **External node column info**: External nodes now show "Unavailable" for column count in tooltips, and the context menu shows a disabled "Column definitions unavailable" item with an explanatory title attribute.
- **Issues search hidden attribute override**: Added explicit `[hidden]` CSS selectors for `.list-item`, `.missing-card`, and `.section` elements to prevent `display: flex` from overriding the HTML `hidden` attribute used by the search filter.

### Tests

- Added workspace regressions for:
  - UPDATE...FROM alias parsing (case-insensitive and bare alias forms),
  - index rebuild vs queued update serialization,
  - post-dispose message/html guard behavior in workspace panel handlers.
- Added boundary tests ensuring workspace extraction modules route through the parser adapter contract.
- Added runtime config contract source tests for typed bootstrap wiring and renderer no-`window as any` usage on key bootstrap fields.
- Updated audit source-read regression expectations for advanced runtime limit normalization to match the new typed config path.
- Added fallback line-number regression tests covering Teradata MERGE compatibility path, timeout fallback path, and parse-error fallback path.
- Added MERGE compatibility parser tests covering all 6 supported dialects, subquery/CTE sources, multiple WHEN clauses, schema-qualified/quoted table names, SET/INSERT column extraction, and dialect-specific hint content.
- Added session command dialect gating regressions: Snowflake-only `USE WAREHOUSE` correctly falls through to generic `USE` on PostgreSQL; batch parsing preserves non-Snowflake session commands.
- Added UPSERT visualization tests covering PostgreSQL ON CONFLICT (DO NOTHING, DO UPDATE, INSERT...SELECT), MySQL/MariaDB ON DUPLICATE KEY UPDATE, SQLite INSERT OR REPLACE/IGNORE, and SQLite ON CONFLICT via PostgreSQL proxy AST.
- Added bulk operation visualization tests covering PostgreSQL COPY FROM/TO (including COPY query export and STDOUT), Snowflake COPY INTO (stage load and SELECT export), Redshift UNLOAD and COPY import, BigQuery EXPORT DATA, MySQL LOAD DATA INFILE, Hive LOAD DATA INPATH, Hive INSERT OVERWRITE TABLE/DIRECTORY, session-command misclassification regressions, and batch separation regressions.
- Added mixed-dialect batch regressions covering per-statement dialect directives, DDL/session merge boundaries, and the `examples/ddl-warehouse-operations.sql` Q8 multi-target DROP TABLE case under autodetected Redshift entry dialect.
- Added SQL Flow recovery wiring regressions to ensure empty executable batch queries reparse before rendering and convert unrecoverable empty reparses into explicit query errors.
- Added behavioral coverage for extractors and webview helpers.
- Added rendering tests for dispatcher, canvas setup, and cloud layout helpers.
- Added webview tests for modal, renderer hooks, pulse animation, and tooltip hooks.
- Added node selection and analytical node rendering tests.
- Added interaction tests for keyboard listeners, zoom-pan listeners, and drag listener flows.
- Added toolbar tests for search box and feature menu interactions.
- Added UI tests for breadcrumb bar, legend bar, and command bar components.
- Added UI tests for pinned tabs interactions and compare view lifecycle.
- Added unit and integration tests for core extension modules: `extension.ts`, `logger.ts`, and `visualizationPanel.ts` (180 new tests).
- Added unit tests for workspace panel modules: `settings.ts`, `text.ts`, and `impactExport.ts` (67 new tests). Added `ColorThemeKind` enum and `activeColorTheme` to vscode mock.
- Expanded node navigation test coverage (viewport checks, center/fit/zoom-to-node, connected node cycling).
- Added workspace issues search wiring tests, lineage discoverability tests for external node context menu and tooltip behavior, and issue banner text regression.

## [0.4.3] - 2026-02-24

### Added

- **Column lineage for DDL statements**: CREATE VIEW, REPLACE VIEW, and CREATE TABLE AS SELECT now support column lineage tracing (C key) and column flow highlighting. Previously these features only worked for standalone SELECT queries.
- **Performance hints for DDL statements**: Filter pushdown, non-sargable expression detection, join order analysis, and other performance hints now fire for the inner SELECT of DDL statements.
- **One-click "Switch dialect" action in syntax hints**: Dialect-specific syntax warnings now include a clickable action to switch to the suggested dialect directly from the hint panel, instead of text-only suggestions.

### Fixed

- **Stats panel black scrollbar**: Added themed scrollbar styles for the stats panel's table list, matching the existing hints and column lineage panel scrollbar styling. Fixes unstyled browser-default (black) scrollbars.
- **Wheel handler missing `{ passive: false }`**: Added `{ passive: false }` to wheel event listeners in the main SVG zoom/pan and cloud node zoom handlers, so `preventDefault()` is respected and page scroll doesn't leak through.

### Accessibility

- **SVG `role="group"`**: Main SVG canvas now has an explicit `role="group"` attribute for screen readers.
- **`aria-live` on search count and zoom level**: Search result count and zoom level indicators now have `aria-live="polite"` so screen readers announce changes.
- **Edge types announced during keyboard navigation**: `announceFocusedNode()` now reports edge types (e.g., "2 join, 1 from upstream") instead of just connection counts.

## [0.4.2] - 2026-02-24

### Fixed

- **VSIX package bloat**: Updated `.vscodeignore` to exclude `coverage/`, `docs/.venv/`, `out-cjs/`, `tests/`, `examples/`, `scripts/`, `youtube/`, and other dev-only files. Reduces packaged files from ~1548 to 16.

## [0.4.1] - 2026-02-24

### Added

- Added Q10/Q11 showcase queries in `examples/demo-showcase.sql` to exercise complex CTE UNION convergence and recursive chaining patterns.

### Fixed

- **CTE/subquery UNION convergence**: UNION, UNION ALL, INTERSECT, and EXCEPT branches inside CTEs now properly converge — both left and right branches connect to the set operation node instead of only the left branch. Chained set operations (A UNION B UNION C) cascade correctly.
- **CTE subquery→outer clause connectivity**: When a CTE wraps a subquery (e.g., `FROM (SELECT ...) GROUP BY`), downstream nodes like GROUP BY and AGGREGATE are now connected to the subquery output instead of floating disconnected. `parseCteOrSubqueryInternals()` now returns the last node ID (`string | null`) so callers can chain from it.
- **Cloud child node details panel not showing**: Clicking a child node inside a CTE cloud container (e.g., AGGREGATE, GROUP BY, WHERE) now opens the Node Details side panel for that specific node. Previously, clicks bubbled up to the parent cloud and always showed the CTE node info. Added `selectNode` callback with `stopPropagation` to cloud subflow child nodes.
- **Details panel and navigation not finding child nodes**: The Node Details panel and Ctrl+click source navigation now recursively search through `node.children` to find cloud child nodes, instead of only searching the top-level `currentNodes` array.
- **Oracle/Teradata parser compatibility for DDL-heavy files**: Expanded preprocessing rewrites for Oracle and Teradata CREATE/ALTER table patterns (including Oracle physical/storage tails and data-type rewrites, plus Teradata table-option tails) to reduce partial fallback parsing.
- **Audit sections 1/3 UX and reliability fixes**: Addressed debug-log recursion crash, comments-only SQL guidance, loading overlay timing, non-SQL editor toolbar state, pinned-tab URI restore, and persisted SQL Flow UI state recovery.
- **Audit section 2 performance/memory hardening**: Removed repeated line-splitting in batch parsing, optimized splitter keyword matching hot paths, cached undo serialization checks, diffed virtualized edges instead of rebuilding, debounced workspace index persistence, and added deferred hydration for large batch queries.
- **Audit sections 4/5 accessibility and parser edge cases**: Improved keyboard and ARIA behavior for SQL Flow canvas/tooling, strengthened theme contrast tokens, hardened fallback parser Unicode handling, and added parser guards for statement scanning/UNION column mismatch scenarios.

### Tests

- Added CTE UNION convergence regression tests (UNION, UNION ALL, INTERSECT, EXCEPT two-branch edge convergence; chained UNION cascading; `parseCteOrSubqueryInternals` return type guard).
- Added CTE subquery→outer clause connectivity tests (GROUP BY downstream of FROM, UNION+GROUP BY chaining, WHERE+JOIN flow chain completeness).
- Added cloud child node selection regression tests (click handler with `stopPropagation`, `selectNode` callback wiring through renderer, `findNodeById` recursive search in both details panel and node selection).
- Added audit section 1/3 regression coverage for SQL Flow state persistence, restore flows, and toolbar/editor-state behavior.
- Added audit section 2 regression guards (`tests/unit/section2PerformanceRegressions.test.ts`) and behavioral tests for parser async yielding, undo serialization caching, and index persistence debounce/flush paths.
- Added accessibility/parser-hardening regression coverage for audit sections 4/5.

## [0.4.0] - 2026-02-22

### Added

- **Teradata SQL dialect support**: Teradata is now a first-class dialect in SQL Crack.
  - Added `Teradata` to `SqlDialect` type union, VS Code settings dropdown, and SQL Flow toolbar dialect selector.
  - Teradata-specific function registry: aggregates (XMLAGG, KURTOSIS, SKEWNESS, CORR, STDDEV family, REGR family, APPROX_COUNT_DISTINCT), window functions (CUME_DIST, PERCENT_RANK, PERCENTILE_CONT, PERCENTILE_DISC), and TVFs (TABLE, XMLTABLE, STRTOK_SPLIT_TO_TABLE).
  - Dialect auto-detection with 13 Teradata-specific patterns: `VOLATILE TABLE`, `MULTISET/SET TABLE`, `PRIMARY INDEX`, hash functions (`HASHROW`, `HASHBUCKET`), `COLLECT STATISTICS`, `CREATE MACRO`, `JOIN INDEX`, `LOCKING ... FOR ACCESS`, `SAMPLE`, `SEL` shorthand, `RANGE_N`/`HASHBAKAMP`, `NORMALIZE`, `RENAME TABLE/VIEW`.
  - Teradata preprocessing (15 rewrite steps): `SEL` → `SELECT`, `REPLACE VIEW` → `CREATE OR REPLACE VIEW`, `LOCKING ... FOR ACCESS` stripping, `VOLATILE`/`MULTISET`/`SET`/`GLOBAL TEMPORARY` stripping, `PRIMARY INDEX(...)` stripping, `ON COMMIT PRESERVE/DELETE ROWS` stripping, `SAMPLE`/`TOP n` stripping, `NORMALIZE` stripping, `WITH DATA`/`WITH NO DATA` stripping, `QUALIFY` stripping (shared depth-aware scanner), `UPDATE t FROM s` → comma-join rewrite, `WITHIN GROUP(...)` stripping, `RANGE BETWEEN INTERVAL` safe fallback, bare `DATE` → `CURRENT_DATE`, `WHEN MATCHED AND` conditional stripping, reserved-word alias backtick quoting.
  - Teradata session commands: `DATABASE`, `COMMENT ON`, `COLLECT STATISTICS`, `RENAME TABLE/VIEW`.
  - Teradata-specific syntax warnings when Teradata patterns are used in non-Teradata dialects.
  - Teradata → MySQL proxy mapping for AST parsing.
  - Added Teradata example files (`examples/teradata-basic.sql`, `examples/teradata-advanced.sql`, `examples/teradata-ddl.sql`).
- **Oracle SQL dialect support**: Oracle is now a first-class dialect in SQL Crack.
  - Added `Oracle` to `SqlDialect` type union, VS Code settings dropdown, and SQL Flow toolbar dialect selector.
  - Oracle-specific function registry: aggregates (LISTAGG, COLLECT, XMLAGG, MEDIAN, STATS_MODE), window functions (RATIO_TO_REPORT, CUME_DIST, PERCENT_RANK, PERCENTILE_CONT, PERCENTILE_DISC), and TVFs (XMLTABLE, JSON_TABLE, TABLE, XMLSEQUENCE).
  - Dialect auto-detection with 10 Oracle-specific patterns: `CONNECT BY`, `ROWNUM`, `NVL`/`DECODE`, `MINUS`, sequence `.NEXTVAL`/`.CURRVAL`, `(+)` outer joins, `SYSDATE`/`SYSTIMESTAMP`, `PIVOT`, `AS OF SCN/TIMESTAMP` (flashback), `MODEL DIMENSION/MEASURES/RULES`.
  - Oracle preprocessing: strips `(+)` outer join operators, rewrites `MINUS` → `EXCEPT`, strips `START WITH`/`CONNECT BY`/`ORDER SIBLINGS BY` hierarchical clauses, strips `PIVOT`/`UNPIVOT` clauses, strips `AS OF SCN/TIMESTAMP` flashback queries, strips `MODEL` clauses, strips `RETURNING ... INTO` bind variables.
  - Oracle optimizer hints (`/*+ ... */`) detected and surfaced as info hints.
  - Oracle-specific syntax warnings when Oracle patterns are used in non-Oracle dialects.
  - Oracle → PostgreSQL proxy mapping for AST parsing (PostgreSQL is the closest supported parser dialect).
  - `PL/SQL` alias normalization for the `defaultDialect` setting.
  - Added Oracle complex example file (`examples/oracle-complex.sql`) with 10 queries covering hierarchical queries, (+) joins, MINUS, DECODE/NVL, sequences, and ROWNUM.
- **Unified workspace preprocessing**: Workspace extractors (`referenceExtractor`, `schemaExtractor`) now apply all dialect preprocessing transforms via `preprocessForParsing()` — PostgreSQL (AT TIME ZONE, type-prefixed literals), Snowflake (deep path collapse), CTE hoisting, GROUPING SETS rewrite, and Oracle syntax. Previously workspace extractors had no preprocessing.
- **TVF registry coverage expansion**: Added missing table-valued functions across dialects:
  - Redshift: `UNNEST`, `GENERATE_SERIES`
  - Hive: `JSON_TUPLE`, `PARSE_URL_TUPLE`
  - Athena: `SEQUENCE`, `FLATTEN`
  - Snowflake: `EXTERNAL_TABLE_FILES`, `INFER_SCHEMA`
  - BigQuery: `ML.TRAIN`, `VECTOR_SEARCH`
- **Parser compatibility preprocessors**:
  - `GROUPING SETS` rewrite support for parser compatibility.
  - Snowflake deep path collapsing for `:<path>` chains with 3+ levels.
- **Unrecognized TVF hinting**: FROM-clause function calls that are not recognized as table-valued now emit a low-severity quality hint with guidance to add custom TVFs.
- **Additional dialect auto-detection coverage**: Added parser auto-detection patterns for Hive, Trino, Athena, Redshift, and SQLite to improve cross-dialect retry selection on mixed SQL corpora.
- **Workspace lineage discoverability features**:
  - Filter/search table list in lineage start view.
  - Export selected node lineage as JSON from the workspace context menu.
  - Expanded lineage keyboard affordances for node/column navigation and quick actions.
- **Workspace graph context-menu productivity action**:
  - Added `Copy Connections` action to copy a formatted upstream/downstream dependency summary for the selected node.
- **SQL Flow keyboard easter eggs**: Added Matrix and zero-gravity keyboard-triggered modes in the SQL Flow webview.
- **SQ badge for expression subquery source tables**: Tables discovered via expression subqueries (WHERE/SELECT/HAVING/ON) now display a violet **SQ** badge, dashed stroke, dashed edge, and legend entry — visually distinguishing them from direct FROM/JOIN table references.
- **Circular dialect dropdown**: Toolbar dialect selector now renders options in circular order starting from the active dialect, so switching between adjacent engines is continuous.

### Changed

- **Large-file refactor completed (Phases 1-6)**: Split major orchestrators into focused modules while preserving behavior and public workflows.
  - `sharedStyles.ts`: 4,620 -> 68 lines (style assembler + extracted style modules)
  - `sqlParser.ts`: 6,269 -> 1,071 lines (orchestrator + parser module tree)
  - `renderer.ts`: 9,686 -> 3,040 lines (orchestrator + extracted rendering/feature/interaction/navigation modules)
  - `clientScripts.ts`: 4,183 -> 173 lines (script assembler + extracted script fragments)
  - `workspacePanel.ts`: 2,568 -> 780 lines (orchestrator + extracted panel modules)
  - `toolbar.ts`: ~2,000 -> 475 lines (orchestrator + extracted toolbar modules)
- **Workspace message routing hardening**: Typed workspace message protocol and host router now explicitly handle PNG save/error round-trips from webview exports.
- **Shared escaping helper adoption**: Consolidated additional non-renderer HTML escaping paths to `src/shared/stringUtils.ts`.
- **SQL Flow icon**: Replaced graph-node circle icon with bold **SC** letterform SVGs (path-based, compatible with VS Code and Cursor). Menu entries now use the custom SC icon instead of the generic `$(database)` codicon.
- **PIVOT detection shared**: Renamed `hasTSqlPivot` → `hasPivot` in dialect detection; PIVOT now scores for both TransactSQL and Oracle.
- **Toolbar pin affordance refresh**: Replaced the pin glyph with a cleaner pushpin icon and reordered controls to keep pin-related actions grouped (`View location` → `Pin visualization as new tab` → `Pinned tabs`).
- **Examples compare documentation**: Expanded `examples/README.md` with a dedicated "Compare with Baseline Query" section and updated wording to reference the compare button label (instead of legacy `⇆` symbol text).
- **Workspace scope behavior**: Workspace analysis/indexing now respects the selected subfolder scope more consistently across scanning and interactive UX flows.
- **Lineage graph presentation and controls**:
  - Improved viewport utilization for sparse lineage graphs (layout spacing and auto-fit behavior).
  - Removed the redundant lineage legend toggle icon near zoom controls while preserving the `L` shortcut and bottom legend controls.
  - Simplified lineage stats: removed redundant node count badge and relationship count; upstream/downstream counts now include external nodes with a parenthetical annotation.
  - Removed CTEs from lineage list view — CTEs are query-scoped and their referenced tables/views already appear as lineage nodes.
  - Moved direction filter buttons (Upstream/Both/Downstream) into the graph header row to save vertical space.
- **Workspace Dependencies Graph UX refresh (navigation-first model)**:
  - Graph header now keeps only Graph/Lineage/Impact tabs and two explicit graph modes (Files/Tables) with mode-specific context copy.
  - Added persistent graph state chips/reason text so users can see when search/focus/trace filters are reducing visibility.
  - Added search next/previous navigation controls with match count feedback and current-match highlighting.
  - Selection panel actions were streamlined to task language: `Trace in Lineage`, `Analyze in Impact`, `Show tables in file`, `Open file`.
  - Added context actions in the Selection area for graph-level exploration controls: `Focus neighbors`, `Trace upstream`, `Trace downstream`, `Clear graph state`.
  - Introduced local opt-in Workspace UX instrumentation hooks for key graph actions/events (no server dependency required).
- **Workspace dependency-debugging flow improvements**:
  - Edge selection now exposes a "Why this edge?" drilldown with sampled file/line/context references and quick-open for the first reference.
  - Issues view now includes `Show in graph` actions that route directly back to Graph with prefilled query context.
  - Graph search no-result state now offers fuzzy suggestions for likely table/view labels.
  - Selection panel now includes a two-endpoint shortest-path flow: `Set as start`, `Set as end`, `Show path`, and `Clear path`.
- **Workspace graph polish and discoverability updates**:
  - Merged keyboard hints into a collapsible `Shortcuts` panel inside the bottom legend bar.
  - Removed the redundant Graph-mode `?` help affordance to reduce competing help surfaces.
  - Context menu actions now hide unavailable upstream/downstream items in Files mode instead of graying them out, reducing dead-option friction.
  - Graph empty-state copy is now mode-specific (`No files match this search` / `No tables/views match this search`).
  - Graph search debounce aligned to SQL Flow timing for more consistent typing behavior.
  - Graph search clear now provides visual flash feedback in the search control to explain why results changed.
  - Removed visible `L` keyboard legend hint from the primary rail while retaining the `L` keybinding.
  - Added a small top offset to the Graph sidebar `Export` section for cleaner separation from Selection actions when the Selection panel expands.
- **Workspace lineage & navigation trust improvements**:
  - "Why am I seeing this graph?" panel is now context-aware: shows active mode, parse issue counts, active search filters, empty-index and empty-graph explanations, and stale-index warnings instead of static guidance copy.
  - Selection panel depth now reads "N levels up, M levels down (visible)" with a tooltip clarifying it reflects rendered graph edges, not full system lineage depth.
  - Edge evidence panel now offers "View all N references" expand/collapse instead of truncating at 6 with a static "+N more" label.
  - Impact cross-view prefill now shows "Prefilled from graph — select a change type and click Analyze Impact to run" with a subtle button pulse, instead of silent prefill.
  - Index freshness badge now includes a dirty/clean signal: shows "(N changed)" when files have changed since the last index build, and promotes to `stale` level even if the index is recent.
  - Lineage search wording corrected from "tables" to "tables/views" for show-all button and empty-filter message.
  - Lineage empty-state tip updated from "more SQL files you have open" to guidance about refreshing the index and workspace scope.
  - External nodes now show "Trace in Lineage (limited)" with a tooltip explaining the external reference constraint, and empty-lineage states for external nodes provide explicit "not indexed" messaging instead of generic "no relationships" text.
- **SQL Flow batch result navigation UX**:
  - Replaced the failed-only dropdown summary with compact inline status chips (`ok`, `failed`, `partial`) in the existing batch-tabs row (no new panel/row).
  - Added scoped navigation state so batch controls (`⏮`, `◀`, `▶`, `⏭`) and keyboard shortcuts (`[` and `]`) navigate within the active status scope.
  - Batch tab card rendering now honors active scope (show only matching query cards), including auto-jump into scope when current selection is outside the selected status set.
  - Retained disabled zero-count chips for status visibility without adding extra UI footprint.

### Fixed

- **Context menu lineage routing false negatives**: Context menu upstream/downstream actions now use the canonical node ID (`contextMenuTarget.id`) instead of reconstructing it from `type:lowercase(label)`, preventing "no upstream/downstream" false negatives for schema-qualified, aliased, or case-sensitive nodes. The `analyzeImpact` action now passes the actual node type instead of hardcoding `'table'`.
- **Impact cross-links misroute for views**: Impact analysis report cross-link buttons ("View Lineage Graph", "View Details") now derive node ID prefix and `data-node-type` from the actual target type (table vs view) instead of hardcoding `table:` and `data-node-type="table"`. The `ImpactReport.target.type` union was extended to include `'view'`.
- **Cloud node not draggable**: Removed internal pan mousedown/mousemove/mouseup listeners from cloud `nestedSvg` that intercepted whole-cloud drag via the cloud rect. Wheel zoom for internal navigation is preserved.
- **Cloud arrow disconnects when dragging CTE node**: Removed `updateCloudAndArrow` call from the node drag path — the cloud is a child of the node group, so the group transform already moves it correctly. Calling `updateCloudAndArrow` with absolute coordinates inside the transformed group caused the arrow to overshoot.
- **Search not clearing when text is deleted**: The search input listener now calls `onClearSearch()` when the input value becomes empty, resetting breadcrumbs and highlights (same as pressing Escape).
- **R key now triggers full refresh**: Pressing `R` dispatches a `sql-crack-reset-view` event that triggers a full re-parse and re-render (same as the toolbar refresh button), collapsing all expanded cloud nodes and resetting positions.
- **Parse error context clarity**: Parse errors now include the offending SQL source line in both the error badge tooltip and the canvas error overlay, and stored parse-error SQL context was expanded (200 → 500 chars) for more reliable source-line extraction.
- **Cross-dialect retry reliability**: Reduced dialect false positives from time literals like `00:00:00` and ensured dialect auto-retry applies compatibility preprocessing (`AT TIME ZONE`, type-prefixed literals) before regex fallback.
- **CONNECT BY + ORDER SIBLINGS BY stripping**: The preprocessing regex incorrectly terminated at `ORDER SIBLINGS BY` (treating it as a regular `ORDER BY`). Replaced with a keyword-scanning approach that correctly identifies and strips all three hierarchical clause types.
- **CONNECT BY inside CTE bodies**: Hierarchical clause stripping now works correctly within CTE subqueries.
- **T-SQL warning too broad for Oracle**: The T-SQL syntax warning was fully suppressed when Oracle was selected. Now only the ambiguous PIVOT signal is suppressed; T-SQL-only constructs (CROSS APPLY, TOP) still warn on Oracle dialect.
- **RETURNING INTO cross-statement corruption**: The `RETURNING ... INTO` regex could match across semicolons into a subsequent statement (e.g., `UPDATE ... RETURNING id; INSERT INTO ...`). Constrained to single-statement scope with `[^;]` guard.
- **GROUP BY clause scanning performance**: `findGroupByClauseEnd()` no longer runs regex matching against `substring()` at each character offset (quadratic behavior). The scan now uses a linear keyword boundary check.
- **Hint duplication on retry preprocessing**: Parser compatibility hints are now deduplicated when parse retry applies the same rewrites.
- **Keyboard sibling cycling at same depth (`←/→`)**: Sibling navigation now falls back to visual row/column bucketing when semantic `depth` metadata is too strict, so side-by-side nodes (for example `customer_segments` and `regional_metrics` in `examples/demo-showcase.sql`) can be cycled reliably.
- **Focus direction shortcuts (`U` / `D` / `A`)**: Selecting focus direction now immediately enables focus mode when a node is selected and refreshes the breadcrumb label (`Focus: Upstream/Downstream/All`) to match the active mode.
- **WHERE node condition rendering (`[object Object]`)**: Filter details now format nested AST operands correctly (wrapped `column_ref`, `expr_list`/`IN`, function/unary operands), preventing `[object Object]` placeholders in Q1 (`examples/demo-showcase.sql`) and similar queries.
- **Compare overlay label collisions**: Removed/ghost diff nodes are now repositioned when they overlap active nodes, preventing stacked/overlapping text in side-by-side compare mode.
- **Duplicate repeated-table performance hints**: Prevented overlapping hints for the same table/count pair (for example `scanned 2 times` + `is accessed 2 times`) by deduplicating repeated-scan/access signals across analyzers.
- **Aggregate detail placeholders in CASE expressions**: Aggregate node details now format `EXTRACT(...)` and CASE `ELSE` branches correctly, eliminating residual `?` placeholders in Query 3-style expressions.
- **Function usage stats from scalar subqueries**: Query Stats now includes aggregate/scalar functions found inside expression subqueries (for example Query 4 `COUNT(*)` scalar subquery), not just top-level SELECT expressions.
- **Workspace lineage export reliability**:
  - Export no longer fails when a workspace node cannot be resolved to a lineage node ID; unresolved nodes now export with empty upstream/downstream arrays and resolution metadata.
  - Added defensive guards around graph payload column extraction and column-search matching to prevent malformed data from breaking export/search paths.
- **Workspace lineage parity and shortcut correctness**:
  - Fixed upstream count mismatch between lineage cards and lineage detail views by aligning internal-node counting and depth usage.
  - Fixed `Cmd/Ctrl+C` conflicts where copy actions could incorrectly trigger column-lineage shortcuts.
  - Escape now correctly clears active column trace and returns the lineage view to normal state.
  - Arrow-key column navigation now auto-updates the column trace panel without requiring Enter.
  - Suppressed overlapping table tooltip behavior while column trace panel is active.
- **Workspace export/render guards**:
  - SVG/PNG export now strips `foreignObject` content and clears pan/zoom transform from the cloned SVG to prevent off-center or failed raster exports.
  - Restored HTML entity handling in workspace tooltip sanitizer paths.
- **Workspace lineage/state robustness**: Added null/race guards and state-preservation fixes across lineage loading, minimap/tooltip bounds, and cross-view transitions.
- **Workspace Graph onboarding overlap on first load**:
  - Prevented stacked first-load surfaces by default-hiding the explain panel unless explicitly opened.
  - Hid graph overlay chrome (keyboard hints and zoom toolbar) while empty/welcome overlays are active.
  - Updated the welcome-card `Why am I seeing this?` action to transition cleanly (dismiss welcome -> open explain) instead of rendering both states simultaneously.
- **Workspace Graph header search collisions**:
  - Reworked graph search sizing to be shrink-safe under dense header controls.
  - Removed ambiguous `Scope: current mode` suffix to avoid a “double search field” impression and compacted control sizing.
- **Graph->Lineage node routing (`table_0` fallback issue)**:
  - Fixed graph-to-lineage handoff so workspace graph IDs (for example `table_0`) are resolved to lineage IDs (for example `table:customer_summary_2024`) before rendering lineage graph views.
  - Threaded node metadata (`nodeLabel`, `nodeType`) through `getLineageGraph` messaging to support deterministic host-side resolution.
- **Graph->Lineage trace reliability for searched/external nodes**:
  - Fixed `Trace in Lineage` and node double-click flows to always include stable node metadata from the selected graph node when action attributes are missing.
  - Expanded lineage node resolution to match qualified/unqualified names (for example `carriers` resolving to `raw.carriers`) to prevent false empty-lineage states such as `external_90 has no upstream or downstream relationships`.
- **Workspace Graph back-navigation and state consistency**:
  - Back button behavior now consistently returns to Graph for Graph-origin lineage navigation while preserving `Back to Lineage` for in-lineage drilldowns.
  - Restored graph selection state persistence across tab switches by saving graph view state before highlight cleanup.
  - Mode switches now clear stale selection details/cross-links and reset path status so old node details do not linger while the new mode renders.
- **Workspace export dropdown consistency**:
  - Normalized advanced export option styling so `SVG` onward uses the same left alignment and text contrast as `Copy to clipboard (PNG)` and `Save as PNG`.
- **Workspace graph interaction runtime regression**:
  - Removed stale `focusBtn` references from graph scripts that could break interaction flows after moving focus actions to the Selection panel.
- **Workspace graph search count visibility**:
  - Fixed search-count rendering by explicitly using inline display state so `X of Y` feedback is visible when matches exist.
- **Aggregate window function parser compatibility (`FILTER ... OVER`)**:
  - Added preprocessing support to strip `FILTER (WHERE ...)` clauses before parsing, preventing failures on valid SQL patterns like `max(col) FILTER (WHERE ...) OVER (...)`.
- **CTE hoisting with quoted CTE names**:
  - Fixed nested CTE hoisting when CTE names are quoted (`"name"`, `` `name` ``, `[name]`) so multi-block nested `WITH` queries hoist reliably.
- **Indented `SEL` not detected or preprocessed**: Both detection and preprocessing regexes only matched `SEL` at absolute line start or after `;`. Indented Teradata queries (`  SEL id FROM t`) now correctly detected and rewritten.
- **`LOCKING TABLE <object> FOR ACCESS` not stripped**: The LOCKING regex only handled the bare `LOCKING TABLE FOR ACCESS` form without an object name. Object-qualified forms like `LOCKING TABLE customers FOR ACCESS` are now stripped correctly.
- **Teradata reserved words leaked into global scope**: Words like `sample`, `normalize`, `locking` were added to the global `SQL_RESERVED_WORDS` set, causing `SELECT * FROM sample` to return no table references in MySQL mode. Teradata-specific reserved words are now dialect-scoped.
- **QUALIFY clause stripping depth-awareness**:
  - `stripQualifyClauses()` now uses depth-aware scanning (`findQualifyClauseEnd()`) instead of flat regex terminator matching. Previously, `ORDER BY` inside `OVER()` parentheses was incorrectly treated as a clause boundary, breaking queries like `QUALIFY ROW_NUMBER() OVER (PARTITION BY x ORDER BY y) <= 3`.
- **Snowflake syntax preprocessing compatibility**:
  - Added Snowflake compatibility rewrites for parser ingestion: `QUALIFY` stripping, `IFF()` rewrite to `CASE`, trailing-comma cleanup before `FROM/WHERE`, and `::TYPE` cast suffix stripping.
- **Teradata advanced query partial parsing in SQL Flow**:
  - Eliminated partial fallbacks for Teradata MERGE statements in `examples/teradata-advanced.sql` (Q1/Q2) by adding a Teradata MERGE compatibility parse path that preserves source/target/branch structure without setting `partial`.
  - Eliminated partial fallback for Teradata XML aggregation query patterns (Q23) by extending Teradata preprocessing with:
    - `XMLAGG(... ORDER BY ...)` argument rewrite (ORDER BY stripped at depth 0 inside XMLAGG),
    - XML method-chain stripping for `.RETREIVE(...)` / `.RETRIEVE(...)`.
  - Result: `examples/teradata-advanced.sql` now parses as `35/35` non-partial statements under Teradata dialect.
- **IN-subquery source tables missed for `expr_list` AST shape**: `findSubqueriesInExpression()` did not handle arrays emitted by node-sql-parser for `IN (SELECT ...)` expressions, causing subquery source tables (e.g., `departments`) to be silently dropped from the graph.
- **MERGE visualization quality**: Fixed three issues with MERGE statement rendering in the fallback parser:
  - `SET` keyword falsely extracted as a table node from `UPDATE SET` inside MERGE WHEN clauses (added negative lookahead to UPDATE regex pattern).
  - MERGE node displayed an oversized empty box because `details[]` is not rendered for 'result' type nodes — moved WHEN clause and column info into the visible `description` field.
  - Fallback parser results had no layout applied (dagre was skipped), causing nodes to stack vertically with crossed edges instead of aligning source tables side-by-side above the MERGE node.

### Documentation

- Updated `README.md` Architecture Overview to a single current tree (removed duplicate architecture trees).
- Added Cursor installation instructions to `README.md` with Open VSX Registry link and publisher-qualified search name.

### Tests

- Added `UndoManager.getInitial()` unit tests (5 cases: basic, after undo/redo, empty, cleared, max history eviction).
- Added interaction regression characterisation tests guarding against re-introduction of cloud drag, arrow disconnect, search clear, and reset view bugs.
- Added regression coverage for parse-error source-line propagation (index → toolbar tooltip → renderer overlay), including absolute-to-relative statement line mapping.
- Added parser regressions for cross-dialect auto-retry behavior (including `examples/postgres_complex.sql`) and time-literal detection safety.
- Added workspace lineage routing regression for external graph IDs with unqualified labels resolving to qualified lineage node names.
- Added Teradata dialect detection tests (VOLATILE TABLE, MULTISET, PRIMARY INDEX, LOCKING, SAMPLE, SEL shorthand, hash functions, COLLECT STATS, macros, JOIN INDEX, RANGE_N, NORMALIZE, RENAME).
- Added Teradata preprocessing tests (SEL rewrite, LOCKING stripping, VOLATILE/MULTISET/SET stripping, PRIMARY INDEX stripping, SAMPLE/TOP stripping, QUALIFY depth-aware stripping, REPLACE VIEW rewrite, UPDATE FROM comma-join rewrite, bare DATE → CURRENT_DATE, reserved-word alias quoting, WITHIN GROUP stripping, RANGE BETWEEN INTERVAL fallback, combined constructs).
- Added Teradata end-to-end parsing tests (basic SELECT, JOINs, CTEs, window functions, MERGE, DML, QUALIFY, UPDATE FROM, DATE keyword, PERCENTILE_CONT with WITHIN GROUP).
- Added Oracle dialect detection tests (CONNECT BY, (+) joins, ROWNUM + sequences, NVL/DECODE, comment masking).
- Added Oracle preprocessing tests (outer join removal, MINUS → EXCEPT, START WITH/CONNECT BY stripping, ORDER SIBLINGS BY, CTE-nested hierarchical queries, string literal safety).
- Added Oracle end-to-end parsing tests (basic SELECT, WHERE, CTEs, JOINs, window functions, (+) join preprocessing, MINUS rewriting).
- Added Oracle PIVOT/UNPIVOT preprocessing tests (basic, nested subquery, combined with (+) joins).
- Added Oracle FLASHBACK (AS OF SCN/TIMESTAMP) preprocessing tests.
- Added Oracle MODEL clause preprocessing tests (DIMENSION BY/MEASURES/RULES, PARTITION BY, column-name false positive guard).
- Added Oracle RETURNING INTO preprocessing tests (single/multiple bind vars, multi-line, cross-statement boundary safety).
- Added Oracle optimizer hints detection test.
- Added `preprocessForParsing()` unified tests (PostgreSQL, GROUPING SETS, Oracle, Snowflake, CTE hoisting, no-op passthrough).
- Added `PL/SQL` → `Oracle` normalizeDialect mapping test.
- Added unit tests for preprocessing transforms (GROUPING SETS edge cases, Snowflake path/time-literal safety).
- Added unit tests for unrecognized TVF hint behavior.
- Expanded registry tests for new dialect TVFs.
- Added integration coverage for `GROUPING SETS` rewrite and Snowflake deep-path collapsing.
- Added keyboard navigation regression tests for sibling cycling fallback when visual peers have different `depth` metadata.
- Added integration assertions for `U`/`D`/`A` focus direction shortcuts and `setFocusMode()` auto-enable breadcrumb behavior.
- Added condition extractor unit regressions for wrapped `column_ref` operands and `IN` `expr_list` formatting.
- Added demo showcase integration regression ensuring Q1 WHERE details never contain `[object Object]`.
- Added compare-view regression coverage for removed ghost-node repositioning to avoid overlap with active nodes and other ghost nodes.
- Added regression test coverage for repeated-table hint deduplication (`scanned` vs `accessed`) so the same table is not reported twice.
- Added aggregate extraction regressions for CASE + `EXTRACT(...)` formatting and function-usage tracking from scalar subqueries.
- Added workspace regressions for:
  - subfolder-scoped analysis behavior and mode-switch search reset,
  - lineage keyboard discoverability and navigation behavior,
  - upstream/downstream count parity for internal lineage nodes,
  - depth-aware lineage overview counts,
  - Escape clear-path handling for active column trace,
  - unresolved-node lineage export payload behavior.
- Added Workspace Graph UX regression coverage for:
  - first-load overlay/toolbar overlap prevention behavior,
  - graph action routing and context button availability in Selection actions,
  - host-side graph-node -> lineage-node ID resolution for `getLineageGraph` requests,
  - export dropdown advanced-option alignment/contrast parity,
  - issues-page `Show in graph` routing and query handoff,
  - edge metadata serialization for graph SVG and edge-selection rendering,
  - shortest-path action wiring and Selection panel path-controls presence.
- Added parser regressions for:
  - aggregate window expressions using `FILTER (WHERE ...) OVER (...)`,
  - `stripFilterClauses()` behavior boundaries (presence, absence, string-literal safety),
  - quoted-name nested CTE hoisting,
  - Snowflake syntax preprocessing transforms (`QUALIFY`, `IFF`, trailing commas, `::TYPE` casts).
- Added SQL Flow batch navigation regressions for scoped status navigation:
  - `[` / `]` wiring through scoped adjacency helpers,
  - compact `ok/failed/partial` chip rendering and scope toggling in batch tabs.
- Added Teradata regression coverage for:
  - MERGE compatibility parsing without `partial`,
  - XMLAGG ORDER BY + `.RETREIVE(...)` preprocessing,
  - dialect support guard ensuring Teradata MERGE no longer degrades to partial parse.
- Added IN-subquery source table regression test (`expr_list` AST shape) and advanced subquery example file (`examples/advanced_subqueries.sql`).
- Added toolbar dialect circular-order regression tests for helper ordering and re-render wiring.

## [0.3.7] - 2026-02-13

### Fixed

- **SQL Server dialect in settings** ([#46](https://github.com/buva7687/sql-crack/issues/46)): Users can now select "SQL Server" directly in the `sqlCrack.defaultDialect` setting. Previously only "TransactSQL" was available, which was confusing since the toolbar shows "SQL Server".
- **Default layout not applying on first open** ([#46](https://github.com/buva7687/sql-crack/issues/46)): The `sqlCrack.defaultLayout` setting (e.g., `"horizontal"`) now takes effect immediately when opening the visualization. Previously the parser's vertical positions were used regardless of the setting.
- **Node drag disconnects edges** ([#46](https://github.com/buva7687/sql-crack/issues/46)): Dragging nodes in horizontal, force, or radial layouts no longer detaches edges. Edge recalculation now uses the layout-aware `calculateEdgePath()` instead of hardcoded vertical-only math.
- **PostgreSQL column-lineage expression rendering regression**: Calculated expressions such as `round(... / nullif(...), 4)` no longer render as broken `[object Object]` placeholders. Function names are now unwrapped from nested AST identifier objects before expression formatting.
- **Parse error context clarity**: Parse errors now include the offending SQL source line in both the error badge tooltip and the canvas error overlay, making line/column diagnostics actionable when comments/whitespace shift line numbers. The stored SQL context for parse errors was increased from 200 to 500 characters to improve source-line extraction reliability.
- **Cross-dialect fallback parsing reliability**: Reduced false positives in dialect detection where time literals like `00:00:00` could be misclassified as dialect-specific path syntax. Also ensured dialect auto-retry applies compatibility preprocessing when needed (`AT TIME ZONE`, type-prefixed literals), reducing unnecessary regex fallback on valid SQL.
- **False "Unused CTE" hints for chained CTEs**: CTE-to-CTE references (e.g., `high_value_customers` referencing `customer_totals` via JOIN) were not detected, causing valid CTEs to be flagged as unused. The detection now recursively checks CTE children including join nodes, and correctly strips `WITH RECURSIVE` prefixes.

### Tests

- Added `normalizeDialect` unit tests for settings alias mapping.
- Added source-level regression tests for default layout initialization, `updateNodeEdges` wiring, and `calculateEdgePath` layout branch coverage.
- Added `package.json` schema tests verifying "SQL Server" enum presence and enum/description array length parity.
- Added a PostgreSQL column-lineage regression test to ensure calculated expressions keep readable function names (`round`, `nullif`) and never contain `[object Object]`.
- Added webview wiring regression tests for parse-error source line propagation (index -> toolbar tooltip -> renderer overlay), including absolute-to-relative statement line mapping.
- Added parser regressions for auto-retry behavior (including `examples/postgres_complex.sql`) plus dialect-detection coverage ensuring time literals are not misclassified as path syntax.

## [0.3.6] - 2026-02-12

### Fixed

- **PostgreSQL `AT TIME ZONE` and type-prefixed literals**: Queries using `AT TIME ZONE 'America/Chicago'`, `timestamptz '...'`, `timestamp '...'`, `date '...'`, `time '...'`, or `interval '...'` literals now parse via the full AST instead of falling back to regex. A new `preprocessPostgresSyntax()` transform rewrites these constructs before parsing, preserving column lineage and precise relationships.

### Tests

- Added unit tests for PostgreSQL syntax preprocessing (`AT TIME ZONE` removal, type-prefix stripping, string-literal masking) and an integration test with a 3-CTE query using `date_bin()`, `AT TIME ZONE`, and `timestamptz` literals.

## [0.3.5] - 2026-02-12

### Fixed

- **Column lineage trace panel clipped when details panel collapsed**: Clicking a column to trace lineage wrote content into a collapsed 24px-wide details panel, rendering the lineage path as an unreadable narrow sliver. Both `showLineagePath()` and `updateDetailsPanel()` now auto-expand the panel before displaying content.
- **Demo video not rendering on GitHub/marketplace**: Replaced `<video>` embed with a 1200px GIF that renders on GitHub READMEs and the VS Code marketplace.

### Tests

- Added regression tests verifying the details panel expand guard is called before writing lineage and node details content.

## [0.3.4] - 2026-02-11

### Fixed

- **SQL Flow theme ignoring `defaultTheme` setting**: The SQL Flow webview always opened in dark mode regardless of the `sqlCrack.advanced.defaultTheme` setting. The extension host now reads the setting (matching the workspace panel behavior), and the renderer initializes `isDarkTheme` from `window.vscodeTheme` instead of hardcoding `true`.

### Tests

- Added regression tests for SQL Flow theme initialization: verifies `visualizationPanel.ts` reads `advanced.defaultTheme` and `renderer.ts` initializes theme from `window.vscodeTheme`.

## [0.3.3] - 2026-02-11

### Added

- **High-contrast mode**: Detect `ColorThemeKind.HighContrast` and apply HC CSS overrides for both SQL Flow and workspace webviews.
- **Workspace lineage test suite**: 92 unit tests covering FlowAnalyzer, ColumnLineageTracker, ImpactAnalyzer, and LineageBuilder (lineage coverage 9% to 70%).

### Changed

- **Monospace font consistency**: Migrated all 35 bare monospace declarations to `MONO_FONT_STACK` / `var(--font-mono)`.
- **Emoji arrow replacement**: Replaced emoji arrows with inline SVG in workspace clientScripts.
- **SqlDialect imports**: Workspace modules now use local re-exports instead of reaching into webview types.
- **Dead code removal**: Removed unused `handlePinnedTabSwitch` code path.

### Fixed

- **Cursor command visibility**: Hardened cursor command enablement and icon fallbacks.
- **Unhandled rejection in visualize command**: Wrapped async handler in extension.ts.
- **Panel disposal order**: Dispose listeners before panel to prevent post-disposal message throws; added disposed guard to `_postMessage`.
- **Pinned tab error feedback**: Show error when `openPinnedTab` context is missing instead of silently failing.
- **Parser type guard**: Added `typeof` string check before `stmt.type.toUpperCase()` to prevent crashes on non-string AST values.
- **CTE extraction**: Fixed `extractCteDefinitions` whitespace skipping to use masked array for block comment transparency.
- **Regex fallback parser rewrite**: Detect all CTEs, two-pass JOIN chain extraction, CTE-to-source edges, and correct stats counting.
- **SQL validation**: Reject empty/whitespace-only input in `validateSql`.
- **Webview rendering hardening**: Hardened workspace webview rendering, path handling, message handler, and file security.

### Security

- **Tooltip sanitizer**: Removed `style` from attribute whitelist (class-only) and added `on*` event handler stripping safety net.
- **Hints badge XSS**: Escaped innerHTML in hints badge label.

### Tests

- Added sqlFormatter comment edge-case tests.
- Added 92 workspace lineage unit tests (FlowAnalyzer, ColumnLineageTracker, ImpactAnalyzer, LineageBuilder).

## [0.3.2] - 2026-02-11

### Added

- **Collapsible Performance Hints panel**: Added a minimize/expand toggle to the Performance Hints header. Collapsed state persists across query switches.
- **Collapsible Query Stats panel**: Added the same minimize/expand toggle to the Query Stats header, with independent persistent state.
- **Minimap drag-to-pan in SQL Flow**: Clicking or dragging inside the minimap now pans the main viewport to that position, matching the existing Workspace Dependencies minimap behavior.
- **Debug logging in catch blocks**: Added `console.debug()` to all previously-empty `catch {}` blocks across 11 files for easier troubleshooting.
- **Contributor DX**: Updated `CONTRIBUTING.md` with `npm install`, `tsc --noEmit`, and `jest` requirements before committing.

## [0.3.1] - 2026-02-11

### Added

- **Auto-hoist nested CTEs**: Snowflake/Tableau-style `FROM ( WITH cte AS (...) SELECT ... )` subqueries are automatically rewritten to top-level CTEs before parsing, enabling full AST-based visualization instead of regex fallback.
- **Auto-retry dialect on parse failure**: When the selected dialect fails to parse, the parser now detects syntax patterns and retries with a more appropriate dialect (e.g., Snowflake syntax auto-retries with Snowflake parser).
- **INSERT...SELECT and DML write ops visualization**: Inner queries in INSERT...SELECT, UPDATE...FROM, DELETE...USING, and MERGE statements now generate full flow nodes with write-operation badges.
- **`#` comment support**: MySQL-style hash line comments are now stripped during parsing and dialect detection.
- **Marketplace keywords**: Added SQL/discovery keywords in `package.json` to improve extension discoverability in VS Code Marketplace search.

### Changed

- **Walkthrough metadata cleanup**: Removed empty walkthrough `media.markdown` placeholders from onboarding steps to avoid blank media blocks.
- **New default preferences**: Default settings now open SQL Flow in `tab` view, use `lines` grid style, and use `light` theme preference.

### Fixed

- **Unclosed block comments**: Block comments missing `*/` no longer cause the comment stripper to consume the rest of the SQL.
- **Broken edge recovery**: Edge rendering gracefully handles missing source/target nodes instead of failing silently.
- **Workspace watcher exclusion parity**: Incremental workspace watcher now skips `node_modules`, `.git`, `dist`, and `build`, matching scanner exclusion behavior.
- **Renderer null-guard hardening**: Replaced unsafe cloud map non-null assertions with safe state/offset initialization helpers.
- **Renderer lifecycle cleanup**: Cleanup now disconnects renderer resize observers/timers and removes injected style elements.
- **SVG accessibility metadata**: Main query canvas SVG now has `role="img"` and an `aria-label`.
- **Wheel event listener options**: Workspace graph and lineage wheel handlers now use `{ passive: false }` where `preventDefault()` is required.

### Tests

- Added unit tests for CTE hoisting (basic, multiple CTEs, merge with existing top-level WITH, string/comment masking, nested subqueries in CTE bodies, end-to-end parsing).
- Added regression tests for watcher exclude behavior, renderer polish guards, canvas accessibility metadata, wheel listener passive options, and package metadata checks.

## [0.3.0] - 2026-02-10

### Added

- **Undo/redo layout history**: Added bounded history for layout-affecting actions (drag, zoom, reset, layout, focus mode) with toolbar controls and keyboard shortcuts (`Cmd/Ctrl+Z`, `Cmd/Ctrl+Shift+Z`).
- **Query comparison mode**: Added side-by-side baseline/current compare overlay with added/removed/changed node highlighting and stats delta summary.
- **Inline VS Code diagnostics**: SQL Crack parser hints now surface as editor diagnostics, with a Quick Fix action (**Show in SQL Flow**) to open the visualization directly. Gated behind `sqlCrack.advanced.showDiagnosticsInProblems` (off by default) to reduce noise.
- **Typed message protocol**: Added discriminated union types (`SqlFlowWebviewMessage`, `SqlFlowHostMessage`, `WorkspaceWebviewMessage`, `WorkspaceHostMessage`) for compile-time safety on all webview↔host message handlers.
- **Impact analysis `addColumn` change type**: Workspace impact analyzer now supports `addColumn` alongside `modify`, `rename`, and `drop`.
- **MIT license in manifest**: Added `license` field to `package.json` for marketplace compliance.
- **UI listener lifecycle cleanup**: Added AbortController-based listener teardown for legend bar, command bar, layout picker, and export dropdown module re-initialization paths.
- **Compare mode KPI example pair**: Added `compare-mode-kpi-before.sql` and `compare-mode-kpi-after.sql` to demonstrate correlated-subquery baseline vs CTE/join refactor diffs.

### Changed

- **Toolbar controls**: Added compare toggle and undo/redo controls with active/disabled state synchronization.
- **Diagnostics lifecycle**: Diagnostics are refreshed on open/save/auto-refresh, and cleared for closed documents or empty/non-SQL content.
- **Documentation sync**: Updated root and examples README content to reflect roadmap-delivered features/settings (compare mode, undo/redo, diagnostics, parser reliability, and current workspace view model).
- **Node border contrast**: Increased SQL Flow node border visibility — light theme `#E2E8F0`→`#94A3B8`, dark theme `#2A2A2A`→`#475569` — for better node definition without competing with semantic strokes.
- **Workspace zoom controls cleanup**: Replaced refresh-style "Reset view" icon with crosshair/target icon on Graph tab; removed redundant "Reset view" button from lineage zoom controls.
- **Legend default behavior**: Query-view legend now defaults to visible for first-time users while preserving saved dismissal state.
- **Layout picker visuals**: Replaced unicode layout glyphs with shared SVG icons for consistent rendering across platforms.
- **Accessibility consistency**: Unified reduced-motion handling across legend bar, breadcrumb bar, export dropdown, command bar, toolbar, and renderer via a shared motion utility.

### Fixed

- **Workspace graph focus/trace wiring**: Fixed edge data attribute mismatch so focus mode, trace traversal, and neighbor highlighting work reliably.
- **Workspace lineage XSS hardening**: Escaped dynamic lineage result fields and error content before HTML injection.
- **Custom extension watcher parity**: Workspace watcher now tracks configured SQL extensions (e.g. `.hql`, `.bteq`, `.tpt`) and recreates watcher on setting changes.
- **Index build race conditions**: Added in-flight `buildIndex()` promise guard and queue coordination to prevent concurrent build/result clobbering.
- **Dark node metadata contrast**: Reduced dark-theme muted node text emphasis for clearer hierarchy against node backgrounds.
- **Command bar theme source**: Removed hardcoded theme class checks in favor of callback-based theme resolution.
- **Toolbar overflow resize thrash**: Debounced overflow recalculation for high-frequency resize events.
- **Typecheck regressions in UI polish follow-up**: Fixed legend reduced-motion variable scope and browser timeout handle typing.
- **Edge dash pattern rendering**: Moved dash pattern handling into edge rendering flow so edge styles are restored correctly after hover and no orphaned scope code remains.
- **Transformation badge contrast**: Replaced hardcoded white fills with contrast-aware text coloring for improved light-theme legibility.
- **Viewport fit stability**: Clamped fit-view dimensions/scale to prevent upside-down node rendering on small viewports.
- **Resizable panel behavior**: Preserved preferred panel width so hints/details resizing behaves predictably across window resizes.
- **Parser resilience**: Added safe string handling to prevent `.toLowerCase()` crashes when AST values are non-string objects.
- **Hints panel interaction**: Hint rows now allow copy/select text (switched from button semantics to text-friendly container rendering).
- **Hints panel/legend overlap regressions**: Hints panel now reflows above the legend when legend height changes (toggle, wrap, viewport resize), with viewport-clamped panel/list heights.
- **Lineage fit-to-screen**: Fixed "Fit to screen" button in Data Lineage view — click handler was passing the MouseEvent as the `isAutoFit` parameter, causing the deduplication guard to silently block manual fits.
- **Diagnostics config key mismatch**: Fixed `advanced.*` config key resolution for diagnostics settings.

### Tests

- Added unit/regression coverage for undo manager behavior, compare mode wiring/diff logic, diagnostics mapping, and extension diagnostics wiring.
- Added regression coverage for Phase 1/2 roadmap fixes, including legend default visibility, dark muted color token, layout picker SVG icon usage, command bar theme callback usage, reduced-motion module coverage, and toolbar resize debounce logic.
- Added DOM-style panel layout regression tests for legend-height growth and viewport clamping of the performance hints panel.

## [0.2.1] - 2026-02-06

### Added

- **CREATE TABLE AS SELECT (CTAS)**: Inner SELECT is now processed to generate flow nodes and optimization hints, matching CREATE VIEW behavior.
- **Recursive CTE labels**: CTE nodes show `WITH RECURSIVE <name>` and "Recursive Common Table Expression" description when the recursive flag is set.
- **`||` dialect suggestion**: Parse errors involving the `||` concatenation operator now suggest switching to PostgreSQL or MySQL dialect.
- **Error line numbers**: Parse error badge tooltips show `Q1 (line 12): <message>` when line information is available.
- **Hints hierarchy module** (`hintsHierarchy.ts`): Sorts optimization hints by severity/type impact; provides compact badge state (ok/warning/error) for toolbar summary.
- **Warning indicator module** (`warningIndicator.ts`): Isolates performance warning logic; renders inline top-right triangle markers on nodes instead of floating circles.
- **Column lineage UX module** (`columnLineageUx.ts`): Centralizes column lineage discoverability (banner text, enable/trace guards).
- **SQL snippet module** (`sqlSnippet.ts`): Extracts SQL fragments for node tooltips with line labels.
- **Toolbar hints summary badge**: `⚡` button in toolbar showing hint count with color-coded status.
- **Column lineage active banner**: Non-blocking banner below toolbar indicating active column lineage mode.
- **Workspace export consolidation** (`exportUtils.ts`): Unified export dropdown with Copy Mermaid option; `generateWorkspaceMermaid()` utility.
- **Workspace SVG icons**: Replaced emoji icons with inline SVG across graph, lineage, table explorer, and impact views.
- **Workspace column trace onboarding**: One-time "Click a column to trace lineage across tables" hint on first column expand, persisted via localStorage.
- **Workspace expand-columns tooltip**: Collapsed lineage nodes show "Click to focus · Double-click to expand columns" on hover.
- **Workspace column lineage info panel**: Shows column name + source table, upstream/downstream counts, mini flow summary (`users.id → orders.user_id → report.customer_id`), and "Clear trace" button.
- **Workspace keyboard navigation**: Expanded column rows are keyboard-focusable with Enter to trace.
- **Workspace lineage legend + keyboard hints**: Integrated keyboard shortcut hints into lineage view legend.
- **One-time help button pulse**: Toolbar `?` button pulses once on first run to aid discoverability.
- **Full SQL preview tooltip cue**: Node tooltips mention the `S` shortcut for full SQL preview.
- **Workspace legend re-open affordance**: Added a dedicated legend toggle button to the Graph zoom toolbar so users can re-open the legend without keyboard-only discovery.
- **Lineage legend re-open affordance**: Added a dedicated legend toggle button to lineage zoom controls for the same show/hide behavior in lineage detail view.

### Changed

- **Node tooltips**: Footer now shows "Click to select · Double-click to zoom · Right-click for actions".
- **Warning badges on nodes**: Replaced floating circle badges with compact top-right triangle indicators.
- **Render state reset**: Switching queries now fully resets column lineage, search, breadcrumbs, and focus mode.
- **Overflow menu**: Fully theme-aware in light mode (button, dropdown rows, hover states).
- **Breadcrumb bar**: Uses theme-aware colors; suppresses legacy popup during column lineage mode.
- **Column lineage panel**: Themed scrollbar; explicit close button in header.
- **Workspace graph nodes**: Added `node-bg` class and `node-accent` strip so CSS theme variables apply correctly.
- **Workspace graph background**: Uses dot-grid pattern matching lineage view instead of solid background.
- **Workspace Graph legend UX**: Moved from sidebar section to a bottom frosted legend strip; removed the old sidebar legend block.
- **Lineage legend UX**: Replaced top-right collapsible legend panel with a bottom-anchored horizontal legend strip.
- **Legend copy cleanup**: Removed the misleading keyboard-style `× Dismiss` hint in the workspace legend strip; `L` remains the documented shortcut and `×` remains a click action.

### Fixed

- **Phantom LIMIT node**: PostgreSQL, Snowflake, Trino, and Redshift no longer show a spurious LIMIT node when no LIMIT clause exists. The "No LIMIT clause" optimization hint now correctly appears for these dialects.
- **Click-outside zoom reset**: Clicking empty canvas now restores the full view when zoomed into a node (previously required Escape).
- **Auto-refresh for non-`.sql` files**: `.hql`, `.ddl`, `.pgsql`, untitled files, and other non-`.sql` documents now trigger auto-refresh when the visualization panel is open.
- **Parse error positioning**: Parser diagnostics now preserve absolute line/column coordinates so editor and badge navigation land on the correct source location.
- **Fullscreen UI recovery**: Exiting fullscreen now consistently restores toolbar wrapper, breadcrumb bar, and parse error badge placement.
- **Toolbar popover overlays**: Toolbar menus render as floating overlays, preventing clipping and misplaced controls in constrained layouts.
- **Minimap sync stability**: Minimap visibility and viewport sync are now stable during query/view transitions.
- **Stats & hints panel overlap**: Panels dynamically shift above the legend bar when it is visible instead of being hidden behind it.
- **Column lineage banner overlap**: Banner no longer stretches full-width or captures clicks across query tabs; uses `pointer-events: none` with only the close button interactive.
- **Column lineage Escape dismiss**: Escape now closes column lineage mode from any focus context (SVG, document, or the lineage panel itself).
- **Snowflake DELETE parsing**: Snowflake DELETE/MERGE statements that fail native grammar now fall back to PostgreSQL AST parsing.
- **Light-theme toolbar**: Overflow button and dropdown rows use correct light-mode colors.
- **Breadcrumb/filter state**: Filter chips no longer leak stale state across re-renders.
- **Theme-toggle jitter**: Switching themes no longer triggers tab jump/flicker artifacts in the webview.
- **Collapsed sidebar canvas usage**: Graph now auto-fits after sidebar collapse/expand so newly available canvas space is used immediately.
- **Zoom control displacement**: Removed incorrect `zoom-toolbar` top offset that was applied when the bottom legend was visible.

### Tests

- Added regression coverage for:
  - workspace legend toolbar toggle behavior,
  - lineage legend toggle wiring,
  - auto-fit on sidebar layout changes,
  - legend strip style expectations.

---

## [0.2.0] - 2026-02-05

### Added

- **UX redesign**: Complete visual overhaul across query flow and workspace views (8-phase rewrite).
- **Theme token system**: New `src/shared/themeTokens.ts` — single source of truth for all theme colors, grid config, and accent colors.
- **SVG icon library**: `src/shared/icons.ts` with 18 SVG icons (16px) replacing emoji in UI elements.
- **Grid patterns**: Configurable canvas background — dots, lines, or none (`sqlCrack.gridStyle` setting).
- **Node accent strips**: Nodes use neutral fill + colored left accent strip instead of full-fill pastels (`sqlCrack.nodeAccentPosition` setting for left/bottom).
- **Bottom legend bar**: Frosted-glass legend strip at bottom of canvas with node type accent dots. Toggle with `L` key.
- **Export dropdown**: Consolidated export menu (PNG, SVG, Mermaid, Clipboard) replacing 4 separate toolbar buttons.
- **Layout picker**: Visual popover showing all 5 layouts with descriptions and keyboard shortcuts (1–5 keys), replacing blind `H` cycling.
- **Command bar**: `Ctrl+Shift+P` / `/` command palette with fuzzy-match filtering inside the webview.
- **Breadcrumb bar**: Filter/state indicator below toolbar showing active focus mode, search term, column trace, and CTE context.
- **First-run overlay**: Welcome overlay on first visualization open with feature callouts.
- **VS Code walkthrough**: 4-step onboarding walkthrough in `contributes.walkthroughs`.
- **Workspace navigation stack**: Back button with originating view name, per-view zoom/pan state preservation, crossfade transitions between views.
- **Accessibility**: `prefers-reduced-motion` support disabling all animations; `prefers-contrast: more` support with increased borders and high-contrast text colors; ARIA labels on interactive elements.
- **Renderer modularization**: Extracted `canvasSetup.ts`, `edgeRenderer.ts`, and barrel `index.ts` from renderer.ts into `src/webview/rendering/`.

### Changed

- **Dark theme background**: `#111111` (neutral) replacing `#0f172a` (blue-tinted) across all views.
- **Light theme background**: `#FAFAFA` replacing `#FFFFFF`.
- **Node design**: Neutral fill (`#FFFFFF` light / `#1A1A1A` dark) + 4px left accent strip (type-colored) for all node types including aggregate, window, case, CTE, and subquery nodes.
- **Edge colors**: `#CBD5E1` light / `#333333` dark default; `#6366F1` indigo on hover.
- **CTE/subquery clouds**: Theme-aware containers with neutral fill and accent-colored edges.
- **Toolbar**: Export dropdown and layout picker use `position: fixed` appended to `document.body` to escape `overflow: hidden` clipping.
- **Workspace views**: Unified theme with query flow — neutral-fill nodes, accent strips, theme-aware edges, updated sidebar/tooltip/search styles.
- **Keyboard shortcuts panel**: Fully theme-aware (light/dark) with updated colors and styling.
- **Stats/Hints panels**: Added subtle border and box-shadow for light theme visibility.
- **Column lineage panel**: Updated from blue-tinted to neutral theme colors for backgrounds, search input, column items, and hover states.

### Fixed

- **Export dropdown clipping**: Dropdown was hidden behind toolbar due to `overflow: hidden` — now appends to `document.body` with fixed positioning.
- **Layout picker clipping**: Same fix as export dropdown — uses body-appended fixed positioning.
- **Export dropdown theme switching**: Text color, separator backgrounds, and kbd badge colors now update on theme change.
- **Shortcuts panel always dark**: Fixed missed call site in toolbar help button that wasn't passing theme state.
- **Lineage path code elements**: Aggregate function expressions now have explicit styled backgrounds instead of inheriting dark webview defaults.
- **Cloud child node hover reset**: Aggregate/window/case nodes inside CTE/subquery clouds properly reset to neutral fill on mouseleave.

---

## [0.1.4] - 2026-02-04

### Added

- **Bottom-up flow direction**: New `sqlCrack.flowDirection` setting with `"top-down"` (default) and `"bottom-up"` options. Bottom-up mimics Snowflake query profile style where table scans start at the bottom and results flow upward. Applies to all dagre-based layouts (vertical, horizontal, compact) and Mermaid export.
- **Workspace Graph selection panel** with upstream/downstream context and quick actions.
- **Index freshness badge** showing when the workspace index was last built.
- **Empty-state overlay** for first open and no-match search results.
- **Search highlight** for matching graph nodes.
- **Lineage trace controls**: Trace Up/Down buttons for full upstream/downstream highlighting.
- **Impact Analysis grouping**: Transitive impacts grouped by parent table with collapsible UI.
- **Impact Analysis FK awareness**: Table-level foreign key constraints captured for dependency analysis.

### Changed

- **Impact Analysis paths**: Transitive impacts show `source → target` column paths using lineage edges.

### Changed

- **Regex escaping**: Consolidated inline regex escaping to use the shared `escapeRegex()` utility in `sqlParser.ts`, `lineNumbers.ts`, and `referenceExtractor.ts`.
- **Activation events**: Removed `onStartupFinished` to avoid unnecessary early activation when no SQL files are open.
- **Coverage thresholds**: Raised jest coverage thresholds to 60% (branches: 50%) as a regression guard.

### Fixed

- **Test failures (145 tests)**: Guarded `window.flowDirection` access in `sqlParser.ts` `layoutGraph` to fix `"window is not defined"` errors in Node.js test environment.
- **Graph shortcuts**: Keyboard shortcuts no longer interfere with search input.
- **Impact Analysis noise**: Exclude a table's own columns and only show columns with actual data flow.
- **Cross-file false positives**: Prevent transitive impacts from crossing unrelated schema files with shared table names.
- **Mermaid JOIN parse error**: Fixed invalid triple-brace `{{{...}}}` syntax for JOIN nodes causing Mermaid parse failures. JOIN nodes now use hexagon `{{...}}` shape; filter nodes use rhombus `{...}`.

### Improved

- **Debug logging**: Added parse timing logs (debug console) for SQL parsing duration, query count, and dialect.
- **Workspace logging**: Added index build start/completion/duration logs and error logging for file operation handlers.
- **Cache size warning**: User-facing notification when workspace index exceeds the 4MB cache limit, with guidance to narrow file scope.

## [0.1.3] - 2026-02-02

### Added

- **Keyboard navigation**: Arrow keys navigate between connected nodes; Tab cycles through nodes; focus trap keeps keyboard events in webview.
- **Panel animations**: Smooth slide-in/out transitions for Node Details and Optimization Hints panels.
- **Loading overlay**: Visual feedback when switching graph layouts (15+ nodes).
- **Pulse animation**: Nodes pulse when navigated to via search, zoom, or breadcrumb clicks.
- **Amber highlight for cloud sub-nodes**: Multi-pulse glow animation when navigating to tables inside CTE/subquery clouds.
- **Zoom persistence**: Zoom/pan state preserved when switching between query tabs.
- **"Clear filters" button**: Quick reset in hints panel when filters are active.
- **Shared `escapeRegex()` utility**: Centralized regex escaping in `src/shared/stringUtils.ts`.

### Changed

- **Zoom indicator**: Now displays percentage relative to "fit to view" (100% = fit view).
- **Zoom behavior**: Capped at 180% of fit-view scale to prevent excessive zooming; includes expanded cloud bounds in calculation.
- **Statement counting**: Improved accuracy for SQL without trailing semicolons.
- **Workspace index caching**: Added 4MB size limit guard and error handling for large workspaces.

### Fixed

- **CTE/subquery navigation**: Clicking a table in "Tables Used" now auto-expands the parent CTE cloud and highlights the table inside.
- **Broken edge on zoom**: Cloud containers now properly shown/hidden when zooming to expanded CTEs.
- **Regex injection (P2 security)**: Escaped special characters in dynamic regex patterns in `lineageBuilder.ts`, `schemaExtractor.ts`, and `renderer.ts`.
- **Script tag breakout (P2 security)**: All user-controlled strings in `visualizationPanel.ts` now use `_escapeForInlineScript()` to prevent `</script>` injection.
- **Lint warnings**: Expanded one-line if/else statements to multi-line with braces.

### Security

- **P2 #1-3**: Fixed regex metacharacter escaping in identifier lookups to prevent runtime errors with special characters in table/view names.
- **P2 #4**: Fixed potential script context breakout in webview HTML generation.

---

## [0.1.2] - 2026-01-31

### Added

- **Keyboard shortcut `L`**: Toggle legend panel visibility.
- **Keyboard shortcut `?`**: Show all keyboard shortcuts help dialog.
- **Testing infrastructure**: Jest setup with 414 tests covering parser, renderer, workspace, and lineage modules.

### Changed

- **Toolbar layout**: Responsive design with horizontal scroll on narrow screens instead of overlapping elements.
- **Error badge**: Adjusted positioning to align with new toolbar layout.

### Fixed

- **CTE CASE visualization**: Improved rendering of CASE expressions within CTEs.
- **Error messages**: More descriptive parse error messages with dialect suggestions.

---

## [0.1.1] - 2026-01-30

### Changed

- **README.md**: Fixed keyboard shortcut from `Cmd/Ctrl+Shift+V` to `Cmd/Ctrl+Shift+L` for visualization.
- **README.md**: Added `[` / `]` shortcuts for previous/next query navigation.
- **README.md**: Added Accessibility section with keyboard navigation documentation.
- **README.md**: Expanded Configuration into Core, Workspace, Custom Extensions, Custom Functions, and Advanced sections.
- **README.md**: Added Troubleshooting section with common issues and debug mode.
- **README.md**: Added Architecture Overview with directory structure and data flow.
- **README.md**: Updated roadmap with Phase 5 (polish & accessibility).
- **README.md**: Removed incorrect JSON/DOT export options (not implemented).
- **examples/README.md**: Added `analytics-customer.sql` and `analytics-orders.sql` to file reference.
- **examples/README.md**: Improved feature descriptions and added Pro Tips.

### Fixed

- Keyboard shortcut help: corrected "Previous query" arrow direction from `Q1 → Q2` to `Q2 → Q1`.

---

## [0.1.0] - 2026-01-29

### Added

- **Layout options**: Multiple layout algorithms with dropdown selector (e.g. vertical, horizontal, force-directed).
- **Zoom level indicator** in toolbar showing current zoom percentage.
- **Tooltips** on dialect selector and search input for better discoverability.
- **Keyboard shortcuts dialog** with improved two-column layout.
- **Setting** to combine consecutive DDL statements in visualization.
- **Examples quick reference guide** in `examples/README.md`.

### Changed

- **DDL visualization**: Improved CREATE statement labels with object names; reduced DDL description verbosity.
- **Cloud / CTE layout**: Fixed cloud arrow positioning for all directions; improved expand-all CTE layout with grid-based positioning.
- **Color theming**: Centralized colors in `constants/colors.ts`; panel styles, details panel HTML, SQL clause and legend templates now use theme constants (UI_COLORS, EDGE_COLORS, NODE_COLORS, etc.).
- **SQL validation**: Added validation before visualization — maximum SQL size (100KB) and maximum query count (50) to avoid performance issues or crashes on large/malformed input.

### Fixed

- Panel and template styles now respect dark/light theme via centralized constants.

---

## [0.0.9] - 2026-01-28

### Added

- **Arrow key navigation**: Pan only when the selected node is off-screen; center on node instead of zooming.
- **Keyboard behavior**: Single-click selects without navigating; Ctrl+Click navigates to SQL in editor. Escape key clears focus. Webview keeps focus when zooming/focusing nodes.
- **Focus mode**: Focus upstream/downstream dims nodes instead of hiding them; proper restore when exiting focus mode; ways to exit focused/zoomed view.
- **Search**: Search result count indicator; keyboard node navigation (e.g. next/previous result).
- **Context menu**: Right-click context menu with standardized terminology.
- **Setting**: `showDeadColumnHints` to show or hide dead-column warnings; expanded non-sargable condition detection.

### Changed

- **Node Details panel**: Reduced size for better space efficiency.
- **Code quality**: Addressed multiple code quality issues across the codebase.

### Fixed

- SQL navigation skipped for keyboard-based node selection; `requestAnimationFrame` used for resetView after clearing focus; SVG-specific Escape handler; keyboard events work after clicking on nodes.

---

## [0.0.8] - 2026-01-28

### Added

- **Keyboard shortcuts** for query navigation: `[` and `]` for previous/next query in multi-statement SQL.

### Fixed

- Arrow key navigation centers on node instead of zooming.
- Single-click vs Ctrl+Click selection and SQL navigation behavior.
- Webview focus when zooming/focusing nodes; Escape key handling; keyboard events after node click.
- Focus mode: dim instead of hide, restore on exit, exit controls.

---

## [0.0.7] - 2026-01-27

### Added

- **More SQL commands** supported (e.g. session/utility commands).
- **Configurable file extensions** for SQL file detection.

### Fixed

- **Theme-aware colors** for all UI panels.
- **Column lineage** bug (e.g. `[object Object]` display).
- Leading whitespace in SQL preview for session commands.
- Code quality and security-related issues.

---

## [0.0.6] - 2026-01-27

### Changed

- SQL file detection supports dialect variants and file extension fallback.
- Session/utility commands supported; SQL visualization allowed from any file.
- Consecutive session commands grouped into a single "Session Setup" block; leading comments stripped when detecting session commands.

### Fixed

- Merge and parser updates (node-sql-parser 5.4.0 related).

---

## [0.0.5] - 2026-01-27

### Added

- **Theme toggle**: Dark/light theme support for visualization and UI.
- **Search**: Graph icon, search in visualization, stats improvements.
- **Legend**: Collapsible legend for node types and colors.

### Changed

- Column Lineage panel size reduced for better efficiency.
- Impact analysis: removed redundant ternary expressions.

### Fixed

- Theme-aware colors for panels; column lineage display bug.

---

## [0.0.4] - 2026-01

### Added

- **Session/utility command support**: Commands like `SET`, `USE`, etc. grouped and visualized.
- **Visualize from any file**: No longer restricted to `.sql` only (with configurable extensions).
- **Session Setup block**: Consecutive session commands shown as one block.

### Fixed

- SQL file detection for dialect variants and file extension fallback.
- Parser and dependency updates (node-sql-parser 5.4.0).

---

## [0.0.3] - 2026-01

### Added

- **Demo video** in README and assets.
- **Extension icon** for marketplace and editor.
- **Visualize** option in explorer context menu for `.sql` files.
- **Marketplace metadata**: Publisher, repository URL, installation instructions in README.

### Changed

- `.vscodeignore` updated to exclude unnecessary files.
- Clean up of test files.

### Fixed

- node-sql-parser upgrade to 5.4.0; PNG export fixes.

---

## [0.0.2] - 2026-01

### Added

- **Workspace analysis**: Graph view, Lineage view, Table Explorer, Impact Analysis.
- **Lineage view**: Interactive graph, legend, mini-map, focus modes (upstream/downstream/all).
- **Dark/light theme** for workspace dependencies panel.
- **Export**: PNG, SVG, copy to clipboard; Mermaid export.
- **View location** toggle; pin visualization as separate editor tab.
- **Dialect selector**: MySQL, PostgreSQL, and other dialects via node-sql-parser.
- **Column lineage**: Click column to trace transformation path.

### Changed

- Refactor: Lightweight SVG-based visualization; SQLFlow-style hierarchical layout.
- Process polyfill for webview (`process is not defined` fix).

### Fixed

- ESLint warnings; SQL Flow export and tab switching; graph view context menu and edge highlight; lineage quick filter; line numbers for definitions.

---

## [0.0.1] - 2026-01

### Added

- Initial release.
- **SQL visualization**: Transform SQL into interactive flow diagrams.
- **Execution flow**: Color-coded operation nodes (Table, Filter, Join, Aggregate, Sort, Limit, CTE, Result).
- **Multi-query support**: Tab navigation for multiple statements.
- **CTE & subquery expansion**: Double-click to expand in floating panels.
- **Query statistics**: Complexity score, performance hints.
- **Workspace dependency graph**: Cross-file SQL analysis (Graph, Lineage, Tables, Impact views).

---

[Unreleased]: https://github.com/buva7687/sql-crack/compare/v1.1.1...HEAD
[1.1.1]: https://github.com/buva7687/sql-crack/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/buva7687/sql-crack/compare/v1.0.2...v1.1.0
[1.0.2]: https://github.com/buva7687/sql-crack/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/buva7687/sql-crack/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/buva7687/sql-crack/compare/v0.9.4...v1.0.0
[0.9.4]: https://github.com/buva7687/sql-crack/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/buva7687/sql-crack/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/buva7687/sql-crack/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/buva7687/sql-crack/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/buva7687/sql-crack/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/buva7687/sql-crack/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/buva7687/sql-crack/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/buva7687/sql-crack/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/buva7687/sql-crack/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/buva7687/sql-crack/compare/v0.5.6...v0.6.0
[0.5.6]: https://github.com/buva7687/sql-crack/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/buva7687/sql-crack/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/buva7687/sql-crack/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/buva7687/sql-crack/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/buva7687/sql-crack/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/buva7687/sql-crack/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/buva7687/sql-crack/compare/v0.4.3...v0.5.0
[0.4.3]: https://github.com/buva7687/sql-crack/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/buva7687/sql-crack/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/buva7687/sql-crack/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/buva7687/sql-crack/compare/v0.3.7...v0.4.0

[0.3.7]: https://github.com/buva7687/sql-crack/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/buva7687/sql-crack/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/buva7687/sql-crack/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/buva7687/sql-crack/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/buva7687/sql-crack/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/buva7687/sql-crack/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/buva7687/sql-crack/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/buva7687/sql-crack/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/buva7687/sql-crack/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/buva7687/sql-crack/compare/v0.1.4...v0.2.0
[0.1.4]: https://github.com/buva7687/sql-crack/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/buva7687/sql-crack/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/buva7687/sql-crack/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/buva7687/sql-crack/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/buva7687/sql-crack/compare/v0.0.9...v0.1.0
[0.0.9]: https://github.com/buva7687/sql-crack/compare/v0.0.8...v0.0.9
[0.0.8]: https://github.com/buva7687/sql-crack/compare/v0.0.7...v0.0.8
[0.0.7]: https://github.com/buva7687/sql-crack/compare/v0.0.6...v0.0.7
[0.0.6]: https://github.com/buva7687/sql-crack/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/buva7687/sql-crack/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/buva7687/sql-crack/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/buva7687/sql-crack/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/buva7687/sql-crack/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/buva7687/sql-crack/releases/tag/v0.0.1
