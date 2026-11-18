import { parseSql } from '../../../src/webview/sqlParser';
import { repairJoinKeywordAliases } from '../../../src/shared/astUtils';
import { ReferenceExtractor } from '../../../src/workspace/extraction';
import type { FlowNode, SqlDialect } from '../../../src/webview/types';

function flatten(nodes: FlowNode[]): FlowNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
}

// node-sql-parser's PostgreSQL-family grammars read `a CROSS JOIN b` as `a`
// aliased CROSS plus an INNER JOIN with no condition.
const dialects: SqlDialect[] = ['PostgreSQL', 'Snowflake', 'Redshift', 'Trino', 'SQLite', 'Oracle', 'Databricks', 'MySQL', 'BigQuery', 'TransactSQL'];

describe('CROSS and NATURAL JOIN parsing', () => {
    it.each(dialects)('keeps CROSS JOIN and the left table alias in %s', (dialect) => {
        const nodes = flatten(parseSql('SELECT a.id, b.id FROM a CROSS JOIN b', dialect, { allowDialectFallback: false }).nodes);
        expect(nodes.find(node => node.type === 'table' && node.label === 'a')?.alias).toBeUndefined();
        expect(nodes.filter(node => node.type === 'join').map(node => node.joinType)).toEqual(['CROSS JOIN']);
    });

    it.each(['PostgreSQL', 'Snowflake', 'Trino'] as SqlDialect[])('repairs chained CROSS JOINs and NATURAL JOIN in %s', (dialect) => {
        const chained = flatten(parseSql('SELECT 1 FROM a CROSS JOIN b CROSS JOIN c', dialect, { allowDialectFallback: false }).nodes);
        expect(chained.filter(node => node.type === 'join').map(node => node.joinType)).toEqual(['CROSS JOIN', 'CROSS JOIN']);
        expect(chained.filter(node => node.type === 'table').map(node => node.alias)).toEqual([undefined, undefined, undefined]);

        const natural = flatten(parseSql('SELECT 1 FROM a NATURAL LEFT JOIN b', dialect, { allowDialectFallback: false }).nodes);
        expect(natural.filter(node => node.type === 'join').map(node => node.joinType)).toEqual(['NATURAL LEFT JOIN']);
    });

    it('leaves joins with a condition alone', () => {
        const ast = { from: [{ table: 'a', as: 'CROSS' }, { table: 'b', as: null, join: 'INNER JOIN', on: { type: 'bool', value: true } }] };
        repairJoinKeywordAliases(ast);
        expect(ast.from[0].as).toBe('CROSS');
        expect(ast.from[1].join).toBe('INNER JOIN');
    });

    it('repairs CROSS JOIN inside CTEs and subqueries', () => {
        const nodes = flatten(parseSql('WITH x AS (SELECT * FROM a CROSS JOIN b) SELECT * FROM (SELECT * FROM x CROSS JOIN c) s', 'PostgreSQL', { allowDialectFallback: false }).nodes);
        expect(nodes.some(node => node.alias === 'CROSS')).toBe(false);
        expect(nodes.filter(node => node.type === 'join').map(node => node.joinType)).toEqual(['CROSS JOIN', 'CROSS JOIN']);
    });

    it('keeps Workspace references for CROSS JOIN', () => {
        const references = new ReferenceExtractor().extractReferencesWithStatus('SELECT * FROM a CROSS JOIN b;', '/a.sql', 'PostgreSQL').references;
        expect(references.map(ref => ref.tableName).sort()).toEqual(['a', 'b']);
        expect(references.some(ref => ref.alias === 'CROSS')).toBe(false);
    });
});
