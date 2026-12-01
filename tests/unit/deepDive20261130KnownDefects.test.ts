import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Parser } from 'node-sql-parser';
import { stripSqlComments } from '../../src/shared/stringUtils';
import { parseSqlBatch } from '../../src/webview/sqlParser';
import { detectDialect } from '../../src/webview/parser/dialects/detection';
import { collectDatabricksAnnotations, rewriteDatabricksSyntax } from '../../src/webview/parser/dialects/databricks';
import { ReferenceExtractor } from '../../src/workspace/extraction/referenceExtractor';
import { LineageBuilder } from '../../src/workspace/lineage/lineageBuilder';
import type { FlowNode, SqlDialect } from '../../src/webview/types';
import type { FileAnalysis, WorkspaceIndex } from '../../src/workspace/types';
import { growthAt8x, LINEAR_GROWTH_LIMIT } from '../helpers/workBounds';

/**
 * Regression contracts for defects confirmed by the 2026-11-30 deep dive.
 */

function flow(sql: string, dialect: SqlDialect): { tables: string[]; partial: boolean; hints: string[] } {
    const tables = new Set<string>();
    const visit = (nodes: FlowNode[]): void => nodes.forEach(node => {
        if (node.type === 'table') { tables.add(node.label.toLowerCase()); }
        visit(node.children ?? []);
    });
    const { queries } = parseSqlBatch(sql, dialect);
    queries.forEach(query => {
        visit(query.nodes);
        for (const name of query.tableUsage.keys()) { tables.add(name); }
    });
    return {
        tables: [...tables].sort(),
        partial: queries.some(query => Boolean(query.partial || query.error)),
        hints: queries.flatMap(query => query.hints.map(hint => hint.message)),
    };
}

function workspaceTables(sql: string, dialect: SqlDialect): string[] {
    const { references } = new ReferenceExtractor().extractReferencesWithStatus(sql, 'f.sql', dialect);
    return [...new Set(references.map(ref => ref.tableName.toLowerCase()))].sort();
}

describe('S1: Workspace lineage parses on the extension host', () => {
    // node-sql-parser's PostgreSQL grammar doubles its work for each unclosed
    // "(", and astify() cannot be interrupted. The parser workers time out;
    // LineageBuilder calls it directly, so a small malformed file freezes
    // every extension in the window.
    it('does not run the SQL grammar while building lineage', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-s1-'));
        const filePath = path.join(directory, 'malformed.sql');
        const sql = `WITH a AS (SELECT 1) SELECT ${'('.repeat(4)}1 FROM a`;
        fs.writeFileSync(filePath, sql);
        const astify = jest.spyOn(Parser.prototype, 'astify');
        try {
            const { references, queries } = new ReferenceExtractor().extractReferencesWithStatus(sql, filePath, 'MySQL');
            astify.mockClear();
            const analysis = { filePath, fileName: 'malformed.sql', lastModified: 1, contentHash: '', fileSize: sql.length, definitions: [], references, queries } as FileAnalysis;
            const index = {
                version: 1, lastUpdated: 1, fileCount: 1, files: new Map([[filePath, analysis]]),
                fileHashes: new Map(), definitionMap: new Map(), referenceMap: new Map(),
            } as WorkspaceIndex;
            await new LineageBuilder({ includeExternal: true, includeColumns: true, dialect: 'MySQL' }).buildFromIndexAsync(index);
            expect(astify).not.toHaveBeenCalled();
        } finally {
            astify.mockRestore();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});

describe('P1-P3: quadratic scans', () => {
    it('handles repeated infix operators without rescanning the growing prefix', () => {
        const sql = (count: number) => 'SELECT id FROM t WHERE ' + Array.from({ length: count }, () => "name RLIKE 'x'").join(' AND ');
        expect(growthAt8x(500, sql, rewriteDatabricksSyntax)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    });

    it('P1: rewrites Databricks SQL containing a commented-out block in linear time', () => {
        const sql = (lines: number) => 'SELECT a FROM t;\n' + '-- SELECT a, b FROM old_table WHERE x = 1 AND y = 2 ----\n'.repeat(lines) + 'SELECT b FROM u';
        expect(growthAt8x(100, sql, rewriteDatabricksSyntax)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    });

    it('P2: annotates Databricks SQL containing a long string literal in linear time', () => {
        const sql = (count: number) => `INSERT INTO t VALUES (1, '${'{"k":1},'.repeat(count)}')`;
        expect(growthAt8x(1000, sql, collectDatabricksAnnotations)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    });

    it('P3: detects the dialect of SQL with many blank lines in linear time', () => {
        const sql = (lines: number) => `SELECT a${'\n'.repeat(lines)}FROM t`;
        expect(growthAt8x(5000, sql, detectDialect)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    });
});

describe('C1: comment stripping depends on quoting rules the caller did not give (new in 1.1.0)', () => {
    it.each([
        ['a backslash literal', 'SELECT \'C:\\\' AS p FROM t -- JOIN old'],
        ['an ESCAPE clause', 'SELECT * FROM t WHERE a LIKE \'x\\_%\' ESCAPE \'\\\' -- JOIN old'],
        ['a nested subscript', 'SELECT a[b[1]] FROM t -- JOIN old'],
        ['an array literal', 'SELECT ARRAY[1, -- JOIN old\n2] FROM t'],
    ])('strips a comment after %s', (_case, sql) => {
        expect(stripSqlComments(sql)).not.toContain('JOIN old');
    });

    it('does not show tables named only in a comment', () => {
        const sql = 'COPY (SELECT * FROM src WHERE p LIKE \'a\\%\' ESCAPE \'\\\' -- FROM fake JOIN fake2\n) TO \'/tmp/x\'';
        expect(flow(sql, 'PostgreSQL').tables).not.toContain('fake');
    });
});

describe('C2: scripts whose first words are a session command', () => {
    // T-SQL does not need semicolons, so the whole script is one statement and
    // the rest of it is dropped without a partial-result hint.
    it.each([
        ['BEGIN TRANSACTION\nINSERT INTO tgt SELECT * FROM src\nCOMMIT'],
        ['DECLARE @x INT = 1\nINSERT INTO tgt SELECT * FROM src'],
        ['EXEC p\nINSERT INTO tgt SELECT * FROM src'],
        ['PRINT \'x\'\nINSERT INTO tgt SELECT * FROM src'],
        ['BEGIN\nINSERT INTO tgt SELECT * FROM src\nEND'],
    ])('SQL Flow keeps the tables of %j', sql => {
        expect(flow(sql, 'TransactSQL').tables).toEqual(['src', 'tgt']);
    });

    it.each([
        ['BEGIN TRANSACTION\nINSERT INTO tgt SELECT * FROM src\nCOMMIT', ['src', 'tgt']],
        ['USE db\nGO\nSELECT * FROM src', ['src']],
    ])('Workspace keeps the tables of %j', (sql, tables) => {
        expect(workspaceTables(sql, 'TransactSQL')).toEqual(tables);
    });

    it('SQL Flow draws the query of an EXPLAIN', () => {
        expect(flow('EXPLAIN SELECT * FROM src JOIN oth ON src.id = oth.id', 'PostgreSQL').tables).toEqual(['oth', 'src']);
    });
});

describe('C3-C8: tables lost without a partial-result hint', () => {
    it('C3: T-SQL WITH ... INSERT draws something', () => {
        const result = flow('WITH c AS (SELECT * FROM src) INSERT INTO tgt SELECT * FROM c', 'TransactSQL');
        expect(result.tables).toEqual(expect.arrayContaining(['src', 'tgt']));
    });

    it('C3: T-SQL WITH ... INSERT is indexed', () => {
        expect(workspaceTables('WITH c AS (SELECT * FROM src) INSERT INTO tgt SELECT * FROM c', 'TransactSQL')).toEqual(['src', 'tgt']);
    });

    it('C4: BigQuery DELETE FROM targets the table, not the word FROM', () => {
        expect(flow('DELETE FROM tgt WHERE id = 1', 'BigQuery').tables).toEqual(['tgt']);
    });

    it('C4: BigQuery DELETE FROM is indexed', () => {
        expect(workspaceTables('DELETE FROM tgt WHERE id = 1', 'BigQuery')).toEqual(['tgt']);
    });

    it('C5: BigQuery UPDATE ... FROM keeps its source', () => {
        const sql = 'UPDATE tgt SET a = src.a FROM src WHERE tgt.id = src.id';
        expect(flow(sql, 'BigQuery').tables).toEqual(['src', 'tgt']);
        expect(workspaceTables(sql, 'BigQuery')).toEqual(['src', 'tgt']);
    });

    it.each(['SELECT * FROM ONLY src', 'DELETE FROM ONLY src WHERE id = 1', 'UPDATE ONLY src SET a = 1'])(
        'C6: PostgreSQL reads ONLY as a keyword in %j', sql => {
            expect(flow(sql, 'PostgreSQL').tables).toEqual(['src']);
        });

    it.each<[string, string[]]>([
        ['UPDATE tgt SET a = (SELECT max(a) FROM src) WHERE id = 2', ['src', 'tgt']],
        ['INSERT INTO tgt VALUES ((SELECT max(id) FROM src))', ['src', 'tgt']],
    ])('C7: scalar subquery written by %j is indexed', (sql, tables) => {
        expect(workspaceTables(sql, 'PostgreSQL')).toEqual(tables);
    });

    it.each<[string, string[]]>([
        ['UPDATE tgt SET a = (SELECT max(a) FROM src) WHERE id = 2', ['src', 'tgt']],
        ['INSERT INTO tgt VALUES ((SELECT max(id) FROM src))', ['src', 'tgt']],
        ['SELECT CASE WHEN EXISTS (SELECT 1 FROM oth) THEN 1 END FROM src', ['oth', 'src']],
    ])('C7: SQL Flow shows the subquery table of %j', (sql, tables) => {
        expect(flow(sql, 'PostgreSQL').tables).toEqual(tables);
    });

    it.each(['MySQL', 'MariaDB', 'SQLite'] as SqlDialect[])('C8: %s REPLACE INTO is indexed', dialect => {
        expect(workspaceTables('REPLACE INTO tgt SELECT * FROM src', dialect)).toEqual(['src', 'tgt']);
    });
});

describe('C9: documented performance hints that never fire', () => {
    it.each([
        ['id IN (SELECT id FROM u)', 'IN subquery'],
        ['EXISTS (SELECT 1 FROM u WHERE u.id = t.id)', 'EXISTS subquery'],
    ])('recognizes supported subquery AST shapes for %s', (predicate, label) => {
        expect(flow(`SELECT a FROM t WHERE ${predicate} LIMIT 5`, 'MySQL').hints.some(message => message.includes(label))).toBe(true);
    });

    // The checks read AST shapes node-sql-parser does not produce: arguments
    // are `expr_list` nodes and function names are arrays.
    it.each(['YEAR(d) = 2024', 'UPPER(n) = \'X\'', 'COALESCE(n, 0) = 1'])('reports the function in WHERE %s', condition => {
        const { hints } = flow(`SELECT a FROM t WHERE ${condition} LIMIT 5`, 'MySQL');
        expect(hints.filter(hint => /index usage/.test(hint))).toHaveLength(1);
    });

    it('warns about NOT IN with a subquery', () => {
        const { hints } = flow('SELECT a FROM t WHERE id NOT IN (SELECT id FROM u) LIMIT 5', 'MySQL');
        expect(hints.some(hint => /NOT IN/.test(hint))).toBe(true);
    });
});

describe('C10: additional statement and expression variants', () => {
    it.each<[SqlDialect, string]>([
        ['TransactSQL', 'ALTER VIEW report AS SELECT * FROM src'],
        ['BigQuery', 'SELECT ARRAY(SELECT id FROM src) AS ids'],
        ['MySQL', 'CREATE TABLE tgt LIKE src'],
        ['Hive', 'CREATE TABLE tgt LIKE src'],
        ['Trino', 'SELECT * FROM tgt WHERE EXISTS (SELECT 1 FROM src WHERE src.id = tgt.id)'],
    ])('%s preserves the source of %s', (dialect, sql) => {
        expect(flow(sql, dialect).tables).toContain('src');
        expect(workspaceTables(sql, dialect)).toContain('src');
        expect(flow(sql, dialect).partial).toBe(false);
    });

    it('includes tables read by an ORDER BY expression subquery in Workspace', () => {
        expect(workspaceTables('SELECT id FROM tgt ORDER BY (SELECT max(id) FROM src)', 'PostgreSQL')).toEqual(['src', 'tgt']);
    });
});
