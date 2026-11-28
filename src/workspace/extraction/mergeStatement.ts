import { maskSqlCommentsPreservingPositions, type StripSqlCommentsOptions } from '../../shared';

/**
 * Structural view of a MERGE statement, found on masked SQL (comments and
 * string literals replaced by spaces) so offsets match the original text.
 */
export interface MergeStatementParts {
    /** The statement's leading WITH clause, or an empty range. */
    prefixStart: number;
    prefixEnd: number;
    /** Offset of the MERGE keyword. */
    mergeStart: number;
    /** Source between USING and the top-level ON, e.g. `src AS s` or `(SELECT ...) s`. */
    sourceStart: number;
    sourceEnd: number;
    /** True when the source is a parenthesized query rather than a relation name. */
    sourceIsQuery: boolean;
    /** Parenthesized subqueries in the ON condition and WHEN clauses, including the parentheses. */
    subqueries: Array<{ start: number; end: number }>;
}

const DML_KEYWORD = /\b(?:SELECT|INSERT|UPDATE|DELETE|MERGE)\b/gi;

function depthMap(masked: string): number[] {
    const depths: number[] = new Array(masked.length);
    let depth = 0;
    for (let i = 0; i < masked.length; i++) {
        if (masked[i] === ')') { depth = Math.max(0, depth - 1); }
        depths[i] = depth;
        if (masked[i] === '(') { depth++; }
    }
    return depths;
}

function matchingParen(masked: string, open: number): number {
    let depth = 0;
    for (let i = open; i < masked.length; i++) {
        if (masked[i] === '(') { depth++; }
        else if (masked[i] === ')' && --depth === 0) { return i; }
    }
    return -1;
}

function findTopLevel(masked: string, depths: number[], pattern: RegExp, from: number): RegExpExecArray | null {
    const regex = new RegExp(pattern.source, 'gi');
    regex.lastIndex = from;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(masked)) !== null) {
        if (depths[match.index] === 0) { return match; }
    }
    return null;
}

/** Find the MERGE keyword in a statement with quoted text and comments masked. */
export function findMergeStart(masked: string): number | null {
    const leading = /^\s*/.exec(masked)![0].length;
    if (/^\s*MERGE\b/i.test(masked)) { return leading; }
    if (!/^\s*WITH\b/i.test(masked) || !/\bMERGE\b/i.test(masked)) { return null; }
    // The first top-level DML keyword after the CTE list must be MERGE.
    const first = findTopLevel(masked, depthMap(masked), DML_KEYWORD, leading);
    return first?.[0].toUpperCase() === 'MERGE' ? first.index : null;
}

/** Split a MERGE using offsets into its comment-masked input. */
export function splitMergeStatement(sql: string, options?: StripSqlCommentsOptions): MergeStatementParts | null {
    if (!/^\s*(?:WITH|MERGE)\b/i.test(sql) || !/\bMERGE\b/i.test(sql)) { return null; }
    const masked = maskSqlCommentsPreservingPositions(sql, { ...options, maskQuotedText: true });
    const mergeStart = findMergeStart(masked);
    if (mergeStart === null) { return null; }
    const depths = depthMap(masked);
    const leading = /^\s*/.exec(sql)![0].length;

    const using = findTopLevel(masked, depths, /\bUSING\b/, mergeStart);
    if (!using) { return null; }
    let sourceStart = using.index + using[0].length;
    while (/\s/.test(sql[sourceStart] ?? '')) { sourceStart++; }
    const sourceIsQuery = masked[sourceStart] === '(';
    const searchFrom = sourceIsQuery ? matchingParen(masked, sourceStart) : sourceStart;
    if (searchFrom < 0) { return null; }
    const on = findTopLevel(masked, depths, /\bON\b/, searchFrom);
    if (!on) { return null; }

    const subqueries: Array<{ start: number; end: number }> = [];
    const subqueryOpen = /\(\s*(?:SELECT|WITH)\b/gi;
    subqueryOpen.lastIndex = on.index;
    let match: RegExpExecArray | null;
    while ((match = subqueryOpen.exec(masked)) !== null) {
        const close = matchingParen(masked, match.index);
        if (close < 0) { break; }
        subqueries.push({ start: match.index, end: close + 1 });
        subqueryOpen.lastIndex = close + 1;
    }

    return {
        prefixStart: leading,
        prefixEnd: mergeStart,
        mergeStart,
        sourceStart,
        sourceEnd: on.index,
        sourceIsQuery,
        subqueries,
    };
}

/**
 * Build a SELECT that reads exactly the relations a MERGE reads: its CTEs,
 * its USING source and any subqueries in ON/WHEN. The MERGE target is not
 * included. Offsets come from {@link splitMergeStatement}.
 */
export function buildMergeSourceQuery(original: string, parts: MergeStatementParts): string {
    // Pieces are joined by newlines so a trailing -- comment in one cannot hide the next.
    const prefix = original.slice(parts.prefixStart, parts.prefixEnd).trim();
    const source = original.slice(parts.sourceStart, parts.sourceEnd).trim();
    const lines = [prefix, `SELECT 1 FROM ${source}`];
    parts.subqueries.forEach((range, index) => {
        lines.push(`${index === 0 ? 'WHERE' : 'AND'} EXISTS ${original.slice(range.start, range.end)}`);
    });
    return lines.filter(Boolean).join('\n');
}
