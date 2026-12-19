import {
    stripSqlComments as stripSharedSqlComments,
    dialectSupportsBackslashEscapes,
    quotedStringAllowsBackslashEscapes,
} from '../../../shared/stringUtils';
import type { StripSqlCommentsOptions } from '../../../shared/stringUtils';
import type { SqlDialect } from '../../types';
import { dialectSupportsHashComments, getDollarQuoteDelimiterAt, isPostgresJsonPathOperatorAt, maskSqlCommentsPreservingPositions, tokenizeSqlIdentifiers } from '../../../shared';
import { preprocessJinjaTemplates } from './jinjaPreprocessor';
import { preprocessDatabricksSyntax } from './databricks';

export { preprocessDatabricksSyntax };

interface TextRewrite {
    start: number;
    end: number;
}

/** Apply position-based rewrites in one pass instead of copying the full SQL per match. */
function applyTextRewrites<T extends TextRewrite>(
    text: string,
    rewrites: readonly T[],
    replacement: string | ((rewrite: T) => string) = ''
): string {
    if (rewrites.length === 0) {
        return text;
    }

    const ordered = [...rewrites].sort((left, right) => left.start - right.start);
    const parts: string[] = [];
    let cursor = 0;
    for (const rewrite of ordered) {
        // Collected rewrite ranges are expected not to overlap. Preserve the old
        // end-to-start behavior as a defensive fallback for malformed input.
        if (rewrite.start < cursor) {
            let result = text;
            for (let index = ordered.length - 1; index >= 0; index--) {
                const current = ordered[index];
                const value = typeof replacement === 'function'
                    ? replacement(current)
                    : replacement;
                result = result.slice(0, current.start) + value + result.slice(current.end);
            }
            return result;
        }
        parts.push(text.slice(cursor, rewrite.start));
        parts.push(typeof replacement === 'function' ? replacement(rewrite) : replacement);
        cursor = rewrite.end;
    }
    parts.push(text.slice(cursor));
    return parts.join('');
}

function stripAtTimeZoneClauses(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    const result = sql;
    const atTimeZoneRegex = /\bAT\s+TIME\s+ZONE\b/gi;
    let match: RegExpExecArray | null;
    const attzMatches: Array<{ start: number; end: number }> = [];
    while ((match = atTimeZoneRegex.exec(masked)) !== null) {
        let end = match.index + match[0].length;
        while (end < result.length && /\s/.test(result[end])) {
            end++;
        }
        if (result[end] === '\'') {
            end++;
            while (end < result.length) {
                if (result[end] === '\'' && end + 1 < result.length && result[end + 1] === '\'') {
                    end += 2;
                    continue;
                }
                if (result[end] === '\'') {
                    end++;
                    break;
                }
                end++;
            }
        } else if (result[end] === '"') {
            end++;
            while (end < result.length) {
                if (result[end] === '"' && end + 1 < result.length && result[end + 1] === '"') {
                    end += 2;
                    continue;
                }
                if (result[end] === '"') {
                    end++;
                    break;
                }
                end++;
            }
        } else if (result[end] === '[') {
            end++;
            while (end < result.length && result[end] !== ']') {
                end++;
            }
            if (end < result.length) {
                end++;
            }
        } else {
            while (end < result.length && /[\w.$]/.test(result[end])) {
                end++;
            }
        }
        attzMatches.push({ start: match.index, end });
    }

    if (attzMatches.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, attzMatches);
}

/**
 * Preprocess PostgreSQL-style syntax that node-sql-parser doesn't support.
 *
 * Rewrites:
 * 1. `AT TIME ZONE 'tz'` / `AT TIME ZONE identifier` - removed (timezone cast doesn't affect structure)
 * 2. Type-prefixed literals (`timestamptz '...'`, `timestamp '...'`, `date '...'`, `time '...'`, `interval '...'`) - just the string literal
 *
 * Returns the transformed SQL or `null` if no rewriting was needed.
 */
export function preprocessPostgresSyntax(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'PostgreSQL' && dialect !== 'Redshift') {
        return null;
    }

    let result = sql;
    let changed = false;

    const strippedAtTimeZoneSql = stripAtTimeZoneClauses(result);
    if (strippedAtTimeZoneSql !== null) {
        result = strippedAtTimeZoneSql;
        changed = true;
    }

    const masked = maskStringsAndComments(result);
    let match: RegExpExecArray | null;
    const typePrefixRegex = /\b(timestamptz|timestamp|date|time|interval)\b/gi;
    const typePrefixMatches: { start: number; end: number }[] = [];
    const intervalQualifierMatches: { start: number; end: number }[] = [];
    while ((match = typePrefixRegex.exec(masked)) !== null) {
        let pos = match.index + match[0].length;
        if (pos < result.length && /\s/.test(result[pos])) {
            while (pos < result.length && /\s/.test(result[pos])) {
                pos++;
            }
            if (pos < result.length && result[pos] === '\'') {
                typePrefixMatches.push({ start: match.index, end: pos });
                if (match[1].toLowerCase() === 'interval') {
                    let literalEnd = pos + 1;
                    while (literalEnd < result.length) {
                        if (result[literalEnd] === '\'' && result[literalEnd + 1] === '\'') {
                            literalEnd += 2;
                            continue;
                        }
                        if (result[literalEnd] === '\'') {
                            literalEnd++;
                            break;
                        }
                        literalEnd++;
                    }
                    let qualifierStart = literalEnd;
                    while (qualifierStart < masked.length && /\s/.test(masked[qualifierStart])) {
                        qualifierStart++;
                    }
                    const qualifier = /^(?:YEAR|MONTH|DAY|HOUR|MINUTE|SECOND)(?:\s+TO\s+(?:YEAR|MONTH|DAY|HOUR|MINUTE|SECOND))?\b/i
                        .exec(masked.slice(qualifierStart));
                    if (qualifier) {
                        intervalQualifierMatches.push({
                            start: qualifierStart,
                            end: qualifierStart + qualifier[0].length,
                        });
                    }
                }
            }
        }
    }
    if (typePrefixMatches.length > 0 || intervalQualifierMatches.length > 0) {
        result = applyTextRewrites(result, [...typePrefixMatches, ...intervalQualifierMatches]);
        changed = true;
    }

    return changed ? result : null;
}

/**
 * Strip `OPENJSON(...) WITH (col type 'path', ...)` schema clauses.
 *
 * The WITH clause is T-SQL-specific syntax that defines the output schema of OPENJSON.
 * node-sql-parser does not recognise it and raises a parse error. Stripping it leaves
 * a plain `OPENJSON(...)` call which the parser handles as a normal table-valued function.
 */
function stripOpenJsonWithClauses(sql: string): string | null {
    const masked = maskStringsAndComments(sql, { hashComments: false, bracketIdentifiers: true });
    const openjsonRegex = /\bOPENJSON\s*\(/gi;
    const firstCall = openjsonRegex.exec(masked);
    if (!firstCall) { return null; }

    const closingParens = new Map<number, number>();
    const openParens: number[] = [];
    for (let i = firstCall.index; i < masked.length; i++) {
        if (masked[i] === '(') {
            openParens.push(i);
        } else if (masked[i] === ')' && openParens.length > 0) {
            closingParens.set(openParens.pop()!, i);
        }
    }

    const withClause = /\s*WITH\s*\(/iy;
    const removals: Array<{ start: number; end: number }> = [];
    for (let match: RegExpExecArray | null = firstCall; match; match = openjsonRegex.exec(masked)) {
        const close = closingParens.get(match.index + match[0].length - 1);
        if (close === undefined) { continue; }
        withClause.lastIndex = close + 1;
        const clause = withClause.exec(masked);
        if (!clause) { continue; }
        const start = clause.index + clause[0].search(/\S/);
        const end = closingParens.get(withClause.lastIndex - 1);
        if (end !== undefined) {
            removals.push({ start, end: end + 1 });
        }
    }

    if (removals.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, removals);
}

/**
 * Preprocess SQL Server-specific syntax that node-sql-parser doesn't support.
 *
 * Rewrites:
 * 1. `AT TIME ZONE 'tz'` - removed (timezone projection doesn't affect structure)
 * 2. `TRY_CAST(expr AS type)` → `CAST(expr AS type)` for structural parsing
 * 3. `OPENJSON(...) WITH (col type 'path', ...)` — WITH schema clause stripped
 *
 * Returns the transformed SQL or `null` if no rewriting was needed.
 */
/**
 * The parser accepts only a single bare identifier after SELECT ... INTO.
 * Fold a schema-qualified target, and PostgreSQL's TEMP / UNLOGGED / TABLE
 * modifiers, into one delimited identifier so the statement still parses and
 * the written table keeps its full name.
 */
export function normalizeSelectIntoTargets(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'PostgreSQL' && dialect !== 'TransactSQL') {
        return null;
    }
    const tsql = dialect === 'TransactSQL';
    const masked = maskSqlCommentsPreservingPositions(sql, { maskStringLiterals: true, hashComments: false, backslashEscapes: false, dollarQuotes: !tsql });
    const structural = maskSqlCommentsPreservingPositions(sql, { maskQuotedText: true, hashComments: false, backslashEscapes: false, dollarQuotes: !tsql });
    const part = tsql ? String.raw`(?:\[(?:[^\]]|\]\])+\]|"(?:[^"]|"")+"|[A-Za-z_#][\w$#]*)` : String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
    const modifiers = tsql ? '()' : String.raw`((?:(?:TEMPORARY|TEMP|UNLOGGED)\s+)?(?:TABLE\s+)?)`;
    const pattern = new RegExp(
        String.raw`(?<!\b(?:INSERT|MERGE|IGNORE|OVERWRITE)\s+)\bINTO\s+${modifiers}(${part}(?:\s*\.\s*${part})*)(?=\s+FROM\b)`,
        'gi'
    );
    let result = '';
    let last = 0;
    for (const match of masked.matchAll(pattern)) {
        const [, modifier, target] = match;
        if (!/^INTO\b/i.test(structural.slice(match.index))) { continue; }
        const parts = tokenizeSqlIdentifiers(target, dialect).filter(token => token.quoted || token.value !== '.');
        if (!modifier && parts.length === 1 && !target.includes(']]')) { continue; }
        const name = parts.map(part => part.value).join('.');
        const targetStart = match.index + match[0].length - target.length;
        const modifierStart = targetStart - modifier.length;
        result += sql.slice(last, modifierStart) + (tsql ? `[${name.replace(/\]/g, ']]')}]` : `"${name.replace(/"/g, '""')}"`);
        last = match.index + match[0].length;
    }
    return last === 0 ? null : result + sql.slice(last);
}

export function preprocessTransactSqlSyntax(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'TransactSQL') {
        return null;
    }

    let result = sql;
    let changed = false;

    const strippedAtTimeZoneSql = stripAtTimeZoneClauses(result);
    if (strippedAtTimeZoneSql !== null) {
        result = strippedAtTimeZoneSql;
        changed = true;
    }

    const strippedOpenJsonWith = stripOpenJsonWithClauses(result);
    if (strippedOpenJsonWith !== null) {
        result = strippedOpenJsonWith;
        changed = true;
    }

    const masked = maskStringsAndComments(result);
    const tryCastRegex = /(^|[\s,(=+\-*/<>])TRY_CAST(?=\s*\()/gim;
    const tryCastRewrites: Array<{ start: number; end: number }> = [];
    let match: RegExpExecArray | null;
    while ((match = tryCastRegex.exec(masked)) !== null) {
        const start = match.index + match[1].length;
        tryCastRewrites.push({ start, end: start + 'TRY_CAST'.length });
    }
    if (tryCastRewrites.length > 0) {
        result = applyTextRewrites(result, tryCastRewrites, 'CAST');
        changed = true;
    }

    return changed ? result : null;
}

interface PostgresWindowCompatibilityRewrite {
    alias: string | null;
    originalName: string;
    replacementName: string;
}

export interface PostgresWindowCompatibilityRewriteResult {
    rewrites: PostgresWindowCompatibilityRewrite[];
    sql: string;
}

const POSTGRES_WINDOW_COMPATIBILITY_REPLACEMENTS: Record<string, string> = {
    PERCENT_RANK: 'RANK',
    CUME_DIST: 'RANK',
    STDDEV: 'AVG',
    STDDEV_POP: 'AVG',
    STDDEV_SAMP: 'AVG',
    VARIANCE: 'AVG',
};

export function rewriteUnsupportedPostgresWindowFunctionsForCompatibility(
    sql: string,
    dialect: SqlDialect
): PostgresWindowCompatibilityRewriteResult | null {
    if (dialect !== 'PostgreSQL') {
        return null;
    }

    const masked = maskStringsAndComments(sql);
    const functionRegex = /\b(PERCENT_RANK|CUME_DIST|STDDEV_POP|STDDEV_SAMP|STDDEV|VARIANCE)\s*\(/gi;
    const rewrites: PostgresWindowCompatibilityRewrite[] = [];
    const textRewrites: Array<{ start: number; end: number; replacement: string }> = [];
    let match: RegExpExecArray | null;

    while ((match = functionRegex.exec(masked)) !== null) {
        const originalName = match[1].toUpperCase();
        const replacementName = POSTGRES_WINDOW_COMPATIBILITY_REPLACEMENTS[originalName];
        if (!replacementName) {
            continue;
        }

        const openParenPos = match.index + match[0].length - 1;
        const closeParenPos = findMatchingParen(sql, openParenPos);
        if (closeParenPos === -1) {
            continue;
        }

        let pos = closeParenPos + 1;
        while (pos < masked.length && /\s/.test(masked[pos])) {
            pos++;
        }
        if (!/^OVER\b/i.test(masked.substring(pos))) {
            continue;
        }

        pos += 'OVER'.length;
        while (pos < masked.length && /\s/.test(masked[pos])) {
            pos++;
        }
        if (sql[pos] !== '(') {
            continue;
        }

        const overCloseParenPos = findMatchingParen(sql, pos);
        if (overCloseParenPos === -1) {
            continue;
        }

        const alias = extractPostgresWindowCompatibilityAlias(sql, overCloseParenPos + 1);
        rewrites.push({
            alias,
            originalName,
            replacementName,
        });
        textRewrites.push({
            start: match.index,
            end: match.index + match[1].length,
            replacement: replacementName,
        });
    }

    if (textRewrites.length === 0) {
        return null;
    }

    const result = applyTextRewrites(sql, textRewrites, rewrite => rewrite.replacement);

    return { sql: result, rewrites };
}

function extractPostgresWindowCompatibilityAlias(sql: string, startPos: number): string | null {
    let pos = startPos;
    while (pos < sql.length && /\s/.test(sql[pos])) {
        pos++;
    }

    if (pos >= sql.length || !/^AS\b/i.test(sql.substring(pos))) {
        return null;
    }

    pos += 'AS'.length;
    while (pos < sql.length && /\s/.test(sql[pos])) {
        pos++;
    }

    if (pos >= sql.length) {
        return null;
    }

    const quote = sql[pos];
    if (quote === '"' || quote === '`' || quote === '[') {
        const closingQuote = quote === '[' ? ']' : quote;
        const end = sql.indexOf(closingQuote, pos + 1);
        return end === -1 ? null : sql.substring(pos + 1, end);
    }

    const aliasMatch = sql.substring(pos).match(/^[A-Za-z_][A-Za-z0-9_$]*/);
    return aliasMatch ? aliasMatch[0] : null;
}

function rewriteRedshiftSelectIntoStatement(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    const withIndex = findKeywordAtDepth0(masked, 'WITH', 0);
    const selectIndex = findKeywordAtDepth0(masked, 'SELECT', 0);
    if (selectIndex === -1) {
        return null;
    }
    const queryStart = withIndex !== -1 && withIndex < selectIndex ? withIndex : selectIndex;

    const intoIndex = findKeywordAtDepth0(masked, 'INTO', selectIndex + 'SELECT'.length);
    if (intoIndex === -1) {
        return null;
    }

    const fromIndex = findKeywordAtDepth0(masked, 'FROM', intoIndex + 'INTO'.length);
    if (fromIndex === -1 || fromIndex <= intoIndex) {
        return null;
    }

    const targetClause = sql.slice(intoIndex + 'INTO'.length, fromIndex).trim();
    if (!targetClause) {
        return null;
    }

    let createPrefix = 'CREATE TABLE';
    let targetName = targetClause;
    const tempMatch = targetClause.match(/^(TEMPORARY|TEMP)(?:\s+TABLE)?\s+(.+)$/i);
    if (tempMatch) {
        createPrefix = `CREATE ${tempMatch[1].toUpperCase()} TABLE`;
        targetName = tempMatch[2].trim();
    }

    if (!targetName) {
        return null;
    }

    const leadingPrefix = sql.slice(0, queryStart);
    const queryClause = sql.slice(queryStart, intoIndex).trimEnd();
    const fromClause = sql.slice(fromIndex).trimStart();
    return `${leadingPrefix}${createPrefix} ${targetName} AS ${queryClause} ${fromClause}`;
}

function stripRedshiftLateBindingViewClause(sql: string): string | null {
    if (!/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\b/i.test(sql)) {
        return null;
    }

    const masked = maskStringsAndComments(sql);
    const clauseRegex = /\bWITH\s+NO\s+SCHEMA\s+BINDING\b/gi;
    const matches: Array<{ start: number; end: number }> = [];
    let match: RegExpExecArray | null;

    while ((match = clauseRegex.exec(masked)) !== null) {
        matches.push({ start: match.index, end: match.index + match[0].length });
    }

    if (matches.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, matches, current => ' '.repeat(current.end - current.start));
}

function stripRedshiftCtasPhysicalOptions(sql: string): string | null {
    if (!/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i.test(sql)) {
        return null;
    }

    const masked = maskStringsAndComments(sql);
    const headerMatch = masked.match(/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[^\s(]+/i);
    if (!headerMatch) {
        return null;
    }

    const headerEnd = headerMatch.index! + headerMatch[0].length;
    const asIndex = findKeywordAtDepth0(masked, 'AS', headerEnd);
    if (asIndex === -1) {
        return null;
    }

    const afterAs = masked.slice(asIndex + 'AS'.length).trimStart().toUpperCase();
    const isCtas = afterAs.startsWith('SELECT')
        || afterAs.startsWith('WITH')
        || afterAs.startsWith('(SELECT')
        || afterAs.startsWith('(WITH');
    if (!isCtas) {
        return null;
    }

    const optionSegment = sql.slice(headerEnd, asIndex);
    if (!/\bDISTSTYLE\b|\bDISTKEY\s*\(|\b(?:COMPOUND\s+|INTERLEAVED\s+)?SORTKEY\s*\(/i.test(optionSegment)) {
        return null;
    }

    return sql.substring(0, headerEnd)
        + ' '.repeat(asIndex - headerEnd)
        + sql.substring(asIndex);
}

/**
 * Preprocess Redshift-specific syntax that node-sql-parser doesn't support.
 *
 * Rewrites:
 * 1. `SELECT ... INTO target FROM ...` -> `CREATE TABLE target AS SELECT ... FROM ...`
 * 2. `WITH NO SCHEMA BINDING` on CREATE VIEW - stripped
 * 3. Physical CTAS options between table name and `AS`
 *    (`DISTSTYLE`, `DISTKEY`, `SORTKEY`) - stripped for AST compatibility
 *
 * Returns the transformed SQL or `null` if no rewriting was needed.
 */
export function preprocessRedshiftSyntax(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'Redshift') {
        return null;
    }

    const masked = maskStringsAndComments(sql);
    let cursor = 0;
    let changed = false;
    let result = '';

    while (cursor < sql.length) {
        const statementEnd = findStatementTerminatorAtDepth0(masked, cursor);
        const statement = sql.slice(cursor, statementEnd);

        let rewritten = rewriteRedshiftSelectIntoStatement(statement) ?? statement;
        const lateBindingStripped = stripRedshiftLateBindingViewClause(rewritten);
        if (lateBindingStripped !== null) {
            rewritten = lateBindingStripped;
        }
        const ctasOptionsStripped = stripRedshiftCtasPhysicalOptions(rewritten);
        if (ctasOptionsStripped !== null) {
            rewritten = ctasOptionsStripped;
        }

        if (rewritten !== statement) {
            changed = true;
        }

        result += rewritten;
        if (statementEnd < sql.length && sql[statementEnd] === ';') {
            result += ';';
        }
        cursor = statementEnd + 1;
    }

    return changed ? result : null;
}

/**
 * Quote SQL Server/Redshift-style temp table identifiers for parser compatibility.
 *
 * The bundled parser rejects bare identifiers like #temp / ##temp in DDL and DML,
 * even though Redshift and T-SQL accept them for temporary tables. Rewriting them
 * to quoted identifiers preserves the logical object name while allowing structural
 * parsing to proceed.
 */
export function preprocessHashTempTableIdentifiers(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'Redshift' && dialect !== 'TransactSQL') {
        return null;
    }

    const masked = maskStringsAndComments(sql);
    const matches: Array<{ start: number; end: number; value: string }> = [];
    const tempIdentifierRegex = /##?[A-Za-z0-9_]+/g;
    let match: RegExpExecArray | null;

    while ((match = tempIdentifierRegex.exec(masked)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        const before = start > 0 ? masked[start - 1] : '';
        const after = end < masked.length ? masked[end] : '';

        // Skip comment markers and embedded tokens such as foo#bar.
        if (before && /[A-Za-z0-9_$#]/.test(before)) {
            continue;
        }
        // Preserve identifiers that are already delimited. Re-quoting #tmp in
        // [#tmp], "#tmp", or `#tmp` changes the logical table name.
        if (before === '[' || before === '"' || before === '`') {
            continue;
        }
        if (after && /[A-Za-z0-9_$]/.test(after)) {
            continue;
        }

        matches.push({ start, end, value: sql.substring(start, end) });
    }

    if (matches.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, matches, current => `"${current.value}"`);
}

/**
 * Rewrite Redshift-specific DDL data types that node-sql-parser does not recognise.
 *
 * `SUPER` → `TEXT`, `HLLSKETCH` → `TEXT`, `TIMETZ` → `TIME`, `GEOMETRY` is already
 * accepted by the PostgreSQL proxy grammar so it is not rewritten.
 *
 * Only applied inside CREATE/ALTER TABLE statements to avoid false positives in DML.
 * Returns the transformed SQL or `null` if no rewriting was needed.
 */
export function preprocessRedshiftTypes(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'Redshift') {
        return null;
    }

    const masked = maskStringsAndComments(sql);
    const isDdl = /^\s*(CREATE\s+(?:(?:TEMP(?:ORARY)?\s+)?TABLE|(?:EXTERNAL\s+)?TABLE)|ALTER\s+TABLE)\b/i.test(masked);
    if (!isDdl) {
        return null;
    }

    const typeReplacements: Array<{ pattern: RegExp; replacement: string }> = [
        { pattern: /\bSUPER\b/gi, replacement: 'TEXT' },
        { pattern: /\bHLLSKETCH\b/gi, replacement: 'TEXT' },
        { pattern: /\bTIMETZ\b/gi, replacement: 'TIME' },
    ];

    let result = sql;
    let changed = false;
    let currentMasked = masked;

    for (const replacement of typeReplacements) {
        const rewrites: Array<{ start: number; end: number }> = [];
        let match: RegExpExecArray | null;
        while ((match = replacement.pattern.exec(currentMasked)) !== null) {
            rewrites.push({ start: match.index, end: match.index + match[0].length });
        }
        if (rewrites.length > 0) {
            result = applyTextRewrites(result, rewrites, replacement.replacement);
            changed = true;
            currentMasked = maskStringsAndComments(result);
        }
    }

    return changed ? result : null;
}

/**
 * Strip `FILTER (WHERE ...)` clauses from aggregate/window functions.
 *
 * FILTER is valid SQL:2003 syntax supported by PostgreSQL, SQLite, and others,
 * but node-sql-parser fails when FILTER is combined with OVER (window functions).
 * Stripping it preserves the structural visualization while avoiding parse errors.
 *
 * Returns the transformed SQL or `null` if no rewriting was needed.
 */
export function stripFilterClauses(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    const filterRegex = /\bFILTER\s*\(/gi;
    const matches: Array<{ start: number; end: number }> = [];
    let match: RegExpExecArray | null;

    while ((match = filterRegex.exec(masked)) !== null) {
        // Verify the opening paren is part of FILTER(WHERE ...) — find the '(' position
        const parenPos = masked.indexOf('(', match.index + 6);
        if (parenPos === -1) { continue; }

        // Check that the content after '(' starts with WHERE (skip whitespace)
        let checkPos = parenPos + 1;
        while (checkPos < masked.length && /\s/.test(masked[checkPos])) { checkPos++; }
        if (!/^WHERE\b/i.test(masked.substring(checkPos))) { continue; }

        const closePos = findMatchingParen(sql, parenPos);
        if (closePos === -1) { continue; }

        matches.push({ start: match.index, end: closePos + 1 });
    }

    if (matches.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, matches, current => ' '.repeat(current.end - current.start));
}

/**
 * Preprocess Oracle-specific syntax that node-sql-parser doesn't support.
 *
 * Rewrites:
 * 1. `(+)` outer join operator — removed (confuses other parsers)
 * 2. `MINUS` set operator — rewritten to `EXCEPT` for parser compatibility
 * 3. `CONNECT BY` / `START WITH` clauses — stripped (hierarchical queries unsupported)
 * 4. Oracle physical DDL table options after `CREATE TABLE (...)` — stripped
 *    (TABLESPACE, PCTFREE, INITRANS, STORAGE, SEGMENT CREATION, LOGGING, COMPRESS, PARALLEL, LOB STORE AS, etc.)
 * 5. `CAST(expr AS type, fmt [, nlsparam])` — stripped to standard two-argument CAST form
 * 6. Oracle DDL data types rewritten for PostgreSQL proxy compatibility
 *    (`NUMBER`→`NUMERIC`, `VARCHAR2`/`NVARCHAR2`→`VARCHAR`, `CLOB`/`NCLOB`→`TEXT`, `BLOB`/`RAW`→`BYTEA`)
 *
 * Returns the transformed SQL or `null` if no rewriting was needed.
 */
export function preprocessOracleSyntax(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'Oracle') {
        return null;
    }

    let result = sql;
    let changed = false;

    // 1. Remove (+) outer join operators found in SQL structure, preserving
    // identical text inside string literals and comments.
    const outerJoinMasked = maskStringsAndComments(result);
    const outerJoinRegex = /\(\+\)/g;
    const outerJoinRewrites: Array<{ start: number; end: number }> = [];
    let outerJoinMatch: RegExpExecArray | null;
    while ((outerJoinMatch = outerJoinRegex.exec(outerJoinMasked)) !== null) {
        outerJoinRewrites.push({
            start: outerJoinMatch.index,
            end: outerJoinMatch.index + outerJoinMatch[0].length,
        });
    }
    if (outerJoinRewrites.length > 0) {
        result = applyTextRewrites(result, outerJoinRewrites);
        changed = true;
    }

    // 2. Rewrite MINUS → EXCEPT (Oracle's MINUS is standard SQL EXCEPT)
    const masked = maskStringsAndComments(result);
    const minusRegex = /\bMINUS\b/gi;
    const minusRewrites: Array<{ start: number; end: number }> = [];
    let match: RegExpExecArray | null;
    while ((match = minusRegex.exec(masked)) !== null) {
        minusRewrites.push({ start: match.index, end: match.index + match[0].length });
    }
    if (minusRewrites.length > 0) {
        result = applyTextRewrites(result, minusRewrites, 'EXCEPT');
        changed = true;
    }

    // 3. Strip START WITH, CONNECT BY, and ORDER SIBLINGS BY clauses
    //    These are Oracle hierarchical query clauses unsupported by the proxy parser.
    //    We find each keyword in the masked SQL and scan forward to the clause boundary.
    const masked2 = changed ? maskStringsAndComments(result) : masked;
    const hierarchicalKeywords = /\b(START\s+WITH|CONNECT\s+BY|ORDER\s+SIBLINGS\s+BY)\b/gi;
    const hierarchicalRewrites: Array<{ start: number; end: number }> = [];
    while ((match = hierarchicalKeywords.exec(masked2)) !== null) {
        const start = match.index;
        const end = findHierarchicalClauseEnd(masked2, start + match[0].length);
        // Avoid overlapping with a previously found region
        if (hierarchicalRewrites.length > 0) {
            const prev = hierarchicalRewrites[hierarchicalRewrites.length - 1];
            if (start < prev.end) {
                prev.end = Math.max(prev.end, end);
                continue;
            }
        }
        hierarchicalRewrites.push({ start, end });
    }
    if (hierarchicalRewrites.length > 0) {
        result = applyTextRewrites(result, hierarchicalRewrites, current => ' '.repeat(current.end - current.start));
        changed = true;
    }

    // 4. Strip PIVOT(...) and UNPIVOT(...) clauses
    //    Uses balanced-paren scanner to handle nested aggregates and subqueries.
    let masked3 = changed ? maskStringsAndComments(result) : masked2;
    const pivotRegex = /\b(UN)?PIVOT\s*\(/gi;
    const pivotRewrites: Array<{ start: number; end: number }> = [];
    while ((match = pivotRegex.exec(masked3)) !== null) {
        const start = match.index;
        // The regex includes the opening '(' — find its position
        const parenPos = start + match[0].length - 1;
        const closePos = findMatchingParen(result, parenPos);
        if (closePos === -1) { continue; }
        pivotRewrites.push({ start, end: closePos + 1 });
    }
    if (pivotRewrites.length > 0) {
        result = applyTextRewrites(result, pivotRewrites, current => ' '.repeat(current.end - current.start));
        changed = true;
    }

    // 5. Strip AS OF SCN/TIMESTAMP (flashback) clauses
    masked3 = changed ? maskStringsAndComments(result) : masked3;
    const flashbackRegex = /\bAS\s+OF\s+(SCN|TIMESTAMP)\b/gi;
    const flashbackRewrites: Array<{ start: number; end: number }> = [];
    while ((match = flashbackRegex.exec(masked3)) !== null) {
        const start = match.index;
        const end = findClauseBoundary(masked3, start + match[0].length);
        flashbackRewrites.push({ start, end });
    }
    if (flashbackRewrites.length > 0) {
        result = applyTextRewrites(result, flashbackRewrites, current => ' '.repeat(current.end - current.start));
        changed = true;
    }

    // 6. Strip MODEL clause (DIMENSION BY / MEASURES / RULES)
    masked3 = changed ? maskStringsAndComments(result) : masked3;
    const modelRegex = /\bMODEL\b/gi;
    while ((match = modelRegex.exec(masked3)) !== null) {
        // Verify it's followed by MODEL sub-keywords (not just any "MODEL" identifier)
        const afterModel = masked3.substring(match.index + match[0].length).replace(/^\s+/, '');
        if (!/^(PARTITION\s+BY|DIMENSION\s+BY|MEASURES|RULES|\()/i.test(afterModel)) {
            continue;
        }
        const start = match.index;
        const end = findModelClauseEnd(masked3, start + match[0].length);
        result = result.substring(0, start) + ' '.repeat(end - start) + result.substring(end);
        changed = true;
        // Re-mask after each model strip since positions changed
        masked3 = maskStringsAndComments(result);
        modelRegex.lastIndex = 0;
        break; // restart scan in case of multiple MODEL clauses (rare)
    }

    // 7. Strip RETURNING ... INTO :var1, :var2 (keep RETURNING columns, strip INTO onwards)
    //    Use [^;]+ to avoid crossing statement boundaries.
    masked3 = changed ? maskStringsAndComments(result) : masked3;
    const returningIntoRegex = /\bRETURNING\b[^;]+?\bINTO\b/gi;
    const returningIntoRewrites: Array<{ start: number; end: number }> = [];
    while ((match = returningIntoRegex.exec(masked3)) !== null) {
        // Find the INTO keyword position within the match
        const intoSearch = /\bINTO\b/gi;
        let intoPos = -1;
        let m2: RegExpExecArray | null;
        const regionToSearch = masked3.substring(match.index, match.index + match[0].length);
        while ((m2 = intoSearch.exec(regionToSearch)) !== null) {
            intoPos = match.index + m2.index;
            break;
        }
        if (intoPos === -1) { continue; }
        // Strip from INTO to end of statement (semicolon or end)
        let endPos = masked3.indexOf(';', intoPos);
        if (endPos === -1) { endPos = masked3.length; }
        returningIntoRewrites.push({ start: intoPos, end: endPos });
    }
    if (returningIntoRewrites.length > 0) {
        result = applyTextRewrites(result, returningIntoRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 8. Strip Oracle CAST(... AS type, fmt [, nlsparam]) trailing format arguments.
    const castFormatStrippedSql = stripOracleCastFormatArguments(result);
    if (castFormatStrippedSql !== null) {
        result = castFormatStrippedSql;
        changed = true;
    }

    // 9. Strip Oracle physical/storage options trailing CREATE TABLE column definitions.
    //    Examples:
    //    - CREATE TABLE t (...) TABLESPACE users PCTFREE 10 INITRANS 2 STORAGE (...)
    //    - CREATE TABLE t (...) SEGMENT CREATION IMMEDIATE LOGGING NOCOMPRESS PARALLEL 4
    //    - CREATE TABLE t (...) LOB (c) STORE AS (...)
    //    If this is CTAS-like tail (`... AS SELECT ...`), preserve the AS SELECT payload and
    //    only strip the prefix options before AS.
    masked3 = changed ? maskStringsAndComments(result) : masked3;
    const createTableRegex = /\bCREATE\s+(?:GLOBAL\s+TEMPORARY\s+)?TABLE\s+\S+/gi;
    const physicalOptionRewrites: Array<{ start: number; end: number }> = [];
    while ((match = createTableRegex.exec(masked3)) !== null) {
        const afterName = match.index + match[0].length;
        let openParen = afterName;
        while (openParen < masked3.length && /\s/.test(masked3[openParen])) { openParen++; }
        // Only a parenthesis immediately following the table name can be the
        // CREATE TABLE column list. Searching ahead mistakes function calls in
        // a CTAS SELECT (for example COUNT(*)) for that list.
        if (openParen >= masked3.length || masked3[openParen] !== '(') { continue; }

        const closeParen = findMatchingParen(result, openParen);
        if (closeParen === -1) { continue; }

        const tailStart = closeParen + 1;
        const tailEnd = findStatementTerminatorAtDepth0(masked3, tailStart);
        if (tailEnd <= tailStart) { continue; }

        const tailMasked = masked3.substring(tailStart, tailEnd);
        if (tailMasked.trim().length === 0) { continue; }

        let asPos = findKeywordAtDepth0(tailMasked, 'AS', 0);
        if (asPos !== -1) {
            let afterAs = asPos + 2;
            while (afterAs < tailMasked.length && /\s/.test(tailMasked[afterAs])) { afterAs++; }
            const remaining = tailMasked.substring(afterAs);
            const upperRemaining = remaining.toUpperCase();
            let isCtasPayload = upperRemaining.startsWith('SELECT') || upperRemaining.startsWith('WITH');
            if (!isCtasPayload && upperRemaining.startsWith('(')) {
                let p = 1;
                while (p < upperRemaining.length && /\s/.test(upperRemaining[p])) { p++; }
                isCtasPayload = upperRemaining.startsWith('SELECT', p) || upperRemaining.startsWith('WITH', p);
            }
            // Treat non-CTAS "AS" (e.g., LOB (...) STORE AS (...)) as removable DDL options.
            if (!isCtasPayload) {
                asPos = -1;
            }
        }

        if (asPos === -1) {
            physicalOptionRewrites.push({ start: tailStart, end: tailEnd });
            continue;
        }

        // Strip only the physical options before AS, preserve CTAS payload.
        if (tailMasked.substring(0, asPos).trim().length > 0) {
            const optionEnd = tailStart + asPos;
            physicalOptionRewrites.push({ start: tailStart, end: optionEnd });
        }
    }
    if (physicalOptionRewrites.length > 0) {
        result = applyTextRewrites(result, physicalOptionRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
        masked3 = maskStringsAndComments(result);
    }

    // 10. Rewrite Oracle-specific DDL data types to PostgreSQL-compatible ones
    //    so CREATE/ALTER TABLE statements parse via the PostgreSQL proxy.
    masked3 = changed ? maskStringsAndComments(result) : masked3;
    const isOracleTableDdl = /^\s*(CREATE\s+(?:GLOBAL\s+TEMPORARY\s+)?TABLE|ALTER\s+TABLE)\b/i.test(masked3);
    if (isOracleTableDdl) {
        const sizedRawRegex = /\bRAW\s*\(\s*\d+\s*\)/gi;
        const sizedRawRewrites: Array<{ start: number; end: number }> = [];
        while ((match = sizedRawRegex.exec(masked3)) !== null) {
            sizedRawRewrites.push({ start: match.index, end: match.index + match[0].length });
        }
        if (sizedRawRewrites.length > 0) {
            result = applyTextRewrites(result, sizedRawRewrites, 'BYTEA');
            changed = true;
            masked3 = maskStringsAndComments(result);
        }

        const typeReplacements: Array<{ pattern: RegExp; replacement: string }> = [
            { pattern: /\bNVARCHAR2\b/gi, replacement: 'VARCHAR' },
            { pattern: /\bVARCHAR2\b/gi, replacement: 'VARCHAR' },
            { pattern: /\bNUMBER\b/gi, replacement: 'NUMERIC' },
            { pattern: /\bNCLOB\b/gi, replacement: 'TEXT' },
            { pattern: /\bCLOB\b/gi, replacement: 'TEXT' },
            { pattern: /\bBLOB\b/gi, replacement: 'BYTEA' },
            { pattern: /\bRAW\b/gi, replacement: 'BYTEA' },
        ];

        for (const replacement of typeReplacements) {
            const rewrites: Array<{ start: number; end: number }> = [];
            while ((match = replacement.pattern.exec(masked3)) !== null) {
                rewrites.push({ start: match.index, end: match.index + match[0].length });
            }
            if (rewrites.length > 0) {
                result = applyTextRewrites(result, rewrites, replacement.replacement);
                changed = true;
                masked3 = maskStringsAndComments(result);
            }
        }
    }

    return changed ? result : null;
}

function stripOracleCastFormatArguments(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    const castRegex = /\bCAST\s*\(/gi;
    const castRewrites: Array<{ start: number; end: number }> = [];
    let match: RegExpExecArray | null;

    while ((match = castRegex.exec(masked)) !== null) {
        const openParenPos = match.index + match[0].length - 1;
        const closePos = findMatchingParen(sql, openParenPos);
        if (closePos === -1) {
            continue;
        }

        const innerStart = openParenPos + 1;
        const innerMasked = maskStringsAndComments(sql.substring(innerStart, closePos));
        const asPosRel = findKeywordAtDepth0(innerMasked, 'AS', 0);
        if (asPosRel === -1) {
            continue;
        }

        let depth = 0;
        for (let i = asPosRel + 'AS'.length; i < innerMasked.length; i++) {
            const ch = innerMasked[i];
            if (ch === '(') {
                depth++;
                continue;
            }
            if (ch === ')') {
                if (depth > 0) {
                    depth--;
                }
                continue;
            }
            if (depth === 0 && ch === ',') {
                castRewrites.push({ start: innerStart + i, end: closePos });
                break;
            }
        }
    }

    if (castRewrites.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, castRewrites);
}

/**
 * Find where an Oracle hierarchical clause (START WITH / CONNECT BY / ORDER SIBLINGS BY)
 * ends in masked SQL. Scans forward from `pos` until hitting a clause-ending keyword,
 * a semicolon, a closing paren at depth 0, or end-of-string.
 */
function findHierarchicalClauseEnd(masked: string, pos: number): number {
    const upper = masked.toUpperCase();
    let depth = 0;

    for (let i = pos; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') {
            if (depth === 0) { return i; }
            depth--;
            continue;
        }
        if (ch === ';') { return i; }

        if (depth !== 0) { continue; }

        // Check for clause-ending keywords at word boundary
        if (!/\s/.test(ch)) { continue; }
        let keyStart = i;
        while (keyStart < masked.length && /\s/.test(masked[keyStart])) { keyStart++; }
        if (keyStart >= masked.length) { return masked.length; }

        // Keywords that end the hierarchical clause (another hierarchical keyword is handled by the caller)
        const terminators = [
            'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY',
            'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'FETCH', 'LIMIT', 'OFFSET',
            'START WITH', 'CONNECT BY', 'ORDER SIBLINGS BY',
            'PIVOT', 'UNPIVOT', 'MODEL',
        ];
        for (const kw of terminators) {
            if (upper.startsWith(kw, keyStart)) {
                const afterKw = keyStart + kw.length;
                const nextCh = masked[afterKw];
                if (!nextCh || /[\s();,]/.test(nextCh)) {
                    return keyStart;
                }
            }
        }

        i = keyStart - 1;
    }

    return masked.length;
}

/**
 * Find the boundary of a simple clause (AS OF SCN/TIMESTAMP expression).
 * Scans forward until hitting a SQL keyword, comma at depth 0, closing paren at depth 0,
 * semicolon, or end-of-string.
 */
function findClauseBoundary(masked: string, pos: number): number {
    const upper = masked.toUpperCase();
    let depth = 0;

    for (let i = pos; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') {
            if (depth === 0) { return i; }
            depth--;
            continue;
        }
        if (ch === ';') { return i; }
        if (ch === ',' && depth === 0) { return i; }

        if (depth !== 0) { continue; }

        if (!/\s/.test(ch)) { continue; }
        let keyStart = i;
        while (keyStart < masked.length && /\s/.test(masked[keyStart])) { keyStart++; }
        if (keyStart >= masked.length) { return masked.length; }

        const boundaryKeywords = [
            'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY',
            'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'FETCH', 'LIMIT', 'OFFSET',
            'JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN', 'CROSS JOIN',
            'ON', 'AND', 'OR', 'SET',
        ];
        for (const kw of boundaryKeywords) {
            if (upper.startsWith(kw, keyStart)) {
                const afterKw = keyStart + kw.length;
                const nextCh = masked[afterKw];
                if (!nextCh || /[\s();,]/.test(nextCh)) {
                    return keyStart;
                }
            }
        }

        i = keyStart - 1;
    }

    return masked.length;
}

/**
 * Find the end of an Oracle MODEL clause. Scans forward from after the MODEL keyword
 * until hitting a set operator, closing paren at depth 0, semicolon, or end-of-string.
 */
function findModelClauseEnd(masked: string, pos: number): number {
    const upper = masked.toUpperCase();
    let depth = 0;

    for (let i = pos; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') {
            if (depth === 0) { return i; }
            depth--;
            continue;
        }
        if (ch === ';') { return i; }

        if (depth !== 0) { continue; }

        if (!/\s/.test(ch)) { continue; }
        let keyStart = i;
        while (keyStart < masked.length && /\s/.test(masked[keyStart])) { keyStart++; }
        if (keyStart >= masked.length) { return masked.length; }

        const terminators = ['UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'FETCH', 'LIMIT', 'OFFSET', 'ORDER BY'];
        for (const kw of terminators) {
            if (upper.startsWith(kw, keyStart)) {
                const afterKw = keyStart + kw.length;
                const nextCh = masked[afterKw];
                if (!nextCh || /[\s();,]/.test(nextCh)) {
                    return keyStart;
                }
            }
        }

        i = keyStart - 1;
    }

    return masked.length;
}

/**
 * Rewrite GROUPING SETS clauses into a flat GROUP BY column list so the parser
 * can continue when GROUPING SETS syntax is unsupported.
 */
export function rewriteGroupingSets(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    const groupByRegex = /\bGROUP\s+BY\b/gi;
    const rewrites: Array<{ start: number; end: number; replacement: string }> = [];

    let match: RegExpExecArray | null;
    while ((match = groupByRegex.exec(masked)) !== null) {
        const clauseStart = match.index + match[0].length;
        const clauseEnd = findGroupByClauseEnd(masked, clauseStart);
        const clauseSql = sql.substring(clauseStart, clauseEnd);
        const clauseMasked = masked.substring(clauseStart, clauseEnd);
        const rewrittenClause = rewriteGroupingSetsClause(clauseSql, clauseMasked);
        if (rewrittenClause === null) {
            continue;
        }

        rewrites.push({
            start: match.index,
            end: clauseEnd,
            replacement: rewrittenClause.length > 0 ? `GROUP BY ${rewrittenClause}` : '',
        });

        groupByRegex.lastIndex = clauseEnd;
    }

    if (rewrites.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, rewrites, rewrite => rewrite.replacement);
}

/**
 * Collapse Snowflake path chains with 3+ segments (e.g. v:a:b:c) to 2 segments
 * (v:a:b), which is enough for structure parsing and avoids parser failures.
 */
export function collapseSnowflakePaths(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'Snowflake') {
        return null;
    }

    const masked = maskStringsAndComments(sql);
    const deepPathRegex = /\b([A-Za-z0-9_][\w$]*)((?::(?!:)[A-Za-z0-9_][\w$]*){3,})/g;
    const rewrites: Array<{ start: number; end: number; replacement: string }> = [];

    let match: RegExpExecArray | null;
    while ((match = deepPathRegex.exec(masked)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        const pathText = sql.substring(start, end);
        const segments = pathText.split(':');
        const prefix = segments[0]?.trim() || '';

        if (/^\d+$/.test(prefix)) {
            continue;
        }
        if (segments.length < 4) {
            continue;
        }

        const collapsedPath = `${segments[0]}:${segments[1]}:${segments[2]}`;
        if (collapsedPath === pathText) {
            continue;
        }

        rewrites.push({ start, end, replacement: collapsedPath });
    }

    if (rewrites.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, rewrites, rewrite => rewrite.replacement);
}

/**
 * Hoist CTEs nested inside subqueries to the top level.
 * Snowflake / Tableau generates `FROM ( WITH cte AS (...) SELECT ... ) t`
 * which node-sql-parser cannot handle. This rewrites the SQL to move the
 * WITH block to the top level — a semantically equivalent transformation.
 *
 * Returns the transformed SQL or `null` if no hoisting was needed.
 */
export function hoistNestedCtes(sql: string): string | null {
    if (getUnsafeNestedCteReason(sql)) {return null;}
    const masked = maskStringsAndComments(sql);

    let current = sql;
    let currentMasked = masked;
    let hoisted = false;

    for (let iteration = 0; iteration < 20; iteration++) {
        const result = hoistOneNestedCte(current, currentMasked);
        if (!result) {
            break;
        }
        current = result;
        currentMasked = maskStringsAndComments(current);
        hoisted = true;
    }

    return hoisted ? current : null;
}

/** Decline hoists whose promoted names could change a binding outside their scope. */
export function getUnsafeNestedCteReason(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    if (!/\(\s*WITH\b/i.test(masked)) {return null;}
    const declarations: Array<{ name: string; start: number; end: number; nested: boolean }> = [];
    const withPattern = /\bWITH\b/gi;
    let match: RegExpExecArray | null;
    while ((match = withPattern.exec(masked))) {
        const definition = extractCteDefinitions(sql, masked, match.index);
        if (!definition) {
            return 'Nested CTE scope cannot be verified for this syntax; hoisting was skipped.';
        }
        let before = match.index - 1;
        while (before >= 0 && /\s/.test(masked[before])) {before--;}
        const nested = masked[before] === '(';
        const end = nested ? findMatchingParen(masked, before) : sql.length;
        for (const name of definition.names) {
            declarations.push({name: name.toLowerCase(), start: nested ? before : 0, end, nested});
        }
    }
    for (const declaration of declarations.filter(item => item.nested)) {
        if (declarations.filter(item => item.name === declaration.name).length > 1) {
            return 'Nested CTE scope overlaps another CTE name; hoisting would change source bindings.';
        }
        // Conservative: even an outside alias/column with this name declines the
        // rewrite. False partial results are preferable to false source bindings.
        const tokens = maskSqlCommentsPreservingPositions(sql).matchAll(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|[\p{L}_][\p{L}\p{N}_$]*/gu);
        for (const token of tokens) {
            if (token[0].startsWith("'")) {continue;}
            const position = token.index!;
            if (position >= declaration.start && position <= declaration.end) {continue;}
            const name = token[0].replace(/^["`\[]|["`\]]$/g, '').replace(/""/g, '"').replace(/``/g, '`').replace(/\]\]/g, ']');
            if (name.toLowerCase() === declaration.name) {
                return 'Nested CTE scope overlaps an identifier outside its subquery; hoisting could change source bindings.';
            }
        }
    }
    return null;
}

function rewriteGroupingSetsClause(clauseSql: string, clauseMasked: string): string | null {
    const groupingSetsRegex = /\bGROUPING\s+SETS\s*\(/gi;
    const extractedGroupingColumns: string[] = [];
    const clauseFragments: string[] = [];
    let cursor = 0;
    let changed = false;
    let match: RegExpExecArray | null;

    while ((match = groupingSetsRegex.exec(clauseMasked)) !== null) {
        const openParenPos = match.index + match[0].length - 1;
        const closeParenPos = findMatchingParen(clauseMasked, openParenPos);
        if (closeParenPos === -1) {
            continue;
        }

        changed = true;
        clauseFragments.push(clauseSql.substring(cursor, match.index));
        const groupingSetsBody = clauseSql.substring(openParenPos + 1, closeParenPos);
        extractedGroupingColumns.push(...extractGroupingSetsColumns(groupingSetsBody));
        cursor = closeParenPos + 1;

        groupingSetsRegex.lastIndex = closeParenPos + 1;
    }

    if (!changed) {
        return null;
    }

    clauseFragments.push(clauseSql.substring(cursor));
    const mergedParts = [
        ...clauseFragments.flatMap(fragment => splitTopLevelComma(fragment)),
        ...extractedGroupingColumns,
    ]
        .map(part => part.trim())
        .filter(Boolean);

    const dedupedParts: string[] = [];
    const seen = new Set<string>();
    for (const part of mergedParts) {
        const dedupeKey = normalizeSqlExpression(part);
        if (seen.has(dedupeKey)) {
            continue;
        }
        seen.add(dedupeKey);
        dedupedParts.push(part);
    }
    return dedupedParts.join(', ');
}

function extractGroupingSetsColumns(groupingSetsBody: string): string[] {
    const columns: string[] = [];
    const seen = new Set<string>();
    const groupingItems = splitTopLevelComma(groupingSetsBody)
        .map(item => item.trim())
        .filter(Boolean);

    for (const groupingItem of groupingItems) {
        let values: string[];
        if (groupingItem.startsWith('(') && groupingItem.endsWith(')')) {
            const inner = groupingItem.slice(1, -1);
            values = splitTopLevelComma(inner);
        } else {
            values = [groupingItem];
        }

        for (const value of values) {
            const normalized = value.trim();
            if (!normalized) {
                continue;
            }
            const dedupeKey = normalizeSqlExpression(normalized);
            if (seen.has(dedupeKey)) {
                continue;
            }
            seen.add(dedupeKey);
            columns.push(normalized);
        }
    }

    return columns;
}

function normalizeSqlExpression(expression: string): string {
    return expression.replace(/\s+/g, ' ').trim().toLowerCase();
}

function splitTopLevelComma(value: string): string[] {
    const masked = maskStringsAndComments(value);
    const parts: string[] = [];
    let depth = 0;
    let segmentStart = 0;

    for (let i = 0; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') {
            depth++;
            continue;
        }
        if (ch === ')') {
            if (depth > 0) {
                depth--;
            }
            continue;
        }
        if (ch === ',' && depth === 0) {
            parts.push(value.substring(segmentStart, i));
            segmentStart = i + 1;
        }
    }

    parts.push(value.substring(segmentStart));
    return parts;
}

function findGroupByClauseEnd(masked: string, clauseStart: number): number {
    const upperMasked = masked.toUpperCase();
    let depth = 0;

    for (let i = clauseStart; i < masked.length; i++) {
        const ch = masked[i];

        if (ch === '(') {
            depth++;
            continue;
        }

        if (ch === ')') {
            if (depth === 0) {
                return i;
            }
            depth--;
            continue;
        }

        if (depth !== 0) {
            continue;
        }

        if (!isWhitespace(ch)) {
            continue;
        }

        let keywordStart = i;
        while (keywordStart < masked.length && isWhitespace(masked[keywordStart])) {
            keywordStart++;
        }
        if (keywordStart >= masked.length) {
            break;
        }

        if (isClauseEndingKeywordAt(upperMasked, keywordStart)) {
            return i;
        }
        i = keywordStart - 1;
    }

    return masked.length;
}

function isClauseEndingKeywordAt(upperSql: string, position: number): boolean {
    const clauseEndKeywords = ['HAVING', 'QUALIFY', 'WINDOW', 'LIMIT', 'FETCH', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT'];
    for (const keyword of clauseEndKeywords) {
        if (matchesKeywordAt(upperSql, position, keyword)) {
            return true;
        }
    }

    if (upperSql.startsWith('ORDER BY', position)) {
        const afterOrderBy = position + 'ORDER BY'.length;
        if (isBoundaryChar(upperSql[afterOrderBy])) {
            return true;
        }
    }

    return false;
}

function matchesKeywordAt(upperSql: string, position: number, keyword: string): boolean {
    if (!upperSql.startsWith(keyword, position)) {
        return false;
    }
    const nextChar = upperSql[position + keyword.length];
    return isBoundaryChar(nextChar);
}

function isWhitespace(ch: string | undefined): boolean {
    if (!ch) {
        return false;
    }
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isBoundaryChar(ch: string | undefined): boolean {
    if (!ch) {
        return true;
    }
    if (isWhitespace(ch)) {
        return true;
    }
    if (ch === ')' || ch === '(' || ch === ',' || ch === ';') {
        return true;
    }
    if (ch === '\0') {
        return true;
    }
    return !/[A-Z0-9_$]/.test(ch);
}

/**
 * Whether `#` starts a line comment when a masker call does not say. Parsing
 * and preprocessing run synchronously, so `withSqlDialectLexing()` scopes this
 * to the dialect being parsed (PostgreSQL `#` is XOR, not a comment) without
 * threading the dialect through every helper. Dialect-agnostic callers such as
 * detection keep the permissive default.
 */
let defaultHashComments = true;
let currentLexingDialect: SqlDialect | undefined;

/** Run `fn` with `#`-comment masking set for `dialect`, restoring the previous rule. */
export function withSqlDialectLexing<T>(dialect: SqlDialect, fn: () => T): T {
    const previous = defaultHashComments;
    const previousDialect = currentLexingDialect;
    currentLexingDialect = dialect;
    defaultHashComments = dialectSupportsHashComments(dialect);
    try {
        return fn();
    } finally {
        defaultHashComments = previous;
        currentLexingDialect = previousDialect;
    }
}

/**
 * Replace string literals and comments with spaces (preserving length/positions).
 */
export function maskStringsAndComments(
    sql: string,
    options: { hashComments?: boolean; bracketIdentifiers?: boolean; backslashEscapes?: boolean } = {}
): string {
    const hashComments = options.hashComments ?? defaultHashComments;
    const backslashEscapes = options.backslashEscapes
        ?? (currentLexingDialect ? dialectSupportsBackslashEscapes(currentLexingDialect) : false);
    const chars = sql.split('');
    let i = 0;
    while (i < chars.length) {
        if (chars[i] === '/' && i + 1 < chars.length && chars[i + 1] === '*') {
            chars[i] = ' ';
            chars[i + 1] = ' ';
            i += 2;
            let depth = 1;
            while (i < chars.length && depth > 0) {
                if (chars[i] === '/' && i + 1 < chars.length && chars[i + 1] === '*') {
                    chars[i] = ' ';
                    chars[i + 1] = ' ';
                    depth++;
                    i += 2;
                    continue;
                }
                if (chars[i] === '*' && i + 1 < chars.length && chars[i + 1] === '/') {
                    chars[i] = ' ';
                    chars[i + 1] = ' ';
                    depth--;
                    i += 2;
                    continue;
                }
                chars[i] = ' ';
                i++;
            }
            continue;
        }
        if (chars[i] === '-' && i + 1 < chars.length && chars[i + 1] === '-') {
            while (i < chars.length && chars[i] !== '\n') {
                chars[i] = ' ';
                i++;
            }
            continue;
        }
        if (chars[i] === '#' && hashComments && !isPostgresJsonPathOperatorAt(sql, i)) {
            const next = i + 1 < chars.length ? chars[i + 1] : '';
            const afterDoubleHash = i + 2 < chars.length ? chars[i + 2] : '';
            const isTempIdentifier =
                /[a-zA-Z0-9_]/.test(next)
                || (next === '#' && /[a-zA-Z0-9_]/.test(afterDoubleHash));
            if (!isTempIdentifier) {
                while (i < chars.length && chars[i] !== '\n') {
                    chars[i] = ' ';
                    i++;
                }
                continue;
            }
        }
        if (chars[i] === '$') {
            const delimiter = getDollarQuoteDelimiterAt(sql, i);
            if (delimiter) {
                const closePos = sql.indexOf(delimiter, i + delimiter.length);
                const end = closePos === -1 ? chars.length : closePos + delimiter.length;
                while (i < end) {
                    chars[i] = ' ';
                    i++;
                }
                continue;
            }
        }
        if (chars[i] === '\'') {
            const escapesAllowed = quotedStringAllowsBackslashEscapes(sql, i, backslashEscapes);
            chars[i] = ' ';
            i++;
            while (i < chars.length) {
                if (escapesAllowed && chars[i] === '\\' && i + 1 < chars.length) {
                    chars[i] = ' ';
                    chars[i + 1] = ' ';
                    i += 2;
                    continue;
                }
                if (chars[i] === '\'' && i + 1 < chars.length && chars[i + 1] === '\'') {
                    chars[i] = ' ';
                    chars[i + 1] = ' ';
                    i += 2;
                    continue;
                }
                if (chars[i] === '\'') {
                    chars[i] = ' ';
                    i++;
                    break;
                }
                chars[i] = ' ';
                i++;
            }
            continue;
        }
        if (chars[i] === '"' || chars[i] === '`' || (options.bracketIdentifiers && chars[i] === '[')) {
            const quote = chars[i] === '[' ? ']' : chars[i];
            const escapesAllowed = chars[i] !== '['
                && quotedStringAllowsBackslashEscapes(sql, i, backslashEscapes);
            chars[i++] = ' ';
            while (i < chars.length) {
                if (escapesAllowed && chars[i] === '\\' && i + 1 < chars.length) {
                    chars[i++] = ' ';
                    chars[i++] = ' ';
                    continue;
                }
                const atClosingQuote = chars[i] === quote;
                chars[i++] = ' ';
                if (atClosingQuote) {
                    if (chars[i] !== quote) { break; }
                    chars[i++] = ' ';
                }
            }
            continue;
        }
        i++;
    }
    return chars.join('');
}

function hoistOneNestedCte(sql: string, masked: string): string | null {
    const parenWithRegex = /\(\s*WITH\b/gi;
    let match: RegExpExecArray | null;

    while ((match = parenWithRegex.exec(masked)) !== null) {
        const openParenPos = match.index;
        const beforeParen = masked.substring(0, openParenPos).trim();
        if (beforeParen.length === 0) {
            continue;
        }

        const withKeywordStart = openParenPos + 1;
        const cteResult = extractCteDefinitions(sql, masked, withKeywordStart);
        if (!cteResult) {
            continue;
        }

        const { cteBlock, innerSelectStart } = cteResult;
        const closingParenPos = findMatchingParen(masked, openParenPos);
        if (closingParenPos === -1) {
            continue;
        }

        const innerSelect = sql.substring(innerSelectStart, closingParenPos).trim();
        const topLevelWithMatch = masked.match(/^\s*WITH\b/i);

        const beforeSubquery = sql.substring(0, openParenPos + 1);
        const afterSubquery = sql.substring(closingParenPos);
        const rewrittenSubquery = beforeSubquery + '\n' + innerSelect + '\n' + afterSubquery;

        let newSql: string;
        if (topLevelWithMatch) {
            const rewrittenMasked = maskStringsAndComments(rewrittenSubquery);
            const mergePoint = findTopLevelCteEnd(rewrittenSubquery, rewrittenMasked);
            if (mergePoint === -1) {
                continue;
            }
            const before = rewrittenSubquery.substring(0, mergePoint);
            const after = rewrittenSubquery.substring(mergePoint);
            const cteList = cteBlock.replace(/^\s*WITH\s+/i, '');
            newSql = before.trimEnd() + ',\n' + cteList + '\n' + after;
        } else {
            newSql = cteBlock + '\n' + rewrittenSubquery;
        }

        return newSql;
    }

    return null;
}

function extractCteDefinitions(
    sql: string,
    masked: string,
    withKeywordStart: number
): { cteBlock: string; innerSelectStart: number; names: string[] } | null {
    const withMatch = masked.substring(withKeywordStart).match(/^(\s*WITH)\b/i);
    if (!withMatch) {
        return null;
    }

    let pos = withKeywordStart + withMatch[0].length;
    const cteStartPos = withKeywordStart;
    const names: string[] = [];

    // Skip whitespace after WITH, but stop at quoted names in original sql
    while (pos < masked.length && /\s/.test(masked[pos]) && sql[pos] !== '"' && sql[pos] !== '`' && sql[pos] !== '[') { pos++; }

    while (pos < masked.length) {
        // Skip whitespace before CTE name, but stop at quoted names in original sql
        while (pos < masked.length && /\s/.test(masked[pos]) && sql[pos] !== '"' && sql[pos] !== '`' && sql[pos] !== '[') { pos++; }

        const nameStart = pos;
        if (sql[pos] === '"' || sql[pos] === '`' || sql[pos] === '[') {
            const closeChar = sql[pos] === '[' ? ']' : sql[pos];
            pos++;
            while (pos < sql.length) {
                if (sql[pos] === closeChar) {
                    if (sql[pos + 1] === closeChar) {pos += 2; continue;}
                    break;
                }
                pos++;
            }
            if (pos < sql.length) { pos++; }
        } else {
            while (pos < sql.length && /\w/.test(sql[pos])) { pos++; }
        }

        if (pos === nameStart) {
            return null;
        }
        names.push(sql.slice(nameStart, pos).replace(/^["`\[]|["`\]]$/g, '').replace(/""/g, '"').replace(/``/g, '`').replace(/\]\]/g, ']'));

        while (pos < masked.length && /\s/.test(masked[pos])) { pos++; }

        if (masked.substring(pos, pos + 2).toUpperCase() !== 'AS') {
            return null;
        }
        pos += 2;

        while (pos < masked.length && /\s/.test(masked[pos])) { pos++; }

        if (sql[pos] !== '(') {
            return null;
        }
        const cteBodyClose = findMatchingParen(sql, pos);
        if (cteBodyClose === -1) {
            return null;
        }
        pos = cteBodyClose + 1;

        while (pos < masked.length && /\s/.test(masked[pos])) { pos++; }
        if (sql[pos] === ',') {
            pos++;
            continue;
        }

        break;
    }

    const cteBlock = sql.substring(cteStartPos, pos).trim();
    const remaining = masked.substring(pos).trimStart();
    if (!/^(SELECT|INSERT|UPDATE|DELETE|MERGE)\b/i.test(remaining)) {
        return null;
    }

    const innerSelectStart = pos + (masked.substring(pos).length - masked.substring(pos).trimStart().length);
    return { cteBlock, innerSelectStart, names };
}

/**
 * Find the position of the matching closing parenthesis for an opening `(`.
 * Handles nested parens. Operates on the raw string (not masked) to handle
 * all paren types, but skips string literals and comments.
 */
export function findMatchingParen(sql: string, openPos: number): number {
    if (sql[openPos] !== '(') {
        return -1;
    }
    let depth = 1;
    let i = openPos + 1;
    while (i < sql.length && depth > 0) {
        const ch = sql[i];
        if (ch === '\'') {
            i++;
            while (i < sql.length) {
                if (sql[i] === '\'' && i + 1 < sql.length && sql[i + 1] === '\'') {
                    i += 2;
                    continue;
                }
                if (sql[i] === '\'') {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === '"' || ch === '`') {
            const quote = ch;
            i++;
            while (i < sql.length) {
                if (sql[i] === quote && i + 1 < sql.length && sql[i + 1] === quote) {
                    i += 2;
                    continue;
                }
                if (sql[i] === quote) {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === '[') {
            i++;
            while (i < sql.length) {
                if (sql[i] === ']' && i + 1 < sql.length && sql[i + 1] === ']') {
                    i += 2;
                    continue;
                }
                if (sql[i] === ']') {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === '/' && i + 1 < sql.length && sql[i + 1] === '*') {
            i += 2;
            let commentDepth = 1;
            while (i < sql.length && commentDepth > 0) {
                if (sql[i] === '/' && i + 1 < sql.length && sql[i + 1] === '*') {
                    commentDepth++;
                    i += 2;
                    continue;
                }
                if (sql[i] === '*' && i + 1 < sql.length && sql[i + 1] === '/') {
                    commentDepth--;
                    i += 2;
                    continue;
                }
                i++;
            }
            continue;
        }
        if (ch === '-' && i + 1 < sql.length && sql[i + 1] === '-') {
            while (i < sql.length && sql[i] !== '\n') { i++; }
            continue;
        }
        if (ch === '(') {
            depth++;
        } else if (ch === ')') {
            depth--;
            if (depth === 0) {
                return i;
            }
        }
        i++;
    }
    return -1;
}

function findTopLevelCteEnd(sql: string, masked: string): number {
    const withMatch = masked.match(/^\s*WITH\b/i);
    if (!withMatch) {
        return -1;
    }

    let pos = withMatch[0].length;
    // Skip whitespace after WITH, but stop at quoted names in original sql
    while (pos < masked.length && /\s/.test(masked[pos]) && sql[pos] !== '"' && sql[pos] !== '`' && sql[pos] !== '[') { pos++; }

    while (pos < masked.length) {
        // Skip whitespace before CTE name, but stop at quoted names in original sql
        while (pos < masked.length && /\s/.test(masked[pos]) && sql[pos] !== '"' && sql[pos] !== '`' && sql[pos] !== '[') { pos++; }

        // Handle quoted CTE names — masking blanks out quotes, so check original sql
        const nameStart = pos;
        if (pos < sql.length && (sql[pos] === '"' || sql[pos] === '`' || sql[pos] === '[')) {
            const closeChar = sql[pos] === '[' ? ']' : sql[pos];
            pos++;
            while (pos < sql.length && sql[pos] !== closeChar) { pos++; }
            if (pos < sql.length) { pos++; }
        } else {
            while (pos < masked.length && /\w/.test(masked[pos])) { pos++; }
        }
        if (pos === nameStart) {
            return -1;
        }

        while (pos < masked.length && /\s/.test(masked[pos])) { pos++; }

        if (masked.substring(pos, pos + 2).toUpperCase() !== 'AS') {
            return -1;
        }
        pos += 2;
        while (pos < masked.length && /\s/.test(masked[pos])) { pos++; }

        if (masked[pos] !== '(') {
            return -1;
        }
        let depth = 1;
        pos++;
        while (pos < masked.length && depth > 0) {
            if (masked[pos] === '(') { depth++; }
            else if (masked[pos] === ')') { depth--; }
            pos++;
        }
        while (pos < masked.length && /\s/.test(masked[pos])) { pos++; }
        if (masked[pos] === ',') {
            pos++;
            continue;
        }
        break;
    }

    return pos;
}

/**
 * Detect Oracle optimizer hints (`/*+ ... * /`) in raw SQL.
 * Returns true if any hint comments are found.
 */
export function hasOracleHints(sql: string): boolean {
    return /\/\*\+/.test(sql);
}

/**
 * Preprocess Snowflake-specific syntax that node-sql-parser doesn't support.
 *
 * Rewrites:
 * 1. QUALIFY clause — stripped (post-filter on window functions, doesn't affect structure)
 * 2. IFF(cond, a, b) → CASE WHEN cond THEN a ELSE b END
 * 3. Trailing commas before FROM/WHERE — removed
 * 4. expr::TYPE casts — cast suffix stripped (doesn't affect structural visualization)
 *
 * Returns the transformed SQL or `null` if no rewriting was needed.
 */
export function preprocessSnowflakeSyntax(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'Snowflake') {
        return null;
    }

    let result = sql;
    let changed = false;

    // 1. Strip QUALIFY clauses
    const qualifyResult = stripQualifyClauses(result);
    if (qualifyResult !== null) {
        result = qualifyResult;
        changed = true;
    }

    // 2. Rewrite IFF(cond, a, b) → CASE WHEN cond THEN a ELSE b END
    const iffResult = rewriteIffExpressions(result);
    if (iffResult !== null) {
        result = iffResult;
        changed = true;
    }

    // 3. Remove trailing commas before FROM/WHERE
    const trailingCommaResult = removeTrailingCommas(result);
    if (trailingCommaResult !== null) {
        result = trailingCommaResult;
        changed = true;
    }

    // 4. Strip ::TYPE cast suffixes
    const castResult = stripDoubleColonCasts(result);
    if (castResult !== null) {
        result = castResult;
        changed = true;
    }

    return changed ? result : null;
}

function stripQualifyClauses(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    const qualifyRegex = /\bQUALIFY\b/gi;
    const ranges: { start: number; end: number }[] = [];

    let match;
    while ((match = qualifyRegex.exec(masked)) !== null) {
        const start = match.index;
        // Scan forward from after QUALIFY, respecting paren depth.
        // Stop at depth-0 terminators, semicolons, closing paren at depth 0, or EOF.
        const end = findQualifyClauseEnd(masked, start + match[0].length);
        ranges.push({ start, end });
    }

    if (ranges.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, ranges);
}

/**
 * Find where a QUALIFY clause ends. Scans forward from `pos` respecting paren
 * depth — only matches terminator keywords (ORDER BY, LIMIT, FETCH, OFFSET,
 * UNION, INTERSECT, EXCEPT) when at depth 0.
 */
function findQualifyClauseEnd(masked: string, pos: number): number {
    const upper = masked.toUpperCase();
    let depth = 0;

    for (let i = pos; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') {
            if (depth === 0) { return i; }
            depth--;
            continue;
        }
        if (ch === ';') { return i; }

        if (depth !== 0) { continue; }

        // Only check for keyword terminators at depth 0 and at word boundaries
        if (!/\s/.test(ch)) { continue; }
        let keyStart = i;
        while (keyStart < masked.length && /\s/.test(masked[keyStart])) { keyStart++; }
        if (keyStart >= masked.length) { return masked.length; }

        const terminators = ['ORDER BY', 'LIMIT', 'FETCH', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT'];
        for (const kw of terminators) {
            if (upper.startsWith(kw, keyStart)) {
                const afterKw = keyStart + kw.length;
                const nextCh = masked[afterKw];
                if (!nextCh || /[\s();,]/.test(nextCh)) {
                    return keyStart;
                }
            }
        }

        i = keyStart - 1;
    }

    return masked.length;
}

function rewriteIffExpressions(sql: string): string | null {
    let result = sql;
    let changed = false;

    // Iteratively rewrite IFF from innermost to outermost
    for (let iteration = 0; iteration < 50; iteration++) {
        const masked = maskStringsAndComments(result);
        const iffRegex = /\bIFF\s*\(/gi;
        const match = iffRegex.exec(masked);
        if (!match) { break; }

        const iffStart = match.index;
        const openParen = match.index + match[0].length - 1;

        // Split the args by top-level commas (respecting nested parens)
        const args = splitTopLevelArgs(result, openParen);
        if (args === null || args.length !== 3) {
            break; // Not a valid 3-arg IFF, stop
        }

        const closeParen = findMatchingParen(result, openParen);
        if (closeParen === -1) { break; }

        const caseExpr = `CASE WHEN ${args[0].trim()} THEN ${args[1].trim()} ELSE ${args[2].trim()} END`;
        result = result.substring(0, iffStart) + caseExpr + result.substring(closeParen + 1);
        changed = true;
    }

    return changed ? result : null;
}

/**
 * Split the arguments of a function call at the given open-paren position.
 * Returns array of argument strings, or null if parens don't balance.
 */
function splitTopLevelArgs(sql: string, openParenPos: number): string[] | null {
    if (sql[openParenPos] !== '(') { return null; }
    const closeParen = findMatchingParen(sql, openParenPos);
    if (closeParen === -1) { return null; }

    const inner = sql.substring(openParenPos + 1, closeParen);
    const args: string[] = [];
    let depth = 0;
    let start = 0;

    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch === '\'') {
            i++;
            while (i < inner.length) {
                if (inner[i] === '\'' && i + 1 < inner.length && inner[i + 1] === '\'') { i += 2; continue; }
                if (inner[i] === '\'') { break; }
                i++;
            }
        } else if (ch === '"') {
            i++;
            while (i < inner.length && inner[i] !== '"') { i++; }
        } else if (ch === '(') {
            depth++;
        } else if (ch === ')') {
            depth--;
        } else if (ch === ',' && depth === 0) {
            args.push(inner.substring(start, i));
            start = i + 1;
        }
    }
    args.push(inner.substring(start));
    return args;
}

function removeTrailingCommas(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    const trailingCommaRegex = /,(\s*)(FROM|WHERE)\b/gi;
    const ranges: { start: number; end: number }[] = [];

    let match;
    while ((match = trailingCommaRegex.exec(masked)) !== null) {
        // Remove just the comma, keep the whitespace and keyword
        ranges.push({ start: match.index, end: match.index + 1 });
    }

    if (ranges.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, ranges);
}

function stripDoubleColonCasts(sql: string): string | null {
    const masked = maskStringsAndComments(sql);
    // Match ::TYPE where TYPE is an identifier (possibly with parens for precision)
    const castRegex = /::[A-Za-z_]\w*(?:\s*\([^)]*\))?/g;
    const ranges: { start: number; end: number }[] = [];

    let match;
    while ((match = castRegex.exec(masked)) !== null) {
        ranges.push({ start: match.index, end: match.index + match[0].length });
    }

    if (ranges.length === 0) {
        return null;
    }

    return applyTextRewrites(sql, ranges);
}

/**
 * Apply all dialect-aware preprocessing transforms to SQL before parsing.
 * This is the single entry point for workspace extractors and other callers
 * that need the same transforms the webview parser applies.
 *
 * Order mirrors `applyParserCompatibilityPreprocessing()` in sqlParser.ts:
 * 1. CTE hoisting (all dialects)
 * 2. PostgreSQL syntax (AT TIME ZONE, type-prefixed literals)
 * 3. TransactSQL syntax (AT TIME ZONE, TRY_CAST, OPENJSON WITH)
 * 4. Redshift syntax (SELECT INTO, late-binding views, CTAS physical options)
 * 5. GROUPING SETS rewrite (all dialects)
 * 6. Oracle syntax ((+), MINUS, CONNECT BY, PIVOT, FLASHBACK, MODEL, RETURNING INTO)
 * 7. Snowflake deep path collapse
 */
/**
 * Preprocess Teradata-specific syntax that node-sql-parser doesn't support.
 *
 * Rewrites:
 * 1. `SEL` shorthand → `SELECT`
 * 2. `LOCKING ROW/TABLE/DATABASE/VIEW FOR ACCESS/READ/WRITE/EXCLUSIVE` — stripped
 * 3. `VOLATILE` from CREATE VOLATILE TABLE — stripped
 * 4. `MULTISET`/`SET` from CREATE MULTISET/SET TABLE — stripped
 * 5. `PRIMARY INDEX (...)` / `UNIQUE PRIMARY INDEX (...)` / `INDEX (...)` — stripped
 * 6. `ON COMMIT PRESERVE ROWS` / `ON COMMIT DELETE ROWS` — stripped
 * 7. `SAMPLE n` / `SAMPLE .fraction` — stripped
 * 8. `NORMALIZE` / `NORMALIZE ON MEETS OR OVERLAPS` — stripped
 * 9. `WITH DATA` / `WITH NO DATA` from CTAS — stripped
 * 10. QUALIFY — delegated to existing stripQualifyClauses logic
 * 19. DDL table attributes between table name and column list — stripped
 *     (NO FALLBACK, NO BEFORE/AFTER JOURNAL, CHECKSUM, MERGEBLOCKRATIO, etc.)
 * 20. `CHARACTER SET ... NOT CASESPECIFIC` / `CASESPECIFIC` from column defs — stripped
 * 21. Trailing CREATE TABLE options after column list — stripped in DDL context
 *     (`NO PRIMARY INDEX`, `FALLBACK`, `MAP = ...`, `PARTITION BY ...`)
 *
 * Returns the transformed SQL or `null` if no rewriting was needed.
 */
export function preprocessTeradataSyntax(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'Teradata') {
        return null;
    }

    let result = sql;
    let changed = false;

    // 1. Rewrite REPLACE VIEW → CREATE OR REPLACE VIEW (Teradata shorthand)
    //    (must run before SEL rewrite so "REPLACE VIEW v AS SEL" becomes
    //     "CREATE OR REPLACE VIEW v AS SEL" then SEL→SELECT)
    let masked = maskStringsAndComments(result);
    let match: RegExpExecArray | null;

    // 1b. Rewrite REPLACE VIEW → CREATE OR REPLACE VIEW (Teradata shorthand)
    masked = changed ? maskStringsAndComments(result) : masked;
    const replaceViewRegex = /\bREPLACE\s+(VIEW|MACRO|PROCEDURE|FUNCTION)\b/gi;
    const replaceViewRewrites: Array<{ start: number; end: number; replacement: string }> = [];
    while ((match = replaceViewRegex.exec(masked)) !== null) {
        // Make sure it's not already CREATE OR REPLACE
        const before = masked.substring(Math.max(0, match.index - 20), match.index).trimEnd();
        if (/\bCREATE\s+OR$/i.test(before) || /\bOR$/i.test(before)) { continue; }
        replaceViewRewrites.push({
            start: match.index,
            end: match.index + 'REPLACE'.length,
            replacement: 'CREATE OR REPLACE'
        });
    }
    if (replaceViewRewrites.length > 0) {
        result = applyTextRewrites(result, replaceViewRewrites, rewrite => rewrite.replacement);
        changed = true;
    }

    // 2. Strip LOCKING ROW/TABLE/DATABASE/VIEW [<object>] FOR ACCESS/READ/WRITE/EXCLUSIVE
    //    Object name is optional: LOCKING ROW FOR ACCESS, LOCKING TABLE customers FOR ACCESS
    masked = changed ? maskStringsAndComments(result) : masked;
    const lockingRegex = /\bLOCKING\s+(?:ROW|TABLE|DATABASE|VIEW)(?:\s+\S+)?\s+FOR\s+(?:ACCESS|READ|WRITE|EXCLUSIVE)\b/gi;
    const lockingRewrites: Array<{ start: number; end: number }> = [];
    while ((match = lockingRegex.exec(masked)) !== null) {
        lockingRewrites.push({ start: match.index, end: match.index + match[0].length });
    }
    if (lockingRewrites.length > 0) {
        result = applyTextRewrites(result, lockingRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 2b. Rewrite SEL → SELECT (runs AFTER LOCKING stripping and REPLACE VIEW rewrite
    //     so that "LOCKING ROW FOR ACCESS\nSEL ..." and "REPLACE VIEW v AS\nSEL ..." work)
    masked = changed ? maskStringsAndComments(result) : masked;
    const selRegex = /\bSEL\b/gim;
    const selRewrites: Array<{ start: number; end: number }> = [];
    while ((match = selRegex.exec(masked)) !== null) {
        const before = masked.substring(0, match.index);
        const trimmedBefore = before.trimEnd();
        // Valid contexts:
        // - start of input
        // - after ';' (new statement)
        // - after '(' (subquery/derived statement start)
        // - view body start "CREATE OR REPLACE VIEW ... AS\nSEL ..." (line-start + CREATE...AS context)
        // - all-whitespace (LOCKING stripped)
        const lineBreakPos = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r'));
        const linePrefix = before.substring(lineBreakPos + 1);
        const atLineStart = /^[ \t]*$/.test(linePrefix);
        const createObjectAsContext = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:VIEW|MACRO|PROCEDURE|FUNCTION)\s+\S+\s+AS$/i.test(trimmedBefore);
        if (trimmedBefore.length > 0
            && !trimmedBefore.endsWith(';')
            && !trimmedBefore.endsWith('(')
            && !(atLineStart && createObjectAsContext)) { continue; }
        selRewrites.push({ start: match.index, end: match.index + 3 });
    }
    if (selRewrites.length > 0) {
        result = applyTextRewrites(result, selRewrites, 'SELECT');
        changed = true;
    }

    // 3 & 4. Strip VOLATILE, MULTISET, SET from CREATE statements
    //    "CREATE VOLATILE MULTISET TABLE" → "CREATE TABLE"
    //    "CREATE SET TABLE" → "CREATE TABLE"
    masked = changed ? maskStringsAndComments(result) : masked;
    const createTableRegex = /\bCREATE\s+((?:(?:VOLATILE|GLOBAL\s+TEMPORARY|MULTISET|SET)\s+)*)(TABLE)\b/gi;
    const createRewrites: Array<{ start: number; end: number; replacement: string }> = [];
    while ((match = createTableRegex.exec(masked)) !== null) {
        const modifiers = match[1];
        if (modifiers && modifiers.trim().length > 0) {
            // Replace "CREATE <modifiers> TABLE" with "CREATE TABLE"
            const modStart = match.index + 'CREATE'.length;
            const modEnd = match.index + match[0].length - 'TABLE'.length;
            createRewrites.push({ start: modStart, end: modEnd, replacement: ' ' });
        }
    }
    if (createRewrites.length > 0) {
        result = applyTextRewrites(result, createRewrites, rewrite => rewrite.replacement);
        changed = true;
    }

    // 5. Strip PRIMARY INDEX (...) / UNIQUE PRIMARY INDEX (...) / INDEX (...) at end of DDL
    masked = changed ? maskStringsAndComments(result) : masked;
    const primaryIndexRegex = /\b(?:UNIQUE\s+)?PRIMARY\s+INDEX\s*\(/gi;
    const indexRewrites: Array<{ start: number; end: number }> = [];
    while ((match = primaryIndexRegex.exec(masked)) !== null) {
        const parenPos = masked.indexOf('(', match.index + match[0].length - 1);
        if (parenPos === -1) { continue; }
        const closePos = findMatchingParen(result, parenPos);
        if (closePos === -1) { continue; }
        indexRewrites.push({ start: match.index, end: closePos + 1 });
    }
    // Also strip standalone INDEX (...) in DDL context
    const secondaryIndexRegex = /\bINDEX\s*\(/gi;
    while ((match = secondaryIndexRegex.exec(masked)) !== null) {
        // Make sure it's not part of PRIMARY INDEX (already handled)
        const before = masked.substring(Math.max(0, match.index - 20), match.index);
        if (/PRIMARY\s*$/i.test(before)) { continue; }
        const parenPos = masked.indexOf('(', match.index + match[0].length - 1);
        if (parenPos === -1) { continue; }
        const closePos = findMatchingParen(result, parenPos);
        if (closePos === -1) { continue; }
        indexRewrites.push({ start: match.index, end: closePos + 1 });
    }
    if (indexRewrites.length > 0) {
        result = applyTextRewrites(result, indexRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 6. Strip ON COMMIT PRESERVE ROWS / ON COMMIT DELETE ROWS
    masked = changed ? maskStringsAndComments(result) : masked;
    const onCommitRegex = /\bON\s+COMMIT\s+(?:PRESERVE|DELETE)\s+ROWS\b/gi;
    const onCommitRewrites: Array<{ start: number; end: number }> = [];
    while ((match = onCommitRegex.exec(masked)) !== null) {
        onCommitRewrites.push({ start: match.index, end: match.index + match[0].length });
    }
    if (onCommitRewrites.length > 0) {
        result = applyTextRewrites(result, onCommitRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 7. Strip SAMPLE n / SAMPLE .fraction (possibly with multiple fractions: SAMPLE .1, .2, .3)
    masked = changed ? maskStringsAndComments(result) : masked;
    const sampleRegex = /\bSAMPLE\s+(\d+|\.\d+)(\s*,\s*(\.\d+|\d+))*/gi;
    const sampleRewrites: Array<{ start: number; end: number }> = [];
    while ((match = sampleRegex.exec(masked)) !== null) {
        sampleRewrites.push({ start: match.index, end: match.index + match[0].length });
    }
    if (sampleRewrites.length > 0) {
        result = applyTextRewrites(result, sampleRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 7b. Strip TOP n after SELECT (MySQL proxy doesn't support TOP)
    masked = changed ? maskStringsAndComments(result) : masked;
    const topRegex = /\b(SELECT\s+)(TOP\s+\d+\s+)/gi;
    const topRewrites: Array<{ start: number; end: number }> = [];
    while ((match = topRegex.exec(masked)) !== null) {
        const topStart = match.index + match[1].length;
        const topEnd = match.index + match[0].length;
        topRewrites.push({ start: topStart, end: topEnd });
    }
    if (topRewrites.length > 0) {
        result = applyTextRewrites(result, topRewrites);
        changed = true;
    }

    // 8. Strip NORMALIZE / NORMALIZE ON MEETS OR OVERLAPS after SELECT
    masked = changed ? maskStringsAndComments(result) : masked;
    const normalizeRegex = /\b(SELECT\s+)(NORMALIZE(?:\s+ON\s+MEETS\s+OR\s+OVERLAPS)?)\s+/gi;
    const normalizeRewrites: Array<{ start: number; end: number; replacement: string }> = [];
    while ((match = normalizeRegex.exec(masked)) !== null) {
        const selectPart = match[1];
        const normStart = match.index + selectPart.length;
        const normEnd = match.index + match[0].length;
        normalizeRewrites.push({ start: normStart, end: normEnd, replacement: '' });
    }
    if (normalizeRewrites.length > 0) {
        result = applyTextRewrites(result, normalizeRewrites);
        changed = true;
    }

    // 9. Strip WITH DATA / WITH NO DATA from CTAS
    masked = changed ? maskStringsAndComments(result) : masked;
    const withDataRegex = /\bWITH\s+(?:NO\s+)?DATA\b/gi;
    const withDataRewrites: Array<{ start: number; end: number }> = [];
    while ((match = withDataRegex.exec(masked)) !== null) {
        // Make sure this is not a CTE "WITH" by checking context
        // WITH DATA typically follows a closing paren in CTAS
        const before = masked.substring(Math.max(0, match.index - 10), match.index).trimEnd();
        if (before.endsWith(')')) {
            withDataRewrites.push({ start: match.index, end: match.index + match[0].length });
        }
    }
    if (withDataRewrites.length > 0) {
        result = applyTextRewrites(result, withDataRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 10. Strip QUALIFY clauses (reuse existing logic from Snowflake)
    const qualifyResult = stripQualifyClauses(result);
    if (qualifyResult !== null) {
        result = qualifyResult;
        changed = true;
    }

    // 11. Rewrite UPDATE t FROM s SET ... WHERE ... → UPDATE t, s SET ... WHERE ...
    //     Teradata puts FROM before SET; MySQL supports comma-join UPDATE syntax.
    masked = changed ? maskStringsAndComments(result) : masked;
    const updateFromRegex = /\bUPDATE\s+(\S+(?:\s+\S+)?)\s+FROM\s+/gi;
    while ((match = updateFromRegex.exec(masked)) !== null) {
        // Find the SET keyword after FROM
        const setPos = findKeywordAtDepth0(masked, 'SET', match.index + match[0].length);
        if (setPos === -1) { continue; }
        // Extract the source table(s) between FROM and SET
        const fromStart = match.index + match[0].length;
        const sourceTable = result.substring(fromStart, setPos).trim();
        // Extract the target (UPDATE <target>)
        const targetEnd = masked.substring(match.index).search(/\bFROM\b/i) + match.index;
        const updateTarget = result.substring(match.index, targetEnd).trimEnd();
        const rest = result.substring(setPos);
        // Rebuild: UPDATE target, source SET ... WHERE ...
        const newStmt = `${updateTarget}, ${sourceTable} ${rest}`;
        result = result.substring(0, match.index) + newStmt;
        changed = true;
        break; // Only handle one UPDATE FROM per call
    }

    // 12. Strip WITHIN GROUP (...) from ordered-set aggregate functions
    //     PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY salary) → PERCENTILE_CONT(0.5)
    masked = changed ? maskStringsAndComments(result) : masked;
    const withinGroupRegex = /\bWITHIN\s+GROUP\s*\(/gi;
    const withinGroupRewrites: Array<{ start: number; end: number }> = [];
    while ((match = withinGroupRegex.exec(masked)) !== null) {
        const parenPos = masked.lastIndexOf('(', match.index + match[0].length);
        const closePos = findMatchingParen(result, parenPos);
        if (closePos === -1) { continue; }
        withinGroupRewrites.push({ start: match.index, end: closePos + 1 });
    }
    if (withinGroupRewrites.length > 0) {
        result = applyTextRewrites(result, withinGroupRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 13. Strip RANGE BETWEEN INTERVAL '...' in window frames (MySQL doesn't support INTERVAL in frames)
    //     Replace with ROWS BETWEEN equivalent or just strip the problematic frame
    masked = changed ? maskStringsAndComments(result) : masked;
    const rangeIntervalRegex = /\bRANGE\s+BETWEEN\s+INTERVAL\b/gi;
    while ((match = rangeIntervalRegex.exec(masked)) !== null) {
        // Find the end of the window frame clause (AND CURRENT ROW, AND ... FOLLOWING, etc.)
        const frameEnd = findWindowFrameEnd(masked, match.index + match[0].length);
        // Replace with ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW as safe fallback
        const replacement = 'ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW';
        result = result.substring(0, match.index) + replacement + result.substring(frameEnd);
        masked = maskStringsAndComments(result);
        changed = true;
        break; // Re-scan after replacement
    }

    // 14. Rewrite bare DATE keyword (not DATE(...) or DATE '...') to CURRENT_DATE
    //     In Teradata, DATE alone means CURRENT_DATE
    masked = changed ? maskStringsAndComments(result) : masked;
    const bareDateRegex = /\bDATE\b/gi;
    const bareDateRewrites: Array<{ start: number; end: number }> = [];
    while ((match = bareDateRegex.exec(masked)) !== null) {
        const afterDate = masked[match.index + 4];
        // Skip if followed by '(' (function call) or if part of CURRENT_DATE or data type usage
        if (afterDate === '(') { continue; }
        // Skip if preceded by CURRENT_ or a type context
        const before = masked.substring(Math.max(0, match.index - 10), match.index);
        if (/CURRENT_$/i.test(before)) { continue; }
        // Skip if it's in a column definition context (preceded by a column name or comma+type)
        if (/\b(CREATE|TABLE|COLUMN|CAST|AS)\s*$/i.test(before.trim())) { continue; }
        // Skip if followed by a string literal (DATE '2024-01-01') — check original SQL
        let pos = match.index + 4;
        while (pos < result.length && /\s/.test(result[pos])) { pos++; }
        if (pos < result.length && result[pos] === '\'') { continue; }
        // Only rewrite if it looks like a standalone column reference (after comma or SELECT)
        const trimmedBefore = before.trimEnd();
        if (trimmedBefore.endsWith(',') || /\bSELECT$/i.test(trimmedBefore) || trimmedBefore.endsWith('(')) {
            bareDateRewrites.push({ start: match.index, end: match.index + 4 });
        }
    }
    if (bareDateRewrites.length > 0) {
        result = applyTextRewrites(result, bareDateRewrites, 'CURRENT_DATE');
        changed = true;
    }

    // 15. Strip WHEN MATCHED AND <condition> → WHEN MATCHED (conditional MERGE not supported by MySQL)
    masked = changed ? maskStringsAndComments(result) : masked;
    const whenMatchedAndRegex = /\bWHEN\s+MATCHED\s+AND\b/gi;
    const whenMatchedRewrites: Array<{ start: number; end: number }> = [];
    while ((match = whenMatchedAndRegex.exec(masked)) !== null) {
        // Find the THEN keyword after the condition
        const thenPos = findKeywordAtDepth0(masked, 'THEN', match.index + match[0].length);
        if (thenPos === -1) { continue; }
        // Replace "WHEN MATCHED AND <condition> THEN" with "WHEN MATCHED THEN"
        whenMatchedRewrites.push({
            start: match.index,
            end: thenPos + 4 // include THEN
        });
    }
    if (whenMatchedRewrites.length > 0) {
        result = applyTextRewrites(result, whenMatchedRewrites, 'WHEN MATCHED THEN');
        changed = true;
    }

    // 16. Backtick-quote aliases that are MySQL reserved words
    //     Teradata allows `AS current_time` but MySQL treats current_time as a function keyword
    masked = changed ? maskStringsAndComments(result) : masked;
    const reservedAliases = /\bAS\s+(CURRENT_TIME|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_USER|LOCALTIME|LOCALTIMESTAMP)\b/gi;
    const aliasRewrites: Array<{ start: number; end: number; alias: string }> = [];
    while ((match = reservedAliases.exec(masked)) !== null) {
        const aliasStart = match.index + match[0].length - match[1].length;
        const aliasEnd = match.index + match[0].length;
        aliasRewrites.push({ start: aliasStart, end: aliasEnd, alias: match[1] });
    }
    if (aliasRewrites.length > 0) {
        result = applyTextRewrites(result, aliasRewrites, rewrite => `\`${rewrite.alias}\``);
        changed = true;
    }

    // 17. Strip ORDER BY inside XMLAGG(...) arguments.
    //     MySQL proxy parser rejects ordered XMLAGG forms used in Teradata.
    //     Example: XMLAGG(XMLELEMENT(... ) ORDER BY col) -> XMLAGG(XMLELEMENT(... ))
    masked = changed ? maskStringsAndComments(result) : masked;
    const xmlAggRegex = /\bXMLAGG\s*\(/gi;
    const xmlAggOrderByRewrites: Array<{ start: number; end: number }> = [];
    while ((match = xmlAggRegex.exec(masked)) !== null) {
        const openParen = masked.indexOf('(', match.index + match[0].length - 1);
        if (openParen === -1) { continue; }
        const closeParen = findMatchingParen(result, openParen);
        if (closeParen === -1) { continue; }

        const innerStart = openParen + 1;
        const innerEnd = closeParen;
        const innerMasked = maskStringsAndComments(result.substring(innerStart, innerEnd));
        const orderByRel = findOrderByAtDepth0(innerMasked);
        if (orderByRel === -1) { continue; }

        xmlAggOrderByRewrites.push({
            start: innerStart + orderByRel,
            end: innerEnd
        });
    }
    if (xmlAggOrderByRewrites.length > 0) {
        result = applyTextRewrites(result, xmlAggOrderByRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 18. Strip XML method chaining .RETREIVE(...) / .RETRIEVE(...).
    //     The proxy parser cannot parse this Teradata XML extraction syntax.
    masked = changed ? maskStringsAndComments(result) : masked;
    const retrieveChainRegex = /\.\s*RETREI?VE\s*\(/gi;
    const retrieveChainRewrites: Array<{ start: number; end: number }> = [];
    while ((match = retrieveChainRegex.exec(masked)) !== null) {
        const openParen = masked.indexOf('(', match.index + match[0].length - 1);
        if (openParen === -1) { continue; }
        const closeParen = findMatchingParen(result, openParen);
        if (closeParen === -1) { continue; }
        retrieveChainRewrites.push({ start: match.index, end: closeParen + 1 });
    }
    if (retrieveChainRewrites.length > 0) {
        result = applyTextRewrites(result, retrieveChainRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 19. Strip DDL table attributes between table name and column definition list.
    //     Teradata CREATE TABLE can have comma-separated options after the table name:
    //     CREATE TABLE t ,NO FALLBACK ,NO BEFORE JOURNAL ,CHECKSUM = DEFAULT ,(...)
    //     Strip everything between the table name and the opening paren of column defs.
    masked = changed ? maskStringsAndComments(result) : masked;
    const createTableStart = /\bCREATE\s+TABLE\s+\S+/gi;
    const tableAttributeRewrites: Array<{ start: number; end: number; replacement: string }> = [];
    while ((match = createTableStart.exec(masked)) !== null) {
        const afterName = match.index + match[0].length;
        // Find the opening paren for column definitions
        let pos = afterName;
        while (pos < masked.length && masked[pos] !== '(' && masked[pos] !== ';') { pos++; }
        if (pos >= masked.length || masked[pos] !== '(') { continue; }
        // If there's content between table name and '(', it's DDL attributes — strip it
        const betweenText = masked.substring(afterName, pos).trim();
        if (betweenText.length > 0) {
            tableAttributeRewrites.push({ start: afterName, end: pos, replacement: ' ' });
        }
    }
    if (tableAttributeRewrites.length > 0) {
        result = applyTextRewrites(result, tableAttributeRewrites, rewrite => rewrite.replacement);
        masked = maskStringsAndComments(result);
        changed = true;
    }

    // 20. Strip CHARACTER SET ... NOT CASESPECIFIC / CASESPECIFIC from column definitions
    //     e.g., VARCHAR(6) CHARACTER SET UNICODE NOT CASESPECIFIC → VARCHAR(6)
    masked = changed ? maskStringsAndComments(result) : masked;
    const charSetRegex = /\bCHARACTER\s+SET\s+\w+(\s+NOT)?\s+CASESPECIFIC\b/gi;
    const charSetRewrites: Array<{ start: number; end: number }> = [];
    while ((match = charSetRegex.exec(masked)) !== null) {
        charSetRewrites.push({ start: match.index, end: match.index + match[0].length });
    }
    // Also handle standalone NOT CASESPECIFIC / CASESPECIFIC without CHARACTER SET
    const casespRegex = /\b(?:NOT\s+)?CASESPECIFIC\b/gi;
    while ((match = casespRegex.exec(masked)) !== null) {
        // Skip if already covered by CHARACTER SET match
        const alreadyCovered = charSetRewrites.some(r => match!.index >= r.start && match!.index < r.end);
        if (!alreadyCovered) {
            charSetRewrites.push({ start: match.index, end: match.index + match[0].length });
        }
    }
    if (charSetRewrites.length > 0) {
        result = applyTextRewrites(result, charSetRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    // 21. Strip trailing CREATE TABLE options after the column list:
    //     NO PRIMARY INDEX, (NO) FALLBACK, MAP = <map>, PARTITION BY ...
    //     Restrict this rewrite to CREATE TABLE DDL tails to avoid touching
    //     SELECT window clauses (e.g., PARTITION BY in OVER()).
    masked = changed ? maskStringsAndComments(result) : masked;
    const createTableDdlStart = /\bCREATE\s+TABLE\s+\S+/gi;
    const trailingTableOptionRewrites: Array<{ start: number; end: number }> = [];
    while ((match = createTableDdlStart.exec(masked)) !== null) {
        const afterName = match.index + match[0].length;
        let openParen = afterName;
        while (openParen < masked.length && masked[openParen] !== '(' && masked[openParen] !== ';') { openParen++; }
        if (openParen >= masked.length || masked[openParen] !== '(') { continue; }

        const closeParen = findMatchingParen(result, openParen);
        if (closeParen === -1) { continue; }

        const tailStart = closeParen + 1;
        const tailEnd = findStatementTerminatorAtDepth0(masked, tailStart);
        if (tailEnd <= tailStart) { continue; }

        const tailMasked = masked.substring(tailStart, tailEnd);
        const hasAsAtDepth0 = findKeywordAtDepth0(tailMasked, 'AS', 0) !== -1;
        if (!hasAsAtDepth0 && tailMasked.trim().length > 0) {
            trailingTableOptionRewrites.push({ start: tailStart, end: tailEnd });
            continue;
        }

        const tailRewrites: Array<{ start: number; end: number }> = [];

        const optionRegex = /\bNO\s+PRIMARY\s+INDEX\b|\bNO\s+FALLBACK(?:\s+PROTECTION)?\b|\bFALLBACK(?:\s+PROTECTION)?\b|\b(?:NO\s+)?BEFORE\s+JOURNAL\b|\b(?:NO\s+)?AFTER\s+JOURNAL\b|\bCHECKSUM\s*=\s*[^\s,;()]+\b|\b(?:DEFAULT\s+)?MERGEBLOCKRATIO\b|\bFREESPACE\s*=\s*\d+\s+PERCENT\b|\bDATABLOCKSIZE\s*=\s*\d+\s+[A-Z]+\b|\bWITH\s+JOURNAL\s+TABLE\s*=\s*[^\s,;()]+\b|\b(?:NO\s+)?LOG\b|\bMAP\s*=\s*[^\s,;()]+/gi;
        let optionMatch: RegExpExecArray | null;
        while ((optionMatch = optionRegex.exec(tailMasked)) !== null) {
            tailRewrites.push({
                start: tailStart + optionMatch.index,
                end: tailStart + optionMatch.index + optionMatch[0].length
            });
        }

        const partitionPos = findKeywordAtDepth0(tailMasked, 'PARTITION', 0);
        if (partitionPos !== -1) {
            let byPos = partitionPos + 'PARTITION'.length;
            while (byPos < tailMasked.length && /\s/.test(tailMasked[byPos])) { byPos++; }
            if (tailMasked.substring(byPos, byPos + 2).toUpperCase() === 'BY') {
                tailRewrites.push({
                    start: tailStart + partitionPos,
                    end: tailEnd
                });
            }
        }

        if (tailRewrites.length > 0) {
            trailingTableOptionRewrites.push(...tailRewrites);
        }
    }
    if (trailingTableOptionRewrites.length > 0) {
        result = applyTextRewrites(result, trailingTableOptionRewrites, rewrite => ' '.repeat(rewrite.end - rewrite.start));
        changed = true;
    }

    return changed ? result : null;
}

/**
 * Find the end of a window frame clause starting after RANGE BETWEEN INTERVAL.
 * Scans until `AND CURRENT ROW`, `AND ... FOLLOWING`, closing paren, or semicolon.
 */
function findWindowFrameEnd(masked: string, pos: number): number {
    const upper = masked.toUpperCase();
    let depth = 0;
    for (let i = pos; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') {
            if (depth === 0) { return i; }
            depth--;
            continue;
        }
        if (ch === ';') { return i; }
        if (depth !== 0) { continue; }
        // Check for end of frame: CURRENT ROW, FOLLOWING, PRECEDING after AND
        if (upper.startsWith('CURRENT ROW', i)) {
            return i + 'CURRENT ROW'.length;
        }
        if (upper.startsWith('FOLLOWING', i)) {
            return i + 'FOLLOWING'.length;
        }
    }
    return masked.length;
}

/**
 * Find a keyword at paren depth 0 starting from `pos`.
 */
function findKeywordAtDepth0(masked: string, keyword: string, pos: number): number {
    const upper = masked.toUpperCase();
    let depth = 0;
    for (let i = pos; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') {
            if (depth > 0) { depth--; }
            continue;
        }
        if (depth === 0 && upper.startsWith(keyword, i)) {
            // Verify word boundary
            const before = i > 0 ? masked[i - 1] : ' ';
            const after = masked[i + keyword.length] || ' ';
            if (/[\s(,;]/.test(before) && /[\s(,;]/.test(after)) {
                return i;
            }
        }
    }
    return -1;
}

function findOrderByAtDepth0(maskedSegment: string): number {
    const upper = maskedSegment.toUpperCase();
    let depth = 0;

    for (let i = 0; i < maskedSegment.length; i++) {
        const ch = maskedSegment[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') {
            if (depth > 0) { depth--; }
            continue;
        }
        if (depth !== 0) { continue; }

        if (!upper.startsWith('ORDER', i)) { continue; }
        const before = i > 0 ? maskedSegment[i - 1] : ' ';
        if (!/[\s(,;]/.test(before)) { continue; }

        let j = i + 'ORDER'.length;
        while (j < maskedSegment.length && /\s/.test(maskedSegment[j])) { j++; }
        if (!upper.startsWith('BY', j)) { continue; }

        const after = maskedSegment[j + 2] || ' ';
        if (!/[\s(,;]/.test(after)) { continue; }
        return i;
    }

    return -1;
}

function findStatementTerminatorAtDepth0(masked: string, pos: number): number {
    let depth = 0;
    for (let i = pos; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') { depth++; continue; }
        if (ch === ')') {
            if (depth > 0) { depth--; }
            continue;
        }
        if (depth === 0 && ch === ';') {
            return i;
        }
    }
    return masked.length;
}

export function preprocessForParsing(
    sql: string, dialect: SqlDialect, options: { hoistNestedCtes?: boolean } = {}
): { sql: string; hadJinja: boolean } {
    return withSqlDialectLexing(dialect, () => preprocessForParsingForDialect(sql, dialect, options.hoistNestedCtes !== false));
}

function preprocessForParsingForDialect(
    sql: string, dialect: SqlDialect, hoistCtes: boolean
): { sql: string; hadJinja: boolean } {
    const { rewritten, hadJinja } = preprocessJinjaTemplates(sql);
    let result = rewritten;

    const databricks = preprocessDatabricksSyntax(result, dialect);
    if (databricks !== null) { result = databricks; }

    if (hoistCtes) {
        const hoisted = hoistNestedCtes(result);
        if (hoisted !== null) { result = hoisted; }
    }

    const postgres = preprocessPostgresSyntax(result, dialect);
    if (postgres !== null) { result = postgres; }

    const transactSql = preprocessTransactSqlSyntax(result, dialect);
    if (transactSql !== null) { result = transactSql; }

    const redshift = preprocessRedshiftSyntax(result, dialect);
    if (redshift !== null) { result = redshift; }

    const tempTables = preprocessHashTempTableIdentifiers(result, dialect);
    if (tempTables !== null) { result = tempTables; }

    const redshiftTypes = preprocessRedshiftTypes(result, dialect);
    if (redshiftTypes !== null) { result = redshiftTypes; }

    const groupingSets = rewriteGroupingSets(result);
    if (groupingSets !== null) { result = groupingSets; }

    const oracle = preprocessOracleSyntax(result, dialect);
    if (oracle !== null) { result = oracle; }

    const snowflakeSyntax = preprocessSnowflakeSyntax(result, dialect);
    if (snowflakeSyntax !== null) { result = snowflakeSyntax; }

    const snowflake = collapseSnowflakePaths(result, dialect);
    if (snowflake !== null) { result = snowflake; }

    const teradata = preprocessTeradataSyntax(result, dialect);
    if (teradata !== null) { result = teradata; }

    return { sql: result, hadJinja };
}

export function stripSqlComments(sql: string, options: StripSqlCommentsOptions = {}): string {
    const dialect = currentLexingDialect;
    return stripSharedSqlComments(sql, {
        ...(dialect ? {
            backslashEscapes: dialectSupportsBackslashEscapes(dialect),
            bracketIdentifiers: dialect === 'TransactSQL' || dialect === 'SQLite',
            hashComments: dialectSupportsHashComments(dialect),
            dollarQuotes: dialect !== 'MySQL' && dialect !== 'MariaDB',
        } : {}),
        ...options,
    });
}
