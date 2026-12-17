import { parseSql } from '../../../src/webview/sqlParser';
import type { FlowNode, SqlDialect } from '../../../src/webview/types';

const CTES = 'WITH a AS (SELECT id, name FROM src_a), b AS (SELECT id FROM src_b) ';

function lineage(sql: string, dialect: SqlDialect) {
    const result = parseSql(sql, dialect, { allowDialectFallback: false });
    expect(result.error).toBeUndefined();
    return result.columnLineage.map(column => ({
        output: column.outputColumn,
        sources: column.sources.map(source => `${source.table}.${source.column}`),
    }));
}

describe('qualified star exclusions', () => {
    it.each([
        ['Snowflake', 'EXCLUDE'],
        ['Databricks', 'EXCEPT'],
    ] as Array<[SqlDialect, string]>)('removes a qualified column only from its relation in %s', (dialect, keyword) => {
        expect(lineage(`${CTES}SELECT * ${keyword} (a.id) FROM a JOIN b ON a.id = b.id`, dialect)).toEqual([
            { output: 'name', sources: ['a.name'] },
            { output: 'id', sources: ['b.id'] },
        ]);
    });

    it('still removes an unqualified column from every relation', () => {
        expect(lineage(`${CTES}SELECT * EXCLUDE (id) FROM a JOIN b ON a.id = b.id`, 'Snowflake')).toEqual([
            { output: 'name', sources: ['a.name'] },
        ]);
    });

    it('leaves the star unexpanded when the qualifier names no relation in the FROM clause', () => {
        expect(lineage(`${CTES}SELECT * EXCLUDE (zz.id) FROM a JOIN b ON a.id = b.id`, 'Snowflake')
            .map(column => column.output)).toEqual(['*']);
    });

    it('distinguishes case-sensitive Snowflake aliases inside an exclusion', () => {
        const sql = `${CTES}SELECT * EXCLUDE ("a".id) FROM a "a" JOIN b "A" ON "a".id = "A".id`;
        expect(lineage(sql, 'Snowflake')).toEqual([
            { output: 'name', sources: ['a.name'] },
            { output: 'id', sources: ['b.id'] },
        ]);
    });
});

function flatten(nodes: FlowNode[]): FlowNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
}

/** Dead-column warnings keyed by the CTE whose projection they belong to. */
function deadColumnsByCte(sql: string, dialect: SqlDialect): Record<string, string[]> {
    const result = parseSql(sql, dialect, { allowDialectFallback: false });
    expect(result.error).toBeUndefined();
    const nodes = flatten(result.nodes);
    const dead: Record<string, string[]> = {};
    for (const node of nodes) {
        const columns = (node.warnings ?? [])
            .filter(warning => warning.type === 'dead-column')
            .map(warning => /Column "([^"]+)"/.exec(warning.message)?.[1] ?? warning.message);
        if (columns.length === 0) { continue; }
        const cte = nodes.find(candidate => candidate.id === node.parentId);
        const name = (cte?.label ?? '?').replace(/^with\s+(recursive\s+)?/i, '');
        dead[name] = [...(dead[name] ?? []), ...columns];
    }
    return dead;
}

describe('dead-column hints with qualified star exclusions', () => {
    // Qualified body columns keep b's body from reading as a use of a's columns.
    const SHAPES = 'WITH a AS (SELECT sa.id, sa.name FROM src_a sa), b AS (SELECT sb.id, sb.x FROM src_b sb) ';

    it.each([
        ['Snowflake', 'EXCLUDE'],
        ['Databricks', 'EXCEPT'],
    ] as Array<[SqlDialect, string]>)('flags only the excluded relation column in %s', (dialect, keyword) => {
        const join = 'FROM a JOIN b ON a.name = b.x';
        expect(deadColumnsByCte(`${SHAPES}SELECT * ${keyword} (a.id) ${join}`, dialect)).toEqual({ a: ['id'] });
        expect(deadColumnsByCte(`${SHAPES}SELECT * ${keyword} (b.id) ${join}`, dialect)).toEqual({ b: ['id'] });
        expect(deadColumnsByCte(`${SHAPES}SELECT * ${keyword} (id) ${join}`, dialect)).toEqual({ a: ['id'], b: ['id'] });
    });

    it('does not treat the exclusion qualifier as an excluded column name', () => {
        const sql = 'WITH a AS (SELECT name FROM src_a), b AS (SELECT a, x FROM src_b) '
            + 'SELECT * EXCLUDE (a.name) FROM a JOIN b ON a.name = b.x';
        expect(deadColumnsByCte(sql, 'Snowflake')).toEqual({});
    });

    it('applies a qualified exclusion through a relation alias', () => {
        const sql = `${SHAPES}SELECT * EXCLUDE (p.id) FROM a p JOIN b q ON p.name = q.x`;
        expect(deadColumnsByCte(sql, 'Snowflake')).toEqual({ a: ['id'] });
    });

    it.each([
        ['Snowflake', 'EXCLUDE'], ['Databricks', 'EXCEPT'],
    ] as const)('does not count an exclusion as a use after a downstream WHERE in %s', (dialect, keyword) => {
        const sql = 'WITH a AS (SELECT sa.id, sa.name FROM src_a sa), '
            + 'b AS (SELECT sb.x FROM src_b sb WHERE sb.x > 1) '
            + `SELECT * ${keyword} (a.id) FROM a JOIN b ON a.name = b.x`;
        expect(deadColumnsByCte(sql, dialect)).toEqual({ a: ['id'] });
    });
});
