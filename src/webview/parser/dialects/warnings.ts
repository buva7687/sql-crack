import type { SqlDialect } from '../../types';
import type { ParserContext } from '../context';
import { getDialectLexingOptions, stripSqlComments } from '../../../shared';
import { detectDialectSyntaxPatterns } from './detection';
import { maskStringsAndComments } from './preprocessing';

function getSwitchDialectAction(dialect: SqlDialect): { label: string; command: string } {
    return {
        label: `Switch to ${dialect}`,
        command: `switchDialect:${dialect}`,
    };
}

/**
 * Detect dialect-specific syntax patterns and add appropriate hints.
 * This helps users identify when they're using syntax that's specific to a certain dialect.
 */
export function detectDialectSpecificSyntax(context: ParserContext, sql: string, currentDialect: SqlDialect): void {
    const strippedSql = stripSqlComments(sql, getDialectLexingOptions(currentDialect));
    const maskedSql = maskStringsAndComments(strippedSql, currentDialect);
    const syntax = detectDialectSyntaxPatterns(strippedSql);

    // These constructs are shared by several engines, so warn only for
    // dialects where the corresponding syntax is not supported.
    const oracleFunctionWarningDialects: SqlDialect[] = ['MySQL', 'MariaDB', 'SQLite', 'TransactSQL'];
    if (oracleFunctionWarningDialects.includes(currentDialect)
        && /\b(?:NVL2?|DECODE)\s*\(/i.test(maskedSql)) {
        context.hints.push({
            type: 'warning',
            message: 'Oracle-compatible functions detected',
            suggestion: 'NVL and Oracle-style DECODE are supported by Oracle, Snowflake, and Redshift. Use the equivalent function for the selected dialect, or switch dialects.',
            category: 'best-practice',
            severity: 'medium',
        });
    }

    if (currentDialect === 'TransactSQL' && /\b[\w$]+\s*->>/.test(maskedSql)) {
        context.hints.push({
            type: 'warning',
            message: 'JSON arrow syntax detected',
            suggestion: 'The ->> operator is used by PostgreSQL and MySQL for JSON extraction. Use JSON_VALUE for SQL Server.',
            category: 'best-practice',
            severity: 'medium',
        });
    }

    const namedArgumentWarningDialects: SqlDialect[] = ['MySQL', 'MariaDB', 'SQLite', 'TransactSQL'];
    if (namedArgumentWarningDialects.includes(currentDialect) && /\b[\w$]+\s*=>/.test(maskedSql)) {
        context.hints.push({
            type: 'warning',
            message: 'Named-argument syntax detected',
            suggestion: 'The => named-argument syntax is used by PostgreSQL, Snowflake, and BigQuery. Check the selected dialect for its argument syntax.',
            category: 'best-practice',
            severity: 'medium',
        });
    }

    const hasSnowflakePathOperator = syntax.hasSnowflakePathOperator;
    const hasFlatten = syntax.hasFlatten;
    // Databricks shares the : path operator.
    if ((hasFlatten || (hasSnowflakePathOperator && currentDialect !== 'Databricks')) && currentDialect !== 'Snowflake') {
        context.hints.push({
            type: 'warning',
            message: 'Snowflake-specific syntax detected',
            suggestion: currentDialect === 'MySQL' || currentDialect === 'PostgreSQL'
                ? 'This query uses Snowflake syntax (e.g., : path operator or FLATTEN). Try Snowflake dialect for full support.'
                : 'This query uses Snowflake-specific syntax. Consider switching to Snowflake dialect.',
            category: 'best-practice',
            severity: 'medium',
            action: getSwitchDialectAction('Snowflake'),
        });
    }

    const hasBigQueryStruct = syntax.hasBigQueryStruct;
    const hasBigQueryUnnest = syntax.hasBigQueryUnnest;
    const hasBigQueryArrayType = syntax.hasBigQueryArrayType;
    const unnestOnlyDialects: SqlDialect[] = ['BigQuery', 'PostgreSQL', 'Trino', 'Athena'];
    // Databricks shares STRUCT(...) and ARRAY<...>.
    if ((hasBigQueryStruct || hasBigQueryArrayType || (hasBigQueryUnnest && !unnestOnlyDialects.includes(currentDialect)))
        && currentDialect !== 'BigQuery' && currentDialect !== 'Databricks') {
        context.hints.push({
            type: 'warning',
            message: 'BigQuery-specific syntax detected',
            suggestion: 'This query uses BigQuery syntax (e.g., STRUCT, UNNEST, or ARRAY<>). Try BigQuery dialect for full support.',
            category: 'best-practice',
            severity: 'medium',
            action: getSwitchDialectAction('BigQuery'),
        });
    }

    const hasPostgresInterval = syntax.hasPostgresInterval;
    const hasPostgresDollarQuotes = syntax.hasPostgresDollarQuotes;
    const hasPostgresJsonOperators = syntax.hasPostgresJsonOperators;
    if (((hasPostgresInterval && currentDialect !== 'Databricks') || hasPostgresDollarQuotes || hasPostgresJsonOperators)
        && currentDialect !== 'PostgreSQL' && currentDialect !== 'Snowflake') {
        context.hints.push({
            type: 'warning',
            message: 'PostgreSQL-specific syntax detected',
            suggestion: 'This query uses PostgreSQL syntax (e.g., INTERVAL \'...\', $$ quotes, or JSON operators). Try PostgreSQL dialect.',
            category: 'best-practice',
            severity: 'medium',
            action: getSwitchDialectAction('PostgreSQL'),
        });
    }

    const hasMysqlBackticks = syntax.hasMysqlBackticks;
    const hasMysqlGroupByRollup = syntax.hasMysqlGroupByRollup;
    const hasMysqlDual = syntax.hasMysqlDual;
    if (((hasMysqlBackticks && currentDialect !== 'Databricks') || hasMysqlGroupByRollup || hasMysqlDual)
        && currentDialect !== 'MySQL' && currentDialect !== 'MariaDB') {
        context.hints.push({
            type: 'info',
            message: 'MySQL-specific syntax detected',
            suggestion: 'This query uses MySQL syntax (e.g., backtick identifiers or WITH ROLLUP). Try MySQL dialect.',
            category: 'best-practice',
            severity: 'low',
            action: getSwitchDialectAction('MySQL'),
        });
    }

    const hasTSqlApply = syntax.hasTSqlApply;
    const hasTSqlTop = syntax.hasTSqlTop;
    const hasPivot = syntax.hasPivot;
    // PIVOT is shared between T-SQL and Oracle, so only warn for T-SQL-only constructs when on Oracle
    const hasTSqlOnly = hasTSqlApply || hasTSqlTop;
    const hasTSqlSignal = currentDialect === 'Oracle' || currentDialect === 'Databricks' ? hasTSqlOnly : (hasTSqlOnly || hasPivot);
    if (hasTSqlSignal && currentDialect !== 'TransactSQL') {
        context.hints.push({
            type: 'warning',
            message: 'SQL Server (T-SQL) syntax detected',
            suggestion: 'This query uses SQL Server syntax (e.g., CROSS APPLY, TOP, or PIVOT). Try TransactSQL dialect.',
            category: 'best-practice',
            severity: 'medium',
            action: getSwitchDialectAction('TransactSQL'),
        });
    }

    const hasOracleConnectBy = syntax.hasOracleConnectBy;
    const hasOracleRownum = syntax.hasOracleRownum;
    const hasOracleOuterJoinOperator = syntax.hasOracleOuterJoinOperator;
    if ((hasOracleConnectBy || hasOracleRownum || hasOracleOuterJoinOperator)
        && currentDialect !== 'Oracle') {
        context.hints.push({
            type: 'warning',
            message: 'Oracle-specific syntax detected',
            suggestion: 'This query uses Oracle syntax (e.g., CONNECT BY, ROWNUM, or (+) joins). Try Oracle dialect.',
            category: 'best-practice',
            severity: 'medium',
            action: getSwitchDialectAction('Oracle'),
        });
    }

    // Teradata-specific syntax warning
    const hasTeradataVolatile = syntax.hasTeradataVolatileTable;
    const hasTeradataPrimaryIndex = syntax.hasTeradataPrimaryIndex;
    const hasTeradataHash = syntax.hasTeradataHashFunctions;
    const hasTeradataMultiset = syntax.hasTeradataMultisetOrSetTable;
    if ((hasTeradataVolatile || hasTeradataPrimaryIndex || hasTeradataHash || hasTeradataMultiset)
        && currentDialect !== 'Teradata') {
        context.hints.push({
            type: 'warning',
            message: 'Teradata-specific syntax detected',
            suggestion: 'This query uses Teradata syntax (e.g., VOLATILE TABLE, PRIMARY INDEX, MULTISET, HASHROW). Try Teradata dialect for full support.',
            category: 'best-practice',
            severity: 'medium',
            action: getSwitchDialectAction('Teradata'),
        });
    }

    const hasDatabricksOnly = syntax.hasDatabricksDeltaTable || syntax.hasDatabricksZorder
        || syntax.hasDatabricksPipelineObject || syntax.hasDatabricksFileSource || syntax.hasDatabricksCommand
        || syntax.hasDatabricksReplaceWhere || syntax.hasDatabricksTimeTravel;
    if (hasDatabricksOnly && currentDialect !== 'Databricks') {
        context.hints.push({
            type: 'warning',
            message: 'Databricks-specific syntax detected',
            suggestion: 'This query uses Databricks syntax (for example USING DELTA, ZORDER BY, streaming tables, read_files or time travel). Switch to the Databricks dialect for full support.',
            category: 'best-practice',
            severity: 'medium',
            action: getSwitchDialectAction('Databricks'),
        });
    }

    const hasMerge = /\bMERGE\s+(?:WITH\s+SCHEMA\s+EVOLUTION\s+)?INTO\b/i.test(strippedSql);
    if (hasMerge) {
        const dialectsWithMerge = ['TransactSQL', 'Oracle', 'Snowflake', 'BigQuery', 'Teradata', 'Databricks'];
        if (!dialectsWithMerge.includes(currentDialect)) {
            context.hints.push({
                type: 'warning',
                message: 'MERGE statement detected',
                suggestion: `MERGE statements are supported in TransactSQL, Oracle, Snowflake, BigQuery, Teradata, and Databricks dialects. Current dialect (${currentDialect}) may have limited support. Consider using dialect-specific alternatives: PostgreSQL (INSERT ... ON CONFLICT), MySQL (INSERT ... ON DUPLICATE KEY UPDATE), or SQLite (INSERT OR REPLACE/IGNORE).`,
                category: 'best-practice',
                severity: 'medium'
            });
        } else {
            context.hints.push({
                type: 'info',
                message: 'MERGE statement',
                suggestion: 'MERGE statements are complex and may not render fully in all cases. If parsing fails, try simplifying the query or using dialect-specific alternatives (ON CONFLICT, ON DUPLICATE KEY, etc.).',
                category: 'best-practice',
                severity: 'low'
            });
        }
    }
}
