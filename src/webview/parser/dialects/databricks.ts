// Databricks SQL compatibility layer.
//
// node-sql-parser has no Databricks grammar. Databricks statements are parsed
// with the Snowflake grammar after the rewrites below. Rewrites keep every
// table, join and write target. Clauses that only tune storage or execution
// (table properties, sampling, time travel) are removed for parsing and
// reported back through `DatabricksAnnotations` so the graph can still show
// them. The original SQL is always what the user sees.

import type { SqlDialect } from '../../types';

interface Rewrite {
    start: number;
    end: number;
    text: string;
}

/** What a rewrite removed, so the parsed graph can be corrected afterwards. */
export interface DatabricksAnnotations {
    /** `LEFT SEMI JOIN`, `LEFT ANTI JOIN`, keyed by relation and alias. */
    joins: Array<{ key: string; joinType: string }>;
    /** `VERSION AS OF 12`, `@v12`, keyed by relation and alias. */
    timeTravel: Array<{ key: string; detail: string }>;
    /** `LATERAL VIEW fn(...) alias AS col, ...` column names, keyed by lower-case alias. */
    lateralColumns: Array<{ alias: string; columns: string[] }>;
    /** Column types the proxy grammar cannot parse, keyed by lower-case column name. */
    columnTypes: Map<string, string>;
    /** Databricks object kinds rewritten to a plain table or view. */
    objectKind?: 'STREAMING TABLE' | 'MATERIALIZED VIEW' | 'LIVE TABLE';
}

export interface DatabricksRewriteResult {
    sql: string;
    /** Short, user-facing names of the constructs that were rewritten. */
    features: string[];
}

const PART = String.raw`(?:"x*"|[A-Za-z_][\w$]*)`;
const QUALIFIED = String.raw`${PART}(?:\s*\.\s*${PART})*`;
const CLAUSE_KEYWORDS = new Set([
    'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'QUALIFY', 'WINDOW', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS',
    'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'SEMI', 'ANTI', 'ON', 'USING', 'LATERAL',
    'PIVOT', 'UNPIVOT', 'TABLESAMPLE', 'VERSION', 'TIMESTAMP', 'AS', 'SELECT', 'FROM', 'SORT', 'DISTRIBUTE',
    'CLUSTER', 'VALUES', 'SET', 'WHEN', 'THEN', 'ELSE', 'END', 'FOR', 'OFFSET', 'FETCH', 'BY', 'AND', 'OR',
]);

/**
 * Mask comments and quoted text without moving any offset. String and
 * identifier bodies become `x`, so keyword patterns cannot match inside them
 * while the quote characters still mark where a token starts and ends.
 * Databricks strings accept backslash escapes; comments nest.
 */
export function maskDatabricksSql(sql: string): string {
    const out = sql.split('');
    let i = 0;
    while (i < sql.length) {
        const ch = sql[i];
        if (ch === '-' && sql[i + 1] === '-') {
            while (i < sql.length && sql[i] !== '\n') { out[i++] = ' '; }
            continue;
        }
        if (ch === '/' && sql[i + 1] === '*') {
            let depth = 0;
            do {
                if (sql[i] === '/' && sql[i + 1] === '*') { depth++; out[i] = out[i + 1] = ' '; i += 2; continue; }
                if (sql[i] === '*' && sql[i + 1] === '/') { depth--; out[i] = out[i + 1] = ' '; i += 2; continue; }
                if (sql[i] !== '\n') { out[i] = ' '; }
                i++;
            } while (i < sql.length && depth > 0);
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
            i++;
            while (i < sql.length) {
                if (ch !== '`' && sql[i] === '\\') { out[i] = 'x'; if (i + 1 < sql.length) { out[i + 1] = 'x'; } i += 2; continue; }
                if (sql[i] === ch) {
                    if (sql[i + 1] === ch) { out[i] = out[i + 1] = 'x'; i += 2; continue; }
                    i++;
                    break;
                }
                out[i++] = 'x';
            }
            continue;
        }
        i++;
    }
    return out.join('');
}

function countLines(text: string): number {
    let lines = 0;
    for (const ch of text) { if (ch === '\n') { lines++; } }
    return lines;
}

function applyRewrites(sql: string, rewrites: Rewrite[]): string {
    if (rewrites.length === 0) { return sql; }
    const ordered = [...rewrites].sort((a, b) => a.start - b.start);
    let result = '';
    let cursor = 0;
    for (const rewrite of ordered) {
        if (rewrite.start < cursor) { continue; }
        // Keep the line count: Workspace extraction maps definitions back to
        // source lines through the rewritten text.
        const lostLines = countLines(sql.slice(rewrite.start, rewrite.end)) - countLines(rewrite.text);
        result += sql.slice(cursor, rewrite.start) + rewrite.text + '\n'.repeat(Math.max(0, lostLines));
        cursor = rewrite.end;
    }
    return result + sql.slice(cursor);
}

/** Offset of the `)` matching the `(` at `open`, in masked text. */
function matchParen(masked: string, open: number): number {
    let depth = 0;
    for (let i = open; i < masked.length; i++) {
        if (masked[i] === '(') { depth++; }
        else if (masked[i] === ')' && --depth === 0) { return i; }
    }
    return -1;
}

function skipSpace(masked: string, index: number): number {
    while (index < masked.length && /\s/.test(masked[index])) { index++; }
    return index;
}

/** Offset of the next top-level keyword at or after `from`, or -1. */
function findTopLevel(masked: string, from: number, pattern: RegExp): number {
    let depth = 0;
    for (let i = from; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') { depth--; continue; }
        if (depth === 0 && /[A-Za-z(]/.test(ch) && (i === 0 || !/[\w$"]/.test(masked[i - 1]))) {
            pattern.lastIndex = i;
            const match = pattern.exec(masked);
            if (match && match.index === i) { return i; }
        }
    }
    return -1;
}

/** End offset of a value such as `12`, `'2026-01-01'` or `current_date() - INTERVAL 1 DAY`. */
function scanTimeTravelValue(masked: string, start: number): number {
    const value = /\d+|'x*'|[A-Za-z_][\w$]*\s*(?=\()|[A-Za-z_][\w$]*/y;
    value.lastIndex = start;
    const first = value.exec(masked);
    if (!first) { return start; }
    let end = start + first[0].length;
    if (masked[skipSpace(masked, end)] === '(' && /[A-Za-z_]/.test(first[0])) {
        const close = matchParen(masked, skipSpace(masked, end));
        if (close < 0) { return start; }
        end = close + 1;
    }
    const interval = /\s*[-+]\s*INTERVAL\s+(?:'x*'|\d+)(?:\s+[A-Za-z]+)?/iy;
    interval.lastIndex = end;
    const extra = interval.exec(masked);
    return extra ? end + extra[0].length : end;
}

function relationKey(name: string, alias?: string): string {
    const parts = name.split('.').map(part => part.trim().replace(/^[`"]|[`"]$/g, ''));
    return `${parts[parts.length - 1].toLowerCase()}|${(alias ?? '').replace(/^[`"]|[`"]$/g, '').toLowerCase()}`;
}

/** Read `[AS] alias` after a relation, ignoring clause keywords. */
function readAlias(sql: string, masked: string, from: number): { alias?: string; end: number } {
    const match = new RegExp(String.raw`\s+(?:AS\s+)?(${PART})`, 'iy');
    match.lastIndex = from;
    const found = match.exec(masked);
    if (!found || CLAUSE_KEYWORDS.has(found[1].toUpperCase())) { return { end: from }; }
    const start = from + found[0].length - found[1].length;
    return { alias: sql.slice(start, start + found[1].length), end: from + found[0].length };
}

const COMPLEX_TYPE = /\b(?:ARRAY|MAP|STRUCT)\s*</giy;

/** End offset of `ARRAY<...>`, `MAP<...>` or `STRUCT<...>` starting at `start`. */
function scanComplexType(masked: string, start: number): number {
    let depth = 0;
    for (let i = masked.indexOf('<', start); i >= 0 && i < masked.length; i++) {
        if (masked[i] === '<') { depth++; }
        else if (masked[i] === '>' && --depth === 0) { return i + 1; }
        else if (masked[i] === ';') { return -1; }
    }
    return -1;
}

interface LateralView {
    start: number;
    end: number;
    outer: boolean;
    functionName: string;
    call: string;
    alias?: string;
    columns: string[];
}

/** Parse every `LATERAL VIEW [OUTER] fn(args) [alias] [AS col, ...]` clause. */
function findLateralViews(sql: string, masked: string): LateralView[] {
    const views: LateralView[] = [];
    for (const match of masked.matchAll(/\bLATERAL\s+VIEW\s+(OUTER\s+)?([A-Za-z_][\w$.]*)\s*\(/gi)) {
        const open = match.index + match[0].length - 1;
        const close = matchParen(masked, open);
        if (close < 0) { continue; }
        let cursor = close + 1;
        let alias: string | undefined;
        let columnNames: string[] = [];
        const tableAlias = new RegExp(String.raw`\s+(?!AS\b)(${PART})`, 'iy');
        tableAlias.lastIndex = cursor;
        const aliasMatch = tableAlias.exec(masked);
        if (aliasMatch && !CLAUSE_KEYWORDS.has(aliasMatch[1].toUpperCase())) {
            alias = sql.slice(cursor + aliasMatch[0].length - aliasMatch[1].length, cursor + aliasMatch[0].length);
            cursor += aliasMatch[0].length;
        }
        const columns = new RegExp(String.raw`\s+AS\s+(${PART}(?:\s*,\s*${PART})*)`, 'iy');
        columns.lastIndex = cursor;
        const columnMatch = columns.exec(masked);
        if (columnMatch) {
            const listStart = cursor + columnMatch[0].length - columnMatch[1].length;
            columnNames = sql.slice(listStart, cursor + columnMatch[0].length).split(',')
                .map(name => name.trim().replace(/^[`"]|[`"]$/g, ''));
            alias ??= columnNames[0];
            cursor += columnMatch[0].length;
        }
        views.push({
            start: match.index,
            end: cursor,
            outer: Boolean(match[1]),
            functionName: match[2],
            call: `${match[2]}${sql.slice(open, close + 1)}`,
            alias,
            columns: columnNames,
        });
    }
    return views;
}

/** Rewrite steps run in order; each sees the previous step's output. */
type Step = (sql: string, masked: string, features: Set<string>) => Rewrite[];

/**
 * Run a statement-anchored step on each top-level statement. SQL Flow parses
 * one statement at a time; Workspace extraction passes whole files.
 */
function perStatement(step: Step): Step {
    return (sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        let depth = 0;
        let start = 0;
        for (let i = 0; i <= masked.length; i++) {
            const ch = masked[i];
            if (ch === '(') { depth++; continue; }
            if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
            if (i < masked.length && (ch !== ';' || depth > 0)) { continue; }
            for (const rewrite of step(sql.slice(start, i), masked.slice(start, i), features)) {
                rewrites.push({ start: rewrite.start + start, end: rewrite.end + start, text: rewrite.text });
            }
            start = i + 1;
            depth = 0;
        }
        return rewrites;
    };
}

const steps: Step[] = [
    // `name` → "name": the proxy grammar reads double-quoted identifiers.
    (sql, masked) => {
        const rewrites: Rewrite[] = [];
        for (let i = 0; i < masked.length; i++) {
            if (masked[i] !== '`') { continue; }
            const close = masked.indexOf('`', i + 1);
            if (close < 0) { break; }
            const identifier = sql.slice(i + 1, close).replace(/``/g, '`').replace(/"/g, '""');
            rewrites.push({ start: i, end: close + 1, text: `"${identifier}"` });
            i = close;
        }
        return rewrites;
    },
    // ${var} and IDENTIFIER(:name) become quoted identifiers so they stay visible.
    (sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        for (const match of masked.matchAll(/\$\{[^}\n]*\}/g)) {
            rewrites.push({ start: match.index, end: match.index + match[0].length, text: `"${sql.slice(match.index, match.index + match[0].length).replace(/"/g, '""')}"` });
            features.add('${} variables');
        }
        for (const match of masked.matchAll(/\bIDENTIFIER\s*\(/gi)) {
            const close = matchParen(masked, match.index + match[0].length - 1);
            if (close < 0) { continue; }
            rewrites.push({ start: match.index, end: close + 1, text: `"${sql.slice(match.index, close + 1).replace(/"/g, '""')}"` });
            features.add('IDENTIFIER()');
        }
        return rewrites;
    },
    // Time travel and sampling: storage-level clauses with no effect on lineage.
    (_sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        for (const match of masked.matchAll(/\s+(?:FOR\s+)?(?:VERSION|TIMESTAMP|SYSTEM_VERSION|SYSTEM_TIME)\s+AS\s+OF\s+/gi)) {
            const end = scanTimeTravelValue(masked, match.index + match[0].length);
            if (end > match.index + match[0].length) {
                rewrites.push({ start: match.index, end, text: '' });
                features.add('time travel');
            }
        }
        for (const match of masked.matchAll(/(?<=[\w"])@(?:v\d+|\d{8,17})\b/gi)) {
            rewrites.push({ start: match.index, end: match.index + match[0].length, text: '' });
            features.add('time travel');
        }
        for (const match of masked.matchAll(/\s+TABLESAMPLE\s*\(/gi)) {
            let end = matchParen(masked, match.index + match[0].length - 1);
            if (end < 0) { continue; }
            const repeatable = /\s*REPEATABLE\s*\(/iy;
            repeatable.lastIndex = end + 1;
            const again = repeatable.exec(masked);
            if (again) {
                const repeatClose = matchParen(masked, end + again[0].length);
                if (repeatClose > 0) { end = repeatClose; }
            }
            rewrites.push({ start: match.index, end: end + 1, text: '' });
            features.add('TABLESAMPLE');
        }
        return rewrites;
    },
    // Query clauses the grammar spells differently.
    (_sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        for (const match of masked.matchAll(/\b(GROUP|ORDER)(\s+BY\s+)ALL\b(?!\s*\()/gi)) {
            const allStart = match.index + match[0].length - 3;
            rewrites.push({ start: allStart, end: allStart + 3, text: '"ALL"' });
            features.add(`${match[1].toUpperCase()} BY ALL`);
        }
        for (const match of masked.matchAll(/\*(\s*)EXCEPT(?=\s*\((?!\s*SELECT\b))/gi)) {
            const start = match.index + 1 + match[1].length;
            rewrites.push({ start, end: start + 6, text: 'EXCLUDE' });
        }
        for (const match of masked.matchAll(/\b(?:LEFT\s+)?(?:SEMI|ANTI)\s+JOIN\b/gi)) {
            rewrites.push({ start: match.index, end: match.index + match[0].length, text: 'INNER JOIN' });
        }
        for (const match of masked.matchAll(/<=>/g)) {
            rewrites.push({ start: match.index, end: match.index + 3, text: '=' });
            features.add('<=>');
        }
        for (const match of masked.matchAll(/\bIS\s+(NOT\s+)?DISTINCT\s+FROM\b/gi)) {
            rewrites.push({ start: match.index, end: match.index + match[0].length, text: match[1] ? '=' : '<>' });
            features.add('IS DISTINCT FROM');
        }
        for (const match of masked.matchAll(/\b(?:RLIKE|REGEXP)\b/gi)) {
            rewrites.push({ start: match.index, end: match.index + match[0].length, text: 'LIKE' });
            features.add('RLIKE');
        }
        // STRUCT(1 AS a, b AS c): the grammar rejects field names in the constructor.
        for (const match of masked.matchAll(/\bSTRUCT\s*\(/gi)) {
            const open = match.index + match[0].length - 1;
            const close = matchParen(masked, open);
            if (close < 0) { continue; }
            let depth = 0;
            for (let i = open + 1; i < close; i++) {
                if (masked[i] === '(') { depth++; continue; }
                if (masked[i] === ')') { depth--; continue; }
                if (depth !== 0) { continue; }
                const field = new RegExp(String.raw`\s+AS\s+${PART}(?=\s*[,)])`, 'iy');
                field.lastIndex = i;
                const found = field.exec(masked);
                if (found) { rewrites.push({ start: i, end: i + found[0].length, text: '' }); i += found[0].length - 1; }
            }
        }
        // INTERVAL 90 DAYS: the grammar only accepts singular units.
        for (const match of masked.matchAll(/\bINTERVAL\s+(?:'x*'|[-+]?\d+)\s+(YEAR|MONTH|WEEK|DAY|HOUR|MINUTE|SECOND|MILLISECOND|MICROSECOND)S\b/gi)) {
            const end = match.index + match[0].length;
            rewrites.push({ start: end - 1, end, text: '' });
        }
        // Named arguments: read_files(path, format => 'csv').
        for (const match of masked.matchAll(/\b[A-Za-z_]\w*\s*=>\s*/g)) {
            rewrites.push({ start: match.index, end: match.index + match[0].length, text: '' });
            features.add('named arguments');
        }
        return rewrites;
    },
    // LATERAL VIEW [OUTER] fn(args) [alias] [AS col, ...] → CROSS JOIN fn(args) AS alias.
    (sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        for (const view of findLateralViews(sql, masked)) {
            const aliasText = view.alias ? ` AS ${view.alias}` : '';
            rewrites.push({
                start: view.start,
                end: view.end,
                text: view.outer ? `LEFT JOIN LATERAL ${view.call}${aliasText} ON TRUE` : `CROSS JOIN ${view.call}${aliasText}`,
            });
            features.add('LATERAL VIEW');
        }
        return rewrites;
    },
    // STREAM(t), STREAM t and STREAM read_files(...) read a relation incrementally.
    (_sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        for (const match of masked.matchAll(/(\b(?:FROM|JOIN)|,)(\s+)STREAM\s*\(/gi)) {
            const open = match.index + match[0].length - 1;
            const close = matchParen(masked, open);
            if (close < 0) { continue; }
            const keywordEnd = match.index + match[1].length + match[2].length;
            rewrites.push({ start: keywordEnd, end: open + 1, text: '' }, { start: close, end: close + 1, text: '' });
            features.add('STREAM');
        }
        for (const match of masked.matchAll(/(\b(?:FROM|JOIN)|,)(\s+)STREAM\s+(?=[A-Za-z_"])/gi)) {
            const start = match.index + match[1].length + match[2].length;
            rewrites.push({ start, end: match.index + match[0].length, text: '' });
            features.add('STREAM');
        }
        return rewrites;
    },
    // Complex column and cast types, and identity or generated columns.
    (_sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        for (let i = 0; i < masked.length; i++) {
            COMPLEX_TYPE.lastIndex = i;
            if (!/[AMSams]/.test(masked[i]) || (i > 0 && /[\w$"]/.test(masked[i - 1]))) { continue; }
            const match = COMPLEX_TYPE.exec(masked);
            if (!match) { continue; }
            const end = scanComplexType(masked, i);
            if (end < 0) { continue; }
            rewrites.push({ start: i, end, text: 'JSON' });
            features.add('complex types');
            i = end - 1;
        }
        for (const match of masked.matchAll(/\bVARIANT\b/gi)) {
            rewrites.push({ start: match.index, end: match.index + 7, text: 'JSON' });
        }
        for (const match of masked.matchAll(/\s+GENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s*(?:IDENTITY\b\s*)?/gi)) {
            let end = match.index + match[0].length;
            if (masked[end] === '(') {
                const close = matchParen(masked, end);
                if (close < 0) { continue; }
                end = close + 1;
            }
            rewrites.push({ start: match.index, end, text: '' });
        }
        return rewrites;
    },
    // Pipeline expectations: CONSTRAINT name EXPECT (cond) [ON VIOLATION ...].
    (_sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        for (const match of masked.matchAll(/(,\s*)?\bCONSTRAINT\s+[A-Za-z_"][\w$"x]*\s+EXPECT\s*\(/gi)) {
            const close = matchParen(masked, match.index + match[0].length - 1);
            if (close < 0) { continue; }
            const violation = /\s*ON\s+VIOLATION\s+(?:DROP\s+ROW|FAIL\s+UPDATE)\b/iy;
            violation.lastIndex = close + 1;
            const tail = violation.exec(masked);
            let end = close + 1 + (tail ? tail[0].length : 0);
            // A leading expectation takes its trailing comma with it.
            if (!match[1]) {
                const comma = /\s*,/y;
                comma.lastIndex = end;
                const found = comma.exec(masked);
                if (found) { end += found[0].length; }
            }
            rewrites.push({ start: match.index, end, text: '' });
            features.add('expectations');
        }
        return rewrites;
    },
    // CREATE STREAMING TABLE / MATERIALIZED VIEW, and table options the grammar rejects.
    perStatement((_sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        const create = /^\s*CREATE\s+(?:(OR\s+(?:REFRESH|REPLACE)\s+)?(?:(STREAMING|LIVE)\s+TABLE|MATERIALIZED\s+VIEW)|(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL\s+)?TEMP(?:ORARY)?\s+|EXTERNAL\s+)?(TABLE|VIEW))\b/iy;
        create.lastIndex = 0;
        const head = create.exec(masked);
        if (!head) { return rewrites; }
        const isView = /VIEW\b/i.test(head[0]);
        if (head[2] || /MATERIALIZED/i.test(head[0])) {
            const replacement = `CREATE ${head[1] ? 'OR REPLACE ' : ''}${isView ? 'VIEW' : 'TABLE'}`;
            const start = head[0].search(/\S/);
            rewrites.push({ start, end: head[0].length, text: replacement });
            features.add(isView ? 'materialized views' : 'streaming tables');
        }
        const name = new RegExp(String.raw`\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`, 'iy');
        name.lastIndex = head[0].length;
        const nameMatch = name.exec(masked);
        if (!nameMatch) { return rewrites; }
        let cursor = skipSpace(masked, head[0].length + nameMatch[0].length);
        if (masked[cursor] === '(') {
            const close = matchParen(masked, cursor);
            if (close < 0) { return rewrites; }
            if (!masked.slice(cursor + 1, close).trim()) {
                rewrites.push({ start: cursor, end: close + 1, text: '' });
            }
            cursor = close + 1;
        }
        const option = /\s*(?:USING\s+[A-Za-z_]\w*|OPTIONS\s*\(|PARTITIONED\s+BY\s*\(|CLUSTER\s+BY\s+(?:AUTO|NONE)\b|CLUSTER\s+BY\s*\(|CLUSTERED\s+BY\s*\(|SORTED\s+BY\s*\(|INTO\s+\d+\s+BUCKETS\b|LOCATION\s+'x*'|COMMENT\s+'x*'|TBLPROPERTIES\s*\(|SCHEDULE\s+(?:REFRESH\s+)?(?:EVERY\s+\d+\s+[A-Za-z]+|CRON\s+'x*'(?:\s+AT\s+TIME\s+ZONE\s+'x*')?)|WITH\s+SCHEMA\s+(?:BINDING|COMPENSATION|(?:TYPE\s+)?EVOLUTION)\b|ROW\s+FORMAT\s+[A-Za-z_]\w*(?:\s+'x*')?|STORED\s+AS\s+[A-Za-z_]\w*|DEFAULT\s+COLLATION\s+[A-Za-z_]\w*)/iy;
        const start = cursor;
        let end = cursor;
        for (;;) {
            option.lastIndex = end;
            const found = option.exec(masked);
            if (!found) { break; }
            end += found[0].length;
            if (masked[end - 1] === '(') {
                const close = matchParen(masked, end - 1);
                if (close < 0) { break; }
                end = close + 1;
            }
        }
        if (end > start) {
            rewrites.push({ start, end, text: '' });
            features.add('table options');
        }
        return rewrites;
    }),
    // INSERT variants: TABLE keyword, OVERWRITE, PARTITION, BY NAME and REPLACE WHERE.
    (_sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        const insert = new RegExp(String.raw`\bINSERT\s+(INTO|OVERWRITE)(\s+TABLE)?(\s+)(${QUALIFIED})`, 'gi');
        for (const match of masked.matchAll(insert)) {
            if (match[1].toUpperCase() === 'OVERWRITE' || match[2]) {
                const targetStart = match.index + match[0].length - match[4].length;
                rewrites.push({ start: match.index, end: targetStart, text: 'INSERT INTO ' });
                if (match[1].toUpperCase() === 'OVERWRITE') { features.add('INSERT OVERWRITE'); }
            }
            let cursor = match.index + match[0].length;
            const tail = /\s*(?:PARTITION\s*\(|BY\s+NAME\b|REPLACE\s+(?:WHERE|USING|ON)\b)/iy;
            for (;;) {
                tail.lastIndex = cursor;
                const found = tail.exec(masked);
                if (!found) { break; }
                let end = cursor + found[0].length;
                if (/^\s*PARTITION/i.test(found[0])) {
                    const close = matchParen(masked, end - 1);
                    if (close < 0) { break; }
                    end = close + 1;
                } else if (/^\s*REPLACE/i.test(found[0])) {
                    const query = findTopLevel(masked, end, /\(\s*SELECT\b|SELECT\b|WITH\b|VALUES\b|TABLE\b|FROM\b/iy);
                    if (query < 0) { break; }
                    end = query;
                    features.add('REPLACE WHERE');
                }
                rewrites.push({ start: cursor, end, text: ' ' });
                cursor = end;
            }
        }
        return rewrites;
    },
    // WITH ... INSERT INTO t ... → INSERT INTO t WITH ... (the grammar's order).
    perStatement((sql, masked, features) => {
        if (!/^\s*WITH\b/i.test(masked)) { return []; }
        const insert = findTopLevel(masked, masked.search(/\bWITH\b/i) + 4, /INSERT\b/iy);
        if (insert < 0) { return []; }
        const target = new RegExp(String.raw`INSERT\s+INTO\s+${QUALIFIED}\s*`, 'iy');
        target.lastIndex = insert;
        const targetMatch = target.exec(masked);
        if (!targetMatch) { return []; }
        let queryStart = insert + targetMatch[0].length;
        if (masked[queryStart] === '(' && !/^\(\s*SELECT\b/i.test(masked.slice(queryStart))) {
            const close = matchParen(masked, queryStart);
            if (close < 0) { return []; }
            queryStart = skipSpace(masked, close + 1);
        }
        const withStart = masked.search(/\bWITH\b/i);
        features.add('WITH before INSERT');
        return [{
            start: withStart,
            end: queryStart,
            text: `${sql.slice(insert, queryStart).trimEnd()} ${sql.slice(withStart, insert).trimEnd()} `,
        }];
    }),
];

/** Rewrite Databricks syntax for the Snowflake proxy grammar. */
export function rewriteDatabricksSyntax(sql: string): DatabricksRewriteResult {
    const features = new Set<string>();
    let result = sql;
    for (const step of steps) {
        const rewrites = step(result, maskDatabricksSql(result), features);
        result = applyRewrites(result, rewrites);
    }
    return { sql: result, features: [...features] };
}

/** Normalize Databricks syntax for the Snowflake proxy grammar, or null when unchanged. */
export function preprocessDatabricksSyntax(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'Databricks') { return null; }
    const { sql: rewritten } = rewriteDatabricksSyntax(sql);
    return rewritten === sql ? null : rewritten;
}

/** Object kind and unparseable column types of a CREATE statement. */
function readCreateStatement(sql: string, masked: string): Pick<DatabricksAnnotations, 'objectKind' | 'columnTypes'> {
    const annotations: Pick<DatabricksAnnotations, 'objectKind' | 'columnTypes'> = { columnTypes: new Map() };
    const create = /^\s*CREATE\s+(?:OR\s+(?:REFRESH|REPLACE)\s+)?(STREAMING\s+TABLE|LIVE\s+TABLE|MATERIALIZED\s+VIEW|(?:EXTERNAL\s+)?TABLE)\b/iy;
    const head = create.exec(masked);
    if (head) {
        const kind = head[1].toUpperCase().replace(/\s+/g, ' ');
        if (kind === 'STREAMING TABLE' || kind === 'LIVE TABLE' || kind === 'MATERIALIZED VIEW') {
            annotations.objectKind = kind;
        }
        const open = masked.indexOf('(', head[0].length);
        const asKeyword = masked.slice(head[0].length).search(/\bAS\b/i);
        if (open >= 0 && (asKeyword < 0 || open < head[0].length + asKeyword)) {
            const close = matchParen(masked, open);
            let depth = 0;
            let partStart = open + 1;
            for (let i = open + 1; i <= close && close > 0; i++) {
                const ch = masked[i];
                if (ch === '(' || ch === '<') { depth++; }
                else if ((ch === ')' || ch === '>') && depth > 0) { depth--; }
                else if ((ch === ',' && depth === 0) || i === close) {
                    const part = sql.slice(partStart, i).trim();
                    const typed = /^("(?:""|[^"])*"|`(?:``|[^`])*`|[A-Za-z_][\w$]*)\s*(?::\s*)?((?:ARRAY|MAP|STRUCT)\s*<[\s\S]*>|VARIANT)/i.exec(part);
                    if (typed) {
                        annotations.columnTypes.set(typed[1].replace(/^[`"]|[`"]$/g, '').toLowerCase(), typed[2].replace(/\s+/g, ' '));
                    }
                    partStart = i + 1;
                }
            }
        }
    }
    return annotations;
}

/**
 * Column types per `;`-separated statement, for callers that parse statements
 * of a whole file one by one (Workspace schema extraction).
 */
export function collectDatabricksColumnTypes(sql: string): Array<Map<string, string>> {
    const masked = maskDatabricksSql(sql);
    const result: Array<Map<string, string>> = [];
    let start = 0;
    for (let i = 0; i <= masked.length; i++) {
        if (i < masked.length && masked[i] !== ';') { continue; }
        result.push(readCreateStatement(sql.slice(start, i), masked.slice(start, i)).columnTypes);
        start = i + 1;
    }
    return result;
}

/** Collect what the rewrites remove, from the original SQL. */
export function collectDatabricksAnnotations(sql: string): DatabricksAnnotations {
    const masked = maskDatabricksSql(sql);
    const annotations: DatabricksAnnotations = { joins: [], timeTravel: [], lateralColumns: [], columnTypes: new Map() };

    const join = new RegExp(String.raw`\b((?:LEFT\s+)?(?:SEMI|ANTI))\s+JOIN\s+(${QUALIFIED})`, 'gi');
    for (const match of masked.matchAll(join)) {
        const nameStart = match.index + match[0].length - match[2].length;
        const name = sql.slice(nameStart, nameStart + match[2].length);
        const { alias } = readAlias(sql, masked, match.index + match[0].length);
        const kind = match[1].toUpperCase().replace(/\s+/g, ' ');
        annotations.joins.push({ key: relationKey(name, alias), joinType: `${kind.startsWith('LEFT') ? kind : `LEFT ${kind}`} JOIN` });
    }

    for (const view of findLateralViews(sql, masked)) {
        annotations.joins.push({ key: relationKey(view.functionName, view.alias), joinType: view.outer ? 'LATERAL VIEW OUTER' : 'LATERAL VIEW' });
        if (view.alias && view.columns.length) {
            annotations.lateralColumns.push({ alias: view.alias.replace(/^[`"]|[`"]$/g, '').toLowerCase(), columns: view.columns });
        }
    }

    const travel = new RegExp(String.raw`(${QUALIFIED})(?:@(v\d+|\d{8,17})\b|\s+(?:FOR\s+)?(VERSION|TIMESTAMP|SYSTEM_VERSION|SYSTEM_TIME)\s+AS\s+OF\s+)`, 'gi');
    for (const match of masked.matchAll(travel)) {
        const name = sql.slice(match.index, match.index + match[1].length);
        if (CLAUSE_KEYWORDS.has(name.toUpperCase())) { continue; }
        const valueStart = match.index + match[0].length;
        let detail: string;
        let afterValue: number;
        if (match[2]) {
            detail = match[2].toLowerCase().startsWith('v') ? `Version ${match[2].slice(1)}` : `Timestamp ${match[2]}`;
            afterValue = valueStart;
        } else {
            afterValue = scanTimeTravelValue(masked, valueStart);
            if (afterValue === valueStart) { continue; }
            const value = sql.slice(valueStart, afterValue).trim();
            detail = /VERSION/i.test(match[3]) ? `Version ${value}` : `Timestamp ${value}`;
        }
        const { alias } = readAlias(sql, masked, afterValue);
        annotations.timeTravel.push({ key: relationKey(name, alias), detail: `Time travel: ${detail}` });
    }

    const created = readCreateStatement(sql, masked);
    annotations.objectKind = created.objectKind;
    annotations.columnTypes = created.columnTypes;
    return annotations;
}

function fromItemKey(item: any): string | null {
    const functionName = item?.expr?.type === 'function'
        ? item.expr.name?.name?.map((part: any) => part?.value).filter(Boolean).join('.')
        : undefined;
    const table = typeof item?.table === 'string' ? item.table : item?.table?.value ?? functionName;
    if (typeof table !== 'string' || !table) { return null; }
    const alias = typeof item.as === 'string' ? item.as : item.as?.value;
    return relationKey(table, alias ?? undefined);
}

/**
 * Restore what the proxy grammar could not represent: semi and anti join
 * types, and complex column types rewritten to JSON.
 */
export function restoreDatabricksAst(ast: unknown, annotations: DatabricksAnnotations): void {
    if (!annotations.joins.length && !annotations.columnTypes.size) { return; }
    const pendingJoins = [...annotations.joins];
    const seen = new Set<unknown>();
    const visit = (value: any): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) { return; }
        seen.add(value);
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (typeof value.join === 'string' && pendingJoins.length) {
            const key = fromItemKey(value);
            const index = key === null ? -1 : pendingJoins.findIndex(join => join.key === key);
            if (index >= 0) {
                value.join = pendingJoins[index].joinType;
                pendingJoins.splice(index, 1);
            }
        }
        if (value.resource === 'column' && value.definition?.dataType === 'JSON') {
            const column = value.column?.column ?? value.column;
            const name = typeof column === 'string' ? column : column?.expr?.value ?? column?.value;
            const original = typeof name === 'string' ? annotations.columnTypes.get(name.toLowerCase()) : undefined;
            if (original) { value.definition.dataType = original; }
        }
        for (const key of Object.keys(value)) {
            if (key !== 'parentheses') { visit(value[key]); }
        }
    };
    visit(ast);
}

/** Show removed time-travel clauses and LATERAL VIEW columns on the matching table nodes. */
export function annotateDatabricksNodes(
    nodes: Array<{ type: string; label: string; alias?: string; details?: string[]; description?: string; accessMode?: string; tableCategory?: string; children?: any[] }>,
    annotations: DatabricksAnnotations,
): void {
    if (!annotations.timeTravel.length && !annotations.lateralColumns.length && !annotations.objectKind) { return; }
    const visit = (list: typeof nodes): void => {
        for (const node of list) {
            if (node.type === 'table') {
                const key = relationKey(node.label, node.alias);
                const unaliased = relationKey(node.label);
                const travel = annotations.timeTravel.find(entry => entry.key === key)
                    ?? annotations.timeTravel.find(entry => entry.key === unaliased);
                if (travel && !node.details?.includes(travel.detail)) {
                    node.details = [...(node.details ?? []), travel.detail];
                }
                const alias = (node.alias ?? node.label).toLowerCase();
                const lateral = node.tableCategory === 'table_function'
                    ? annotations.lateralColumns.find(entry => entry.alias === alias)
                    : undefined;
                const columnsDetail = lateral ? `Columns: ${lateral.columns.join(', ')}` : '';
                if (lateral && !node.details?.includes(columnsDetail)) {
                    node.details = [...(node.details ?? []), columnsDetail];
                }
            }
            if (annotations.objectKind && node.accessMode === 'write') {
                node.description = `Databricks ${annotations.objectKind.toLowerCase()}`;
            }
            if (node.children) { visit(node.children); }
        }
    };
    visit(nodes);
}

const UTILITY_STATEMENT = /^\s*(?:OPTIMIZE|VACUUM|ANALYZE\s+TABLE|REFRESH|(?:LAZY\s+)?CACHE\s+TABLE|UNCACHE\s+TABLE|RESTORE\s+TABLE|CONVERT\s+TO\s+DELTA|(?:FSCK|MSCK)\s+REPAIR|(?:DESCRIBE|DESC)\s+(?:HISTORY|DETAIL)|USE\s+(?:CATALOG|SCHEMA))\b/i;

/**
 * Blank maintenance and catalog commands (OPTIMIZE, VACUUM, USE CATALOG...)
 * for Workspace extraction. They read and write no other relation, and the
 * proxy grammar cannot parse them. Offsets and line breaks are preserved.
 */
export function blankDatabricksUtilityStatements(sql: string): string {
    const masked = maskDatabricksSql(sql);
    let result = '';
    let start = 0;
    for (let i = 0; i <= masked.length; i++) {
        if (i < masked.length && masked[i] !== ';') { continue; }
        const statement = sql.slice(start, i);
        result += UTILITY_STATEMENT.test(masked.slice(start, i)) ? statement.replace(/[^\n]/g, ' ') : statement;
        if (i < masked.length) { result += ';'; }
        start = i + 1;
    }
    return result;
}
