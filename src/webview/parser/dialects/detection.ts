import type { SqlDialect } from '../../types';
import { maskStringsAndComments } from './preprocessing';
import { DEFAULT_AGNOSTIC_LEXING, getDollarQuoteDelimiterAt, maskSqlCommentsPreservingPositions, stripSqlComments } from '../../../shared';

export interface DialectDetectionResult {
    dialect: SqlDialect | null;
    scores: Partial<Record<SqlDialect, number>>;
    confidence: 'high' | 'low' | 'none';
}

export function rankDialectScores(scores: Partial<Record<SqlDialect, number>>): Array<{ dialect: SqlDialect; score: number }> {
    return Object.entries(scores)
        .filter((entry): entry is [SqlDialect, number] => typeof entry[1] === 'number' && entry[1] > 0)
        .map(([dialect, score]) => ({ dialect, score }))
        .sort((a, b) => b.score - a.score);
}

function hasPostgresDollarQuoteLiteral(sql: string): boolean {
    let i = 0;
    while (i < sql.length) {
        if (sql[i] === '-' && sql[i + 1] === '-') {
            i += 2;
            while (i < sql.length && sql[i] !== '\n') { i++; }
            continue;
        }
        if (sql[i] === '/' && sql[i + 1] === '*') {
            i += 2;
            let depth = 1;
            while (i < sql.length && depth > 0) {
                if (sql[i] === '/' && sql[i + 1] === '*') {
                    depth++;
                    i += 2;
                    continue;
                }
                if (sql[i] === '*' && sql[i + 1] === '/') {
                    depth--;
                    i += 2;
                    continue;
                }
                i++;
            }
            continue;
        }
        if (sql[i] === '\'') {
            i++;
            while (i < sql.length) {
                if (sql[i] === '\'' && sql[i + 1] === '\'') {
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
        if (sql[i] === '"' || sql[i] === '`') {
            const quote = sql[i];
            i++;
            while (i < sql.length) {
                if (sql[i] === quote) {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (sql[i] === '$') {
            // Identifier-embedded dollars and MySQL `DELIMITER $$` are not
            // dollar quotes, so they must not score PostgreSQL.
            const delimiter = getDollarQuoteDelimiterAt(sql, i);
            if (delimiter) {
                const closePos = sql.indexOf(delimiter, i + delimiter.length);
                if (closePos !== -1) {
                    return true;
                }
            }
        }
        i++;
    }
    return false;
}

function hasBacktickIdentifier(sql: string): boolean {
    const stripped = maskSqlCommentsPreservingPositions(sql, {
        ...DEFAULT_AGNOSTIC_LEXING,
        maskStringLiterals: true,
    });
    for (let i = 0; i < stripped.length; i++) {
        const ch = stripped[i];
        if (ch === '"' || ch === '[') {
            const closing = ch === '[' ? ']' : '"';
            i++;
            while (i < stripped.length) {
                if (stripped[i] === closing) {
                    if (stripped[i + 1] === closing) {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === '`') {
            const start = i + 1;
            i++;
            while (i < stripped.length) {
                if (stripped[i] === '`') {
                    if (stripped[i + 1] === '`') {
                        i += 2;
                        continue;
                    }
                    if (/^[\w-]+$/.test(stripped.slice(start, i))) {
                        return true;
                    }
                    break;
                }
                i++;
            }
        }
    }
    return false;
}

/**
 * Structural view for the syntax patterns below. Backtick identifiers become a
 * run of backticks: patterns such as `OPTIMIZE <name>` still see that a name is
 * there, while keywords and dots inside the name cannot match anything.
 */
function maskForSyntaxPatterns(sql: string): string {
    const masked = maskStringsAndComments(sql).split('');
    const identifiers = maskSqlCommentsPreservingPositions(sql, { ...DEFAULT_AGNOSTIC_LEXING, maskStringLiterals: true });
    for (const token of identifiers.matchAll(/"[^"]*(?:""[^"]*)*(?:"|$)|`[^`]*(?:``[^`]*)*(?:`|$)/g)) {
        if (token[0][0] !== '`') { continue; }
        masked.fill('`', token.index, token.index + token[0].length);
    }
    return masked.join('');
}

// Match an optional FOR going forward. A `(?<!\bFOR\s+)` lookbehind walks back
// over all the blanks a masked quote or comment leaves, which can overflow the
// regex stack on multi-megabyte scripts.
function hasDeltaTimeTravel(maskedSql: string): boolean {
    if (/[\w"`]@v\d+\b/i.test(maskedSql)) {
        return true;
    }
    for (const match of maskedSql.matchAll(/\b(FOR\s+)?(?:VERSION|TIMESTAMP)\s+AS\s+OF\b/gi)) {
        if (!match[1]) {
            return true;
        }
    }
    return false;
}

export function detectDialectSyntaxPatterns(sql: string): {
    hasSnowflakePathOperator: boolean;
    hasFlatten: boolean;
    hasThreePartNames: boolean;
    hasQualify: boolean;
    hasIlike: boolean;
    hasCreateOrReplaceTable: boolean;
    hasMergeInto: boolean;
    hasBigQueryStruct: boolean;
    hasBigQueryUnnest: boolean;
    hasBigQueryArrayType: boolean;
    hasPostgresInterval: boolean;
    hasPostgresTypeCast: boolean;
    hasPostgresAtTimeZone: boolean;
    hasPostgresDollarQuotes: boolean;
    hasPostgresJsonOperators: boolean;
    hasMysqlBackticks: boolean;
    hasMysqlGroupByRollup: boolean;
    hasMysqlDual: boolean;
    hasTSqlApply: boolean;
    hasTSqlTop: boolean;
    hasPivot: boolean;
    hasOracleConnectBy: boolean;
    hasOracleRownum: boolean;
    hasOracleMinus: boolean;
    hasOracleSequence: boolean;
    hasOracleOuterJoinOperator: boolean;
    hasOracleSysdate: boolean;
    hasFlashback: boolean;
    hasModelClause: boolean;
    // Hive
    hasHiveLateralView: boolean;
    hasHiveDistributeBy: boolean;
    hasHiveClusterBy: boolean;
    hasHiveSortBy: boolean;
    hasHiveSerDe: boolean;
    // Trino
    hasTrinoRowsFrom: boolean;
    hasTrinoMapFunctions: boolean;
    // Athena/Hive DDL
    hasExternalTable: boolean;
    hasTblProperties: boolean;
    // Redshift
    hasDistkey: boolean;
    hasSortkey: boolean;
    hasDiststyle: boolean;
    hasRedshiftCopy: boolean;
    hasRedshiftUnload: boolean;
    // SQLite
    hasSqliteAutoincrement: boolean;
    hasSqliteGlob: boolean;
    hasSqlitePragma: boolean;
    // Teradata
    hasTeradataVolatileTable: boolean;
    hasTeradataMultisetOrSetTable: boolean;
    hasTeradataPrimaryIndex: boolean;
    hasTeradataHashFunctions: boolean;
    hasTeradataCollectStats: boolean;
    hasTeradataMacro: boolean;
    hasTeradataJoinIndex: boolean;
    hasTeradataLocking: boolean;
    hasTeradataSample: boolean;
    hasTeradataSelShorthand: boolean;
    hasTeradataRangeN: boolean;
    hasTeradataNormalize: boolean;
    hasTeradataRenameTable: boolean;
    // Databricks
    hasDatabricksDeltaTable: boolean;
    hasDatabricksZorder: boolean;
    hasDatabricksPipelineObject: boolean;
    hasDatabricksFileSource: boolean;
    hasDatabricksTimeTravel: boolean;
    hasDatabricksCommand: boolean;
    hasDatabricksReplaceWhere: boolean;
    hasDatabricksClusterBy: boolean;
    hasSemiOrAntiJoin: boolean;
} {
    const maskedSql = maskForSyntaxPatterns(sql);
    return {
        // Snowflake path syntax attaches ':' to the left-hand expression.
        // Allowing whitespace before ':' makes `SELECT :bind_name` look like
        // a path whose left side is the SELECT keyword.
        hasSnowflakePathOperator: /\b[A-Za-z_][\w$]*:\s*[A-Za-z_][\w$]*(?!:)/.test(maskedSql),
        hasFlatten: /\bFLATTEN\s*\(/i.test(maskedSql),
        hasThreePartNames: /\b[\w$]+\.[\w$]+\.[\w$]+\b/.test(maskedSql),
        hasQualify: /\bQUALIFY\b/i.test(maskedSql),
        hasIlike: /\bILIKE\b/i.test(maskedSql),
        hasCreateOrReplaceTable: /\bCREATE\s+OR\s+REPLACE\s+TABLE\b/i.test(maskedSql),
        hasMergeInto: /\bMERGE\s+INTO\b/i.test(maskedSql),
        hasBigQueryStruct: /\bSTRUCT\s*\(/i.test(maskedSql),
        hasBigQueryUnnest: /\bUNNEST\s*\(/i.test(maskedSql),
        hasBigQueryArrayType: /\bARRAY<[^>]*>/i.test(maskedSql),
        // Keep this check on raw SQL so quoted interval literals are preserved.
        hasPostgresInterval: /INTERVAL\s+'[^']+'/i.test(sql),
        hasPostgresTypeCast: /::\s*[a-z_][\w$]*(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?/i.test(maskedSql),
        hasPostgresAtTimeZone: /\bAT\s+TIME\s+ZONE\b/i.test(maskedSql),
        hasPostgresDollarQuotes: hasPostgresDollarQuoteLiteral(sql),
        hasPostgresJsonOperators: /#>|\?&|\?\|/.test(maskedSql),
        hasMysqlBackticks: hasBacktickIdentifier(sql),
        hasMysqlGroupByRollup: /GROUP BY.*WITH ROLLUP/i.test(maskedSql),
        hasMysqlDual: /FROM\s+DUAL/i.test(maskedSql),
        hasTSqlApply: /\b(CROSS|OUTER)\s+APPLY\b/i.test(maskedSql),
        hasTSqlTop: /TOP\s*\(/i.test(maskedSql),
        hasPivot: /\bPIVOT\s*\(/i.test(maskedSql),
        hasOracleConnectBy: /\bCONNECT\s+BY\b/i.test(maskedSql),
        hasOracleRownum: /\bROWNUM\b/i.test(maskedSql),
        hasOracleMinus: /\bMINUS\b/i.test(maskedSql),
        hasOracleSequence: /\.\s*(NEXTVAL|CURRVAL)\b/i.test(maskedSql),
        hasOracleOuterJoinOperator: /\(\+\)/.test(maskedSql),
        hasOracleSysdate: /\bSYS(DATE|TIMESTAMP)\b/i.test(maskedSql),
        hasFlashback: /\bAS\s+OF\s+(SCN|TIMESTAMP)\b/i.test(maskedSql),
        hasModelClause: /\bMODEL\s+(PARTITION\s+BY|DIMENSION\s+BY|MEASURES|RULES)\b/i.test(maskedSql),
        // Hive
        hasHiveLateralView: /\bLATERAL\s+VIEW\b/i.test(maskedSql),
        hasHiveDistributeBy: /\bDISTRIBUTE\s+BY\b/i.test(maskedSql),
        hasHiveClusterBy: /\bCLUSTER\s+BY\b(?!\s*(?:\(|AUTO\b|NONE\b))/i.test(maskedSql),
        hasHiveSortBy: /\bSORT\s+BY\b/i.test(maskedSql),
        hasHiveSerDe: /\b(SERDE|ROW\s+FORMAT)\b/i.test(maskedSql),
        // Trino
        hasTrinoRowsFrom: /\bROWS\s+FROM\s*\(/i.test(maskedSql),
        hasTrinoMapFunctions: /\b(MAP_FROM_ENTRIES|MAP_AGG|ARRAY_JOIN)\s*\(/i.test(maskedSql),
        // Athena/Hive DDL
        hasExternalTable: /\bCREATE\s+EXTERNAL\s+TABLE\b/i.test(maskedSql),
        hasTblProperties: /\bTBLPROPERTIES\s*\(/i.test(maskedSql),
        // Redshift
        hasDistkey: /\bDISTKEY\b/i.test(maskedSql),
        hasSortkey: /\bSORTKEY\b/i.test(maskedSql),
        hasDiststyle: /\bDISTSTYLE\s+(KEY|ALL|EVEN|AUTO)\b/i.test(maskedSql),
        hasRedshiftCopy: /\bCOPY\s+\w+\s+FROM\b/i.test(maskedSql),
        hasRedshiftUnload: /\bUNLOAD\s*\(/i.test(maskedSql),
        // SQLite
        hasSqliteAutoincrement: /\bAUTOINCREMENT\b/i.test(maskedSql),
        hasSqliteGlob: /\bGLOB\b/i.test(maskedSql),
        hasSqlitePragma: /\bPRAGMA\s+/i.test(maskedSql),
        // Teradata
        hasTeradataVolatileTable: /\bCREATE\s+VOLATILE\b/i.test(maskedSql),
        hasTeradataMultisetOrSetTable: /\bCREATE\s+(MULTISET|SET)\s+TABLE\b/i.test(maskedSql),
        hasTeradataPrimaryIndex: /\bPRIMARY\s+INDEX\s*\(/i.test(maskedSql),
        hasTeradataHashFunctions: /\b(HASHROW|HASHBUCKET|HASHAMP)\s*\(/i.test(maskedSql),
        hasTeradataCollectStats: /\bCOLLECT\s+STATISTICS?\s+ON\b/i.test(maskedSql),
        hasTeradataMacro: /\b(CREATE|REPLACE)\s+MACRO\b/i.test(maskedSql),
        hasTeradataJoinIndex: /\bCREATE\s+JOIN\s+INDEX\b/i.test(maskedSql),
        hasTeradataLocking: /\bLOCKING\s+(?:ROW|TABLE|DATABASE|VIEW)(?:\s+\S+)?\s+FOR\b/i.test(maskedSql),
        hasTeradataSample: /\bSAMPLE\s+(\d+|\.\d+)/i.test(maskedSql),
        hasTeradataSelShorthand: /(?:^|;\s*)[ \t]*\bSEL\s+\w/im.test(maskedSql),
        hasTeradataRangeN: /\b(RANGE_N|CASE_N)\s*\(/i.test(maskedSql),
        hasTeradataNormalize: /\bSELECT\s+NORMALIZE\b/i.test(maskedSql),
        hasTeradataRenameTable: /\bRENAME\s+(TABLE|VIEW)\b/i.test(maskedSql),
        hasDatabricksDeltaTable: /\bUSING\s+DELTA\b|\bCONVERT\s+TO\s+DELTA\b/i.test(maskedSql),
        hasDatabricksZorder: /\bZORDER\s+BY\b/i.test(maskedSql),
        hasDatabricksPipelineObject: /\bCREATE\s+(?:OR\s+REFRESH\s+)?(?:STREAMING|LIVE)\s+TABLE\b|\bCREATE\s+OR\s+REFRESH\s+MATERIALIZED\s+VIEW\b|\bAPPLY\s+CHANGES\s+INTO\b/i.test(maskedSql),
        hasDatabricksFileSource: /\b(?:READ_FILES|READ_KAFKA|CLOUD_FILES)\s*\(|\bFILEFORMAT\s*=/i.test(maskedSql),
        // Trino spells Iceberg time travel FOR VERSION AS OF; Delta omits FOR.
        hasDatabricksTimeTravel: hasDeltaTimeTravel(maskedSql),
        hasDatabricksCommand: /^[ \t]*(?:USE\s+CATALOG|(?:DESCRIBE|DESC)\s+(?:HISTORY|DETAIL)|OPTIMIZE\s+(?!TABLE\b)[\w"`]|VACUUM\s+\S+\s+(?:RETAIN|DRY\s+RUN)\b|RESTORE\s+TABLE)/im.test(maskedSql),
        hasDatabricksReplaceWhere: /\bINSERT\s+INTO\s+\S+\s+REPLACE\s+(?:WHERE|USING)\b/i.test(maskedSql),
        // Liquid clustering always takes a parenthesized list, AUTO or NONE.
        hasDatabricksClusterBy: /\bCLUSTER\s+BY\s*(?:\(|AUTO\b|NONE\b)/i.test(maskedSql),
        hasSemiOrAntiJoin: /\bLEFT\s+(?:SEMI|ANTI)\s+JOIN\b/i.test(maskedSql),
    };
}

export function detectDialect(sql: string): DialectDetectionResult {
    // Dialect detection must not reinterpret MySQL `#word` comments as T-SQL
    // temp identifiers based on surrounding tokens. Temp names are not a
    // dialect signal, so treating every unquoted hash as a comment is safe here.
    const strippedSql = stripSqlComments(sql, { preserveHashTempIdentifiers: false });
    if (!strippedSql.trim()) {
        return {
            dialect: null,
            scores: {},
            confidence: 'none'
        };
    }

    const syntax = detectDialectSyntaxPatterns(strippedSql);
    const scores: Partial<Record<SqlDialect, number>> = {};
    const addScore = (dialect: SqlDialect, points = 1): void => {
        scores[dialect] = (scores[dialect] || 0) + points;
    };

    if (syntax.hasSnowflakePathOperator) { addScore('Snowflake'); }
    if (syntax.hasFlatten) { addScore('Snowflake'); }
    if (syntax.hasCreateOrReplaceTable) { addScore('Snowflake', 2); }
    if (syntax.hasQualify) { addScore('Snowflake', 2); }
    if (syntax.hasMergeInto) { addScore('Snowflake'); }
    // Three-part names are also valid in T-SQL and Redshift. They can support
    // another Snowflake signal, but cannot identify Snowflake on their own.
    if (syntax.hasThreePartNames) { addScore('Snowflake'); }
    if (syntax.hasIlike) { addScore('Snowflake'); }

    if (syntax.hasBigQueryStruct) { addScore('BigQuery'); }
    if (syntax.hasBigQueryArrayType) { addScore('BigQuery'); }
    if (syntax.hasBigQueryUnnest && (syntax.hasBigQueryStruct || syntax.hasBigQueryArrayType)) {
        addScore('BigQuery');
    }
    if (syntax.hasQualify) { addScore('BigQuery'); }

    if (syntax.hasPostgresDollarQuotes) { addScore('PostgreSQL'); }
    if (syntax.hasPostgresJsonOperators) { addScore('PostgreSQL'); }
    if (syntax.hasPostgresInterval) { addScore('PostgreSQL'); }
    if (syntax.hasPostgresTypeCast) { addScore('PostgreSQL'); }
    if (syntax.hasPostgresAtTimeZone) { addScore('PostgreSQL'); }
    if (syntax.hasIlike) { addScore('PostgreSQL'); }

    if (syntax.hasMysqlBackticks) { addScore('MySQL'); }
    if (syntax.hasMysqlGroupByRollup) { addScore('MySQL'); }
    if (syntax.hasMysqlDual) { addScore('MySQL'); }

    if (syntax.hasTSqlApply) { addScore('TransactSQL'); }
    if (syntax.hasTSqlTop) { addScore('TransactSQL'); }
    if (syntax.hasPivot) { addScore('TransactSQL'); }
    if (syntax.hasThreePartNames) { addScore('TransactSQL'); }
    if (syntax.hasMergeInto) { addScore('TransactSQL'); }

    if (syntax.hasThreePartNames) { addScore('Redshift'); }
    if (syntax.hasIlike) { addScore('Redshift'); }

    if (syntax.hasOracleConnectBy) { addScore('Oracle', 3); }
    if (syntax.hasOracleRownum) { addScore('Oracle', 2); }
    if (syntax.hasOracleSequence) { addScore('Oracle', 2); }
    if (syntax.hasOracleOuterJoinOperator) { addScore('Oracle', 3); }
    if (syntax.hasOracleSysdate) { addScore('Oracle'); }
    if (syntax.hasOracleMinus) { addScore('Oracle'); }
    if (syntax.hasMergeInto) { addScore('Oracle'); }
    if (syntax.hasPivot) { addScore('Oracle'); }
    if (syntax.hasFlashback) { addScore('Oracle', 3); }
    if (syntax.hasModelClause) { addScore('Oracle', 2); }

    // Hive
    if (syntax.hasHiveLateralView) { addScore('Hive', 3); }
    if (syntax.hasHiveDistributeBy) { addScore('Hive', 3); }
    if (syntax.hasHiveClusterBy) { addScore('Hive', 2); }
    if (syntax.hasHiveSortBy) { addScore('Hive', 2); }
    if (syntax.hasHiveSerDe) { addScore('Hive', 2); }

    // Trino
    if (syntax.hasTrinoRowsFrom) { addScore('Trino', 3); }
    if (syntax.hasTrinoMapFunctions) { addScore('Trino', 2); }

    // Athena (shares Hive DDL patterns)
    if (syntax.hasExternalTable) { addScore('Athena', 2); }
    if (syntax.hasTblProperties) { addScore('Athena', 1); }

    // Redshift
    if (syntax.hasDistkey) { addScore('Redshift', 3); }
    if (syntax.hasSortkey) { addScore('Redshift', 3); }
    if (syntax.hasDiststyle) { addScore('Redshift', 2); }
    if (syntax.hasRedshiftCopy) { addScore('Redshift', 2); }
    if (syntax.hasRedshiftUnload) { addScore('Redshift', 3); }

    // SQLite
    if (syntax.hasSqliteAutoincrement) { addScore('SQLite', 3); }
    if (syntax.hasSqliteGlob) { addScore('SQLite', 2); }
    if (syntax.hasSqlitePragma) { addScore('SQLite', 3); }

    // Teradata — high-confidence (unique syntax)
    if (syntax.hasTeradataVolatileTable) { addScore('Teradata', 3); }
    if (syntax.hasTeradataMultisetOrSetTable) { addScore('Teradata', 3); }
    if (syntax.hasTeradataPrimaryIndex) { addScore('Teradata', 3); }
    if (syntax.hasTeradataHashFunctions) { addScore('Teradata', 3); }
    if (syntax.hasTeradataCollectStats) { addScore('Teradata', 3); }
    if (syntax.hasTeradataMacro) { addScore('Teradata', 3); }
    if (syntax.hasTeradataJoinIndex) { addScore('Teradata', 3); }
    // Teradata — medium-confidence
    if (syntax.hasTeradataLocking) { addScore('Teradata', 2); }
    if (syntax.hasTeradataSample) { addScore('Teradata', 2); }
    if (syntax.hasTeradataSelShorthand) { addScore('Teradata', 2); }
    if (syntax.hasTeradataRangeN) { addScore('Teradata', 2); }
    if (syntax.hasTeradataNormalize) { addScore('Teradata', 2); }
    if (syntax.hasTeradataRenameTable) { addScore('Teradata', 2); }

    // Databricks (Delta Lake, pipelines, Unity Catalog commands)
    if (syntax.hasDatabricksDeltaTable) { addScore('Databricks', 3); }
    if (syntax.hasDatabricksZorder) { addScore('Databricks', 3); }
    if (syntax.hasDatabricksPipelineObject) { addScore('Databricks', 3); }
    if (syntax.hasDatabricksFileSource) { addScore('Databricks', 3); }
    if (syntax.hasDatabricksCommand) { addScore('Databricks', 3); }
    if (syntax.hasDatabricksReplaceWhere) { addScore('Databricks', 3); }
    if (syntax.hasDatabricksTimeTravel) { addScore('Databricks', 2); }
    if (syntax.hasDatabricksClusterBy) { addScore('Databricks', 2); }
    // Shared with Hive: weak evidence only.
    if (syntax.hasHiveLateralView) { addScore('Databricks'); }
    if (syntax.hasSemiOrAntiJoin) { addScore('Databricks'); }
    // QUALIFY is shared with Snowflake/BigQuery — low-confidence for Teradata
    if (syntax.hasQualify) { addScore('Teradata'); }

    const matchedDialects = rankDialectScores(scores);
    if (matchedDialects.length === 0) {
        return {
            dialect: null,
            scores,
            confidence: 'none'
        };
    }

    const topMatch = matchedDialects[0];
    const secondMatchScore = matchedDialects[1]?.score ?? 0;
    const hasOnlyOracleMinusSignal =
        topMatch.dialect === 'Oracle'
        && (scores.Oracle || 0) === 1
        && syntax.hasOracleMinus;
    const hasOnlyMysqlBacktickSignal =
        topMatch.dialect === 'MySQL'
        && (scores.MySQL || 0) === 1
        && syntax.hasMysqlBackticks;
    const hasOnlyTeradataSampleSignal =
        topMatch.dialect === 'Teradata'
        && (scores.Teradata || 0) === 2
        && syntax.hasTeradataSample;
    const isHighConfidence =
        (matchedDialects.length === 1
            && !hasOnlyOracleMinusSignal
            && !hasOnlyMysqlBacktickSignal
            && !hasOnlyTeradataSampleSignal) ||
        (topMatch.score >= 3 && topMatch.score >= secondMatchScore + 2);

    // Spark SQL that matches only Hive and Databricks patterns (LATERAL VIEW
    // plus a semi join, say) parses fully only as Databricks, whose rewrites
    // cover Hive syntax that the Hive grammar rejects.
    const onlyHiveFamily = matchedDialects.length === 2
        && matchedDialects.every(match => match.dialect === 'Hive' || match.dialect === 'Databricks');
    if (!isHighConfidence && onlyHiveFamily) {
        return {
            dialect: 'Databricks',
            scores,
            confidence: 'high'
        };
    }

    if (!isHighConfidence) {
        return {
            dialect: null,
            scores,
            confidence: 'low'
        };
    }

    return {
        dialect: topMatch.dialect,
        scores,
        confidence: 'high'
    };
}
