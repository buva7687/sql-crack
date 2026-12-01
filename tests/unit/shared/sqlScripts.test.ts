import { maskSqlServerSessionStatements, splitSqlServerSessionStatements } from '../../../src/shared';

describe('SQL Server session boundaries', () => {
    it('retains offsets while masking a quoted procedure header and its transaction commands', () => {
        const sql = "-- header\nCREATE OR ALTER PROCEDURE [AS] @x INT = 1 WITH EXECUTE AS 'AS' AS\nBEGIN TRAN\nINSERT INTO tgt SELECT id FROM src\nCOMMIT\nEND";
        const masked = maskSqlServerSessionStatements(sql);
        expect(masked).toHaveLength(sql.length);
        expect(masked.split('\n')).toHaveLength(sql.split('\n').length);
        expect(masked.indexOf('INSERT')).toBe(sql.indexOf('INSERT'));
        expect(masked).toContain('INSERT INTO tgt SELECT id FROM src');
        expect(masked).not.toMatch(/PROCEDURE|EXECUTE|BEGIN|COMMIT|END/);
    });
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

describe('SQL Server session statements beside comments and on one line', () => {
    const split = (sql: string) => splitSqlServerSessionStatements(sql).map(span => [span.session ? 'session' : 'data', span.sql.trim()]);

    it.each([
        ['-- header\nDECLARE @x INT = 1', [['session', '-- header\nDECLARE @x INT = 1']]],
        ['/* a */\n-- b\nBEGIN TRAN', [['session', '/* a */\n-- b\nBEGIN TRAN']]],
        ['DECLARE @x INT;\n-- next\nDECLARE @y INT', [['session', 'DECLARE @x INT;'], ['session', '-- next\nDECLARE @y INT']]],
    ])('keeps a comment with the statement after it: %j', (sql, expected) => {
        expect(split(sql)).toEqual(expected);
    });

    it.each([
        ['BEGIN TRAN INSERT INTO t SELECT * FROM s COMMIT', ['BEGIN TRAN', 'INSERT INTO t SELECT * FROM s', 'COMMIT']],
        ['DECLARE @x INT = 1 SELECT * FROM s', ['DECLARE @x INT = 1', 'SELECT * FROM s']],
        ['BEGIN TRAN t1 WITH MARK \'m\' UPDATE a SET b = 1 COMMIT TRAN t1', ['BEGIN TRAN t1 WITH MARK \'m\'', 'UPDATE a SET b = 1', 'COMMIT TRAN t1']],
        ['DECLARE @x INT WITH [my c] (a) AS (SELECT 1) SELECT * FROM [my c]', ['DECLARE @x INT', 'WITH [my c] (a) AS (SELECT 1) SELECT * FROM [my c]']],
        ['BEGIN SELECT CASE WHEN a = 1 THEN 2 END FROM s END', ['BEGIN', 'SELECT CASE WHEN a = 1 THEN 2 END FROM s', 'END']],
        ['BEGIN SELECT a AS [end], "commit" FROM s END', ['BEGIN', 'SELECT a AS [end], "commit" FROM s', 'END']],
        ['USE db\nCREATE PROCEDURE p AS\nBEGIN\n SELECT 1\nEND', ['USE db', 'CREATE PROCEDURE p AS\nBEGIN\n SELECT 1\nEND']],
    ])('separates one-line statements: %j', (sql, expected) => {
        expect(splitSqlServerSessionStatements(sql).map(span => span.sql.trim())).toEqual(expected);
    });

    it.each([
        'EXEC p WITH RECOMPILE',
        'EXEC p @update = 1, @select = 2',
        'EXEC dbo.delete_rows 5',
        'PRINT \'SELECT * FROM t\'',
        'DECLARE @t TABLE (id INT, [select] INT)',
    ])('leaves %j as one session statement', sql => {
        expect(split(sql)).toEqual([['session', sql]]);
    });

    it('covers the source exactly, in order', () => {
        const sql = '-- h\nUSE db;\nBEGIN TRAN INSERT INTO t SELECT 1 COMMIT\n-- tail';
        const spans = splitSqlServerSessionStatements(sql);
        expect(spans.map(span => span.sql).join('')).toBe(sql);
        spans.forEach(span => expect(sql.slice(span.start, span.start + span.sql.length)).toBe(span.sql));
    });
});
