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
});
