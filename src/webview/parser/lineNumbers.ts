// Line number extraction and assignment for nodes

import { FlowEdge, FlowNode, SqlDialect } from '../types';
import {
    escapeRegex,
    getDollarQuotedTokenEnd,
    maskSqlCommentsPreservingPositions,
    quotedStringAllowsBackslashEscapes,
} from '../../shared';

export function extractKeywordLineNumbers(sql: string): Map<string, number[]> {
    const lines = maskSqlCommentsPreservingPositions(sql).split('\n');
    const keywordLines = new Map<string, number[]>();

    const keywords = [
        'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY', 'LIMIT',
        'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN', 'CROSS JOIN', 'JOIN',
        'LEFT OUTER JOIN', 'RIGHT OUTER JOIN', 'FULL OUTER JOIN',
        'WITH', 'UNION', 'INTERSECT', 'EXCEPT', 'AS',
        'MERGE', 'INTO', 'USING', 'INSERT', 'UPDATE', 'DELETE'
    ];

    for (let i = 0; i < lines.length; i++) {
        const lineNum = i + 1; // 1-indexed
        const lineWithoutComments = lines[i];
        if (!lineWithoutComments.trim()) {
            continue;
        }
        const upperLine = lineWithoutComments.toUpperCase();

        for (const keyword of keywords) {
            const regex = new RegExp(`\\b${keyword}\\b`, 'i');
            if (regex.test(upperLine)) {
                if (!keywordLines.has(keyword)) {
                    keywordLines.set(keyword, []);
                }
                keywordLines.get(keyword)!.push(lineNum);
            }
        }
    }

    return keywordLines;
}

/**
 * Where a character sits relative to the statement's outer query.
 *
 * `depth` counts enclosing parentheses, except parens that only wrap a whole
 * query or set-operation branch (`(SELECT ...) UNION (SELECT ...)`,
 * `CREATE VIEW v AS (SELECT ...)`), so every branch of the outer query is at
 * depth 0 while CTE bodies, derived tables, scalar subqueries, and `OVER (...)`
 * specs are deeper. `group` is the offset of the innermost enclosing paren
 * (-1 outside all parens), so siblings in one list share a group.
 */
interface NestingInfo {
    depth: Int32Array;
    group: Int32Array;
    closingParen: Map<number, number>;
    inCteBody: Uint8Array;
    inQuotes: Uint8Array;
}

interface SqlOccurrence {
    key: string;
    offset: number;
    line: number;
    depth: number;
    inCteBody: boolean;
    inQuotes: boolean;
}

interface KeywordOccurrence extends SqlOccurrence {
    keyword: string;
}

type OccurrencePredicate<T extends SqlOccurrence> = (occurrence: T) => boolean;

const OCCURRENCE_KEYWORDS: ReadonlyArray<[string, RegExp]> = [
    'SELECT', 'WHERE', 'HAVING', 'GROUP BY', 'ORDER BY', 'LIMIT', 'JOIN', 'WITH',
    'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'MERGE', 'INSERT', 'UPDATE', 'DELETE',
    'OVER', 'CASE', 'ON', 'LATERAL VIEW',
].map(keyword => [keyword, new RegExp(`\\b${keyword.replace(' ', '\\s+')}\\b`, 'gi')]);

const TRANSPARENT_PAREN_BODY = /^\s*(?:SELECT|WITH|VALUES|\()/i;
const SET_OPERATOR_BEFORE = /\b(?:UNION|INTERSECT|EXCEPT|MINUS)(?:\s+(?:ALL|DISTINCT))?\s*$/i;
const CTE_BODY_BEFORE = /\bAS\s*(?:NOT\s+)?(?:MATERIALIZED\s*)?$/i;
const JOIN_MODIFIER_BEFORE = /\b(?:LEFT|RIGHT|FULL|CROSS|NATURAL|OUTER|SEMI|ANTI|ASOF|POSITIONAL)\s+$/i;
const TABLE_KEYWORD_CONTEXT = /\b(FROM|JOIN|INTO|USING|UPDATE|TABLE|ONLY|DELETE|MERGE|VIEW|EXISTS)\s+(?:(?:TEMPORARY|TEMP|UNLOGGED)\s+)?(?:TABLE\s+)?(?:(?:[\w$#]+|"[^"]*"|`[^`]*`|\[(?:[^\]]|\]\])*\])\s*\.\s*)*["`[]?$/i;
const TABLE_READ_KEYWORDS = new Set(['FROM', 'JOIN', 'USING', 'ONLY']);
const CTE_DEFINITION_AFTER = /^["`\]]?\s*(?:\([^()]*\)\s*)?AS\s*(?:NOT\s+)?(?:MATERIALIZED\s*)?\(/i;
const TABLE_COMMA_CONTEXT = /,\s*(?:(?:[\w$#]+|"[^"]*"|`[^`]*`|\[(?:[^\]]|\]\])*\])\s*\.\s*)*["`[]?$/i;
const CLAUSE_KEYWORD = /\b(?:SELECT|FROM|WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|QUALIFY|WINDOW|ON|USING|JOIN|SET|VALUES|RETURNING|UPDATE|DELETE|INTO|UNION|INTERSECT|EXCEPT|MINUS)\b/gi;
/** Clauses whose comma-separated items are table references. */
const TABLE_LIST_CLAUSES: ReadonlySet<string> = new Set(['FROM', 'JOIN', 'ON', 'USING', 'UPDATE', 'DELETE']);

function analyzeNesting(sql: string): NestingInfo {
    // Comments are masked string-aware so parens and quotes inside them are ignored.
    const code = maskSqlCommentsPreservingPositions(sql);
    const depth = new Int32Array(code.length);
    const inCteBody = new Uint8Array(code.length);
    const inQuotes = new Uint8Array(code.length);
    const group = new Int32Array(code.length);
    const closingParen = new Map<number, number>();
    // `withSeen` tracks a WITH clause per paren level, so CTE bodies nested
    // in a derived table (`FROM (WITH c AS (...) SELECT ...) s`) are found too.
    const topLevel = { withSeen: false };
    const stack: Array<{ counts: boolean; cteBody: boolean; open: number; withSeen: boolean }> = [];
    const firstCodeOffset = code.search(/\S/);
    let currentDepth = 0;
    let openCteBodies = 0;
    const currentLevel = (): { withSeen: boolean } => stack[stack.length - 1] ?? topLevel;

    const fill = (start: number, end: number, quoted: boolean): void => {
        const enclosing = stack.length > 0 ? stack[stack.length - 1].open : -1;
        for (let p = start; p < end && p < code.length; p++) {
            depth[p] = currentDepth;
            group[p] = enclosing;
            inCteBody[p] = openCteBodies > 0 ? 1 : 0;
            inQuotes[p] = quoted ? 1 : 0;
        }
    };

    let i = 0;
    while (i < code.length) {
        const ch = code[i];

        const dollarQuotedEnd = getDollarQuotedTokenEnd(code, i);
        if (dollarQuotedEnd !== null) {
            fill(i, dollarQuotedEnd, true);
            i = dollarQuotedEnd;
            continue;
        }

        // Mirrors maskSqlCommentsPreservingPositions so both agree on quote boundaries.
        if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
            const closingQuote = ch === '[' ? ']' : ch;
            const escapesAllowed = ch !== '[' && quotedStringAllowsBackslashEscapes(code, i, true);
            let end = i + 1;
            while (end < code.length) {
                if (escapesAllowed && code[end] === '\\' && end + 1 < code.length) {
                    end += 2;
                    continue;
                }
                if (code[end] === closingQuote) {
                    if (code[end + 1] === closingQuote) {
                        end += 2;
                        continue;
                    }
                    end++;
                    break;
                }
                end++;
            }
            fill(i, end, true);
            i = end;
            continue;
        }

        if (ch === '(') {
            const before = code.slice(Math.max(0, i - 48), i);
            const wrapsQuery = TRANSPARENT_PAREN_BODY.test(code.slice(i + 1, i + 64)) && (
                i === firstCodeOffset
                || /;\s*$/.test(before)
                || SET_OPERATOR_BEFORE.test(before)
                || (/\(\s*$/.test(before) && stack.length > 0 && !stack[stack.length - 1].counts)
                || (currentDepth === 0 && !currentLevel().withSeen && /\bAS\s*$/i.test(before))
            );
            const cteBody = !wrapsQuery && currentLevel().withSeen && CTE_BODY_BEFORE.test(before);
            fill(i, i + 1, false);
            stack.push({ counts: !wrapsQuery, cteBody, open: i, withSeen: false });
            if (!wrapsQuery) { currentDepth++; }
            if (cteBody) { openCteBodies++; }
            i++;
            continue;
        }

        if (ch === ')') {
            const open = stack.pop();
            if (open) { closingParen.set(open.open, i); }
            if (open?.counts) { currentDepth--; }
            if (open?.cteBody) { openCteBodies--; }
            fill(i, i + 1, false);
            i++;
            continue;
        }

        if ((ch === 'W' || ch === 'w')
            && !/[\w$#]/.test(code[i - 1] || '') && /^WITH\b/i.test(code.slice(i, i + 5))) {
            currentLevel().withSeen = true;
        }

        fill(i, i + 1, false);
        i++;
    }

    return { depth, group, closingParen, inCteBody, inQuotes };
}

export function assignLineNumbers(nodes: FlowNode[], sql: string, edges: FlowEdge[] = [], dialect?: SqlDialect): void {
    const onLineByJoin = assignScopedLineNumbers(nodes, sql, false, dialect);
    const nodesById = new Map(nodes.map(node => [node.id, node]));
    const lastSourceByJoin = new Map<string, string>();
    for (const edge of edges) {
        if (nodesById.get(edge.target)?.type === 'join') {
            lastSourceByJoin.set(edge.target, edge.source);
        }
    }
    for (const node of nodes) {
        if (node.type === 'join' && node.description?.startsWith('Implicit join with ')) {
            // The parser's last incoming edge comes from the comma-listed table.
            node.startLine = nodesById.get(lastSourceByJoin.get(node.id) ?? '')?.startLine;
        }
    }
    for (const edge of edges) {
        if (edge.startLine === undefined
            && (edge.clauseType === 'join' || edge.clauseType === 'on' || edge.clauseType === 'where')) {
            edge.startLine = edge.clauseType === 'on'
                ? (onLineByJoin.get(edge.target) ?? nodesById.get(edge.target)?.startLine)
                : nodesById.get(edge.target)?.startLine;
        }
    }
}

function assignScopedLineNumbers(nodes: FlowNode[], sql: string, childScope: boolean, dialect?: SqlDialect): Map<string, number> {
    const keywordLines = extractKeywordLineNumbers(sql);
    const sqlLines = sql.split('\n');
    const commentStripped = maskSqlCommentsPreservingPositions(sql);
    const commentStrippedLines = commentStripped.split('\n');
    const clauseRegex = /\b(from|join|into|using|update|delete)\b/i;
    // DDL and utility statements (CREATE, DROP, ALTER, RENAME, TRUNCATE, ...)
    // have no SELECT/DML anchor; their nodes fall back to the statement's
    // first code line so click-to-source still works.
    const firstCodeLineIndex = commentStrippedLines.findIndex(line => line.trim() !== '');
    const firstCodeLine = firstCodeLineIndex >= 0 ? firstCodeLineIndex + 1 : undefined;

    const nesting = analyzeNesting(sql);
    const lineStarts = [0];
    for (let p = 0; p < commentStripped.length; p++) {
        if (commentStripped[p] === '\n') { lineStarts.push(p + 1); }
    }
    const lineAt = (offset: number): number => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineStarts[mid] <= offset) { lo = mid; } else { hi = mid - 1; }
        }
        return lo + 1;
    };
    const occurrenceAt = (key: string, offset: number): SqlOccurrence => ({
        key,
        offset,
        line: lineAt(offset),
        depth: nesting.depth[offset] ?? 0,
        inCteBody: nesting.inCteBody[offset] === 1,
        inQuotes: nesting.inQuotes[offset] === 1,
    });

    const occurrencesByKeyword = new Map<string, KeywordOccurrence[]>();
    for (const [keyword, pattern] of OCCURRENCE_KEYWORDS) {
        const found: KeywordOccurrence[] = [];
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(commentStripped)) !== null) {
            found.push({ ...occurrenceAt(`${keyword}@${match.index}`, match.index), keyword });
        }
        occurrencesByKeyword.set(keyword, found);
    }
    const occurrencesOf = (...keywords: string[]): KeywordOccurrence[] => keywords
        .flatMap(keyword => occurrencesByKeyword.get(keyword) || [])
        .sort((a, b) => a.offset - b.offset);

    // Child nodes carry their depth relative to their CTE or derived-table
    // container. The sliced body starts one level inside that container.
    let targetDepth = 0;
    const isOuter = (occurrence: SqlOccurrence): boolean =>
        occurrence.depth === targetDepth && !occurrence.inQuotes;
    const textBefore = (offset: number, length = 64): string =>
        commentStripped.slice(Math.max(0, offset - length), offset);

    const clauses: Array<{ offset: number; keyword: string }> = [];
    CLAUSE_KEYWORD.lastIndex = 0;
    let clauseMatch: RegExpExecArray | null;
    while ((clauseMatch = CLAUSE_KEYWORD.exec(commentStripped)) !== null) {
        if (nesting.inQuotes[clauseMatch.index] !== 1) {
            clauses.push({ offset: clauseMatch.index, keyword: clauseMatch[0].split(/\s/)[0].toUpperCase() });
        }
    }
    /** Whether the nearest clause before `offset` in its paren group lists tables. */
    const inTableList = (offset: number): boolean => {
        const offsetGroup = nesting.group[offset];
        for (let c = clauses.length - 1; c >= 0; c--) {
            if (clauses[c].offset < offset && nesting.group[clauses[c].offset] === offsetGroup) {
                return TABLE_LIST_CLAUSES.has(clauses[c].keyword);
            }
        }
        return false;
    };

    // Occurrences already attributed to a node, so same-type nodes (one per
    // UNION branch, say) each get their own clause.
    const used = new Set<string>();

    /**
     * Earliest occurrence satisfying the first predicate that matches any,
     * falling back to any occurrence at all. `claim` marks it used.
     */
    function pick<T extends SqlOccurrence>(
        candidates: T[],
        predicates: OccurrencePredicate<T>[],
        claim: boolean
    ): T | undefined {
        for (const predicate of [...predicates, () => true]) {
            const hit = candidates.find(c => (!claim || !used.has(c.key)) && predicate(c));
            if (hit) {
                if (claim) { used.add(hit.key); }
                return hit;
            }
        }
        return undefined;
    }

    /** Get the next unused line for a keyword, preferring the outer query. */
    function claimNextLine(keywords: string[], ...predicates: OccurrencePredicate<KeywordOccurrence>[]): number | undefined {
        return pick(occurrencesOf(...keywords), predicates.length > 0 ? predicates : [isOuter], true)?.line;
    }

    function peekLine(keywords: string[]): number | undefined {
        return pick(occurrencesOf(...keywords), [isOuter], false)?.line;
    }

    type TableOccurrence = SqlOccurrence & { keyword?: string; commaContext: boolean; quoted: boolean };
    const tableOccurrences = new Map<string, TableOccurrence[]>();
    function findTableOccurrence(tableName: string, preferRead: boolean): TableOccurrence | undefined {
        const key = tableName.toLowerCase();
        let candidates = tableOccurrences.get(key);
        if (!candidates) {
            candidates = [];
            const escapeSegment = (segment: string): string => {
                let escaped = escapeRegex(segment).replace(/"/g, '(?:"|"")');
                if (dialect === 'TransactSQL') {
                    escaped = escaped.replace(/\\\]/g, '(?:\\]|\\]\\])');
                }
                return escaped;
            };
            const spellings = [`(?<![\\w$#])${escapeRegex(tableName)}(?![\\w$#])`];
            if (dialect === 'TransactSQL' && tableName.includes(']')) {
                spellings.push(`(?<![\\w$#])${escapeRegex(tableName.replace(/\]/g, ']]'))}(?![\\w$#])`);
            }
            if (tableName.includes('.')) {
                const multiPart = tableName.split('.').map(escapeSegment).join('["`\\]]?\\s*\\.\\s*["`[]?');
                spellings.push(`(?:["\`[]|(?<![\\w$#]))${multiPart}(?:["\`\\]]|(?![\\w$#]))`);
            }
            const pattern = new RegExp(`(?:${spellings.join('|')})`, 'gi');
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(commentStripped)) !== null) {
                const after = commentStripped.slice(match.index + match[0].length, match.index + match[0].length + 160);
                // `orders.id` is a column qualifier and `, recent AS (` a CTE
                // definition; neither is a reference to the table.
                if (/^["`\]]?\s*\./.test(after) || CTE_DEFINITION_AFTER.test(after)) {
                    continue;
                }
                const before = textBefore(match.index, 160);
                const occurrence = occurrenceAt(`table:${key}@${match.index}`, match.index);
                // A whole quoted identifier ("orders", `orders`, [orders]) or a
                // qualified quoted target ("my schema"."my table") is a
                // reference, not quoted text inside a string literal.
                const opener = commentStripped[match.index - 1];
                const closer = commentStripped[match.index + match[0].length];
                const quoted = (opener === '"' || opener === '`' || opener === '[')
                    && closer === (opener === '[' ? ']' : opener);
                const matchStartsQuoted = match[0].startsWith('"') || match[0].startsWith('`') || match[0].startsWith('[');
                const startsFreshQuotedRef = matchStartsQuoted && (match.index === 0 || !nesting.inQuotes[match.index - 1]);
                if (quoted || startsFreshQuotedRef) {
                    occurrence.inQuotes = false;
                }
                candidates.push({
                    ...occurrence,
                    quoted,
                    keyword: TABLE_KEYWORD_CONTEXT.exec(before)?.[1].toUpperCase(),
                    commaContext: TABLE_COMMA_CONTEXT.test(before) && inTableList(match.index),
                });
            }
            tableOccurrences.set(key, candidates);
        }
        const predicates: OccurrencePredicate<typeof candidates[number]>[] = [
            c => isOuter(c) && Boolean(c.keyword),
            c => isOuter(c) && c.commaContext,
            c => !c.inQuotes && !c.inCteBody && Boolean(c.keyword),
            c => !c.inQuotes && Boolean(c.keyword),
            c => !c.inQuotes && c.commaContext,
        ];
        // Only clause references count; anything else defers to the line
        // heuristic in the caller. Reuse an occurrence when every one is taken.
        const inClause = candidates.filter(c =>
            c.commaContext || (c.keyword && (!preferRead || TABLE_READ_KEYWORDS.has(c.keyword)))
        );
        return pick(inClause, predicates, true) ?? pick(inClause, predicates, false);
    }

    function applyRelationIdentity(node: FlowNode, occurrence: TableOccurrence, name = node.label, namePrefix = ''): void {
        if (dialect !== 'PostgreSQL' || !node.relationIdentity || occurrence.inQuotes) { return; }
        const { qualifiers, alias } = node.relationIdentity;
        const nameEnd = occurrence.offset + name.length;
        if (commentStripped.slice(occurrence.offset, nameEnd) !== name) { return; }
        // PostgreSQL's FROM AST drops delimiter flags. Recover the spelling
        // from the same scoped table occurrence used for source navigation.
        const quotedWidth = occurrence.quoted ? 1 : 0;
        const nameStart = occurrence.offset - quotedWidth;
        let prefix = commentStripped.slice(Math.max(0, nameStart - 160), nameStart);
        const canonicalQualifiers = qualifiers.slice();
        for (let index = qualifiers.length - 1; index >= 0; index--) {
            const raw = /(?:"((?:""|[^"])*)"|([\p{L}_][\p{L}\p{N}_$]*))\s*\.\s*$/u.exec(prefix);
            const spelling = raw?.[1]?.replace(/""/g, '"') ?? raw?.[2];
            if (!raw || spelling !== qualifiers[index]) { break; }
            canonicalQualifiers[index] = raw[2] ? raw[2].toLowerCase() : spelling;
            prefix = prefix.slice(0, raw.index);
        }
        const aliasStart = nameEnd + quotedWidth;
        const aliasSource = commentStripped.slice(aliasStart, aliasStart + (alias?.length || 0) * 2 + 64);
        const aliasToken = aliasSource.trimStart().replace(/^AS\s+/i, '');
        const unquotedAlias = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(aliasToken)?.[0];
        node.relationIdentity = {
            name: namePrefix + (occurrence.quoted ? name : name.toLowerCase()),
            qualifiers: canonicalQualifiers,
            alias: alias && unquotedAlias === alias ? alias.toLowerCase() : alias,
        };
    }

    function findCteDefinition(cteName: string): { line: number; open: number } | undefined {
        const pattern = new RegExp(
            `(?<![\\w$#])["\`[]?${escapeRegex(cteName)}["\`\\]]?\\s*(?:\\([^()]*\\)\\s*)?AS\\s*(?:NOT\\s+)?(?:MATERIALIZED\\s*)?\\(`,
            'gi'
        );
        const candidates: Array<SqlOccurrence & { open: number }> = [];
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(commentStripped)) !== null) {
            candidates.push({
                ...occurrenceAt(`cte@${match.index}`, match.index),
                open: match.index + match[0].length - 1,
            });
        }
        return pick(candidates, [isOuter], false);
    }

    /** Whether a LATERAL VIEW occurrence has the node's OUTER modifier, or lacks it. */
    function lateralViewMatches(occurrence: KeywordOccurrence, label: string): boolean {
        const outer = /^LATERAL\s+VIEW\s+OUTER\b/i.test(commentStripped.slice(occurrence.offset, occurrence.offset + 64));
        return outer === /^LATERAL\s+VIEW\s+OUTER\b/i.test(label);
    }

    function matchesJoinType(label: string): OccurrencePredicate<KeywordOccurrence> {
        const modifier = label.toUpperCase().replace(/\bJOIN\b.*$/, '').trim().split(/\s+/)[0] || 'INNER';
        return occurrence => {
            const before = textBefore(occurrence.offset, 40);
            return modifier === 'INNER'
                ? !JOIN_MODIFIER_BEFORE.test(before)
                : new RegExp(`\\b${escapeRegex(modifier)}\\s+(?:\\w+\\s+)?$`, 'i').test(before);
        };
    }

    const childBodies = new Map<FlowNode, number>();
    const onLineByJoin = new Map<string, number>();
    // Claim SELECT INTO source reads before its write target, even when both
    // occurrences have the same name. Otherwise the read consumes INTO.
    const hasTransactSqlSelectInto = dialect === 'TransactSQL' && keywordLines.has('INTO')
        && nodes.some(node => node.type === 'table' && node.accessMode === 'write' && node.operationType === 'CREATE_TABLE');
    for (const node of nodes) {
        targetDepth = childScope ? Math.max(0, (node.depth ?? 1) - 1) : 0;
        switch (node.type) {
            case 'table': {
                // RENAME targets are labeled "old → new"; locate the old name.
                const tableName = node.label.split(' → ')[0].trim();
                const occurrence = tableName
                    ? findTableOccurrence(tableName, (dialect === 'PostgreSQL' || hasTransactSqlSelectInto)
                        && node.relationIdentity !== undefined && node.accessMode !== 'write')
                    : undefined;
                if (occurrence !== undefined) {
                    node.startLine = occurrence.line;
                    applyRelationIdentity(node, occurrence);
                    break;
                }

                const fromLines = keywordLines.get('FROM') || [];
                const joinLines = [
                    ...(keywordLines.get('JOIN') || []),
                    ...(keywordLines.get('INNER JOIN') || []),
                    ...(keywordLines.get('LEFT JOIN') || []),
                    ...(keywordLines.get('RIGHT JOIN') || []),
                    ...(keywordLines.get('FULL JOIN') || []),
                    ...(keywordLines.get('CROSS JOIN') || [])
                ];
                const intoLines = keywordLines.get('INTO') || [];
                const usingLines = keywordLines.get('USING') || [];
                const updateLines = keywordLines.get('UPDATE') || [];
                const deleteLines = keywordLines.get('DELETE') || [];

                const anchorLines = [
                    ...fromLines,
                    ...joinLines,
                    ...intoLines,
                    ...usingLines,
                    ...updateLines,
                    ...deleteLines,
                ];

                let foundLine: number | undefined;
                const searchStartLine = anchorLines.length > 0 ? Math.min(...anchorLines) : 1;
                const tableRegex = new RegExp(`\\b${escapeRegex(tableName.toLowerCase())}\\b`, 'i');

                for (let i = 0; i < sqlLines.length; i++) {
                    const line = commentStrippedLines[i].toLowerCase();
                    if (tableRegex.test(line)) {
                        const previousLine = i > 0 ? commentStrippedLines[i - 1].toLowerCase() : '';
                        if (i >= searchStartLine - 1 ||
                            clauseRegex.test(line) ||
                            clauseRegex.test(previousLine)) {
                            foundLine = i + 1;
                            break;
                        }
                    }
                }

                node.startLine = foundLine || (node.accessMode === 'write' && intoLines.length > 0
                    ? intoLines[0]
                    : (fromLines.length > 0 ? fromLines[0] : firstCodeLine));
                break;
            }
            case 'join': {
                if (node.description?.startsWith('Implicit join with ')) { break; }
                // Databricks LATERAL VIEW joins have no JOIN keyword. Claim
                // their own clause so they do not take a later JOIN's line.
                const lateralView = /^LATERAL\s+VIEW\b/i.test(node.label);
                const typeMatches = matchesJoinType(node.label);
                const selected = lateralView
                    ? pick(occurrencesOf('LATERAL VIEW'), [
                        o => isOuter(o) && lateralViewMatches(o, node.label),
                        isOuter,
                        o => lateralViewMatches(o, node.label)
                    ], true)
                    : pick(occurrencesOf('JOIN'), [
                        o => isOuter(o) && typeMatches(o),
                        isOuter,
                        typeMatches
                    ], true);
                node.startLine = selected?.line;
                if (selected && !lateralView) {
                    const nextJoin = occurrencesOf('JOIN', 'LATERAL VIEW').find(o => o.offset > selected.offset && isOuter(o));
                    const on = occurrencesOf('ON').find(o =>
                        o.offset > selected.offset && o.offset < (nextJoin?.offset ?? Infinity) && isOuter(o));
                    if (on) { onLineByJoin.set(node.id, on.line); }
                }
                // Joins inside a CTE or subquery body carry the joined
                // relation in their label ("LEFT JOIN users").
                const joined = /^(.*?\bJOIN\s+)(.+)$/i.exec(node.label);
                if (joined && dialect === 'PostgreSQL' && node.relationIdentity) {
                    const occurrence = findTableOccurrence(joined[2], true);
                    if (occurrence) { applyRelationIdentity(node, occurrence, joined[2], joined[1].toUpperCase()); }
                }
                break;
            }
            case 'filter': {
                if (node.label === 'WHERE') {
                    node.startLine = claimNextLine(['WHERE']);
                } else if (node.label === 'HAVING') {
                    node.startLine = claimNextLine(['HAVING']);
                }
                break;
            }
            case 'aggregate': {
                node.startLine = claimNextLine(['GROUP BY'])
                    ?? (node.label === 'AGGREGATE' ? peekLine(['SELECT']) : undefined);
                break;
            }
            case 'sort': {
                node.startLine = claimNextLine(['ORDER BY']);
                break;
            }
            case 'limit': {
                node.startLine = claimNextLine(['LIMIT']);
                break;
            }
            case 'select': {
                node.startLine = claimNextLine(['SELECT']);
                break;
            }
            case 'cte': {
                const cteName = node.label.replace(/^WITH\s+(?:RECURSIVE\s+)?/i, '').trim();
                const definition = cteName ? findCteDefinition(cteName) : undefined;
                node.startLine = definition?.line ?? claimNextLine(['WITH']);
                if (definition) { childBodies.set(node, definition.open); }
                break;
            }
            case 'union': {
                const operator = node.label.trim().split(/\s+/)[0].toUpperCase();
                node.startLine = claimNextLine(
                    ['UNION', 'INTERSECT', 'EXCEPT', 'MINUS'],
                    o => isOuter(o) && o.keyword === operator,
                    isOuter,
                    o => o.keyword === operator
                );
                break;
            }
            case 'subquery': {
                // A derived table's own SELECT: nested, but not a CTE body.
                const nested = (o: KeywordOccurrence): boolean => o.depth > 0 && !o.inCteBody && !o.inQuotes;
                const selected = pick(occurrencesOf('SELECT'), [
                    o => nested(o) && /\(\s*$/.test(textBefore(o.offset)),
                    nested
                ], true);
                node.startLine = selected?.line;
                if (selected) { childBodies.set(node, nesting.group[selected.offset]); }
                break;
            }
            case 'window': {
                node.startLine = claimNextLine(['OVER']) ?? peekLine(['SELECT']);
                break;
            }
            case 'case': {
                node.startLine = claimNextLine(['CASE']) ?? peekLine(['SELECT']);
                break;
            }
            case 'result': {
                node.startLine = peekLine(['SELECT', 'MERGE', 'INSERT', 'UPDATE', 'DELETE'])
                    ?? firstCodeLine;
                break;
            }
        }
    }

    for (const [node, open] of childBodies) {
        const close = nesting.closingParen.get(open);
        if (!node.children?.length || close === undefined) { continue; }
        node.endLine = lineAt(close);
        const bodySql = sql.slice(open + 1, close);
        assignScopedLineNumbers(node.children, bodySql, true, dialect);
        const lineOffset = lineAt(open + 1) - 1;
        const offsetChildren = (children: FlowNode[]): void => {
            for (const child of children) {
                if (child.startLine !== undefined) { child.startLine += lineOffset; }
                if (child.endLine !== undefined) { child.endLine += lineOffset; }
                if (child.children) { offsetChildren(child.children); }
            }
        };
        offsetChildren(node.children);
    }
    return onLineByJoin;
}
