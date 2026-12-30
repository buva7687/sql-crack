/** Quoted names are blanked in the structural SQL view; code that needs to see them must not lose them. */
import { spawnSync } from 'child_process';
import * as path from 'path';
import { detectDialectSyntaxPatterns } from '../../../src/webview/parser/dialects/detection';
import { detectDialect, parseSqlBatch } from '../../../src/webview/sqlParser';
import type { FlowNode, SqlDialect } from '../../../src/webview/types';

const bt = (sql: string): string => sql.replace(/~/g, '`');

function allNodes(sql: string, dialect: SqlDialect): FlowNode[] {
    const out: FlowNode[] = [];
    const visit = (nodes: FlowNode[]): void => nodes.forEach(node => { out.push(node); visit(node.children ?? []); });
    parseSqlBatch(sql, dialect).queries.forEach(query => visit(query.nodes));
    return out;
}

const tableLabels = (sql: string, dialect: SqlDialect): string[] =>
    [...new Set(allNodes(sql, dialect).filter(node => node.type === 'table').map(node => node.label))].sort();

const selectedColumns = (sql: string, dialect: SqlDialect): string[] =>
    allNodes(sql, dialect).filter(node => node.type === 'select').flatMap(node => (node.columns ?? []).map(column => column.name));

const similarHints = (sql: string, dialect: SqlDialect): string[] =>
    parseSqlBatch(sql, dialect).queries.flatMap(query => query.hints.map(hint => hint.message)).filter(message => /similar subqueries/.test(message));

describe('Databricks detection with backtick-quoted names', () => {
    it.each([
        'OPTIMIZE ~events~',
        'OPTIMIZE ~main~.~sales~.~my events~',
        'VACUUM ~events~ RETAIN 168 HOURS',
        'VACUUM ~my events~ DRY RUN',
        'INSERT INTO ~t~ REPLACE WHERE d = 1 SELECT * FROM s',
        'INSERT INTO ~main~.~s~.~t~ REPLACE WHERE d = 1 SELECT * FROM s',
        "COPY INTO ~t~ FROM '/x' FILEFORMAT = PARQUET",
    ])('detects %s', template => {
        expect(detectDialect(bt(template)).dialect).toBe('Databricks');
    });

    it('scores time travel on a quoted table and does not read keywords inside quoted names', () => {
        expect(detectDialect(bt('SELECT * FROM ~sales~@v5')).scores.Databricks).toBe(2);
        expect(detectDialect(bt('SELECT * FROM ~QUALIFY~ JOIN ~a.b.c~ ON 1 = 1')).scores).toEqual({ MySQL: 1 });
    });
});

describe('very large unterminated quoted names', () => {
    it.each(['`', '"'])('detects a dialect without overflowing the stack after a stray %s', quote => {
        expect(() => detectDialect(`SELECT a, ${quote}b FROM t\n${'x'.repeat(9_500_000)}`)).not.toThrow();
    });

    // V8 sometimes compiles a regex without optimization, and only then did the
    // time-travel check overflow. Force that mode in a separate process, because
    // the flag would otherwise affect every test that shares this worker.
    it.each(['`', '"'])('does not overflow with unoptimized regexes after a stray %s', quote => {
        const root = path.resolve(__dirname, '../../..');
        const script = `
            const fs = require('fs');
            const ts = require('typescript');
            require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
                compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
            }).outputText, file);
            const { detectDialectSyntaxPatterns } = require('./src/webview/parser/dialects/detection.ts');
            const sql = 'SELECT a, ' + process.argv[1] + 'b FROM t\\n' + 'x'.repeat(9_500_000);
            console.log(detectDialectSyntaxPatterns(sql).hasDatabricksTimeTravel);
        `;
        const result = spawnSync(process.execPath, ['--no-regexp-optimization', '-e', script, quote], { cwd: root, encoding: 'utf8' });
        expect(result.stderr).not.toMatch(/RangeError/);
        expect(result.stdout.trim()).toBe('false');
    });
});

describe('Delta and Trino time travel', () => {
    it.each([
        ['SELECT * FROM t VERSION AS OF 3', true],
        ['SELECT * FROM t TIMESTAMP  AS  OF ts', true],
        ['SELECT * FROM t FOR VERSION AS OF 3', false],
        ['SELECT * FROM t FOR \n  TIMESTAMP AS OF ts', false],
        ['SELECT * FROM a FOR VERSION AS OF 3 JOIN b VERSION AS OF 4 ON a.id = b.id', true],
        ['SELECT * FROM xFOR VERSION AS OF 3', true],
    ])('%s: Delta syntax is %s', (sql, expected) => {
        expect(detectDialectSyntaxPatterns(sql).hasDatabricksTimeTravel).toBe(expected);
    });
});

describe('quoted CTE names in approximated bulk statements', () => {
    it.each<[SqlDialect, string]>([
        ['Hive', 'WITH ~recent~ AS (SELECT * FROM bronze.orders) INSERT OVERWRITE TABLE silver.orders_out SELECT * FROM ~recent~'],
        ['Hive', 'WITH ~a~ AS (SELECT * FROM bronze.orders), ~b c~ AS (SELECT * FROM ~a~) INSERT OVERWRITE TABLE silver.orders_out SELECT * FROM ~b c~'],
        ['Hive', 'WITH ~recent~ (id) AS (SELECT * FROM bronze.orders) INSERT OVERWRITE TABLE silver.orders_out SELECT * FROM recent'],
    ])('does not show the CTE as a source table in %s: %s', (dialect, template) => {
        expect(tableLabels(bt(template), dialect)).toEqual(['orders', 'orders_out']);
    });
});

describe('similar-subquery hint with quoted table names', () => {
    const joined = (left: string, right: string): string =>
        `SELECT * FROM (SELECT id FROM ${left} WHERE x = 1) a JOIN (SELECT id FROM ${right} WHERE x = 1) b ON a.id = b.id`;

    it.each<[SqlDialect, string, string]>([
        ['MySQL', '`orders`', '`refunds`'],
        ['BigQuery', '`p.d.orders`', '`p.d.refunds`'],
        ['Databricks', '`main`.`orders`', '`main`.`refunds`'],
        ['TransactSQL', '[orders]', '[refunds]'],
        ['TransactSQL', '[dbo].[orders]', '[dbo].[refunds]'],
        ['PostgreSQL', '"orders"', '"refunds"'],
        ['PostgreSQL', 'größe', 'grün'],
        ['BigQuery', 'my-project.ds.orders', 'my-project.ds.refunds'],
        ['Oracle', 'sys$a', 'sys$b'],
    ])('stays silent for different tables in %s (%s, %s)', (dialect, left, right) => {
        expect(similarHints(joined(left, right), dialect)).toEqual([]);
    });

    it.each<[SqlDialect, string, string]>([
        ['MySQL', '`orders`', '`orders`'],
        ['MySQL', '`orders`', 'orders'],
        ['TransactSQL', '[dbo].[orders]', 'dbo.orders'],
        ['PostgreSQL', '"orders"', '"orders"'],
        ['PostgreSQL', 'orders', 'orders'],
    ])('still reports the same table in %s (%s, %s)', (dialect, left, right) => {
        expect(similarHints(joined(left, right), dialect)).toEqual(['2 similar subqueries detected']);
    });
});

describe('similar-subquery hint with FROM inside a function call', () => {
    const filtered = (left: string, right: string): string =>
        `SELECT * FROM t WHERE a IN (SELECT ${left} WHERE x = 1) AND b IN (SELECT ${right} WHERE x = 1)`;

    it('compares the table, not the EXTRACT argument', () => {
        expect(similarHints(filtered('extract(year from d) FROM "orders"', 'extract(year from d) FROM "refunds"'), 'PostgreSQL')).toEqual([]);
        expect(similarHints(filtered('extract(year from o.c) FROM orders o', 'extract(year from o.u) FROM orders o'), 'PostgreSQL'))
            .toEqual(['2 similar subqueries detected']);
    });
});

describe('Teradata CREATE TABLE with quoted names', () => {
    it.each([
        'CREATE TABLE "d" AS (SELECT region, SUM(a) FROM sales GROUP BY region) WITH DATA',
        'CREATE VOLATILE TABLE "d" AS (SELECT region, COALESCE(a, 0) FROM sales) WITH DATA ON COMMIT PRESERVE ROWS',
        'CREATE TABLE "x y"."d" AS (SELECT region, SUM(a) FROM sales GROUP BY region) WITH DATA AND STATISTICS',
    ])('keeps the source query of %s', sql => {
        expect(tableLabels(sql, 'Teradata')).toEqual(['sales']);
        expect(parseSqlBatch(sql, 'Teradata').queries[0].partial).toBeFalsy();
    });

    it.each([
        'CREATE TABLE "t" (a DECIMAL(10,2), b INTEGER)',
        'CREATE TABLE "t", NO FALLBACK (a DECIMAL(10,2), b INTEGER) PRIMARY INDEX (a)',
    ])('keeps the column list of %s', sql => {
        expect(parseSqlBatch(sql, 'Teradata').queries[0].partial).toBeFalsy();
    });
});

describe('Snowflake trailing-comma removal', () => {
    it.each([
        ['SELECT id, "name" FROM t', ['id', 'name']],
        ['SELECT "id", "name" FROM "T" WHERE "a" = 1', ['id', 'name']],
        ['SELECT id, `name` FROM t', ['id', 'name']],
        ["SELECT id, 'x' FROM t", ['id', 'x']],
        ['SELECT id, $$x$$ FROM t', ['id', 'x']],
    ])('keeps every column of %s', (sql, columns) => {
        expect(selectedColumns(sql, 'Snowflake')).toEqual(columns);
    });

    it.each([
        'SELECT id, name, FROM t',
        'SELECT id, "name", FROM t',
        'SELECT id, name, /* last */ FROM t',
        'SELECT id, name, -- last\nFROM t',
    ])('still removes a real trailing comma from %s', sql => {
        expect(selectedColumns(sql, 'Snowflake')).toEqual(['id', 'name']);
        expect(parseSqlBatch(sql, 'Snowflake').queries[0].partial).toBeFalsy();
    });
});
