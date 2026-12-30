import { readFileSync } from 'fs';
import { join } from 'path';
import { blankPostgresOnly } from '../../../src/shared';
import { parseSqlBatch } from '../../../src/webview/sqlParser';
import { ReferenceExtractor } from '../../../src/workspace/extraction/referenceExtractor';
import type { FlowNode, SqlDialect } from '../../../src/webview/types';

function flow(sql: string, dialect: SqlDialect): { reads: string[]; writes: string[]; partial: boolean[] } {
    const reads = new Set<string>();
    const writes = new Set<string>();
    const visit = (nodes: FlowNode[]): void => nodes.forEach(node => {
        if (node.type === 'table') { (node.accessMode === 'write' ? writes : reads).add(node.label); }
        visit(node.children ?? []);
    });
    const { queries } = parseSqlBatch(sql, dialect);
    queries.forEach(query => visit(query.nodes));
    return { reads: [...reads].sort(), writes: [...writes].sort(), partial: queries.map(query => Boolean(query.partial || query.error)) };
}

function workspace(sql: string, dialect: SqlDialect): string[] {
    const { references } = new ReferenceExtractor().extractReferencesWithStatus(sql, 'f.sql', dialect);
    return [...new Set(references.map(ref => ref.tableName))].sort();
}

describe('T-SQL scripts', () => {
    it('reads scalar-subquery dependencies in a DECLARE initializer', () => {
        const sql = 'DECLARE @x INT = (SELECT max(id) FROM src)';
        expect(flow(sql, 'TransactSQL')).toMatchObject({ reads: ['src'], writes: [], partial: [false] });
        const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'declare.sql', 'TransactSQL');
        expect(result.references.map(reference => reference.tableName)).toEqual(['src']);
        expect(result.warnings).toEqual([]);
    });

    it('retains procedure-body reads and writes around a one-line transaction', () => {
        const sql = 'CREATE PROCEDURE p AS BEGIN TRAN INSERT INTO tgt SELECT * FROM src COMMIT';
        expect(flow(sql, 'TransactSQL')).toMatchObject({ reads: ['src'], writes: ['tgt'] });
        const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'procedure.sql', 'TransactSQL');
        expect(result.references.map(reference => reference.tableName).sort()).toEqual(['src', 'tgt']);
        expect(result.warnings).toEqual([]);
    });

    it.each([
        ['DECLARE @x INT = (SELECT MAX(id) FROM src), @y INT = (SELECT MIN(id) FROM other_src)', ['other_src', 'src']],
        ['DECLARE @x INT = COALESCE((SELECT MAX(id) FROM src), 0)', ['src']],
        ["DECLARE @x INT = CASE WHEN 1=1 THEN (SELECT MAX(id) FROM src) ELSE 0 END; PRINT 'FROM fake'", ['src']],
    ] as const)('tracks all initializer sources without inventing a variable table: %s', (sql, reads) => {
        expect(flow(sql, 'TransactSQL')).toMatchObject({ reads, writes: [] });
        const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'declare.sql', 'TransactSQL');
        expect([...new Set(result.references.map(reference => reference.tableName))].sort()).toEqual(reads);
        expect(result.warnings).toEqual([]);
        expect(result.queries.some(query => query.subqueries.length > 0)).toBe(true);
    });

    it.each([
        'CREATE PROC dbo.p AS BEGIN BEGIN TRANSACTION; INSERT INTO tgt SELECT id FROM src; COMMIT TRANSACTION; END',
        'ALTER PROCEDURE dbo.p @x INT = 1 WITH EXECUTE AS OWNER AS BEGIN INSERT INTO tgt SELECT id FROM src; END',
        "CREATE OR ALTER PROCEDURE [AS] @x NVARCHAR(100)=N'AS SELECT fake' WITH EXECUTE AS 'AS' AS BEGIN TRAN INSERT INTO tgt SELECT id FROM src COMMIT END",
        '-- header\nCREATE PROCEDURE p AS\nBEGIN\nBEGIN TRAN\nINSERT INTO tgt SELECT id FROM src\nCOMMIT\nEND',
    ])('reads the static procedure body and preserves original SQL: %s', sql => {
        expect(flow(sql, 'TransactSQL')).toMatchObject({ reads: ['src'], writes: ['tgt'] });
        const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'procedure.sql', 'TransactSQL');
        expect([...new Set(result.references.map(reference => reference.tableName))].sort()).toEqual(['src', 'tgt']);
        expect(result.warnings).toEqual([]);
        expect(parseSqlBatch(sql, 'TransactSQL').queries.map(query => query.sql).join('\n')).toBe(sql);
    });

    it('reads a single-statement procedure body starting with DDL (no BEGIN block)', () => {
        const truncateSql = 'CREATE PROC dbo.p WITH EXEC AS OWNER AS TRUNCATE TABLE tgt';
        expect(flow(truncateSql, 'TransactSQL')).toMatchObject({ writes: ['tgt'], partial: [false] });

        const alterViewSql = 'CREATE PROC dbo.p WITH EXEC AS OWNER AS ALTER VIEW v AS SELECT id FROM src';
        expect(flow(alterViewSql, 'TransactSQL')).toMatchObject({ reads: ['src'], partial: [false] });
        const result = new ReferenceExtractor().extractReferencesWithStatus(alterViewSql, 'procedure.sql', 'TransactSQL');
        expect(result.references.map(reference => reference.tableName)).toEqual(['src']);
        expect(result.warnings).toEqual([]);
    });

    it.each<[string, Record<string, string[]>]>([
        ['WITH c AS (SELECT id FROM src1) SELECT id FROM c; INSERT INTO tgt SELECT id FROM src2;', { tgt: ['src2'] }],
        ['WITH c AS (SELECT id FROM src1) UPDATE t SET a = 1 FROM t JOIN c ON c.id = t.id; INSERT INTO tgt SELECT id FROM src2;', { tgt: ['src2'] }],
        ['WITH c AS (SELECT id FROM src1) SELECT id FROM c; WITH d AS (SELECT id FROM src2) INSERT INTO tgt SELECT id FROM d;', { tgt: ['d'] }],
        ['WITH c AS (SELECT id FROM src1) INSERT INTO tgt SELECT id FROM c; WITH d AS (SELECT id FROM src2) INSERT INTO tgt2 SELECT id FROM d;', { tgt: ['c'], tgt2: ['d'] }],
        ['WITH c AS (SELECT id FROM src1), e AS (SELECT id FROM c) INSERT INTO tgt (id) SELECT id FROM e; SELECT id FROM src2;', { tgt: ['e'] }],
    ])('links each target in a procedure body to its own sources: %s', (body, expected) => {
        for (const sql of [`CREATE PROC p AS BEGIN ${body} END`, `CREATE PROC p AS\nBEGIN\nSET NOCOUNT ON;\n${body}\nEND`]) {
            const [query] = parseSqlBatch(sql, 'TransactSQL').queries;
            expect(query.partial).toBeUndefined();
            const sources = (id: string): string[] => query.edges.filter(edge => edge.target === id).flatMap(edge => {
                const node = query.nodes.find(candidate => candidate.id === edge.source);
                return node?.type === 'table' ? [node.label] : sources(edge.source);
            });
            const targets = query.nodes.filter(node => node.type === 'table' && expected[node.label]);
            expect(Object.fromEntries(targets.map(node => [node.label, sources(node.id)]))).toEqual(expected);
        }
    });

    it('keeps procedures in separate GO batches and reports original table locations', () => {
        const sql = 'CREATE PROC p AS\nBEGIN TRAN\nINSERT INTO first_target SELECT id FROM first_source\nCOMMIT\nGO\nCREATE PROC q AS\nSELECT id FROM second_source';
        expect(flow(sql, 'TransactSQL')).toMatchObject({ reads: ['first_source', 'second_source'], writes: ['first_target'] });
        const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'procedures.sql', 'TransactSQL');
        expect(result.warnings).toEqual([]);
        expect(result.references).toEqual(expect.arrayContaining([
            expect.objectContaining({ tableName: 'first_source', lineNumber: 3 }),
            expect.objectContaining({ tableName: 'first_target', lineNumber: 3, referenceType: 'insert' }),
            expect.objectContaining({ tableName: 'second_source', lineNumber: 7 }),
        ]));
    });

    it('exposes unsupported procedure control flow instead of silently dropping its dependencies', () => {
        const sql = 'CREATE PROC p @x INT AS IF @x > 0 INSERT INTO tgt SELECT id FROM src';
        const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'procedure.sql', 'TransactSQL');
        expect(result.references.map(reference => reference.tableName).sort()).toEqual(['src', 'tgt']);
        expect(result.warnings.length).toBeGreaterThan(0);
    });

    it.each([
        '-- Load orders\nDECLARE @x INT = 1;\nSELECT * FROM src;',
        '/* header */\nEXEC p;\nSELECT * FROM src;',
        '-- header\nUSE db\nGO\nSELECT * FROM src',
        'DECLARE @x INT;\n-- second\nDECLARE @y INT;\nSELECT * FROM src;',
        'EXEC p WITH RECOMPILE;\nSELECT * FROM src;',
    ])('shows no partial tab for %j', sql => {
        const result = flow(sql, 'TransactSQL');
        expect(result.partial).not.toContain(true);
        expect(result.reads).toEqual(['src']);
    });

    it('parses the bundled T-SQL example without a partial tab', () => {
        const sql = readFileSync(join(__dirname, '../../../examples/tvf-transactsql.sql'), 'utf8');
        expect(flow(sql, 'TransactSQL').partial).not.toContain(true);
    });

    it('shows no partial tab for TRY and CATCH block ends', () => {
        const result = flow('BEGIN TRY\n INSERT INTO t SELECT * FROM s;\nEND TRY\nBEGIN CATCH\n ROLLBACK;\nEND CATCH', 'TransactSQL');
        expect(result).toMatchObject({ reads: ['s'], writes: ['t'] });
        expect(result.partial).not.toContain(true);
    });

    it.each([
        ['BEGIN TRAN INSERT INTO tgt SELECT * FROM src COMMIT', ['src'], ['tgt']],
        ['BEGIN TRANSACTION t1 WITH MARK \'m\' UPDATE tgt SET b = 1 COMMIT TRANSACTION t1', [], ['tgt']],
        ['PRINT \'a\' MERGE INTO tgt USING src ON tgt.id = src.id WHEN MATCHED THEN UPDATE SET a = 1 WHEN NOT MATCHED THEN INSERT (a) VALUES (1);', ['src'], ['tgt']],
    ])('keeps the tables of %j', (sql, reads, writes) => {
        expect(flow(sql, 'TransactSQL')).toMatchObject({ reads, writes });
        expect(workspace(sql, 'TransactSQL')).toEqual([...reads, ...writes].sort());
    });
});

describe('PostgreSQL ONLY', () => {
    it.each<[string, string[], string[]]>([
        ['DELETE FROM ONLY t USING a WHERE t.id = a.id', ['a'], ['t']],
        ['DELETE FROM t USING ONLY a, ONLY b WHERE t.id = a.id', ['a', 'b'], ['t']],
        ['DELETE FROM ONLY (t) WHERE id = 1', [], ['t']],
        ['DELETE FROM ONLY t WHERE id IN (SELECT id FROM ONLY u)', ['u'], ['t']],
        ['UPDATE ONLY t SET a = 1 FROM ONLY s WHERE s.id = t.id', ['s'], ['t']],
        ['SELECT * FROM ONLY (t)', ['t'], []],
        ['SELECT * FROM a, ONLY b', ['a', 'b'], []],
        ['SELECT * FROM ONLY (s.t) x JOIN ONLY (u) ON x.id = u.id', ['t', 'u'], []],
        ['SELECT * FROM ONLY "My T"', ['My T'], []],
        ['SELECT * FROM "only"', ['only'], []],
        ['MERGE INTO ONLY t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1', ['s'], ['t']],
        ['SELECT * FROM ONLY t WHERE (', ['t'], []],
    ])('%j', (sql, reads, writes) => {
        expect(flow(sql, 'PostgreSQL')).toMatchObject({ reads, writes });
        expect(workspace(sql, 'PostgreSQL')).toEqual([...reads, ...writes].sort());
    });

    it.each([
        'SELECT * FROM t FETCH FIRST 1 ROW ONLY',
        'SELECT \'FROM ONLY x\', "only" FROM t -- FROM ONLY y\n/* , ONLY z */',
        'SELECT a, only FROM t',
        'SELECT $$ FROM ONLY x $$ FROM t',
    ])('leaves %j unchanged', sql => {
        expect(blankPostgresOnly(sql)).toBe(sql);
    });

    it('keeps every other character at its position', () => {
        const sql = 'SELECT *\nFROM ONLY (s.t) x,\n  ONLY u';
        const blanked = blankPostgresOnly(sql);
        expect(blanked).toHaveLength(sql.length);
        for (const part of ['s.t', ' x,', 'u']) { expect(blanked.indexOf(part)).toBe(sql.indexOf(part)); }
        expect(blanked).not.toMatch(/ONLY|[()]/);
    });

    it('does not change other dialects', () => {
        expect(flow('SELECT * FROM only', 'MySQL').reads).toEqual(['only']);
    });
});

describe('subqueries in INSERT and REPLACE assignments', () => {
    it.each<[string, string[]]>([
        ['REPLACE INTO t SET a = (SELECT x FROM s)', ['s']],
        ['INSERT INTO t SET a = (SELECT x FROM s), b = 2', ['s']],
        ['INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = (SELECT x FROM o)', ['o']],
        ['INSERT INTO t SELECT * FROM s ON DUPLICATE KEY UPDATE a = (SELECT x FROM o)', ['o', 's']],
        ['INSERT INTO t VALUES ((SELECT a FROM s1), (SELECT b FROM s2))', ['s1', 's2']],
        ['REPLACE INTO t VALUES (1)', []],
    ])('%j', (sql, reads) => {
        for (const dialect of ['MySQL', 'MariaDB'] as SqlDialect[]) {
            expect(flow(sql, dialect)).toMatchObject({ reads, writes: ['t'] });
            expect(workspace(sql, dialect)).toEqual([...reads, 't'].sort());
        }
    });

    it('connects every source to the target', () => {
        const [query] = parseSqlBatch('INSERT INTO t SELECT * FROM s ON DUPLICATE KEY UPDATE a = (SELECT x FROM o)', 'MySQL').queries;
        const target = query.nodes.find(node => node.type === 'table' && node.accessMode === 'write')!;
        expect(query.edges.filter(edge => edge.target === target.id)).toHaveLength(2);
    });

    it('describes a REPLACE source as a SELECT only when it is one', () => {
        const details = (sql: string) => parseSqlBatch(sql, 'MySQL').queries[0].nodes.flatMap(node => node.details ?? []);
        expect(details('REPLACE INTO t SELECT * FROM s')).toContain('Source: SELECT');
        expect(details('REPLACE INTO t VALUES ((SELECT x FROM s))')).not.toContain('Source: SELECT');
    });

    it.each<[string, string[]]>([
        ['INSERT INTO t (id, a) SELECT id, a FROM s ON CONFLICT (id) DO UPDATE SET a = (SELECT x FROM o)', ['o', 's']],
        ['INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = (SELECT x FROM o) WHERE t.id IN (SELECT id FROM f)', ['f', 'o']],
    ])('tracks ON CONFLICT DO UPDATE subqueries in PostgreSQL and SQLite: %j', (sql, reads) => {
        for (const dialect of ['PostgreSQL', 'SQLite'] as SqlDialect[]) {
            expect(flow(sql, dialect)).toMatchObject({ reads, writes: ['t'], partial: [false] });
            expect(workspace(sql, dialect)).toEqual([...reads, 't'].sort());
        }
    });
});

describe('astifySql dialect rewrites with semicolons and EXPLAIN', () => {
    it('retains BigQuery UPDATE ... FROM sources even with a trailing semicolon', () => {
        const sql = 'UPDATE tgt SET a = src.a FROM src WHERE tgt.id = src.id;';
        expect(flow(sql, 'BigQuery')).toMatchObject({ reads: ['src'], writes: ['tgt'], partial: [false] });
        const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'bq.sql', 'BigQuery');
        expect(result.references.map(ref => ref.tableName).sort()).toEqual(['src', 'tgt']);
        expect(result.warnings).toEqual([]);
    });

    it('applies dialect rewrites after stripping EXPLAIN', () => {
        expect(flow('EXPLAIN DELETE FROM tgt WHERE id = 1', 'BigQuery')).toMatchObject({ writes: ['tgt'], partial: [false] });
        expect(flow('EXPLAIN UPDATE tgt SET a = src.a FROM src WHERE tgt.id = src.id;', 'BigQuery')).toMatchObject({ reads: ['src'], writes: ['tgt'], partial: [false] });
        expect(flow('EXPLAIN WITH c AS (SELECT id FROM src) INSERT INTO tgt SELECT id FROM c', 'TransactSQL')).toMatchObject({ reads: ['c', 'src'], writes: ['tgt'], partial: [false] });
    });
});

describe('backslash-escaped quotes in preprocessing masker', () => {
    it.each<SqlDialect>(['MySQL', 'Snowflake', 'BigQuery', 'Databricks', 'Hive', 'Redshift', 'MariaDB'])(
        'hoists nested CTEs cleanly after an escaped quote in %s',
        dialect => {
            const sql = "SELECT 'it\\'s' AS n, x.id FROM (WITH c AS (SELECT id FROM orders) SELECT id FROM c) x";
            expect(flow(sql, dialect)).toMatchObject({ reads: ['c', 'orders'], writes: [], partial: [false] });
            expect(workspace(sql, dialect)).toEqual(['orders']);
        }
    );

    it('preserves Snowflake QUALIFY-bearing string literals containing escaped quotes', () => {
        const sql = "SELECT 'it\\'s a QUALIFY test' AS note FROM orders";
        expect(flow(sql, 'Snowflake')).toMatchObject({ reads: ['orders'], writes: [], partial: [false] });
    });

    it('keeps trailing backslashes as literal characters in PostgreSQL standard strings while honoring E-strings', () => {
        const plain = "SELECT 'C:\\temp\\' AS path, x.id FROM (WITH c AS (SELECT id FROM orders) SELECT id FROM c) x";
        expect(flow(plain, 'PostgreSQL')).toMatchObject({ reads: ['c', 'orders'], writes: [], partial: [false] });
        const escaped = "SELECT E'it\\'s' AS n, x.id FROM (WITH c AS (SELECT id FROM orders) SELECT id FROM c) x";
        expect(flow(escaped, 'PostgreSQL').reads).toEqual(['c', 'orders']);
    });
});

describe('explicit dialect lexing across statement and helper maskers', () => {
    it('keeps PostgreSQL DELETE ... USING joins, WHERE filter, and RETURNING boundary intact across # XOR operators', () => {
        const sql = 'DELETE FROM t USING a JOIN b ON (a.id # 3) = b.id JOIN c ON c.id = b.id WHERE t.id = b.id RETURNING t.id;';
        const result = parseSqlBatch(sql, 'PostgreSQL').queries[0];

        expect(flow(sql, 'PostgreSQL')).toMatchObject({ reads: ['a', 'b', 'c'], writes: ['t'], partial: [false] });
        const filterNode = result.nodes.find(node => node.type === 'filter' && node.label === 'WHERE');
        expect(filterNode).toBeDefined();
        expect(filterNode?.details).toEqual(['t.id = b.id']);
    });

    it('keeps RETURNING out of WHERE when PostgreSQL DELETE WHERE uses # XOR', () => {
        const sql = 'DELETE FROM t USING a WHERE (t.flags # a.mask) > 0 RETURNING t.id;';
        const result = parseSqlBatch(sql, 'PostgreSQL').queries[0];

        expect(flow(sql, 'PostgreSQL')).toMatchObject({ reads: ['a'], writes: ['t'], partial: [false] });
        const filterNode = result.nodes.find(node => node.type === 'filter' && node.label === 'WHERE');
        expect(filterNode?.details).toEqual(['(t.flags # a.mask) > 0']);
    });

    it('does not treat PostgreSQL # XOR as a comment in MERGE ON predicates', () => {
        const sql = `
            MERGE INTO tgt t
            USING src s
            ON (t.flags # s.mask) = 0
            WHEN MATCHED THEN UPDATE SET t.val = s.val;
        `;
        const result = parseSqlBatch(sql, 'PostgreSQL').queries[0];
        const mergeNode = result.nodes.find(node => node.type === 'result' && node.label.startsWith('MERGE INTO'));
        expect(mergeNode?.description).toContain('ON: (t.flags # s.mask) = 0');
    });

    it('does not emit a MySQL backtick warning for backticks inside double-quoted PostgreSQL identifiers', () => {
        const sql = 'SELECT "`col`" FROM t;';
        const result = parseSqlBatch(sql, 'PostgreSQL').queries[0];
        expect(result.hints.some(hint => /backtick|mysql/i.test(hint.message))).toBe(false);
    });
});
