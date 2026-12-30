import type { SqlDialect as WebviewSqlDialect } from '../webview/types';
import { maskStringsAndComments, preprocessForParsing } from '../webview/parser/dialects/preprocessing';
import type { Parser } from 'node-sql-parser';
import { blankDatabricksUtilityStatements, markLateralViewColumns, restoreBacktickColumns } from '../webview/parser/dialects/databricks';
import type { LateralViewColumns } from '../webview/parser/dialects/databricks';
import { astifySql, prepareSqlAst } from '../shared/astUtils';
import { blankPostgresOnly, maskSqlServerSessionStatements } from '../shared';

export type SqlDialect = WebviewSqlDialect;

/**
 * Workspace-facing parser preprocessing adapter.
 * Keeps workspace extraction decoupled from webview parser internals.
 */
export function preprocessSqlForWorkspaceParsing(sql: string, dialect: SqlDialect): { sql: string; hadJinja: boolean } {
    // Lineage depends on each CTE's original lexical scope.
    const source = dialect === 'Databricks' ? blankDatabricksUtilityStatements(sql)
        : dialect === 'TransactSQL' ? maskSqlServerSessionStatements(sql)
        : dialect === 'PostgreSQL' ? blankPostgresOnly(sql) : sql;
    return preprocessForParsing(source, dialect, { hoistNestedCtes: false });
}

/**
 * Parse one statement. `backtickIdentifiers` (Databricks) names the columns the
 * rewrite turned into `"name"`, which the proxy grammar reads as strings.
 * `lateralViews` (Databricks) lists the columns LATERAL VIEW clauses generate,
 * which the rewrite leaves looking like base-table columns.
 */
export function parseWorkspaceStatement(
    parser: Parser,
    sql: string,
    database: string,
    backtickIdentifiers?: ReadonlySet<string>,
    lateralViews?: readonly LateralViewColumns[]
): ReturnType<Parser['astify']> {
    const ast = parseWorkspaceStatementAst(parser, sql, database);
    if (backtickIdentifiers?.size) { restoreBacktickColumns(ast, backtickIdentifiers); }
    if (lateralViews?.length) { markLateralViewColumns(ast, lateralViews); }
    return ast;
}

/** Parse compound view bodies separately when the parser's CREATE VIEW grammar rejects them. */
function parseWorkspaceStatementAst(parser: Parser, sql: string, database: string): ReturnType<Parser['astify']> {
    try {
        return prepareSqlAst(astifySql(parser, sql, database), sql, database);
    } catch (originalError) {
        // Match structural tokens only; quoted names, comments and strings may contain AS/UNION.
        const masked = maskStringsAndComments(sql, database);
        // The Snowflake grammar (also used for Databricks) rejects most DELETE
        // statements. Retry with PostgreSQL, as SQL Flow does, but keep the
        // original dialect's identifier semantics.
        if (database === 'snowflake' && /^\s*DELETE\b/i.test(masked)) {
            try {
                return prepareSqlAst(astifySql(parser, sql, 'postgresql'), sql, database);
            } catch {
                throw originalError;
            }
        }
        if (!/^\s*CREATE\s+(?:OR\s+(?:REPLACE|ALTER)\s+)?(?:(?:TEMP(?:ORARY)?|SECURE|RECURSIVE)\s+)*VIEW\b/i.test(masked)) {
            throw originalError;
        }
        const as = /\bAS\b/i.exec(masked);
        if (!as) { throw originalError; }
        try {
            const bodySql = sql.slice(as.index + as[0].length).replace(/;\s*$/, '');
            const body = prepareSqlAst(astifySql(parser, bodySql, database), bodySql, database);
            if (Array.isArray(body) || body.type !== 'select') { throw originalError; }
            const compound = body as unknown as { _next?: unknown; from?: Array<{ join?: string }> };
            if (!compound._next && !compound.from?.some(item => /^(?:UNION|INTERSECT|EXCEPT)(?:\s+(?:ALL|DISTINCT))?$/i.test(item.join || ''))) {
                throw originalError;
            }
            const header = astifySql(parser, sql.slice(0, as.index + as[0].length) + ' SELECT 1', database);
            if (Array.isArray(header) || header.type !== 'create' || header.keyword !== 'view') { throw originalError; }
            return Object.assign(header, { select: body });
        } catch {
            // Unsupported headers, suffixes and malformed queries retain their original warning.
            throw originalError;
        }
    }
}
