import { Parser } from 'node-sql-parser';
import { analyzePerformance } from './performanceAnalyzer';
import {
    detectDialect,
    type DialectDetectionResult,
    rankDialectScores
} from './parser/dialects/detection';
import { regexFallbackParse } from './parser/dialects/fallback';
import { annotateDatabricksNodes, collectDatabricksAnnotations, normalizeDatabricksIdentifiers, restoreDatabricksAst, rewriteDatabricksSyntax } from './parser/dialects/databricks';
import { getParserGrammar } from '../shared/dialect';
import { astifySql, getDeclarationQuery, prepareSqlAst } from './parser/astUtils';
import {
    collapseSnowflakePaths,
    hasOracleHints,
    hoistNestedCtes,
    getUnsafeNestedCteReason,
    preprocessHashTempTableIdentifiers,
    preprocessForParsing,
    preprocessOracleSyntax,
    preprocessPostgresSyntax,
    preprocessRedshiftSyntax,
    preprocessRedshiftTypes,
    preprocessTransactSqlSyntax,
    normalizeSelectIntoTargets,
    rewriteUnsupportedPostgresWindowFunctionsForCompatibility,
    preprocessSnowflakeSyntax,
    preprocessDatabricksSyntax,
    preprocessTeradataSyntax,
    rewriteGroupingSets,
    maskStringsAndComments,
    stripSqlComments,
    stripFilterClauses,
    withSqlDialectLexing,
} from './parser/dialects/preprocessing';
import { preprocessJinjaTemplates } from './parser/dialects/jinjaPreprocessor';
import { detectDialectSpecificSyntax } from './parser/dialects/warnings';
import {
    DEFAULT_VALIDATION_LIMITS,
    formatBytes,
    validateSql
} from './parser/validation/validate';
import { splitSqlStatements, splitSqlStatementsWithOffsets, splitTransactSqlBatchesWithOffsets, stripLeadingComments, type SqlStatementSpan } from './parser/validation/splitting';
import { buildSegmentStarts, countStartsAtOrBefore } from '../shared/textOffsets';
import { createFreshContext, type ParserContext } from './parser/context';
import { layoutGraph } from './parser/layout';
import { assignLineNumbers } from './parser/lineNumbers';
import { applyLineOffsetToResult } from './state/lineOffsets';
import {
    calculateColumnPositions,
    extractColumnLineage,
    generateColumnFlows
} from './parser/lineage';
import {
    calculateEnhancedMetrics,
    detectAdvancedIssues,
    generateHints
} from './parser/hints';
import {
    createMergedDdlResult,
    createMergedSessionResult,
    extractConditions,
    getDdlStatementInfo,
    getAstString,
    getSessionCommandInfo,
    getStatementPresentation,
    getTableName,
    processSelectStatement,
    resolveDeleteTargetTableNames,
    tryParseWarehouseDdlStatement,
    tryProcessDdlStatement,
    tryParseBulkDataStatement,
    tryParseCompatibleDeleteStatement,
    tryParseCompatibleUpdateStatement,
    tryParseCompatibleMergeStatement,
    tryParseCompatibleOracleInsertStatement,
    tryParseSessionCommand,
    tryProcessDmlStatements
} from './parser/statements';
import { escapeRegex, getSqlServerProcedureBodyStart } from '../shared';

// Import types from centralized type definitions
import {
    FlowNode,
    FlowEdge,
    ColumnFlow,
    ColumnInfo,
    ColumnLineage,
    QueryStats,
    OptimizationHint,
    ParseResult,
    BatchParseResult,
    ParseError,
    SqlDialect,
    ValidationError,
    ValidationLimits,
} from './types';

/**
 * Parser timeout in milliseconds. If AST parsing exceeds this duration,
 * the result is discarded and the regex fallback parser is used instead.
 * Exported so tests can reference the threshold value.
 */
export let PARSE_TIMEOUT_MS = 5000;

/**
 * Override the parse timeout (for testing). Restores to default when called with no argument.
 */
export function setParseTimeout(ms?: number): void {
    PARSE_TIMEOUT_MS = ms ?? 5000;
}

// Import color constants
import { getNodeColor } from './constants';

// Re-export types for backward compatibility
export type {
    FlowNode,
    FlowEdge,
    ColumnFlow,
    ColumnInfo,
    ColumnLineage,
    QueryStats,
    OptimizationHint,
    ParseResult,
    BatchParseResult,
    ParseError,
    SqlDialect,
    ValidationError,
    ValidationLimits,
};

// Re-export getNodeColor for backward compatibility
export { getNodeColor };
export { DEFAULT_VALIDATION_LIMITS, splitSqlStatements, validateSql };
export { detectDialect, hoistNestedCtes, preprocessHashTempTableIdentifiers, preprocessRedshiftSyntax, preprocessRedshiftTypes, preprocessPostgresSyntax, preprocessTransactSqlSyntax, preprocessOracleSyntax, preprocessSnowflakeSyntax, preprocessTeradataSyntax, preprocessForParsing, rewriteGroupingSets, collapseSnowflakePaths, stripFilterClauses };
export { preprocessDatabricksSyntax };
export type { DialectDetectionResult };

// Track table usage
function trackTableUsage(context: ParserContext, tableName: string): void {
    const normalizedName = tableName.toLowerCase();
    context.tableUsageMap.set(normalizedName, (context.tableUsageMap.get(normalizedName) || 0) + 1);
}

// Track function usage
function trackFunctionUsage(
    context: ParserContext,
    functionName: unknown,
    category: 'aggregate' | 'window' | 'tvf' | 'scalar'
): void {
    if (typeof functionName !== 'string' || !functionName) {return;}
    const normalizedName = functionName.toUpperCase();
    context.functionsUsed.add(`${normalizedName}:${category}`);
}

function calculateComplexity(context: ParserContext): void {
    const score =
        context.stats.tables * 1 +
        context.stats.joins * 3 +
        context.stats.subqueries * 5 +
        context.stats.ctes * 4 +
        context.stats.aggregations * 2 +
        context.stats.windowFunctions * 4 +
        context.stats.unions * 3 +
        context.stats.conditions * 0.5;

    context.stats.complexityScore = Math.round(score);

    if (score < 5) {
        context.stats.complexity = 'Simple';
    } else if (score < 15) {
        context.stats.complexity = 'Moderate';
    } else if (score < 30) {
        context.stats.complexity = 'Complex';
    } else {
        context.stats.complexity = 'Very Complex';
    }
}

function genId(context: ParserContext, prefix: string): string {
    return `${prefix}_${context.nodeCounter++}`;
}

export interface ParseOptions {
    allowDialectFallback?: boolean;
}

// Options for batch parsing
export interface BatchParseOptions extends ParseOptions {
    combineDdlStatements?: boolean;
}

const DIALECT_DIRECTIVE_MATCHERS: Array<{ pattern: RegExp; dialect: SqlDialect }> = [
    { pattern: /\bpostgre(?:s|sql)\b/i, dialect: 'PostgreSQL' },
    { pattern: /\bsnowflake\b/i, dialect: 'Snowflake' },
    { pattern: /\bbigquery\b/i, dialect: 'BigQuery' },
    { pattern: /\bredshift\b/i, dialect: 'Redshift' },
    { pattern: /\btransactsql\b/i, dialect: 'TransactSQL' },
    { pattern: /\bsql\s+server\b/i, dialect: 'TransactSQL' },
    { pattern: /\bt-?sql\b/i, dialect: 'TransactSQL' },
    { pattern: /\bmariadb\b/i, dialect: 'MariaDB' },
    { pattern: /\bmysql\b/i, dialect: 'MySQL' },
    { pattern: /\bsqlite\b/i, dialect: 'SQLite' },
    { pattern: /\bhive\b/i, dialect: 'Hive' },
    { pattern: /\bdatabricks\b|\bspark(?:\s*sql)?\b|\bdbx\b/i, dialect: 'Databricks' },
    { pattern: /\bathena\b/i, dialect: 'Athena' },
    { pattern: /\btrino\b/i, dialect: 'Trino' },
    { pattern: /\boracle\b/i, dialect: 'Oracle' },
    { pattern: /\bpl\/sql\b/i, dialect: 'Oracle' },
    { pattern: /\bteradata\b/i, dialect: 'Teradata' },
];

function extractLeadingCommentDialect(stmt: string): SqlDialect | null {
    let index = 0;
    const commentSegments: string[] = [];

    while (index < stmt.length) {
        while (index < stmt.length && /\s/.test(stmt[index])) {
            index++;
        }

        if (stmt.startsWith('--', index)) {
            const end = stmt.indexOf('\n', index);
            const line = end === -1 ? stmt.slice(index + 2) : stmt.slice(index + 2, end);
            commentSegments.push(line.trim());
            index = end === -1 ? stmt.length : end + 1;
            continue;
        }

        if (stmt.startsWith('/*', index)) {
            let depth = 1;
            let cursor = index + 2;

            while (cursor < stmt.length && depth > 0) {
                if (stmt.startsWith('/*', cursor)) {
                    depth++;
                    cursor += 2;
                    continue;
                }
                if (stmt.startsWith('*/', cursor)) {
                    depth--;
                    cursor += 2;
                    continue;
                }
                cursor++;
            }

            const block = stmt.slice(index, cursor);
            commentSegments.push(block.replace(/\/\*|\*\//g, ' '));
            index = cursor;
            continue;
        }

        break;
    }

    const directiveText = commentSegments.join('\n');
    const directiveMatch = directiveText.match(/dialect\s*:\s*([^\n]+)/i);
    if (!directiveMatch) {
        return null;
    }

    const body = directiveMatch[1];
    let selected: { index: number; dialect: SqlDialect } | null = null;

    for (const matcher of DIALECT_DIRECTIVE_MATCHERS) {
        const match = matcher.pattern.exec(body);
        if (!match || match.index < 0) {
            continue;
        }
        if (!selected || match.index < selected.index) {
            selected = { index: match.index, dialect: matcher.dialect };
        }
    }

    return selected?.dialect ?? null;
}

function splitTransactSqlImplicitUpdateOutputStatements(span: SqlStatementSpan): SqlStatementSpan[] {
    const statement = span.sql;
    const stripped = stripLeadingComments(statement).trimStart();
    if (!/^INSERT\b/i.test(stripped) || !/\bUPDATE\b/i.test(stripped) || !/\bOUTPUT\b/i.test(stripped)) {
        return [span];
    }

    const masked = maskStringsAndComments(statement);
    const updateStartRegex = /(?:^|[\r\n])[ \t]*UPDATE\b/gi;
    let match: RegExpExecArray | null;

    while ((match = updateStartRegex.exec(masked)) !== null) {
        const updateKeywordOffset = match[0].search(/UPDATE/i);
        if (updateKeywordOffset < 0) {
            continue;
        }

        const updateStart = match.index + updateKeywordOffset;
        if (updateStart <= 0 || !/\bOUTPUT\b/i.test(masked.slice(updateStart))) {
            continue;
        }

        let depth = 0;
        for (let i = 0; i < updateStart; i++) {
            if (masked[i] === '(') {
                depth++;
            } else if (masked[i] === ')') {
                depth = Math.max(0, depth - 1);
            }
        }
        if (depth !== 0) {
            continue;
        }

        // `statement` is already trimmed, so `before` starts at span.start and
        // `after` starts exactly at the UPDATE keyword.
        const before = statement.slice(0, updateStart).trim();
        const after = statement.slice(updateStart).trim();
        if (!before || !after || !/^INSERT\b/i.test(stripLeadingComments(before).trimStart())) {
            continue;
        }

        return [
            { sql: before, start: span.start },
            { sql: after, start: span.start + updateStart },
        ];
    }

    return [span];
}

function splitSqlStatementsForDialect(sql: string, dialect: SqlDialect): SqlStatementSpan[] {
    if (dialect !== 'TransactSQL') {
        return splitSqlStatementsWithOffsets(sql, dialect);
    }

    return splitTransactSqlBatchesWithOffsets(sql)
        .flatMap(batch => splitSqlStatementsWithOffsets(batch.sql, dialect)
            .map(statement => ({ sql: statement.sql, start: batch.start + statement.start })))
        .flatMap(splitTransactSqlImplicitUpdateOutputStatements);
}

// Parse multiple SQL statements
export function parseSqlBatch(
    sql: string,
    dialect: SqlDialect = 'MySQL',
    limits: ValidationLimits = DEFAULT_VALIDATION_LIMITS,
    options: BatchParseOptions = {}
): BatchParseResult {
    return parseSqlBatchInternal(sql, dialect, limits, options);
}

function parseSqlBatchInternal(
    sql: string,
    dialect: SqlDialect,
    limits: ValidationLimits,
    options: BatchParseOptions,
    statementLimit?: number
): BatchParseResult {
    // Validate SQL before parsing
    const validationError = validateSql(sql, limits, dialect);
    if (validationError) {
        // Empty input: return empty result
        if (validationError.type === 'empty_input') {
            const emptyStats: QueryStats = {
                tables: 0, joins: 0, subqueries: 0, ctes: 0, aggregations: 0,
                windowFunctions: 0, unions: 0, conditions: 0,
                complexity: 'Simple', complexityScore: 0,
            };
            return { queries: [], totalStats: emptyStats, validationError };
        }

        // For size limits, parse partial result instead of rejecting
        if (validationError.type === 'size_limit') {
            // Use TextEncoder to truncate at a byte boundary, not character boundary
            const encoder = new TextEncoder();
            const decoder = new TextDecoder();
            const encoded = encoder.encode(sql);
            const truncatedSql = decoder.decode(encoded.slice(0, limits.maxSqlSizeBytes));
            // Recursively parse with infinite limit to avoid double-validation
            const partialResult = parseSqlBatchInternal(
                truncatedSql,
                dialect,
                { ...limits, maxSqlSizeBytes: Infinity },
                options
            );
            // Add truncation warning
            partialResult.queries.forEach(q => {
                q.hints.push({
                    type: 'warning',
                    message: 'Input truncated due to size limit',
                    suggestion: `Showing first ${formatBytes(limits.maxSqlSizeBytes)} of ${formatBytes(validationError.details.actual)}. Consider splitting into smaller files.`,
                    category: 'performance',
                    severity: 'medium',
                });
            });
            partialResult.validationError = validationError;
            return partialResult;
        }
        
        // For query count limits, parse first N statements
        if (validationError.type === 'query_count_limit') {
            // Keep the original SQL intact so statement and node line numbers
            // remain anchored to the source file. The internal limit controls
            // iteration without rebuilding statements from trimmed fragments.
            const partialResult = parseSqlBatchInternal(
                sql,
                dialect,
                { ...limits, maxQueryCount: Infinity },
                options,
                limits.maxQueryCount
            );
            // Add truncation warning
            partialResult.queries.forEach(q => {
                q.hints.push({
                    type: 'warning',
                    message: 'Too many statements - showing first batch',
                    suggestion: `Showing first ${limits.maxQueryCount} of ${validationError.details.actual} statements. Consider splitting into multiple files.`,
                    category: 'performance',
                    severity: 'medium',
                });
            });
            partialResult.validationError = validationError;
            return partialResult;
        }
        
        // Fallback: return empty result (shouldn't reach here with current validation types)
        const emptyStats: QueryStats = {
            tables: 0, joins: 0, subqueries: 0, ctes: 0, aggregations: 0,
            windowFunctions: 0, unions: 0, conditions: 0,
            complexity: 'Simple', complexityScore: 0,
        };
        return {
            queries: [{
                nodes: [], edges: [], stats: emptyStats,
                hints: [{ type: 'error', message: validationError.message, category: 'performance', severity: 'high' }],
                sql: sql.substring(0, 1000) + (sql.length > 1000 ? '...' : ''),
                columnLineage: [], tableUsage: new Map(), error: validationError.message,
            }],
            totalStats: emptyStats, validationError,
        };
    }

    const allStatements = splitSqlStatementsForDialect(sql, dialect);
    const statements = statementLimit === undefined
        ? allStatements
        : allStatements.slice(0, statementLimit);
    const queries: ParseResult[] = [];
    const queryLineRanges: Array<{ startLine: number; endLine: number }> = [];

    // Statement start lines come from the splitter's source offsets. Matching
    // statement text against source lines drifted whenever a trailing comment
    // or a second statement shared a line with the previous `;`.
    const lineStarts = buildSegmentStarts(sql, '\n');

    // Collect consecutive session commands to merge them
    let pendingSessionCommands: Array<{
        sql: string;
        type: string;
        description: string;
        dialect: SqlDialect;
        startLine: number;
        endLine: number;
    }> = [];

    // Collect consecutive DDL commands to merge them (when option enabled)
    let pendingDdlCommands: Array<{
        sql: string;
        type: string;
        keyword: string;
        objectName: string;
        dialect: SqlDialect;
        startLine: number;
        endLine: number;
    }> = [];

    // Helper to flush pending session commands as a single merged result
    const flushSessionCommands = () => {
        if (pendingSessionCommands.length === 0) {return;}

        const mergedResult = createMergedSessionResult(
            pendingSessionCommands.map(c => ({ sql: c.sql, type: c.type, description: c.description })),
            pendingSessionCommands[0].dialect
        );

        // Get line range for tracking (absolute lines in original file)
        const absoluteStartLine = pendingSessionCommands[0].startLine;
        const absoluteEndLine = pendingSessionCommands[pendingSessionCommands.length - 1].endLine;

        anchorMergedResultLines(mergedResult, absoluteStartLine, absoluteEndLine);
        queries.push(mergedResult);
        queryLineRanges.push({ startLine: absoluteStartLine, endLine: absoluteEndLine });

        pendingSessionCommands = [];
    };

    // Helper to flush pending DDL commands as a single merged result
    const flushDdlCommands = () => {
        if (pendingDdlCommands.length === 0) {return;}

        const mergedResult = createMergedDdlResult(
            pendingDdlCommands.map(c => ({ sql: c.sql, type: c.type, keyword: c.keyword, objectName: c.objectName })),
            pendingDdlCommands[0].dialect
        );

        // Get line range for tracking (absolute lines in original file)
        const absoluteStartLine = pendingDdlCommands[0].startLine;
        const absoluteEndLine = pendingDdlCommands[pendingDdlCommands.length - 1].endLine;

        anchorMergedResultLines(mergedResult, absoluteStartLine, absoluteEndLine);
        queries.push(mergedResult);
        queryLineRanges.push({ startLine: absoluteStartLine, endLine: absoluteEndLine });

        pendingDdlCommands = [];
    };

    /**
     * Merged session/DDL results number their node from the combined SQL text.
     * Anchor it to the file lines the merged commands occupy so click-to-source
     * and cursor-follow land on the commands instead of line 1.
     */
    const anchorMergedResultLines = (result: ParseResult, startLine: number, endLine: number): void => {
        applyLineOffsetToResult(result, startLine - 1);
        for (const node of result.nodes) {
            if (node.endLine) {
                node.endLine = Math.max(node.startLine ?? startLine, endLine);
            }
        }
    };

    const countLines = (text: string): number => {
        let count = 1;
        for (let i = 0; i < text.length; i++) {
            if (text.charCodeAt(i) === 10) { // '\n'
                count++;
            }
        }
        return count;
    };

    for (const { sql: stmt, start: stmtStartOffset } of statements) {
        const statementDialect = extractLeadingCommentDialect(stmt) || dialect;
        const stmtLineCount = countLines(stmt);
        const stmtStartLine = countStartsAtOrBefore(lineStarts, stmtStartOffset);

        const stmtEndLine = stmtStartLine + stmtLineCount - 1;

        // Check if this is a session command
        const sessionInfo = getSessionCommandInfo(stmt, statementDialect);

        if (sessionInfo) {
            if (pendingSessionCommands.length > 0 && pendingSessionCommands[0].dialect !== statementDialect) {
                flushSessionCommands();
            }

            // Calculate actual start line by counting lines in leading comments
            const strippedSql = stripLeadingComments(stmt);
            const strippedLineCount = countLines(strippedSql);
            const leadingLinesCount = Math.max(0, stmtLineCount - strippedLineCount);
            const actualStartLine = stmtStartLine + leadingLinesCount;

            // Add to pending session commands (store stripped SQL without leading comments)
            pendingSessionCommands.push({
                sql: strippedSql,
                type: sessionInfo.type,
                description: sessionInfo.description,
                dialect: statementDialect,
                startLine: actualStartLine,
                endLine: stmtEndLine,
            });
        } else {
            // Flush any pending session commands before processing a regular statement
            flushSessionCommands();

            // Check if DDL combining is enabled and this is a DDL statement
            const ddlInfo = options.combineDdlStatements ? getDdlStatementInfo(stmt) : null;

            if (ddlInfo) {
                if (pendingDdlCommands.length > 0 && pendingDdlCommands[0].dialect !== statementDialect) {
                    flushDdlCommands();
                }

                // Calculate actual start line by counting lines in leading comments
                const strippedSql = stripLeadingComments(stmt);
                const strippedLineCount = countLines(strippedSql);
                const leadingLinesCount = Math.max(0, stmtLineCount - strippedLineCount);
                const actualStartLine = stmtStartLine + leadingLinesCount;

                // Add to pending DDL commands
                pendingDdlCommands.push({
                    sql: strippedSql,
                    type: ddlInfo.type,
                    keyword: ddlInfo.keyword,
                    objectName: ddlInfo.objectName,
                    dialect: statementDialect,
                    startLine: actualStartLine,
                    endLine: stmtEndLine,
                });
            } else {
                // Flush any pending DDL commands before processing a non-DDL statement
                flushDdlCommands();

                // Parse the regular statement
                const result = parseSql(stmt, statementDialect, options);

                // Adjust line numbers by adding the offset
                const lineOffset = stmtStartLine - 1;
                if (result.error) {
                    result.error = offsetErrorLineNumber(result.error, lineOffset);
                }
                applyLineOffsetToResult(result, lineOffset);

                queries.push(result);
                queryLineRanges.push({ startLine: stmtStartLine, endLine: stmtEndLine });
            }
        }
    }

    // Flush any remaining session commands at the end
    flushSessionCommands();

    // Flush any remaining DDL commands at the end
    flushDdlCommands();

    // Calculate total stats
    // For tables, count unique tables across all queries (not sum, as same table in multiple queries should count as 1)
    const allUniqueTables = new Set<string>();
    for (const q of queries) {
        if (q.tableUsage) {
            q.tableUsage.forEach((_count, tableName) => {
                allUniqueTables.add(tableName);
            });
        }
    }

    const totalStats: QueryStats = {
        tables: allUniqueTables.size, // Use unique table count
        joins: 0,
        subqueries: 0,
        ctes: 0,
        aggregations: 0,
        windowFunctions: 0,
        unions: 0,
        conditions: 0,
        complexity: 'Simple',
        complexityScore: 0
    };

    for (const q of queries) {
        // Don't add tables here, already counted above
        totalStats.joins += q.stats.joins;
        totalStats.subqueries += q.stats.subqueries;
        totalStats.ctes += q.stats.ctes;
        totalStats.aggregations += q.stats.aggregations;
        totalStats.windowFunctions += q.stats.windowFunctions;
        totalStats.unions += q.stats.unions;
        totalStats.conditions += q.stats.conditions;
        totalStats.complexityScore += q.stats.complexityScore;
    }

    // Determine overall complexity
    const avgScore = queries.length > 0 ? totalStats.complexityScore / queries.length : 0;
    if (avgScore < 5) {
        totalStats.complexity = 'Simple';
    } else if (avgScore < 15) {
        totalStats.complexity = 'Moderate';
    } else if (avgScore < 30) {
        totalStats.complexity = 'Complex';
    } else {
        totalStats.complexity = 'Very Complex';
    }

    // Collect parse errors for partial results tracking
    const parseErrors: ParseError[] = [];
    let successCount = 0;
    let errorCount = 0;

    queries.forEach((query, index) => {
        if (query.error) {
            errorCount++;
            // Extract line number from error message if available (e.g., "at line 5")
            const lineMatch = query.error.match(/line\s+(\d+)/i);
            const columnMatch = query.error.match(/column\s+(\d+)/i);

            parseErrors.push({
                queryIndex: index,
                line: lineMatch ? parseInt(lineMatch[1], 10) : queryLineRanges[index]?.startLine,
                column: columnMatch ? parseInt(columnMatch[1], 10) : undefined,
                message: query.error,
                sql: query.sql.substring(0, 500) + (query.sql.length > 500 ? '...' : '')
            });
        } else {
            successCount++;
        }
    });

    return {
        queries,
        totalStats,
        queryLineRanges,
        parseErrors: parseErrors.length > 0 ? parseErrors : undefined,
        successCount,
        errorCount
    };
}

// Extract line numbers for SQL keywords
function getLeadingKeyword(sql: string): string | null {
    const stripped = stripLeadingComments(sql);
    const match = stripped.match(/^\s*([A-Za-z_]+)/);
    return match ? match[1].toUpperCase() : null;
}

interface ParseErrorLocation {
    line: number;
    column?: number;
}

function getLineColumnFromOffset(sql: string, offset: number): ParseErrorLocation {
    const safeOffset = Math.max(0, Math.min(offset, sql.length));
    const before = sql.slice(0, safeOffset);
    const line = before.split('\n').length;
    const lastNewline = before.lastIndexOf('\n');
    const column = safeOffset - lastNewline;
    return { line, column };
}

function inferErrorOffsetFromToken(sql: string, token: string): number | null {
    const trimmed = token.trim();
    if (!trimmed) {
        return null;
    }

    const isWordToken = /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed);
    if (isWordToken) {
        const pattern = trimmed.length === 1
            ? new RegExp(`\\b${escapeRegex(trimmed)}[A-Za-z0-9_]*\\b`, 'i')
            : new RegExp(`\\b${escapeRegex(trimmed)}\\b`, 'i');
        const wordMatch = pattern.exec(sql);
        if (wordMatch && typeof wordMatch.index === 'number') {
            return wordMatch.index;
        }
    }

    const directIndex = sql.toUpperCase().indexOf(trimmed.toUpperCase());
    return directIndex >= 0 ? directIndex : null;
}

function extractParseErrorLocation(
    err: unknown,
    originalError: string,
    sql: string,
    syntaxHint: string | null,
    preferTokenLocation: boolean = false
): ParseErrorLocation | null {
    const errorObj = err as any;

    if (preferTokenLocation && syntaxHint) {
        const inferredOffset = inferErrorOffsetFromToken(sql, syntaxHint);
        if (inferredOffset !== null) {
            return getLineColumnFromOffset(sql, inferredOffset);
        }
    }

    const structuredLocation = errorObj?.location?.start;
    if (structuredLocation && typeof structuredLocation.line === 'number') {
        return {
            line: structuredLocation.line,
            column: typeof structuredLocation.column === 'number' ? structuredLocation.column : undefined,
        };
    }

    const hashLocation = errorObj?.hash?.loc;
    if (hashLocation && typeof hashLocation.first_line === 'number') {
        return {
            line: hashLocation.first_line,
            column: typeof hashLocation.first_column === 'number' ? hashLocation.first_column : undefined,
        };
    }

    if (typeof errorObj?.lineNumber === 'number') {
        return {
            line: errorObj.lineNumber,
            column: typeof errorObj?.columnNumber === 'number' ? errorObj.columnNumber : undefined,
        };
    }

    const lineInfoMatch = originalError.match(/(?:line\s+|at\s+line\s+)(\d+)/i);
    if (lineInfoMatch) {
        const line = parseInt(lineInfoMatch[1], 10);
        const colInfoMatch = originalError.match(/(?:column\s+|col\s+)(\d+)/i);
        const column = colInfoMatch ? parseInt(colInfoMatch[1], 10) : undefined;
        return { line, column };
    }

    if (syntaxHint) {
        const inferredOffset = inferErrorOffsetFromToken(sql, syntaxHint);
        if (inferredOffset !== null) {
            return getLineColumnFromOffset(sql, inferredOffset);
        }
    }

    return null;
}

function formatErrorLocationPrefix(location: ParseErrorLocation | null): string {
    if (!location) {
        return '';
    }
    return `Line ${location.line}${location.column ? `, column ${location.column}` : ''}`;
}

function offsetErrorLineNumber(message: string, lineOffset: number): string {
    if (lineOffset <= 0) {
        return message;
    }

    const prefixMatch = message.match(/^Line\s+(\d+)(,\s*column\s+\d+)?\s*:\s*/i);
    if (!prefixMatch) {
        return message;
    }

    const relativeLine = parseInt(prefixMatch[1], 10);
    if (!Number.isFinite(relativeLine)) {
        return message;
    }

    const absoluteLine = relativeLine + lineOffset;
    const columnPart = prefixMatch[2] || '';
    const remainder = message.slice(prefixMatch[0].length);
    return `Line ${absoluteLine}${columnPart}: ${remainder}`;
}

function getReturningColumns(stmt: any): string[] {
    if (!stmt?.returning || !Array.isArray(stmt.returning.columns)) {
        return [];
    }

    return Array.from(new Set(stmt.returning.columns
        .map((column: any) => {
            const alias = typeof column?.as === 'string' ? column.as.trim() : '';
            if (alias) {
                return alias;
            }
            const expr = column?.expr || column;
            return getAstString(expr)?.trim() || '';
        })
        .filter(Boolean)
        .map((value: string) => value.replace(/\s+/g, ' '))));
}

function applyReturningDetails(stmt: any, rootNode: FlowNode | undefined): void {
    if (!rootNode) {
        return;
    }

    const returningColumns = getReturningColumns(stmt);
    if (returningColumns.length === 0) {
        return;
    }

    const detail = `RETURNING: ${returningColumns.join(', ')}`;
    rootNode.description = rootNode.description
        ? `${rootNode.description} | ${detail}`
        : detail;
    rootNode.details = [...(rootNode.details || []), detail];
}

function isDebugLoggingEnabled(): boolean {
    return typeof window !== 'undefined' && Boolean((window as any).debugLogging);
}

function normalizeAstFunctionName(name: any): string | null {
    if (typeof name === 'string') {
        return name.toUpperCase();
    }
    if (typeof name?.name === 'string') {
        return String(name.name).toUpperCase();
    }
    if (Array.isArray(name?.name) && name.name.length > 0) {
        const firstName = name.name[0]?.value;
        return typeof firstName === 'string' ? firstName.toUpperCase() : null;
    }
    if (typeof name?.value === 'string') {
        return name.value.toUpperCase();
    }
    return null;
}

function visitSelectStatements(node: any, visit: (stmt: any) => void, seen = new Set<any>()): void {
    if (!node || typeof node !== 'object' || seen.has(node)) {
        return;
    }

    seen.add(node);

    if (Array.isArray(node)) {
        for (const item of node) {
            visitSelectStatements(item, visit, seen);
        }
        return;
    }

    if (node.type === 'select' && Array.isArray(node.columns)) {
        visit(node);
    }

    for (const value of Object.values(node)) {
        if (value && typeof value === 'object') {
            visitSelectStatements(value, visit, seen);
        }
    }
}

function restorePostgresCompatibilityWindowFunctionNames(
    ast: any,
    rewrites: Array<{ alias: string | null; originalName: string; replacementName: string }>
): void {
    if (!rewrites.length) {
        return;
    }

    const remaining = rewrites.map(rewrite => ({ ...rewrite, used: false }));
    visitSelectStatements(ast, stmt => {
        for (const column of stmt.columns || []) {
            const expr = column?.expr;
            if (!expr?.over) {
                continue;
            }

            const currentName = normalizeAstFunctionName(expr.name);
            if (!currentName) {
                continue;
            }

            const alias = typeof column.as === 'string' ? column.as : null;
            const rewrite = remaining.find(entry =>
                !entry.used
                && entry.replacementName === currentName
                && (entry.alias === null || entry.alias === alias)
            );
            if (!rewrite) {
                continue;
            }

            expr.name = rewrite.originalName;
            rewrite.used = true;
        }
    });
}

function tryParsePostgresWindowCompatibilityAstFallback(
    parser: Parser,
    sql: string,
    dialect: SqlDialect,
    context: ParserContext
): any | null {
    if (dialect !== 'PostgreSQL') {
        return null;
    }

    const keyword = getLeadingKeyword(sql);
    if (keyword !== 'SELECT' && keyword !== 'WITH') {
        return null;
    }

    const compatibilityRewrite = rewriteUnsupportedPostgresWindowFunctionsForCompatibility(sql, dialect);
    if (!compatibilityRewrite) {
        return null;
    }

    try {
        const ast = astifySql(parser, compatibilityRewrite.sql, 'PostgreSQL');
        restorePostgresCompatibilityWindowFunctionNames(ast, compatibilityRewrite.rewrites);
        pushHintOnce(context, {
            type: 'info',
            message: 'Retried PostgreSQL parse with compatibility rewrites for unsupported window functions',
            suggestion: 'Window functions like PERCENT_RANK, CUME_DIST, and STDDEV variants were parsed through a compatibility rewrite, but their original names are preserved in the visualization.',
            category: 'best-practice',
            severity: 'low',
        });
        return ast;
    } catch (e) {
        if (isDebugLoggingEnabled()) {
            console.debug('[sqlParser] PostgreSQL window compatibility parse failed:', e);
        }
        return null;
    }
}

function tryParseDialectProxyAstFallback(parser: Parser, sql: string, dialect: SqlDialect): any | null {
    const keyword = getLeadingKeyword(sql);
    if (!keyword) {
        return null;
    }

    let proxyDialect: SqlDialect | null = null;
    const commentStripped = stripSqlComments(sql);

    // node-sql-parser has incomplete Snowflake grammar for some DML (notably DELETE ... WHERE).
    // Databricks parses through the same grammar after its rewrites.
    if ((dialect === 'Snowflake' || dialect === 'Databricks') && ['DELETE', 'MERGE'].includes(keyword)) {
        proxyDialect = 'PostgreSQL';
    }

    // Redshift shares PostgreSQL structure for most generic DDL, but the bundled
    // Redshift grammar still rejects some CREATE/ALTER/DROP/TRUNCATE forms.
    if (dialect === 'Redshift' && ['CREATE', 'ALTER', 'DROP', 'TRUNCATE'].includes(keyword)) {
        proxyDialect = 'PostgreSQL';
    }

    // SQLite ON CONFLICT is structurally close to PostgreSQL, but the bundled SQLite grammar
    // still rejects it. Parse it through PostgreSQL so the insert/upsert processor can model it.
    if (dialect === 'SQLite' && keyword === 'INSERT' && /\bON\s+CONFLICT\b/i.test(commentStripped)) {
        proxyDialect = 'PostgreSQL';
    }

    if (!proxyDialect) {
        return null;
    }

    try {
        return astifySql(parser, sql, proxyDialect);
    } catch (e) {
        if (isDebugLoggingEnabled()) {
            console.debug('[sqlParser] AST parse failed:', e);
        }
        return null;
    }
}

function tryParseMergeCompatibility(sql: string, dialect: SqlDialect): ParseResult | null {
    const result = tryParseCompatibleMergeStatement(sql, dialect);
    if (!result) {
        return null;
    }
    layoutGraph(result.nodes, result.edges);
    assignLineNumbers(result.nodes, sql, result.edges);
    return result;
}

function selectRetryDialectOnParseFailure(
    sql: string,
    currentDialect: SqlDialect
): { retryDialect: SqlDialect | null; detection: DialectDetectionResult } {
    const detection = detectDialect(sql);

    if (detection.dialect && detection.dialect !== currentDialect) {
        return { retryDialect: detection.dialect, detection };
    }

    // For low-confidence detections, allow a retry when there is a clear top score.
    // This helps recover from common dialect mismatches without forcing auto-switch in UI.
    const ranked = rankDialectScores(detection.scores);
    const top = ranked[0];
    const secondScore = ranked[1]?.score ?? 0;

    if (!top || top.dialect === currentDialect) {
        return { retryDialect: null, detection };
    }

    if (top.score >= 2 && top.score > secondScore) {
        return { retryDialect: top.dialect, detection };
    }

    return { retryDialect: null, detection };
}

function pushHintOnce(context: ParserContext, hint: OptimizationHint): void {
    const exists = context.hints.some(existing =>
        existing.type === hint.type
        && existing.message === hint.message
        && existing.category === hint.category
    );
    if (exists) {
        return;
    }
    context.hints.push(hint);
}

function applyParserCompatibilityPreprocessing(
    sql: string,
    dialect: SqlDialect,
    context: ParserContext
): string {
    let transformedSql = sql;

    if (dialect === 'Databricks') {
        const databricks = rewriteDatabricksSyntax(transformedSql);
        transformedSql = databricks.sql;
        if (databricks.features.length > 0) {
            pushHintOnce(context, {
                type: 'info',
                message: `Rewrote Databricks syntax for parser compatibility: ${databricks.features.join(', ')}`,
                suggestion: 'Tables, joins and write targets are preserved. Storage options, sampling and time travel are not part of the graph; time travel is listed on the table node.',
                category: 'best-practice',
                severity: 'low',
            });
        }
    }

    const { rewritten: jinjaRewrittenSql, hadJinja } = preprocessJinjaTemplates(transformedSql);
    if (hadJinja) {
        transformedSql = jinjaRewrittenSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'DBT/Jinja templates detected and simplified for visualization',
            suggestion: 'Template expressions like {{ ref() }} and {{ source() }} were simplified to parser-friendly identifiers. Conditional blocks keep only the first branch, and other expressions become placeholders.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const hoistedSql = hoistNestedCtes(transformedSql);
    if (hoistedSql !== null) {
        transformedSql = hoistedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Hoisted nested CTE(s) from subquery to top level for parser compatibility',
            suggestion: 'Nested WITH inside FROM (...) is valid in some dialects but unsupported by the parser. The query was automatically rewritten.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const postgresPreprocessedSql = preprocessPostgresSyntax(transformedSql, dialect);
    if (postgresPreprocessedSql !== null) {
        transformedSql = postgresPreprocessedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Rewrote PostgreSQL-specific syntax (AT TIME ZONE, type-prefixed literals) for parser compatibility',
            suggestion: 'Constructs like AT TIME ZONE and timestamptz literals are valid in PostgreSQL-derived dialects but unsupported by the parser. They were automatically simplified.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const transactSqlPreprocessedSql = preprocessTransactSqlSyntax(transformedSql, dialect);
    if (transactSqlPreprocessedSql !== null) {
        transformedSql = transactSqlPreprocessedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Rewrote SQL Server-specific syntax (AT TIME ZONE, TRY_CAST, OPENJSON WITH) for parser compatibility',
            suggestion: 'SQL Server constructs like AT TIME ZONE, TRY_CAST, and OPENJSON WITH schema clauses are valid in TransactSQL but unsupported by the parser. They were automatically simplified for visualization.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    transformedSql = normalizeSelectIntoTargets(transformedSql, dialect) ?? transformedSql;

    const redshiftPreprocessedSql = preprocessRedshiftSyntax(transformedSql, dialect);
    if (redshiftPreprocessedSql !== null) {
        transformedSql = redshiftPreprocessedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Rewrote Redshift-specific syntax (SELECT INTO, late-binding views, CTAS physical options) for parser compatibility',
            suggestion: 'Redshift-specific constructs were automatically simplified for visualization. SELECT INTO is modeled as CTAS, WITH NO SCHEMA BINDING is stripped from views, and CTAS physical options are normalized before parsing.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const tempTablePreprocessedSql = preprocessHashTempTableIdentifiers(transformedSql, dialect);
    if (tempTablePreprocessedSql !== null) {
        transformedSql = tempTablePreprocessedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Quoted #temp table identifiers for parser compatibility',
            suggestion: 'Redshift and SQL Server temp-table names like #temp/##temp were rewritten as quoted identifiers so DDL and DML can be visualized correctly.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const redshiftTypesPreprocessedSql = preprocessRedshiftTypes(transformedSql, dialect);
    if (redshiftTypesPreprocessedSql !== null) {
        transformedSql = redshiftTypesPreprocessedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Rewrote Redshift-specific data types for parser compatibility',
            suggestion: 'Redshift-native DDL types like SUPER and HLLSKETCH were simplified so table definitions remain visualizable.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const groupingSetsRewrittenSql = rewriteGroupingSets(transformedSql);
    if (groupingSetsRewrittenSql !== null) {
        transformedSql = groupingSetsRewrittenSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Rewrote GROUPING SETS for parser compatibility',
            suggestion: 'GROUPING SETS is valid SQL but unsupported by the parser. It was flattened to a standard GROUP BY list for visualization.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const oraclePreprocessedSql = preprocessOracleSyntax(transformedSql, dialect);
    if (oraclePreprocessedSql !== null) {
        transformedSql = oraclePreprocessedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Rewrote Oracle-specific syntax ((+) joins, MINUS, CONNECT BY, PIVOT, FLASHBACK, MODEL, extended CAST, CREATE TABLE storage/type options) for parser compatibility',
            suggestion: 'Oracle-specific constructs were automatically simplified for visualization. Hierarchical queries (CONNECT BY), PIVOT/UNPIVOT, flashback queries, MODEL clauses, extended CAST format arguments, and CREATE TABLE physical/type syntax are rewritten for parser compatibility.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    if (dialect === 'Oracle' && hasOracleHints(sql)) {
        pushHintOnce(context, {
            type: 'info',
            message: 'Oracle optimizer hints detected',
            suggestion: 'Optimizer hints (/*+ ... */) are preserved in the SQL but do not affect the visualization.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const filterStrippedSql = stripFilterClauses(transformedSql);
    if (filterStrippedSql !== null) {
        transformedSql = filterStrippedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Stripped FILTER (WHERE ...) clauses for parser compatibility',
            suggestion: 'FILTER clauses on aggregate/window functions are valid SQL but unsupported by the parser. They were removed for visualization.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const snowflakePreprocessedSql = preprocessSnowflakeSyntax(transformedSql, dialect);
    if (snowflakePreprocessedSql !== null) {
        transformedSql = snowflakePreprocessedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Rewrote Snowflake-specific syntax (QUALIFY, IFF, trailing commas, :: casts) for parser compatibility',
            suggestion: 'Snowflake-specific constructs were automatically simplified for visualization.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const collapsedSnowflakePathSql = collapseSnowflakePaths(transformedSql, dialect);
    if (collapsedSnowflakePathSql !== null) {
        transformedSql = collapsedSnowflakePathSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Collapsed deep Snowflake path expressions for parser compatibility',
            suggestion: 'Snowflake paths with 3+ levels were reduced to 2 levels for structural parsing while preserving casts.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    const teradataPreprocessedSql = preprocessTeradataSyntax(transformedSql, dialect);
    if (teradataPreprocessedSql !== null) {
        transformedSql = teradataPreprocessedSql;
        pushHintOnce(context, {
            type: 'info',
            message: 'Rewrote Teradata-specific syntax (SEL, VOLATILE, MULTISET/SET, PRIMARY INDEX, QUALIFY, SAMPLE, LOCKING) for parser compatibility',
            suggestion: 'Teradata-specific constructs were automatically simplified for visualization.',
            category: 'best-practice',
            severity: 'low',
        });
    }

    return transformedSql;
}

export function parseSql(sql: string, dialect: SqlDialect = 'MySQL', options: ParseOptions = {}): ParseResult {
    // Masking helpers used throughout parsing (DML/MERGE statement handlers,
    // hints, regex fallback) apply this dialect's `#` comment rule.
    return withSqlDialectLexing(dialect, () => parseSqlForDialect(sql, dialect, options));
}

function parseSqlForDialect(sql: string, dialect: SqlDialect, options: ParseOptions): ParseResult {
    // Keep the source text as the public result payload. Compatibility rewrites
    // below are parser implementation details and must never replace the SQL
    // shown, copied, pinned, or compared by the webview.
    const originalSql = sql;
    const context = createFreshContext(dialect);
    const nodes: FlowNode[] = [];
    const edges: FlowEdge[] = [];

    if (!sql || !sql.trim()) {
        return { nodes, edges, stats: context.stats, hints: context.hints, sql, columnLineage: [], tableUsage: new Map(), error: 'No SQL provided' };
    }
    if (dialect === 'TransactSQL' && getSqlServerProcedureBodyStart(sql) !== null) {
        context.hints.push({ type: 'info', message: 'Showing the procedure body as static data flow',
            suggestion: 'These dependencies describe the procedure body. Creating the procedure does not execute its data statements.',
            category: 'best-practice', severity: 'low' });
    }

    const bulkResult = tryParseBulkDataStatement({
        context,
        sql,
        genId: (prefix) => genId(context, prefix),
        processSelect,
    });
    if (bulkResult) {
        layoutGraph(bulkResult.nodes, bulkResult.edges);
        assignLineNumbers(bulkResult.nodes, sql, bulkResult.edges);
        return bulkResult;
    }

    const warehouseDdlResult = tryParseWarehouseDdlStatement({
        context,
        sql,
        genId: (prefix) => genId(context, prefix),
        processSelect,
    });
    if (warehouseDdlResult) {
        layoutGraph(warehouseDdlResult.nodes, warehouseDdlResult.edges);
        assignLineNumbers(warehouseDdlResult.nodes, sql, warehouseDdlResult.edges);
        return warehouseDdlResult;
    }

    // Check if this is a session/utility command that node-sql-parser doesn't support
    const sessionResult = tryParseSessionCommand(context, sql, (prefix) => genId(context, prefix));
    if (sessionResult) {
        return sessionResult;
    }

    const mergeCompatibilityResult = tryParseMergeCompatibility(sql, dialect);
    if (mergeCompatibilityResult) {
        return mergeCompatibilityResult;
    }

    const deleteCompatibilityResult = tryParseCompatibleDeleteStatement({
        context,
        sql,
        genId: (prefix) => genId(context, prefix),
        processSelect,
        parseSql,
    });
    if (deleteCompatibilityResult) {
        layoutGraph(deleteCompatibilityResult.nodes, deleteCompatibilityResult.edges);
        assignLineNumbers(deleteCompatibilityResult.nodes, sql, deleteCompatibilityResult.edges);
        return deleteCompatibilityResult;
    }

    const updateCompatibilityResult = tryParseCompatibleUpdateStatement({
        context,
        sql,
        genId: (prefix) => genId(context, prefix),
        parseSql,
    });
    if (updateCompatibilityResult) {
        layoutGraph(updateCompatibilityResult.nodes, updateCompatibilityResult.edges);
        assignLineNumbers(updateCompatibilityResult.nodes, sql, updateCompatibilityResult.edges);
        return updateCompatibilityResult;
    }

    const oracleInsertCompatibilityResult = tryParseCompatibleOracleInsertStatement({
        context,
        sql,
        genId: (prefix) => genId(context, prefix),
        processSelect,
    });
    if (oracleInsertCompatibilityResult) {
        layoutGraph(oracleInsertCompatibilityResult.nodes, oracleInsertCompatibilityResult.edges);
        assignLineNumbers(oracleInsertCompatibilityResult.nodes, sql, oracleInsertCompatibilityResult.edges);
        return oracleInsertCompatibilityResult;
    }

    const unsafeCteReason = getUnsafeNestedCteReason(sql);
    if (unsafeCteReason) {
        const fallback = regexFallbackParse(sql, dialect);
        fallback.sql = originalSql;
        fallback.hints.unshift({type: 'warning', message: unsafeCteReason, suggestion: 'Showing partial analysis. Flatten nested WITH clauses or give scoped CTEs distinct names, then verify the result.', category: 'best-practice', severity: 'high'});
        layoutGraph(fallback.nodes, fallback.edges);
        assignLineNumbers(fallback.nodes, originalSql, fallback.edges);
        return fallback;
    }
    sql = applyParserCompatibilityPreprocessing(sql, dialect, context);

    const parser = new Parser();

    try {
        let ast: any;
        let effectiveDialect = dialect;
        let parsedSql = sql;

        const parseWithDialect = (targetDialect: SqlDialect, sqlText: string = sql): any => {
            // Unsupported dialects use an existing grammar with their own identifier semantics.
            const parserDialect = getParserGrammar(targetDialect);
            try {
                const parsed = astifySql(parser, sqlText, parserDialect);
                parsedSql = sqlText;
                return parsed;
            } catch (parseError) {
                const postgresWindowCompatibilityAst = tryParsePostgresWindowCompatibilityAstFallback(
                    parser,
                    sqlText,
                    targetDialect,
                    context
                );
                if (postgresWindowCompatibilityAst) {
                    return postgresWindowCompatibilityAst;
                }
                const fallbackAst = tryParseDialectProxyAstFallback(parser, sqlText, targetDialect);
                if (!fallbackAst) {
                    throw parseError;
                }
                return fallbackAst;
            }
        };

        // Timeout protection: measure parse duration and warn/fallback if too slow
        const parseStartTime = Date.now();
        try {
            ast = parseWithDialect(dialect);
        } catch (primaryParseError) {
            if (options.allowDialectFallback === false) {
                throw primaryParseError;
            }
            const { retryDialect } = selectRetryDialectOnParseFailure(sql, dialect);
            if (!retryDialect) {
                throw primaryParseError;
            }

            try {
                const retrySql = applyParserCompatibilityPreprocessing(sql, retryDialect, context);

                ast = parseWithDialect(retryDialect, retrySql);
                effectiveDialect = retryDialect;
                context.dialect = retryDialect;
                context.hints.push({
                    type: 'info',
                    message: `Auto-retried parse with ${retryDialect} dialect after ${dialect} parse failure`,
                    suggestion: 'If this dialect is expected, switch the parser dialect in the toolbar for consistent parsing.',
                    category: 'best-practice',
                    severity: 'low',
                });
            } catch (retryErr) {
                if (isDebugLoggingEnabled()) {
                    console.debug(`[sqlParser] Dialect retry with ${retryDialect} also failed:`, retryErr);
                }
                throw primaryParseError;
            }
        }

        const parseDurationMs = Date.now() - parseStartTime;

        // If parsing exceeded the timeout, fall back to regex parser for a lighter result
        if (parseDurationMs > PARSE_TIMEOUT_MS) {
            const timeoutHint = {
                type: 'warning' as const,
                message: `Query parsing took ${(parseDurationMs / 1000).toFixed(1)}s — exceeded ${(PARSE_TIMEOUT_MS / 1000).toFixed(0)}s timeout`,
                suggestion: 'Consider simplifying this query or breaking it into smaller parts. The regex fallback parser was used instead.',
                category: 'performance' as const,
                severity: 'high' as const,
            };
            // Return regex fallback with the timeout hint merged in
            const fallbackResult = regexFallbackParse(sql, dialect);
            fallbackResult.sql = originalSql;
            fallbackResult.hints.unshift(timeoutHint);
            layoutGraph(fallbackResult.nodes, fallbackResult.edges);
            assignLineNumbers(fallbackResult.nodes, originalSql, fallbackResult.edges);
            return fallbackResult;
        }

        // Warn if parsing approached the timeout (>70% of limit)
        if (parseDurationMs > PARSE_TIMEOUT_MS * 0.7) {
            context.hints.push({
                type: 'warning',
                message: `Query parsing took ${(parseDurationMs / 1000).toFixed(1)}s — approaching ${(PARSE_TIMEOUT_MS / 1000).toFixed(0)}s timeout limit`,
                suggestion: 'Consider simplifying this query or breaking it into smaller parts for better performance.',
                category: 'performance',
                severity: 'medium',
            });
        }
        const statements = (Array.isArray(ast) ? ast : [ast]).filter(Boolean);
        prepareSqlAst(statements, parsedSql, effectiveDialect);
        // Annotation scopes follow the SELECT order after Jinja and CTE hoisting.
        let databricksAnnotations = null;
        if (effectiveDialect === 'Databricks') {
            const annotationSource = preprocessJinjaTemplates(normalizeDatabricksIdentifiers(originalSql)).rewritten;
            databricksAnnotations = collectDatabricksAnnotations(hoistNestedCtes(annotationSource) ?? annotationSource, originalSql);
        }
        if (databricksAnnotations) { restoreDatabricksAst(statements, databricksAnnotations); }

        for (const stmt of statements) {
            processStatement(context, stmt, nodes, edges);
        }
        if (nodes.length === 0 && statements.length > 0) {
            throw new Error('The parser returned an unsupported statement shape; showing partial analysis');
        }
        if (databricksAnnotations) { annotateDatabricksNodes(nodes, databricksAnnotations); }

        // Calculate complexity
        calculateComplexity(context);

        // Generate optimization hints
        generateHints(context, statements[0]);

        // Detect dialect-specific syntax patterns
        detectDialectSpecificSyntax(context, originalSql, effectiveDialect);

        // Detect advanced issues (unused CTEs, dead columns, etc.)
        detectAdvancedIssues(context, nodes, originalSql, edges);

        // Calculate enhanced complexity metrics
        calculateEnhancedMetrics(context, nodes, edges);

        // Extract the inner SELECT from DDL statements (CREATE/REPLACE VIEW, CREATE TABLE AS SELECT)
        // so column lineage and performance analysis can operate on the SELECT's structure
        let innerSelectStmt = getDeclarationQuery(statements[0]) ?? statements[0];
        if (innerSelectStmt && innerSelectStmt.type?.toLowerCase() === 'create') {
            if (innerSelectStmt.select) {
                innerSelectStmt = innerSelectStmt.select;
            } else if (innerSelectStmt.query_expr) {
                innerSelectStmt = innerSelectStmt.query_expr;
            } else if (innerSelectStmt.as && typeof innerSelectStmt.as === 'object') {
                innerSelectStmt = innerSelectStmt.as;
            }
        }

        // Phase 3: Static performance analysis
        // Pass existing hints so performance analyzer can merge overlapping hints
        // (e.g., duplicate subquery hints + repeated table scan hints)
        if (statements[0]) {
            const perfAnalysis = analyzePerformance(innerSelectStmt, nodes, edges, context.tableUsageMap, context.hints);
            context.hints.push(...perfAnalysis.hints);

            // Filter out hints that were merged into performance hints
            // (marked with _merged flag by detectRepeatedScans)
            const mergedCount = context.hints.filter(h => (h as any)._merged).length;
            if (mergedCount > 0) {
                context.hints = context.hints.filter(h => !(h as any)._merged);
            }
        }

        // Calculate performance score after all hints are collected (0-100, higher is better)
        const perfHints = context.hints.filter(h => h.category === 'performance');
        if (perfHints.length > 0) {
            const highSeverityCount = perfHints.filter(h => h.severity === 'high').length;
            const mediumSeverityCount = perfHints.filter(h => h.severity === 'medium').length;
            const lowSeverityCount = perfHints.filter(h => h.severity === 'low').length;

            // Start with 100 and deduct points for issues
            let score = 100;
            score -= highSeverityCount * 15;  // High severity issues cost 15 points
            score -= mediumSeverityCount * 8; // Medium severity issues cost 8 points
            score -= lowSeverityCount * 3;    // Low severity issues cost 3 points

            context.stats.performanceScore = Math.max(0, Math.min(100, Math.round(score)));
            context.stats.performanceIssues = perfHints.length;
        } else {
            context.stats.performanceScore = 100;
            context.stats.performanceIssues = 0;
        }

        // Use dagre for layout
        layoutGraph(nodes, edges);

        // Assign line numbers to nodes for editor sync
        assignLineNumbers(nodes, originalSql, edges, context.dialect);

        // Extract column lineage
        const columnLineage = extractColumnLineage(innerSelectStmt, nodes, edges, context.dialect);

        // Generate column flows for visualization
        const columnFlows = generateColumnFlows(innerSelectStmt, nodes, edges);

        // Calculate column positions on nodes
        calculateColumnPositions(nodes);

        // Update stats.tables to reflect the actual number of unique tables (including from CTEs and subqueries)
        context.stats.tables = context.tableUsageMap.size;

        // Convert functionsUsed Set to sorted FunctionUsage array
        if (context.functionsUsed.size > 0) {
            context.stats.functionsUsed = Array.from(context.functionsUsed)
                .map(entry => {
                    const [name, category] = entry.split(':');
                    return { name, category: category as import('./types/parser').FunctionCategory };
                })
                .sort((a, b) => a.name.localeCompare(b.name));
        }

        return { nodes, edges, stats: context.stats, hints: context.hints, sql: originalSql, columnLineage, columnFlows, tableUsage: context.tableUsageMap };
    } catch (err) {
        const originalError = err instanceof Error ? err.message : 'Parse error';
        let message = originalError;

        // Enhance error messages with helpful dialect suggestions for common issues
        // This helps users quickly identify when they need to switch SQL dialects
        const syntaxSql = maskStringsAndComments(originalSql).toUpperCase();
        const hasIntervalQuoted = /INTERVAL\s*'[^']+'/i.test(originalSql);
        const selectInParens = /\(\s*SELECT\b/.exec(syntaxSql);
        const setOperatorAfterClose = /\)\s*(?:UNION|INTERSECT|EXCEPT)\b/g;
        setOperatorAfterClose.lastIndex = selectInParens ? selectInParens.index + selectInParens[0].length : 0;
        const hasParenthesizedUnion = !!selectInParens && setOperatorAfterClose.test(syntaxSql);

        // Extract specific syntax issue from error message
        // Parser errors are typically: "Expected X but "Y" found" or "Unexpected token Y"
        // We want to extract what was found (the problematic token)
        const butFoundMatch = originalError.match(/but\s+["']([^"']+)["']\s+found/i);
        const quotedFoundMatch = originalError.match(/["']([^"']+)["']\s+found/i);
        const unexpectedMatch = originalError.match(/unexpected\s+(?:token\s+)?["']?(\w+)["']?/i);
        const syntaxHint = butFoundMatch ? butFoundMatch[1] :
                          (quotedFoundMatch ? quotedFoundMatch[1] :
                          (unexpectedMatch ? unexpectedMatch[1] : null));
        const parseLocation = extractParseErrorLocation(
            err,
            originalError,
            originalSql,
            syntaxHint,
            sql !== originalSql
        );

        // Check for || concatenation operator failure
        const hasPipeConcat = /\|\|/.test(originalSql);

        if (originalError.includes('found') || originalError.includes('Expected')) {
            if (hasPipeConcat && (syntaxHint === '|' || syntaxHint === '||' || originalError.includes('||'))) {
                message = `|| concatenation operator failed to parse in ${context.dialect}. Try PostgreSQL or MySQL dialect which supports || concatenation.`;
            } else if (context.dialect === 'MySQL') {
                // MySQL-specific issues - check in order of likelihood
                if (hasParenthesizedUnion && hasIntervalQuoted) {
                    message = `This query uses PostgreSQL syntax (INTERVAL '...' and parenthesized UNION). Try PostgreSQL dialect.`;
                } else if (hasParenthesizedUnion) {
                    message = `Parenthesized set operations not supported in MySQL. Try PostgreSQL dialect.`;
                } else if (hasIntervalQuoted) {
                    message = `PostgreSQL-style INTERVAL syntax detected. Try PostgreSQL dialect, or use MySQL syntax: INTERVAL 30 DAY.`;
                } else {
                    message = `SQL syntax not recognized by MySQL parser${syntaxHint ? ` (near '${syntaxHint}')` : ''}. Try PostgreSQL dialect (most compatible).`;
                }
            }
            // Check for INTERSECT/EXCEPT which are only supported in MySQL/PostgreSQL
            else if (/\b(?:INTERSECT|EXCEPT)\b/.test(syntaxSql)) {
                const dialectsWithSupport = ['MySQL', 'PostgreSQL'];
                if (!dialectsWithSupport.includes(context.dialect)) {
                    message = `INTERSECT/EXCEPT not supported in ${context.dialect}. Try MySQL or PostgreSQL dialect.`;
                }
            }
            // Check for recursive CTE
            else if (/\bRECURSIVE\b/.test(syntaxSql)
                && !['PostgreSQL', 'MySQL', 'SQLite'].includes(context.dialect)) {
                message = `RECURSIVE CTE not supported in ${context.dialect}. Try PostgreSQL or MySQL dialect.`;
            }
            // Generic parse error - include original error details for better debugging
            else {
                message = `SQL syntax not recognized by ${context.dialect} parser${syntaxHint ? ` (near '${syntaxHint}')` : ''}. Try PostgreSQL dialect (most compatible).`;
            }
        }

        const locationPrefix = formatErrorLocationPrefix(parseLocation);
        if (locationPrefix && !/^Line\s+\d+/i.test(message)) {
            message = `${locationPrefix}: ${message}`;
        }

        // Even when parsing fails, try to detect dialect-specific syntax
        // to provide helpful hints to users
        detectDialectSpecificSyntax(context, originalSql, dialect);

        // If auto-detect is disabled and dialect-specific syntax was found,
        // nudge the user to enable it
        if (options.allowDialectFallback === false) {
            const detectedResult = detectDialect(originalSql);
            if (detectedResult.dialect && detectedResult.dialect !== dialect) {
                context.hints.push({
                    type: 'info',
                    message: 'Dialect auto-detection is disabled',
                    suggestion: `This query looks like ${detectedResult.dialect} but is being parsed as ${dialect}. Enable sqlCrack.autoDetectDialect in Settings for automatic dialect switching.`,
                    category: 'best-practice',
                    severity: 'medium',
                });
            }
        }

        // Instead of returning empty result, use regex fallback parser
        // This gives users a best-effort visualization instead of nothing
        const fallbackResult = regexFallbackParse(sql, dialect);
        fallbackResult.sql = originalSql;

        // Add the original parse error as a hint so users know what went wrong
        fallbackResult.hints.unshift({
            type: 'error',
            message: `Parse error: ${message}`,
            suggestion: 'Showing partial visualization using fallback parser. Some elements may be inaccurate.',
            category: 'best-practice',
            severity: 'high',
        });

        // Merge dialect-specific hints from the parse context (populated by detectDialectSpecificSyntax above)
        fallbackResult.hints.push(...context.hints);

        layoutGraph(fallbackResult.nodes, fallbackResult.edges);
        assignLineNumbers(fallbackResult.nodes, originalSql, fallbackResult.edges);
        return fallbackResult;
    }
}

function processStatement(context: ParserContext, stmt: any, nodes: FlowNode[], edges: FlowEdge[]): string | null {
    if (!stmt || !stmt.type || typeof stmt.type !== 'string') { return null; }

    const previousStatementType = context.statementType;
    context.statementType = stmt.type.toLowerCase();

    try {
        if (context.statementType === 'select') {
            return processSelect(context, stmt, nodes, edges);
        }
        const declaration = getDeclarationQuery(stmt);
        if (declaration) {
            const root = processSelect(context, declaration, nodes, edges);
            const node = nodes.find(node => node.id === root);
            if (node) { node.label = 'DECLARE'; node.description = 'Variable initialization'; }
            return root;
        }

        // For non-SELECT, create a simple representation
        const rootId = genId(context, 'stmt');

        const { label, description, objectName } = getStatementPresentation(stmt, context.statementType);

        const ddlRootId = tryProcessDdlStatement(
            context,
            stmt,
            nodes,
            edges,
            rootId,
            objectName,
            (prefix) => genId(context, prefix),
            processSelect
        );
        if (ddlRootId) {
            return ddlRootId;
        }

        const dmlRootId = tryProcessDmlStatements({
            context,
            stmt,
            nodes,
            edges,
            rootId,
            label,
            description,
            genId: (prefix) => genId(context, prefix),
            processSelect,
            getTableName,
            extractConditions
        });
        if (dmlRootId) {
            applyReturningDetails(stmt, nodes.find(node => node.id === dmlRootId));
            return dmlRootId;
        }

        // Calculate width based on label length
        const labelWidth = Math.min(420, Math.max(160, label.length * 10 + 40));

        nodes.push({
            id: rootId,
            type: 'result',
            label: label,
            description: description,
            x: 0, y: 0, width: labelWidth, height: 60
        });
        applyReturningDetails(stmt, nodes[nodes.length - 1]);

        // Process table for UPDATE/DELETE/INSERT
        // Phase 1 Feature: Read vs Write Differentiation
        // Mark write operations with accessMode and operationType for visual distinction
        if (stmt.table) {
            const tables = context.statementType === 'delete'
                ? resolveDeleteTargetTableNames(stmt, getTableName)
                : (Array.isArray(stmt.table) ? stmt.table : [stmt.table]);
            // Determine operation type and access mode for write operations
            const opType = context.statementType === 'insert'
                ? 'INSERT'
                : context.statementType === 'replace'
                    ? 'REPLACE'
                : context.statementType === 'update'
                    ? 'UPDATE'
                    : context.statementType === 'delete'
                        ? 'DELETE'
                        : context.statementType === 'merge'
                            ? 'MERGE'
                            : context.statementType === 'truncate'
                                ? 'TRUNCATE'
                                : undefined;
            const accessMode: 'write' = 'write';

            // RENAME TABLE reports each target as an [old, new] pair; String()
            // on the pair rendered "[object Object],[object Object]".
            const getTargetNames = (target: any): string[] => {
                if (Array.isArray(target)) {
                    return target.flatMap(getTargetNames);
                }
                const name = typeof target === 'string'
                    ? target
                    : getTableName(target)
                        || (typeof target?.table === 'string' ? target.table : '')
                        || (typeof target?.name === 'string' ? target.name : '');
                return name ? [name] : [];
            };

            for (const t of tables) {
                const targetNames = getTargetNames(t);
                const tableName = targetNames.join(' → ');
                if (!tableName) {
                    continue;
                }
                // stats.tables is recomputed from tableUsageMap once the
                // statement is processed, so record targets there; counting
                // stats.tables directly left simple UPDATE/DELETE/INSERT at 0.
                targetNames.forEach(name => trackTableUsage(context, name));
                const tableId = genId(context, 'table');
                nodes.push({
                    id: tableId,
                    type: 'table',
                    label: tableName,
                    description: 'Target table',
                    accessMode: accessMode,
                    operationType: opType,
                    x: 0, y: 0, width: 140, height: 60
                });
                edges.push({
                    id: genId(context, 'e'),
                    source: tableId,
                    target: rootId
                });
            }
        }

        return rootId;
    } finally {
        context.statementType = previousStatementType;
    }
}

function processSelect(
    context: ParserContext,
    stmt: any,
    nodes: FlowNode[],
    edges: FlowEdge[],
    cteNames: Set<string> = new Set()
): string {
    return processSelectStatement(
        context,
        stmt,
        nodes,
        edges,
        {
            genId: (prefix) => genId(context, prefix),
            processStatement,
            trackTableUsage,
            trackFunctionUsage
        },
        cteNames
    );
}
