import {
    ALL_CANONICAL_DIALECTS,
    DIALECT_PROFILES,
    getDialectLexingOptions,
    getDialectProfile,
    dialectSupportsBackslashEscapes,
    dialectSupportsHashComments,
    maskSqlCommentsPreservingPositions,
    stripSqlComments,
} from '../../../src/shared';
import { getParserGrammar } from '../../../src/shared/dialect';
import { maskStringsAndComments } from '../../../src/webview/parser/dialects/preprocessing';

function buildGeneratedSqlCorpus(): string[] {
    const snippets: string[] = [
        '',
        'SELECT 1',
        "SELECT 'plain literal' FROM orders",
        "SELECT 'doubled '' quote FROM ghost' FROM orders",
        String.raw`SELECT 'it\'s FROM ghost' AS label, id FROM orders`,
        String.raw`SELECT 'C:\temp\' AS dir, id FROM orders`,
        String.raw`SELECT E'it\'s FROM ghost' AS pg_esc, id FROM orders`,
        'SELECT "quoted ""FROM"" col" FROM orders',
        'SELECT `backtick ``FROM`` col` FROM `orders`',
        'SELECT [bracket ]]FROM]] col] FROM [orders]',
        'SELECT arr[1] FROM orders WHERE a[2] = 3',
        'SELECT 1 -- line comment FROM ghost\nFROM orders',
        'SELECT /* block /* nested FROM ghost */ comment */ id FROM orders',
        'SELECT id # hash text FROM ghost\nFROM orders',
        'SELECT data #>> \'{a,b}\' FROM orders',
        'SELECT * FROM #temp_orders JOIN ##global_tmp ON 1 = 1',
        'SELECT $$dollar FROM ghost$$ AS body FROM orders',
        'SELECT $tag$tagged\nFROM ghost\n$tag$ AS body FROM orders',
        'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1 FROM orders; END$$\nDELIMITER ;',
        "SELECT 'unterminated string FROM ghost",
        'SELECT /* unterminated /* nested comment FROM ghost',
        'SELECT "unterminated identifier FROM ghost',
        "SELECT 'multi\nline\nstring' /* multi\nline\ncomment */ FROM orders -- tail",
        "SELECT 'a' || 'b' FROM orders\r\nWHERE id = 1 -- crlf\r\n",
    ];

    // Deterministic combinations of fragments to exercise token-boundary interactions.
    const pieces = [
        "SELECT 'x''y'",
        String.raw`'it\'s'`,
        '/* c1 /* c2 */ c3 */',
        '-- c4\n',
        '# c5\n',
        '[col]',
        '`col`',
        '"col"',
        '$$body$$',
        'FROM orders',
    ];
    for (let i = 0; i < pieces.length; i++) {
        for (let j = 0; j < pieces.length; j++) {
            snippets.push(`${pieces[i]} ${pieces[j]} ${pieces[(i + j) % pieces.length]}`);
        }
    }

    return snippets;
}

describe('DialectProfile registry invariants', () => {
    it('defines a complete profile for all 14 canonical dialects consistent with dialect helpers', () => {
        expect(ALL_CANONICAL_DIALECTS).toHaveLength(14);

        for (const dialect of ALL_CANONICAL_DIALECTS) {
            const profile = getDialectProfile(dialect);
            expect(profile).toBe(DIALECT_PROFILES[dialect]);
            expect(profile.id).toBe(dialect);
            expect(profile.parserGrammar).toBe(getParserGrammar(dialect));
            expect(dialectSupportsHashComments(dialect)).toBe(profile.lexing.hashComments);
            expect(dialectSupportsBackslashEscapes(dialect)).toBe(profile.lexing.backslashEscapes);
        }
    });

    it('resolves aliases and case variations to canonical profiles', () => {
        expect(getDialectProfile('postgres').id).toBe('PostgreSQL');
        expect(getDialectProfile('t-sql').id).toBe('TransactSQL');
        expect(getDialectProfile('sparksql').id).toBe('Databricks');
        expect(getDialectProfile('pl/sql').id).toBe('Oracle');
        expect(getDialectProfile('presto').id).toBe('Trino');
        expect(getDialectProfile('unknown-engine').id).toBe('MySQL');
    });
});

describe('Unified SQL lexer property tests across all 14 dialects', () => {
    const corpus = buildGeneratedSqlCorpus();

    it.each(ALL_CANONICAL_DIALECTS)('preserves length, exact newline positions, and idempotency for %s', (dialect) => {
        const lexing = getDialectLexingOptions(dialect);
        const quotedMaskOptions = getDialectLexingOptions(dialect, { maskQuotedText: true });

        for (const sql of corpus) {
            const commentMasked = maskSqlCommentsPreservingPositions(sql, lexing);
            const fullMasked = maskSqlCommentsPreservingPositions(sql, quotedMaskOptions);
            const viaHelper = maskStringsAndComments(sql, dialect);

            // Exact parity between maskStringsAndComments and shared masker.
            expect(viaHelper).toBe(fullMasked);

            // Length preservation.
            expect(commentMasked.length).toBe(sql.length);
            expect(fullMasked.length).toBe(sql.length);

            // Exact newline and CR preservation at every index.
            for (let i = 0; i < sql.length; i++) {
                if (sql[i] === '\n' || sql[i] === '\r') {
                    expect(commentMasked[i]).toBe(sql[i]);
                    expect(fullMasked[i]).toBe(sql[i]);
                }
            }

            // Idempotency of full masking.
            expect(maskSqlCommentsPreservingPositions(fullMasked, quotedMaskOptions)).toBe(fullMasked);
        }
    });

    it('applies backslash-escape rules according to DialectProfile', () => {
        const escapedQuoteSql = String.raw`SELECT 'it\'s FROM ghost' AS note FROM real_orders`;
        const trailingBackslashSql = String.raw`SELECT 'C:\dir\' AS path, id FROM real_orders`;

        for (const dialect of ALL_CANONICAL_DIALECTS) {
            const profile = getDialectProfile(dialect);
            const maskedEscaped = maskStringsAndComments(escapedQuoteSql, dialect);
            const maskedTrailing = maskStringsAndComments(trailingBackslashSql, dialect);

            if (profile.lexing.backslashEscapes) {
                expect(maskedEscaped).not.toContain('ghost');
                expect(maskedEscaped).toContain('real_orders');
            } else {
                // Standard SQL treats trailing backslash as a literal character before closing quote.
                expect(maskedTrailing).toContain('real_orders');
                expect(maskedTrailing).not.toContain('dir');
            }
        }
    });

    it('applies hash-comment rules according to DialectProfile while preserving temp tables and PG JSON operators', () => {
        const hashSql = 'SELECT a # b FROM orders';
        const tempTableSql = 'SELECT * FROM #staging_orders';
        const jsonPathSql = "SELECT payload #>> '{a,b}' FROM orders";

        for (const dialect of ALL_CANONICAL_DIALECTS) {
            const profile = getDialectProfile(dialect);
            const maskedHash = maskStringsAndComments(hashSql, dialect);

            if (profile.lexing.hashComments) {
                expect(maskedHash).not.toContain('FROM orders');
            } else {
                expect(maskedHash).toContain('FROM orders');
            }

            // Temp tables and JSON path operators are never eaten as comments.
            expect(maskStringsAndComments(tempTableSql, dialect)).toContain('#staging_orders');
            expect(maskStringsAndComments(jsonPathSql, dialect)).toContain('FROM orders');
        }
    });

    it('applies bracket-identifier rules according to DialectProfile', () => {
        const bracketSql = 'SELECT [FROM ghost] FROM real_orders';

        for (const dialect of ALL_CANONICAL_DIALECTS) {
            const profile = getDialectProfile(dialect);
            const masked = maskStringsAndComments(bracketSql, dialect);

            expect(masked).toContain('real_orders');
            if (profile.lexing.bracketIdentifiers) {
                expect(masked).not.toContain('ghost');
            } else {
                expect(masked).toContain('ghost');
            }
        }
    });

    it('masks nested block comments and preserves string literals during stripSqlComments in all dialects', () => {
        const nestedCommentSql = 'SELECT /* outer /* inner FROM ghost */ tail */ id FROM real_orders';
        const literalWithCommentSql = "SELECT '-- keep /* keep */' FROM real_orders -- drop";

        for (const dialect of ALL_CANONICAL_DIALECTS) {
            const lexing = getDialectLexingOptions(dialect);
            const maskedNested = maskStringsAndComments(nestedCommentSql, dialect);
            expect(maskedNested).not.toContain('ghost');
            expect(maskedNested).toContain('real_orders');

            const stripped = stripSqlComments(literalWithCommentSql, lexing);
            expect(stripped).toContain("'-- keep /* keep */'");
            expect(stripped).not.toContain('drop');
        }
    });
});
