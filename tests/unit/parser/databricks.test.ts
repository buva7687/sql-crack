import { parseSql, parseSqlBatch, preprocessDatabricksSyntax } from '../../../src/webview/sqlParser';
import type { SqlDialect } from '../../../src/webview/types';
import { normalizeDialect } from '../../../src/shared/dialect';
import { isValidDialect } from '../../../src/webview/state/persistedViewState';
import { readFileSync } from 'fs';
import { join } from 'path';

const dialect = 'Databricks' as SqlDialect;

describe('Databricks core SQL support', () => {
    it('preserves catalog and schema identities for joined relations', () => {
        const sql = 'SELECT o.id FROM main.sales.orders o JOIN main.sales.customers c ON o.customer_id = c.id';
        const result = parseSql(sql, dialect, { allowDialectFallback: false });

        expect(result.error).toBeUndefined();
        expect(result.partial).toBeUndefined();
        expect(result.nodes).toEqual(expect.arrayContaining([
            expect.objectContaining({
                type: 'table', label: 'orders', alias: 'o',
                relationIdentity: { qualifiers: ['main', 'sales'], alias: 'o' },
            }),
            expect.objectContaining({
                type: 'table', label: 'customers', alias: 'c',
                relationIdentity: { qualifiers: ['main', 'sales'], alias: 'c' },
            }),
            expect.objectContaining({ type: 'join', joinType: 'INNER JOIN' }),
        ]));
    });

    it.each(['Databricks', 'DATABRICKS', 'spark', 'sparksql', 'spark sql', 'delta'])(
        'normalizes the configured dialect %s', name => {
            expect(normalizeDialect(name)).toBe('Databricks');
        }
    );

    it('restores Databricks from persisted view state', () => {
        expect(isValidDialect('Databricks')).toBe(true);
    });

    it('resolves backtick CTE names without inheriting Snowflake case sensitivity', () => {
        const result = parseSql(
            'WITH `Recent` AS (SELECT id FROM `Main`.`Sales`.`Orders`) SELECT id FROM recent',
            dialect,
            { allowDialectFallback: false }
        );

        expect(result.partial).toBeUndefined();
        expect(result.nodes.some(node => node.type === 'cte' && node.label === 'WITH Recent')).toBe(true);
        expect(result.nodes.some(node => node.tableCategory === 'physical' && node.label.toLowerCase() === 'recent')).toBe(false);
        expect(result.hints.some(hint => hint.message === 'MySQL-specific syntax detected')).toBe(false);
        const cte = result.nodes.find(node => node.type === 'cte')!;
        const reference = result.nodes.find(node => node.tableCategory === 'cte_reference')!;
        expect(result.edges).toContainEqual(expect.objectContaining({ source: cte.id, target: reference.id }));
    });

    it('honors an explicit Databricks batch directive', () => {
        const result = parseSqlBatch('-- dialect: Databricks\nSELECT id FROM main.sales.orders;', 'MySQL');

        expect(result.queries).toHaveLength(1);
        expect(result.queries[0].partial).toBeUndefined();
        expect(result.queries[0].nodes).toContainEqual(expect.objectContaining({
            label: 'orders', relationIdentity: { qualifiers: ['main', 'sales'], alias: undefined },
        }));
    });

    it('parses time travel and lists it on the table node', () => {
        const sql = 'SELECT id FROM main.sales.orders VERSION AS OF 12';
        const result = parseSql(sql, dialect, { allowDialectFallback: false });

        expect(result.partial).toBeUndefined();
        expect(result.sql).toBe(sql);
        expect(result.nodes.find(node => node.label === 'orders')?.details).toContain('Time travel: Version 12');
    });

    it('normalizes escaped identifiers while preserving literals and comments', () => {
        const sql = 'SELECT \'keep `literal`\', "keep `double`", `a``b"c` FROM `Main`.`Sales`.`Orders` '
            + '-- keep `comment`\n/* outer /* inner `comment` */ `comment` */';
        const rewritten = preprocessDatabricksSyntax(sql, dialect);

        expect(rewritten).toBe('SELECT \'keep `literal`\', \'keep `double`\', "a`b""c" FROM "Main"."Sales"."Orders" '
            + '-- keep `comment`\n/* outer /* inner `comment` */ `comment` */');
        expect(preprocessDatabricksSyntax(sql, 'Hive')).toBeNull();
        expect(preprocessDatabricksSyntax("SELECT 'unterminated `literal`", dialect)).toBeNull();
    });

    it('parses the core example with table, view and CTE statements', () => {
        const sql = readFileSync(join(__dirname, '../../../examples/databricks-basic.sql'), 'utf8');
        const result = parseSqlBatch(sql, dialect, undefined, { allowDialectFallback: false });

        expect(result.queries).toHaveLength(3);
        for (const query of result.queries) {
            expect(query.error).toBeUndefined();
            expect(query.partial).toBeUndefined();
        }
        expect(result.queries[2].nodes).toContainEqual(expect.objectContaining({
            type: 'table', label: 'customers', relationIdentity: { qualifiers: ['main', 'sales'], alias: 'c' },
        }));
    });
});
