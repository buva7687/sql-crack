import type { FlowEdge, FlowNode, ParseResult, QueryStats, SqlDialect } from '../../types';
import { regexFallbackParse } from '../dialects/fallback';
import { findMatchingParen, maskStringsAndComments } from '../dialects/preprocessing';
import { blankPostgresOnly, dialectSupportsBackslashEscapes, dialectSupportsHashComments, maskSqlCommentsPreservingPositions } from '../../../shared';
import { findMergeStart } from '../../../shared/mergeSyntax';

const MERGE_COMPATIBILITY_DIALECTS: SqlDialect[] = ['TransactSQL', 'Oracle', 'Snowflake', 'BigQuery', 'Teradata', 'PostgreSQL', 'Databricks'];
const IDENTIFIER_PART = '#{0,2}[\\p{L}\\p{N}_$]+';
const QUOTED_IDENTIFIER = "(?:`[^`]+`|\"[^\"]+\"|\\[[^\\]]+\\]|'[^']+')";
const IDENTIFIER = `(?:${QUOTED_IDENTIFIER}|${IDENTIFIER_PART})`;
const QUALIFIED_IDENTIFIER = `${IDENTIFIER}(?:\\.{1,2}${IDENTIFIER})*`;
const IDENTIFIER_WRAPPER_PATTERN = /[`"'\[\]]/g;

let mergeIdCounter = 0;
function mergeGenId(prefix: string): string {
    return `${prefix}_${mergeIdCounter++}`;
}

function normalizeObjectName(raw: string): string {
    const parts = raw.split('.').map((part) => part.replace(IDENTIFIER_WRAPPER_PATTERN, '')).filter(Boolean);
    return parts[parts.length - 1] || raw.replace(IDENTIFIER_WRAPPER_PATTERN, '');
}

function buildCompatibilityHint(dialect: SqlDialect): { message: string; suggestion: string } {
    if (dialect === 'Teradata') {
        return {
            message: 'Parsed Teradata MERGE using compatibility parser',
            suggestion: 'MERGE is structurally mapped (source/target/WHEN branches) because this Teradata MERGE form is unsupported by the proxy AST parser.',
        };
    }

    return {
        message: `Parsed ${dialect} MERGE using compatibility parser`,
        suggestion: `MERGE is structurally mapped (source/target/WHEN branches) using the compatibility parser for ${dialect}.`,
    };
}

function createTableNode(label: string, accessMode?: FlowNode['accessMode'], operationType?: FlowNode['operationType']): FlowNode {
    return {
        id: '',
        type: 'table',
        label,
        description: accessMode === 'write' ? 'Merge target table' : 'Merge source table',
        accessMode,
        operationType,
        x: 0,
        y: 0,
        width: 160,
        height: 60,
        tableCategory: 'physical',
    };
}

/** Keep original offsets while hiding parentheses contents and CASE expressions. */
function maskNestedExpressions(masked: string): string {
    const characters = masked.split('');
    let parentheses = 0;
    let cases = 0;
    let start = 0;
    for (const token of masked.matchAll(/\b(?:CASE|END)\b|[()]/gi)) {
        const wasNested = parentheses > 0 || cases > 0;
        switch (token[0].toUpperCase()) {
            case '(':
                parentheses++;
                break;
            case ')':
                parentheses = Math.max(0, parentheses - 1);
                break;
            case 'CASE':
                if (parentheses === 0) { cases++; }
                break;
            case 'END':
                if (parentheses === 0) { cases = Math.max(0, cases - 1); }
                break;
        }
        const isNested = parentheses > 0 || cases > 0;
        if (!wasNested && isNested) { start = token.index + token[0].length; }
        if (wasNested && !isNested) { characters.fill(' ', start, token.index); }
    }
    if (parentheses > 0 || cases > 0) { characters.fill(' ', start); }
    return characters.join('');
}

function splitMergeList(sql: string, masked: string): string[] {
    const items: string[] = [];
    let start = 0;
    for (const comma of maskNestedExpressions(masked).matchAll(/,/g)) {
        items.push(sql.slice(start, comma.index).trim());
        start = comma.index + 1;
    }
    items.push(sql.slice(start).trim());
    return items.filter(Boolean);
}

function formatMergeCondition(sql: string, masked: string): string {
    // Each masked gap can include a quoted token. Keep its original content
    // and collapse only the SQL whitespace around it.
    return masked.replace(/\s+/g, (gap, index: number) => {
        const original = sql.slice(index, index + gap.length);
        const value = original.trim();
        if (!value) { return ' '; }
        return (/^\s/.test(original) ? ' ' : '') + value + (/\s$/.test(original) ? ' ' : '');
    }).trim();
}

function readMergeSourceTables(sql: string, masked: string, sourceStart: number): string[] {
    const readTable = new RegExp('^(' + QUALIFIED_IDENTIFIER + ')', 'iu');
    if (masked[sourceStart] !== '(') {
        const direct = readTable.exec(sql.slice(sourceStart));
        return direct ? [normalizeObjectName(direct[1])] : [];
    }

    const sourceEnd = findMatchingParen(masked, sourceStart);
    if (sourceEnd === -1) { return []; }
    const bodyStart = sourceStart + 1;
    const body = maskNestedExpressions(masked.slice(bodyStart, sourceEnd));
    const sourceTables = new Set<string>();
    for (const keyword of body.matchAll(/\b(?:FROM|JOIN)\b/gi)) {
        const identifier = readTable.exec(sql.slice(bodyStart + keyword.index + keyword[0].length).trimStart());
        if (identifier) { sourceTables.add(normalizeObjectName(identifier[1])); }
    }
    return [...sourceTables];
}

function readMergeActions(sql: string, masked: string, topLevel: string, offset: number): string[] {
    const actions = [...topLevel.matchAll(/\bWHEN\s+(MATCHED|NOT\s+MATCHED(?:\s+BY\s+(?:TARGET|SOURCE))?)(?:\s+AND\s+[\s\S]*?)?\s+THEN\s+(UPDATE|INSERT|DELETE|DO)\b/gi)];
    const details = actions.map(action => action[1].replace(/\s+/g, ' ').toUpperCase() + ' -> ' + action[2].toUpperCase());
    const updateCols: string[] = [];
    const insertCols: string[] = [];
    for (const [index, action] of actions.entries()) {
        const bodyStart = offset + action.index + action[0].length;
        const bodyEnd = offset + (actions[index + 1]?.index ?? topLevel.length);
        const body = masked.slice(bodyStart, bodyEnd);
        if (action[2].toUpperCase() === 'UPDATE') {
            const set = /^\s+SET\b/i.exec(body);
            if (!set) { continue; }
            const assignmentsStart = bodyStart + set[0].length;
            const column = new RegExp('^(' + QUALIFIED_IDENTIFIER + ')\\s*=', 'iu');
            for (const assignment of splitMergeList(sql.slice(assignmentsStart, bodyEnd), masked.slice(assignmentsStart, bodyEnd))) {
                const match = column.exec(assignment);
                if (match) { updateCols.push(normalizeObjectName(match[1])); }
            }
        } else if (action[2].toUpperCase() === 'INSERT') {
            const list = /^\s*\(/.exec(body);
            if (!list) { continue; }
            const open = bodyStart + list[0].length - 1;
            const close = findMatchingParen(masked, open);
            if (close !== -1 && close < bodyEnd) {
                insertCols.push(...splitMergeList(sql.slice(open + 1, close), masked.slice(open + 1, close)));
            }
        }
    }
    if (updateCols.length > 0) { details.push('SET: ' + [...new Set(updateCols)].join(', ')); }
    if (insertCols.length > 0) { details.push('INSERT: ' + [...new Set(insertCols)].join(', ')); }
    return details;
}

function ensureTableNode(
    nodes: FlowNode[],
    label: string,
    accessMode?: FlowNode['accessMode'],
    operationType?: FlowNode['operationType']
): FlowNode {
    const existing = nodes.find(node => node.type === 'table' && node.label === label);
    if (existing) {
        if (accessMode) {
            existing.accessMode = accessMode;
        }
        if (operationType) {
            existing.operationType = operationType;
        }
        return existing;
    }

    const node = createTableNode(label, accessMode, operationType);
    node.id = mergeGenId('merge_table');
    nodes.push(node);
    return node;
}

function buildStats(nodes: FlowNode[], edges: FlowEdge[], sql: string): QueryStats {
    const tableNames = new Set(
        nodes
            .filter(node => node.type === 'table' || node.type === 'cte')
            .map(node => node.label.toLowerCase())
    );
    const joins = edges.filter(edge => edge.clauseType === 'join').length;
    const ctes = nodes.filter(node => node.tableCategory === 'cte_reference' || node.type === 'cte').length;
    const cleaned = maskStringsAndComments(sql);
    const subqueries = (cleaned.match(/\(\s*SELECT\b/gi) || []).length;
    const aggregations = (cleaned.match(/\b(COUNT|SUM|AVG|MIN|MAX|GROUP_CONCAT)\b/gi) || []).length;
    const windowFunctions = (cleaned.match(/\bOVER\s*\(/gi) || []).length;
    const unions = (cleaned.match(/\bUNION\b/gi) || []).length;
    const conditions = (cleaned.match(/\bWHERE\b/gi) || []).length + (cleaned.match(/\bHAVING\b/gi) || []).length;
    const complexityScore = tableNames.size + joins * 3 + Math.max(2, edges.filter(edge => edge.clauseType?.startsWith('merge_')).length * 2);

    let complexity: QueryStats['complexity'] = 'Simple';
    if (complexityScore >= 30) {
        complexity = 'Very Complex';
    } else if (complexityScore >= 15) {
        complexity = 'Complex';
    } else if (complexityScore >= 5) {
        complexity = 'Moderate';
    }

    return {
        tables: tableNames.size,
        joins,
        subqueries,
        ctes,
        aggregations,
        windowFunctions,
        unions,
        conditions,
        complexity,
        complexityScore,
    };
}

export function tryParseCompatibleMergeStatement(sql: string, dialect: SqlDialect): ParseResult | null {
    mergeIdCounter = 0;
    if (!MERGE_COMPATIBILITY_DIALECTS.includes(dialect)) {
        return null;
    }

    if (!/\bMERGE\b/i.test(sql)) { return null; }
    if (dialect === 'PostgreSQL') { sql = blankPostgresOnly(sql); }
    const lexing = {
        hashComments: dialectSupportsHashComments(dialect),
        backslashEscapes: dialectSupportsBackslashEscapes(dialect),
        preserveHashTempIdentifiers: dialect === 'TransactSQL',
        dollarQuotes: dialect === 'PostgreSQL' || dialect === 'Snowflake',
    };
    const masked = maskSqlCommentsPreservingPositions(sql, { ...lexing, maskQuotedText: true });
    const mergeStart = findMergeStart(masked);
    if (mergeStart === null) { return null; }

    const commentStripped = maskSqlCommentsPreservingPositions(sql, lexing);
    const targetPattern = new RegExp('MERGE\\s+(?:WITH\\s+SCHEMA\\s+EVOLUTION\\s+)?INTO\\s+(' + QUALIFIED_IDENTIFIER + ')', 'iyu');
    targetPattern.lastIndex = mergeStart;
    const target = targetPattern.exec(commentStripped);
    if (!target) { return null; }

    const targetTable = normalizeObjectName(target[1]);
    const bodyStart = targetPattern.lastIndex;
    const body = maskNestedExpressions(masked.slice(bodyStart));
    const using = /\bUSING\b/i.exec(body);
    const usingEnd = using ? using.index + using[0].length : 0;
    const sourceStart = bodyStart + usingEnd + (/^\s*/.exec(commentStripped.slice(bodyStart + usingEnd))?.[0].length ?? 0);
    const sourceTables = using ? readMergeSourceTables(commentStripped, masked, sourceStart) : [];
    const firstAction = /\bWHEN\s+(?:NOT\s+)?MATCHED\b/i.exec(body.slice(usingEnd));
    const actionStart = firstAction ? usingEnd + firstAction.index : body.length;
    const mergeDescriptionParts = readMergeActions(commentStripped, masked, body.slice(actionStart), bodyStart + actionStart);
    const onKeywords = using ? [...body.slice(usingEnd, actionStart).matchAll(/\bON\b/gi)] : [];
    const on = onKeywords[onKeywords.length - 1];
    if (on) {
        const conditionStart = bodyStart + usingEnd + on.index + on[0].length;
        const conditionEnd = bodyStart + actionStart;
        const condition = formatMergeCondition(commentStripped.slice(conditionStart, conditionEnd), masked.slice(conditionStart, conditionEnd));
        if (condition) { mergeDescriptionParts.push('ON: ' + condition); }
    }

    const result = regexFallbackParse(sql, dialect);
    const { message, suggestion } = buildCompatibilityHint(dialect);

    result.nodes = result.nodes.map(node => ({
        ...node,
        description: node.description
            ? node.description
                .replace('detected by fallback parser', dialect === 'Teradata' ? 'detected by Teradata compatibility parser' : 'detected by MERGE compatibility parser')
                .replace('Partial visualization - parsing failed', 'MERGE compatibility parser')
            : node.description,
        details: Array.isArray(node.details)
            ? node.details.map(detail => detail === 'Partial visualization - parsing failed' ? 'MERGE compatibility parser' : detail)
            : node.details,
    }));

    const filteredHints = result.hints.filter(hint =>
        hint.message !== 'Partial visualization - SQL parser could not parse this query'
        && !hint.message.includes('MERGE statement detected (using fallback parser)')
    );

    const targetNode = ensureTableNode(result.nodes, targetTable, 'write', 'MERGE');
    const mergeLabel = `MERGE INTO ${targetTable}`;
    let mergeNode = result.nodes.find(node => node.type === 'result' && node.label === mergeLabel);
    if (!mergeNode) {
        mergeNode = {
            id: mergeGenId('merge_stmt'),
            type: 'result',
            label: mergeLabel,
            description: mergeDescriptionParts.join(' | '),
            accessMode: 'write',
            operationType: 'MERGE',
            x: 0,
            y: 0,
            width: 260,
            height: 60,
        };
        result.nodes.push(mergeNode);
    } else {
        mergeNode.accessMode = 'write';
        mergeNode.operationType = 'MERGE';
        mergeNode.description = mergeDescriptionParts.join(' | ');
    }

    const sourceNodes = sourceTables.map(sourceTable => ensureTableNode(result.nodes, sourceTable));
    const sourceIds = new Set(sourceNodes.map(node => node.id));
    result.edges = result.edges.filter(edge => edge.clauseType !== 'merge_source' || sourceIds.has(edge.source));
    const edgeIds = new Set(result.edges.map(edge => [edge.source, edge.target, edge.clauseType || ''].join(':')));

    const mergeTargetEdgeKey = `${targetNode.id}:${mergeNode.id}:merge_target`;
    if (!edgeIds.has(mergeTargetEdgeKey)) {
        result.edges.push({
            id: mergeGenId('merge_edge'),
            source: targetNode.id,
            target: mergeNode.id,
            sqlClause: 'INTO',
            clauseType: 'merge_target',
        });
        edgeIds.add(mergeTargetEdgeKey);
    }

    for (const sourceNode of sourceNodes) {
        const sourceEdgeKey = `${sourceNode.id}:${mergeNode.id}:merge_source`;
        if (edgeIds.has(sourceEdgeKey)) {
            continue;
        }
        result.edges.push({
            id: mergeGenId('merge_edge'),
            source: sourceNode.id,
            target: mergeNode.id,
            sqlClause: 'USING',
            clauseType: 'merge_source',
        });
        edgeIds.add(sourceEdgeKey);
    }

    result.hints = [{
        type: 'info',
        message,
        suggestion,
        category: 'best-practice',
        severity: 'low',
    }, ...filteredHints];

    result.stats = buildStats(result.nodes, result.edges, sql);
    result.tableUsage = new Map(
        result.nodes
            .filter(node => node.type === 'table' || node.type === 'cte')
            .map(node => [node.label.toLowerCase(), 1])
    );
    delete result.partial;

    return result;
}
