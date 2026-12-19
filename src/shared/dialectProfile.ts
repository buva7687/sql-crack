import { normalizeDialect } from './dialect';
import type { StripSqlCommentsOptions } from './stringUtils';

export type CanonicalDialect =
    | 'MySQL'
    | 'PostgreSQL'
    | 'TransactSQL'
    | 'MariaDB'
    | 'SQLite'
    | 'Snowflake'
    | 'BigQuery'
    | 'Hive'
    | 'Redshift'
    | 'Athena'
    | 'Trino'
    | 'Oracle'
    | 'Teradata'
    | 'Databricks';

export interface DialectLexingProfile {
    /** `#` starts a line comment (MySQL, MariaDB, BigQuery). */
    hashComments: boolean;
    /** `\` escapes the next character inside quoted strings. */
    backslashEscapes: boolean;
    /** Square brackets `[...]` delimit identifiers (TransactSQL, SQLite). */
    bracketIdentifiers: boolean;
    /** `$$...$$` or `$tag$...$tag$` delimits dollar-quoted strings. */
    dollarQuotes: boolean;
    /** Nested block comments are supported. */
    nestedBlockComments: boolean;
    /** Contextual `#temp` / `##temp` temp-table identifiers are preserved. */
    preserveHashTempIdentifiers: boolean;
}

export interface DialectProfile {
    readonly id: CanonicalDialect;
    readonly parserGrammar: CanonicalDialect;
    readonly lexing: Readonly<DialectLexingProfile>;
}

const STANDARD_LEXING: Readonly<DialectLexingProfile> = {
    hashComments: false,
    backslashEscapes: false,
    bracketIdentifiers: false,
    dollarQuotes: true,
    nestedBlockComments: true,
    preserveHashTempIdentifiers: true,
};

/**
 * Fallback lexing options when no dialect is known yet (e.g. dialect detection).
 * Keeps `#` comment stripping enabled while using standard SQL string quoting.
 */
export const DEFAULT_AGNOSTIC_LEXING: Readonly<DialectLexingProfile> = {
    hashComments: true,
    backslashEscapes: false,
    bracketIdentifiers: false,
    dollarQuotes: true,
    nestedBlockComments: true,
    preserveHashTempIdentifiers: true,
};

function createProfile(
    id: CanonicalDialect,
    lexingOverrides: Partial<DialectLexingProfile> = {},
    parserGrammar: CanonicalDialect = id
): DialectProfile {
    return {
        id,
        parserGrammar,
        lexing: { ...STANDARD_LEXING, ...lexingOverrides },
    };
}

export const DIALECT_PROFILES: Readonly<Record<CanonicalDialect, DialectProfile>> = {
    MySQL: createProfile('MySQL', {
        hashComments: true,
        backslashEscapes: true,
        dollarQuotes: false,
    }),
    MariaDB: createProfile('MariaDB', {
        hashComments: true,
        backslashEscapes: true,
        dollarQuotes: false,
    }),
    BigQuery: createProfile('BigQuery', {
        hashComments: true,
        backslashEscapes: true,
    }),
    PostgreSQL: createProfile('PostgreSQL'),
    TransactSQL: createProfile('TransactSQL', {
        bracketIdentifiers: true,
    }),
    SQLite: createProfile('SQLite', {
        bracketIdentifiers: true,
    }),
    Snowflake: createProfile('Snowflake', {
        backslashEscapes: true,
    }),
    Hive: createProfile('Hive', {
        backslashEscapes: true,
    }),
    Redshift: createProfile('Redshift', {
        backslashEscapes: true,
    }),
    Databricks: createProfile('Databricks', {
        backslashEscapes: true,
    }, 'Snowflake'),
    Athena: createProfile('Athena'),
    Trino: createProfile('Trino'),
    Oracle: createProfile('Oracle', {}, 'PostgreSQL'),
    Teradata: createProfile('Teradata', {}, 'MySQL'),
};

export const ALL_CANONICAL_DIALECTS: readonly CanonicalDialect[] = Object.keys(DIALECT_PROFILES) as CanonicalDialect[];

/** Look up the canonical DialectProfile for any dialect name or alias. */
export function getDialectProfile(dialect: string): DialectProfile {
    const normalized = normalizeDialect(dialect) as CanonicalDialect;
    return DIALECT_PROFILES[normalized];
}

/**
 * Return the StripSqlCommentsOptions derived from a dialect's DialectProfile.
 * When `dialect` is omitted, returns the dialect-agnostic defaults.
 */
export function getDialectLexingOptions(
    dialect?: string,
    overrides?: StripSqlCommentsOptions
): StripSqlCommentsOptions {
    const base = dialect ? getDialectProfile(dialect).lexing : DEFAULT_AGNOSTIC_LEXING;
    return overrides ? { ...base, ...overrides } : { ...base };
}
