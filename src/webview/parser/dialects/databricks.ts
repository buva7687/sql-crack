// Databricks SQL compatibility layer.
//
// node-sql-parser has no Databricks grammar. Databricks statements are parsed
// with the Snowflake grammar after the rewrites below. Rewrites keep every
// table, join and write target. Clauses that only tune storage or execution
// (table properties, sampling, time travel) are removed for parsing and
// reported back through `DatabricksAnnotations` so the graph can still show
// them. The original SQL is always what the user sees.

import type { SqlDialect } from '../../types';
import { getQueryScopeOffsets, visitQueryScopes } from '../../../shared';
import { annotateLambdaParameters, markNonTableColumnRef } from '../../../shared/lambdaParameters';
import { getAstString, getFromItemIdentity, getTableName } from '../extractors';

interface Rewrite {
    start: number;
    end: number;
    text: string;
}

/** What a rewrite removed, so the parsed graph can be corrected afterwards. */
export interface DatabricksAnnotations {
    /** Join types restored by SELECT scope and join position. */
    joins: Array<{ key: string; joinType: string; scope: number; index: number }>;
    /** `VERSION AS OF 12`, `@v12`, keyed by relation and alias. */
    timeTravel: Array<{ key: string; detail: string; scope: number }>;
    /** `LATERAL VIEW fn(...) alias AS col, ...` column names, keyed by lower-case alias. */
    lateralColumns: Array<{ alias: string; columns: string[]; scope: number }>;
    /** Column types the proxy grammar cannot parse, keyed by lower-case column name. */
    columnTypes: Map<string, string>;
    /** Databricks object kinds rewritten to a plain table or view. */
    objectKind?: 'STREAMING TABLE' | 'MATERIALIZED VIEW' | 'LIVE TABLE';
    /**
     * Names written in backticks. They are rewritten to `"name"`, which the
     * proxy grammar reads as a string when unqualified; Databricks reads `"..."`
     * as a string too, so only these names are column references.
     */
    backtickIdentifiers?: Set<string>;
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

// Matching parens of the masked text a step is working on, built once per text.
// Scanning from each opener instead is quadratic when openers are unclosed.
let parenSource: string | undefined;
let parenMatches: Int32Array = new Int32Array(0);

/** Offset of the `)` matching the `(` at `open`, in masked text, or -1. */
function matchParen(masked: string, open: number): number {
    if (masked[open] !== '(') { return -1; }
    if (masked !== parenSource) {
        parenMatches = new Int32Array(masked.length).fill(-1);
        const openers: number[] = [];
        for (let i = 0; i < masked.length; i++) {
            if (masked[i] === '(') { openers.push(i); }
            else if (masked[i] === ')' && openers.length > 0) { parenMatches[openers.pop()!] = i; }
        }
    }
    // Hold this exact string, even when an equal one was cached: comparing equal
    // strings that are different objects reads every character on each call.
    parenSource = masked;
    return parenMatches[open];
}

function skipSpace(masked: string, index: number): number {
    while (index < masked.length && /\s/.test(masked[index])) { index++; }
    return index;
}

/** Offset of the next top-level keyword in [from, to), or -1. */
function findTopLevel(masked: string, from: number, pattern: RegExp, to: number = masked.length): number {
    let depth = 0;
    for (let i = from; i < to; i++) {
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

const INSERT_TARGET = new RegExp(String.raw`\bINSERT\s+(INTO|OVERWRITE)(\s+TABLE)?(\s+)(${QUALIFIED})`, 'gi');

/**
 * Clauses after an INSERT target that the grammar rejects: `PARTITION (...)`,
 * `BY NAME` and `REPLACE WHERE <predicate>`. The rewrite removes them, so
 * annotations must not count the SELECTs a predicate may contain.
 */
function findInsertTails(masked: string): Array<{ start: number; end: number; replaceWhere: boolean }> {
    const tails: Array<{ start: number; end: number; replaceWhere: boolean }> = [];
    for (const match of masked.matchAll(INSERT_TARGET)) {
        let cursor = match.index + match[0].length;
        const tail = /\s*(?:PARTITION\s*\(|BY\s+NAME\b|REPLACE\s+(?:WHERE|USING|ON)\b)/iy;
        for (;;) {
            tail.lastIndex = cursor;
            const found = tail.exec(masked);
            if (!found) { break; }
            let end = cursor + found[0].length;
            const replaceWhere = /^\s*REPLACE/i.test(found[0]);
            if (/^\s*PARTITION/i.test(found[0])) {
                const close = matchParen(masked, end - 1);
                if (close < 0) { break; }
                end = close + 1;
            } else if (replaceWhere) {
                const query = findTopLevel(masked, end, /\(\s*SELECT\b|SELECT\b|WITH\b|VALUES\b|TABLE\b|FROM\b/iy);
                if (query < 0) { break; }
                end = query;
            }
            tails.push({ start: cursor, end, replaceWhere });
            cursor = end;
        }
    }
    return tails;
}

// Words after which the next token starts an operand rather than following one.
// RLIKE and REGEXP are left out of both lists: a column with that name can be either operand.
const OPERAND_START_KEYWORDS = new Set([
    'SELECT', 'DISTINCT', 'ALL', 'WHERE', 'AND', 'OR', 'ON', 'BY', 'WHEN', 'THEN', 'ELSE', 'HAVING',
    'AS', 'IS', 'IN', 'CASE', 'SET', 'QUALIFY', 'FROM', 'JOIN', 'RETURN', 'LIKE', 'BETWEEN',
]);
// Words that cannot start the right operand of an infix operator.
const NON_OPERAND_KEYWORDS = new Set([
    'FROM', 'AS', 'AND', 'OR', 'WHERE', 'GROUP', 'ORDER', 'LIMIT', 'HAVING', 'UNION', 'INTERSECT', 'EXCEPT',
    'LIKE', 'IS', 'IN', 'BETWEEN', 'JOIN', 'ON', 'THEN', 'ELSE', 'END', 'WHEN', 'QUALIFY',
]);

/** True when the word at [start, end) sits between two operands, like `a RLIKE 'x'`. */
function isInfixOperatorAt(masked: string, start: number, end: number): boolean {
    let before = start;
    const previousToken = (): string => {
        while (before > 0 && /\s/.test(masked[before - 1])) { before--; }
        let wordStart = before;
        while (wordStart > 0 && /[\w$]/.test(masked[wordStart - 1])) { wordStart--; }
        return masked.slice(wordStart, before);
    };
    let previousWord = previousToken();
    if (previousWord.toUpperCase() === 'NOT') {
        before -= previousWord.length;
        previousWord = previousToken();
    }
    const last = masked[before - 1];
    if (!last || /[,(.=<>!+\-*/|&%^~]/.test(last)) { return false; }
    if (OPERAND_START_KEYWORDS.has(previousWord.toUpperCase())) { return false; }

    const after = skipSpace(masked, end);
    const next = masked[after];
    if (!next || /[,);.=<>!]/.test(next)) { return false; }
    const nextWord = /^[A-Za-z_][\w$]*/.exec(masked.slice(after))?.[0];
    return !(nextWord && NON_OPERAND_KEYWORDS.has(nextWord.toUpperCase()));
}

/** End offset of a value such as `12`, `'2026-01-01'` or `current_date() - INTERVAL 1 DAY`. */
function scanTimeTravelValue(masked: string, start: number): number {
    const value = /(?:TIMESTAMP(?:_NTZ|_LTZ)?\s+)?(?:'x*'|"x*")|:[A-Za-z_]\w*|\$\{[^}\n]+\}|\d+|[A-Za-z_][\w$]*/iy;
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

function relationKey(name: string | readonly string[], alias?: string): string {
    const quoted = typeof name === 'string';
    const parts = quoted
        ? name.match(/`(?:``|[^`])*`|"(?:""|[^"])*"|[A-Za-z_][\w$]*/g) ?? []
        : name;
    const normalize = (part: string): string => {
        if (!quoted) { return part.toLowerCase(); }
        const trimmed = part.trim();
        return trimmed.replace(/^([`"])([\s\S]*)\1$/, '$2').replace(/``/g, '`').replace(/""/g, '"').toLowerCase();
    };
    return JSON.stringify([parts.map(normalize), normalize(alias ?? '')]);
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

// Normalize delimited identifiers before structural CTE rewrites.
const identifierStep: Step = (sql, masked) => {
    const rewrites: Rewrite[] = [];
    // The proxy must see different delimiters for literals and identifiers,
    // even when both have the same spelling.
    for (const quoted of masked.matchAll(/(["`])x*\1/g)) {
        const start = quoted.index;
        const end = start + quoted[0].length;
        const body = sql.slice(start + 1, end - 1);
        const text = quoted[1] === '`'
            ? '"' + body.replace(/``/g, '`').replace(/"/g, '""') + '"'
            : "'" + body.replace(/\\[\s\S]|""|'/g, part => part === "'" ? "''" : part === '""' || part === '\\"' ? '"' : part) + "'";
        rewrites.push({ start, end, text });
    }
    return rewrites;
};

const steps: Step[] = [
    identifierStep,
    // ${var} and IDENTIFIER(:name) become quoted identifiers so they stay visible.
    (sql, masked, features) => {
        const rewrites: Rewrite[] = [];
        for (const match of masked.matchAll(/(?<![\w$])(?:[A-Za-z_]\w*)?(?:\$\{[^}\n]*\}\w*)+/g)) {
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
        for (const match of masked.matchAll(/(?<=\s)(?:FOR\s+)?(?:VERSION|TIMESTAMP|SYSTEM_VERSION|SYSTEM_TIME)\s+AS\s+OF\s+/gi)) {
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
        for (const match of masked.matchAll(/(?<=\s)TABLESAMPLE\s*\(/gi)) {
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
            // Columns and functions can be named rlike or regexp.
            if (!isInfixOperatorAt(masked, match.index, match.index + match[0].length)) { continue; }
            rewrites.push({ start: match.index, end: match.index + match[0].length, text: 'LIKE' });
            features.add('RLIKE');
        }
        // STRUCT(1 AS a, b AS c): the grammar rejects field names in the constructor.
        for (const match of masked.matchAll(/\bSTRUCT\s*\(/gi)) {
            const open = match.index + match[0].length - 1;
            const close = matchParen(masked, open);
            if (close < 0) { continue; }
            for (let i = open + 1; i < close; i++) {
                // Skip nested parentheses; their fields belong to the nested call.
                if (masked[i] === '(') { i = Math.max(i, matchParen(masked, i)); continue; }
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
        const rewriteTypeAt = (start: number): void => {
            COMPLEX_TYPE.lastIndex = start;
            const complex = COMPLEX_TYPE.exec(masked);
            const variant = /^VARIANT\b/i.test(masked.slice(start));
            if (!complex && !variant) { return; }
            const end = complex ? scanComplexType(masked, start) : start + 7;
            if (end < 0) { return; }
            rewrites.push({ start, end, text: 'JSON' });
            features.add('complex types');
        };
        const create = new RegExp(String.raw`\bCREATE\s+(?:OR\s+(?:REPLACE|REFRESH)\s+)?(?:(?:GLOBAL\s+)?TEMP(?:ORARY)?\s+|EXTERNAL\s+|STREAMING\s+|LIVE\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}\s*\(`, 'gi');
        for (const match of masked.matchAll(create)) {
            const open = match.index + match[0].length - 1;
            const close = matchParen(masked, open);
            if (close < 0) { continue; }
            const columns = new RegExp(String.raw`(?:^|,)\s*${PART}\s+(VARIANT\b|(?:ARRAY|MAP|STRUCT)\s*<)`, 'gi');
            for (const column of masked.slice(open + 1, close).matchAll(columns)) {
                rewriteTypeAt(open + 1 + column.index + column[0].length - column[1].length);
            }
        }
        for (const match of masked.matchAll(/\b(?:TRY_)?CAST\s*\(/gi)) {
            const open = match.index + match[0].length - 1;
            const close = matchParen(masked, open);
            if (close < 0) { continue; }
            const as = findTopLevel(masked, open + 1, /AS\b/iy, close);
            if (as >= 0) { rewriteTypeAt(skipSpace(masked, as + 2)); }
        }
        for (const match of masked.matchAll(/::\s*/g)) {
            rewriteTypeAt(match.index + match[0].length);
        }
        for (const match of masked.matchAll(/(?<=\s)GENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s*(?:IDENTITY\b\s*)?/gi)) {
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
    // CREATE GLOBAL TEMP VIEW: the grammar accepts the view without GLOBAL.
    perStatement((_sql, masked, features) => {
        const match = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(GLOBAL\s+)TEMP(?:ORARY)?\s+VIEW\b/iy.exec(masked);
        if (!match) { return []; }
        const start = match[0].toUpperCase().indexOf('GLOBAL');
        features.add('global temporary views');
        return [{ start, end: start + match[1].length, text: '' }];
    }),
    // APPLY CHANGES INTO target FROM source KEYS (...) ... → INSERT INTO target SELECT * FROM source.
    // Keys, sequencing and SCD options do not change which tables are read or written.
    perStatement((sql, masked, features) => {
        const head = new RegExp(String.raw`^(\s*)APPLY\s+CHANGES\s+INTO\s+(${QUALIFIED})(\s+)FROM\s+(${QUALIFIED})`, 'iy');
        const match = head.exec(masked);
        if (!match) { return []; }
        const applyStart = match[1].length;
        // Measure the keywords: the target may itself be named `changes`.
        const targetStart = /^\s*APPLY\s+CHANGES\s+INTO\s+/i.exec(match[0])![0].length;
        const targetEnd = targetStart + match[2].length;
        const fromStart = targetEnd + match[3].length;
        features.add('APPLY CHANGES');
        return [
            { start: applyStart, end: targetStart, text: 'INSERT INTO ' },
            { start: targetEnd, end: fromStart, text: ' SELECT * ' },
            { start: match[0].length, end: sql.trimEnd().length, text: '' },
        ];
    }),
    // CACHE [LAZY] TABLE t [OPTIONS (...)] [AS] query → CREATE TEMPORARY TABLE t AS query.
    perStatement((sql, masked, features) => {
        const head = new RegExp(String.raw`^\s*CACHE\s+(?:LAZY\s+)?TABLE\s+(${QUALIFIED})`, 'iy');
        const match = head.exec(masked);
        if (!match) { return []; }
        let cursor = match[0].length;
        const options = /\s*OPTIONS\s*\(/iy;
        options.lastIndex = cursor;
        if (options.exec(masked)) {
            const close = matchParen(masked, options.lastIndex - 1);
            if (close < 0) { return []; }
            cursor = close + 1;
        }
        const as = /\s*AS\b/iy;
        as.lastIndex = cursor;
        if (as.exec(masked)) { cursor = as.lastIndex; }
        const queryStart = skipSpace(masked, cursor);
        if (!/^(?:\(\s*)*(?:SELECT|WITH|VALUES|TABLE|FROM)\b/i.test(masked.slice(queryStart))) { return []; }
        const nameStart = match[0].length - match[1].length;
        features.add('CACHE TABLE');
        return [{
            start: masked.search(/\S/),
            end: queryStart,
            text: `CREATE TEMPORARY TABLE ${sql.slice(nameStart, match[0].length)} AS `,
        }];
    }),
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
        for (const match of masked.matchAll(INSERT_TARGET)) {
            if (match[1].toUpperCase() === 'OVERWRITE' || match[2]) {
                const targetStart = match.index + match[0].length - match[4].length;
                rewrites.push({ start: match.index, end: targetStart, text: 'INSERT INTO ' });
                if (match[1].toUpperCase() === 'OVERWRITE') { features.add('INSERT OVERWRITE'); }
            }
        }
        for (const tail of findInsertTails(masked)) {
            rewrites.push({ start: tail.start, end: tail.end, text: ' ' });
            if (tail.replaceWhere) { features.add('REPLACE WHERE'); }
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

/** Normalize identifiers while retaining clauses needed by source annotations. */
export function normalizeDatabricksIdentifiers(sql: string): string {
    return applyRewrites(sql, identifierStep(sql, maskDatabricksSql(sql), new Set()));
}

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

/** Columns a `LATERAL VIEW ... alias AS col, ...` generates, keyed by its lowercase alias. */
export interface LateralViewColumns { alias: string; columns: string[] }

function normalizeLateralAlias(alias: string): string {
    return alias.replace(/^[`"]|[`"]$/g, '').toLowerCase();
}

/** Every LATERAL VIEW in `sql` (a statement or a whole file) that names its columns. */
export function collectLateralViewColumns(sql: string): LateralViewColumns[] {
    return findLateralViews(sql, maskDatabricksSql(sql))
        .filter(view => view.alias && view.columns.length > 0)
        .map(view => ({ alias: normalizeLateralAlias(view.alias!), columns: view.columns.map(column => column.toLowerCase()) }));
}

/**
 * The rewrite turns `LATERAL VIEW explode(xs) t AS x` into a join on a table
 * function, so an unqualified `x` would resolve to the base table. Mark `x`
 * and `t.x` as generated values, not table columns. Only views whose alias
 * is a FROM item of this AST apply, so a file-wide list is safe per statement.
 */
export function markLateralViewColumns(ast: unknown, views: readonly LateralViewColumns[]): void {
    if (views.length === 0) { return; }
    const aliases = new Set(views.map(view => view.alias));
    const present = new Set<string>();
    const seen = new Set<unknown>();
    const findAliases = (value: any): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) { return; }
        seen.add(value);
        if (Array.isArray(value)) { value.forEach(findAliases); return; }
        if (Array.isArray(value.from)) {
            for (const item of value.from) {
                // The rewritten view is a table function, never a named table.
                if (item?.expr?.type !== 'function' || item.table) { continue; }
                const alias = normalizeLateralAlias(getAstString(item.as) ?? '');
                if (aliases.has(alias)) { present.add(alias); }
            }
        }
        Object.values(value).forEach(findAliases);
    };
    findAliases(ast);
    if (present.size === 0) { return; }
    const generated = new Set(views.filter(view => present.has(view.alias)).flatMap(view => view.columns.map(column => column.toLowerCase())));
    const marked = new Set<unknown>();
    const mark = (value: any): void => {
        if (!value || typeof value !== 'object' || marked.has(value)) { return; }
        marked.add(value);
        if (Array.isArray(value)) { value.forEach(mark); return; }
        if (value.type === 'column_ref') {
            const table = getAstString(value.table)?.toLowerCase();
            const column = (getAstString(value.column) ?? '').toLowerCase();
            if (table ? present.has(normalizeLateralAlias(table)) : generated.has(column)) { markNonTableColumnRef(value); }
            return;
        }
        Object.values(value).forEach(mark);
    };
    mark(ast);
}

/** Names written in backticks, as the proxy grammar reports them after the rewrite. */
export function collectBacktickIdentifiers(sql: string): Set<string> {
    const names = new Set<string>();
    const masked = maskDatabricksSql(sql);
    for (let i = 0; i < masked.length; i++) {
        if (masked[i] !== '`') { continue; }
        const close = masked.indexOf('`', i + 1);
        if (close < 0) { break; }
        names.add(sql.slice(i + 1, close).replace(/``/g, '`'));
        i = close;
    }
    return names;
}

/**
 * Collect what the rewrites remove, from the original SQL. Pass
 * `identifierSource` when `sql` has already had its backticks normalized.
 */
export function collectDatabricksAnnotations(sql: string, identifierSource: string = sql): DatabricksAnnotations {
    // Blank what the rewrite removes after INSERT targets, keeping offsets, so
    // SELECT scopes match the parsed statement.
    let masked = maskDatabricksSql(sql);
    for (const tail of findInsertTails(masked)) {
        masked = masked.slice(0, tail.start) + ' '.repeat(tail.end - tail.start) + masked.slice(tail.end);
    }
    const scopes = getQueryScopeOffsets(masked);
    const joinIndices = new Map<number, number>();
    const joinsPerScope = new Map<number, number>();
    for (const token of masked.matchAll(/\bJOIN\b|\bLATERAL\s+VIEW\b/gi)) {
        const scope = scopes[token.index];
        const index = joinsPerScope.get(scope) ?? 0;
        joinIndices.set(token.index, index);
        joinsPerScope.set(scope, index + 1);
    }
    const annotations: DatabricksAnnotations = { joins: [], timeTravel: [], lateralColumns: [], columnTypes: new Map() };

    const join = new RegExp(String.raw`\b((?:LEFT\s+)?(?:SEMI|ANTI))\s+JOIN\s+(?:(${QUALIFIED})|(?=\())`, 'gi');
    for (const match of masked.matchAll(join)) {
        const nameStart = match.index + match[0].length - (match[2]?.length ?? 0);
        const name = sql.slice(nameStart, nameStart + (match[2]?.length ?? 0));
        const { alias } = readAlias(sql, masked, match.index + match[0].length);
        const kind = match[1].toUpperCase().replace(/\s+/g, ' ');
        const index = joinIndices.get(match.index + match[0].search(/\bJOIN\b/i))!;
        annotations.joins.push({ key: relationKey(name, alias), joinType: `${kind.startsWith('LEFT') ? kind : `LEFT ${kind}`} JOIN`, scope: scopes[match.index], index });
    }

    for (const view of findLateralViews(sql, masked)) {
        const scope = scopes[view.start];
        annotations.joins.push({ key: relationKey(view.functionName, view.alias), joinType: view.outer ? 'LATERAL VIEW OUTER' : 'LATERAL VIEW', scope, index: joinIndices.get(view.start)! });
        if (view.alias && view.columns.length) {
            annotations.lateralColumns.push({ alias: view.alias.replace(/^[`"]|[`"]$/g, '').toLowerCase(), columns: view.columns, scope });
        }
    }

    const travel = new RegExp(String.raw`(?<![\w$"\x60])(${QUALIFIED})(?:@(v\d+|\d{8,17})\b|\s+(?:FOR\s+)?(VERSION|TIMESTAMP|SYSTEM_VERSION|SYSTEM_TIME)\s+AS\s+OF\s+)`, 'gi');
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
            detail = /VERSION/i.test(match[3]) ? `Version ${value}`
                : /^TIMESTAMP(?:_NTZ|_LTZ)?\s/i.test(value) ? value : `Timestamp ${value}`;
        }
        const { alias } = readAlias(sql, masked, afterValue);
        annotations.timeTravel.push({ key: relationKey(name, alias), detail: `Time travel: ${detail}`, scope: scopes[match.index] });
    }

    const created = readCreateStatement(sql, masked);
    annotations.objectKind = created.objectKind;
    annotations.columnTypes = created.columnTypes;
    annotations.backtickIdentifiers = collectBacktickIdentifiers(identifierSource);
    return annotations;
}

/**
 * Turn unqualified backtick names back into column references. The proxy
 * grammar parses a bare `"name"` as a string; the node is rewritten in place
 * to the shape it gives a qualified `t."name"`. Databricks names are
 * case-insensitive even when quoted, so the plain string loses nothing.
 */
export function restoreBacktickColumns(ast: unknown, names: ReadonlySet<string>): void {
    const seen = new Set<unknown>();
    const visit = (value: any): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) { return; }
        seen.add(value);
        if (Array.isArray(value)) { value.forEach(visit); return; }
        // A column_ref already names a column, and its quoted name is the same node type.
        if (value.type === 'column_ref') {
            if (typeof value.column === 'string' && value.column.includes('""')) {
                const name = value.column.replace(/""/g, '"');
                if (names.has(name)) { value.column = name; }
            }
            return;
        }
        if (value.type === 'double_quote_string' && typeof value.value === 'string'
            && names.has(value.value.replace(/""/g, '"'))) {
            const name = value.value.replace(/""/g, '"');
            delete value.value;
            value.type = 'column_ref';
            value.table = null;
            value.column = name;
            return;
        }
        for (const key of Object.keys(value)) {
            // CTE and function names use the same node type but are not columns.
            if (key !== 'name') { visit(value[key]); }
        }
    };
    visit(ast);
    annotateLambdaParameters(ast);
}

/**
 * Restore what the proxy grammar could not represent: semi and anti join
 * types, complex column types rewritten to JSON, and backtick column names.
 */
export function restoreDatabricksAst(ast: unknown, annotations: DatabricksAnnotations): void {
    if (annotations.backtickIdentifiers?.size) { restoreBacktickColumns(ast, annotations.backtickIdentifiers); }
    if (!annotations.joins.length && !annotations.timeTravel.length && !annotations.lateralColumns.length && !annotations.columnTypes.size) { return; }
    visitQueryScopes(ast, (statement, scope) => {
        let index = 0;
        for (const item of statement.from ?? []) {
            if (typeof item.join === 'string') {
                const joinIndex = index++;
                const join = annotations.joins.find(entry => entry.scope === scope && entry.index === joinIndex);
                if (join) { item.join = join.joinType; }
            }
            const identity = getFromItemIdentity(item);
            const key = relationKey([...identity.qualifiers, getTableName(item)], identity.alias);
            const travel = annotations.timeTravel.find(entry => entry.key === key && entry.scope === scope);
            const alias = (getAstString(item.as) ?? '').toLowerCase();
            const lateral = annotations.lateralColumns.find(entry => entry.alias === alias && entry.scope === scope);
            const details: string[] = [];
            if (travel) { details.push(travel.detail); }
            if (lateral) { details.push(`Columns: ${lateral.columns.join(', ')}`); }
            if (details.length) { item.databricksDetails = details; }
        }
    });
    markLateralViewColumns(ast, annotations.lateralColumns);
    if (!annotations.columnTypes.size) { return; }
    const seen = new Set<unknown>();
    const visit = (value: any): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) { return; }
        seen.add(value);
        if (Array.isArray(value)) { value.forEach(visit); return; }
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

/** Label object kinds that were rewritten to a plain table or view. */
export function annotateDatabricksNodes(
    nodes: Array<{ type: string; label: string; alias?: string; details?: string[]; description?: string; accessMode?: string; tableCategory?: string; children?: any[] }>,
    annotations: DatabricksAnnotations,
): void {
    if (!annotations.objectKind) { return; }
    const visit = (list: typeof nodes): void => {
        for (const node of list) {
            if (annotations.objectKind && node.accessMode === 'write') {
                node.description = `Databricks ${annotations.objectKind.toLowerCase()}`;
            }
            if (node.children) { visit(node.children); }
        }
    };
    visit(nodes);
}

// CACHE TABLE counts only without a query; CACHE TABLE t AS SELECT reads other tables.
const CACHE_TABLE_ONLY = /^\s*CACHE\s+(?:LAZY\s+)?TABLE\s+[^\s(]+(?:\s+OPTIONS\s*\([^)]*\))?\s*$/i;
const UTILITY_STATEMENT = /^\s*(?:OPTIMIZE|VACUUM|ANALYZE\s+TABLE|REFRESH|UNCACHE\s+TABLE|RESTORE\s+TABLE|CONVERT\s+TO\s+DELTA|(?:FSCK|MSCK)\s+REPAIR|(?:DESCRIBE|DESC)\s+(?:HISTORY|DETAIL)|USE\s+(?:CATALOG|SCHEMA))\b/i;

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
        const maskedStatement = masked.slice(start, i);
        const isUtility = UTILITY_STATEMENT.test(maskedStatement) || CACHE_TABLE_ONLY.test(maskedStatement);
        result += isUtility ? statement.replace(/[^\n]/g, ' ') : statement;
        if (i < masked.length) { result += ';'; }
        start = i + 1;
    }
    return result;
}
