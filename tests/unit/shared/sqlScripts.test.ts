import { maskSqlServerSessionStatements, splitSqlServerSessionStatements } from '../../../src/shared';

describe('SQL Server session boundaries', () => {
    it.each([
        'BEGIN TRANSACTION\nINSERT INTO tgt SELECT id FROM src\nCOMMIT',
        'BEGIN; INSERT INTO tgt SELECT id FROM src; COMMIT;',
        "PRINT 'SELECT * FROM fake';\nINSERT INTO tgt SELECT id FROM src;",
        'USE db\nGO\nINSERT INTO tgt SELECT id FROM src',
    ])('preserves data statements, source lines and delimiters in %s', sql => {
        const masked = maskSqlServerSessionStatements(sql);
        expect(masked).toHaveLength(sql.length);
        expect(masked.split('\n')).toHaveLength(sql.split('\n').length);
        expect(masked).toContain('INSERT INTO tgt SELECT id FROM src');
        expect(masked).not.toMatch(/\b(?:BEGIN|COMMIT|PRINT|USE|GO)\b/);
        if (sql.includes(';')) { expect(masked.match(/;/g)).toHaveLength(sql.match(/;/g)!.length); }
    });

    it('keeps expression subqueries and CASE endings inside their statement', () => {
        const sql = 'DECLARE @x INT = (\nSELECT id FROM source_table\n)\nINSERT INTO tgt SELECT CASE WHEN id > 0 THEN id\nEND FROM src\nCOMMIT';
        const spans = splitSqlServerSessionStatements(sql);
        expect(spans.filter(span => !span.session).map(span => span.sql.trim())).toEqual([
            'DECLARE @x INT = (\nSELECT id FROM source_table\n)',
            'INSERT INTO tgt SELECT CASE WHEN id > 0 THEN id\nEND FROM src',
        ]);
        for (const span of spans) { expect(sql.slice(span.start, span.start + span.sql.length)).toBe(span.sql); }
    });
});
