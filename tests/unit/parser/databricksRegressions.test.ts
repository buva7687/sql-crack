import { Parser } from 'node-sql-parser';
import { parseSql } from '../../../src/webview/sqlParser';
import { SchemaExtractor, ReferenceExtractor } from '../../../src/workspace/extraction';
import type { FlowNode } from '../../../src/webview/types';
import { collectDatabricksAnnotations, restoreDatabricksAst, rewriteDatabricksSyntax } from '../../../src/webview/parser/dialects/databricks';

function flatten(nodes: FlowNode[]): FlowNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
}

function parse(sql: string) {
    const result = parseSql(sql, 'Databricks', { allowDialectFallback: false });
    expect(result.error).toBeUndefined();
    expect(result.partial).toBeUndefined();
    return result;
}

describe('Databricks semantic regression fixes', () => {
    it('preserves identifiers named variant in SQL Flow and Workspace', () => {
        const sql = 'SELECT t.variant AS variant FROM variant t';
        const result = parse(sql);
        expect(result.nodes).toContainEqual(expect.objectContaining({ type: 'table', label: 'variant' }));
        expect(result.columnLineage).toEqual([
            expect.objectContaining({ outputColumn: 'variant', sources: [expect.objectContaining({ column: 'variant' })] }),
        ]);
        const references = new ReferenceExtractor().extractReferencesWithStatus(sql, 'query.sql', 'Databricks');
        expect(references.warnings).toEqual([]);
        expect(references.references).toContainEqual(expect.objectContaining({ tableName: 'variant' }));
    });

    it('preserves comparisons against columns named map and restores actual complex types', () => {
        const result = parse('SELECT map < maximum AND value > minimum AS in_range FROM t');
        expect(result.columnLineage[0].sources.map(source => source.column)).toEqual(['map', 'maximum', 'value', 'minimum']);
        const definitions = new SchemaExtractor().extractDefinitions(
            'CREATE TABLE variant (variant VARIANT, data ARRAY<STRUCT<id: INT>>) USING DELTA', 'schema.sql', 'Databricks'
        );
        expect(definitions[0].name).toBe('variant');
        expect(definitions[0].columns.map(column => [column.name, column.dataType])).toEqual([
            ['variant', 'VARIANT'], ['data', 'ARRAY<STRUCT<id: INT>>'],
        ]);
        parse('SELECT CAST(value AS VARIANT), TRY_CAST(value AS ARRAY<INT>), value::MAP<STRING, INT> FROM t');
    });

    it('restores an anti join inside its own subquery scope', () => {
        const sql = 'SELECT x.id FROM a JOIN b x ON a.id=x.id '
            + 'WHERE EXISTS (SELECT 1 FROM c LEFT ANTI JOIN b x ON c.id=x.id)';
        const ast: any = new Parser().astify(rewriteDatabricksSyntax(sql).sql, { database: 'Snowflake' });
        restoreDatabricksAst(ast, collectDatabricksAnnotations(sql));
        expect(ast.from[1].join).toBe('INNER JOIN');
        expect(ast.where.args.value[0].ast.from[1].join).toBe('LEFT ANTI JOIN');
        expect(flatten(parse(sql).nodes).find(node => node.type === 'join')?.joinType).toBe('INNER JOIN');
    });

    it.each(['SEMI', 'ANTI'])('keeps only left columns in a %s join wildcard', kind => {
        const result = parse('WITH a AS (SELECT id FROM src_a), b AS (SELECT id, extra FROM src_b) '
            + `SELECT * FROM a LEFT ${kind} JOIN b ON a.id=b.id`);
        expect(result.columnLineage.map(column => column.outputColumn)).toEqual(['id']);
        expect(result.columnLineage[0].sources.map(source => [source.table, source.column])).toEqual([['a', 'id']]);
    });

    it('applies star exclusions before computing output lineage and UNION arity', () => {
        const sql = 'WITH t AS (SELECT id, secret FROM src) SELECT * EXCEPT (secret) FROM t';
        const result = parse(sql);
        expect(result.columnLineage.map(column => column.outputColumn)).toEqual(['id']);
        const union = parse(sql + ' UNION ALL SELECT id FROM other');
        expect(union.hints.some(hint => /column count|column counts|number of columns/i.test(hint.message))).toBe(false);
        expect(union.columnLineage.map(column => column.outputColumn)).toEqual(['id']);
    });

    it('restores anti joins and time travel inside bulk INSERT queries', () => {
        const result = parse('INSERT OVERWRITE dest SELECT a.id FROM a VERSION AS OF 12 LEFT ANTI JOIN b ON a.id=b.id');
        const nodes = flatten(result.nodes);
        expect(nodes.find(node => node.type === 'join')?.joinType).toBe('LEFT ANTI JOIN');
        expect(nodes.find(node => node.type === 'table' && node.label === 'a')?.details).toContain('Time travel: Version 12');
    });

    it('keeps a time-travel annotation on its original table occurrence', () => {
        const nodes = flatten(parse('SELECT cur.id FROM orders VERSION AS OF 12 JOIN orders cur ON orders.id=cur.id').nodes);
        const tables = nodes.filter(node => node.type === 'table');
        expect(tables.find(node => !node.alias)?.details).toContain('Time travel: Version 12');
        expect(tables.find(node => node.alias === 'cur')?.details ?? []).not.toContain('Time travel: Version 12');
    });

    it('preserves an explicitly quoted CROSS alias during join repair', () => {
        const result = parse('SELECT "CROSS".id FROM a AS "CROSS" INNER JOIN b');
        expect(result.nodes.find(node => node.type === 'table' && node.label === 'a')?.alias).toBe('CROSS');
        expect(result.nodes.find(node => node.type === 'join')?.joinType).toBe('INNER JOIN');
    });

    it('scopes annotations across CTE bodies, scalar subqueries and UNION branches', () => {
        const result = parse('WITH first_query AS (SELECT x.id FROM a JOIN b x ON a.id=x.id), '
            + 'second_query AS (SELECT c.id FROM c LEFT ANTI JOIN b x ON c.id=x.id) '
            + 'SELECT id FROM first_query UNION ALL SELECT id FROM second_query');
        const joins = flatten(result.nodes).filter(node => node.type === 'join');
        expect(joins.map(node => node.joinType)).toEqual(['INNER JOIN', 'LEFT ANTI JOIN']);
        const scalar = parse('SELECT (SELECT count(*) FROM c LEFT ANTI JOIN b x ON c.id=x.id) AS n '
            + 'FROM a JOIN b x ON a.id=x.id');
        expect(scalar.nodes.find(node => node.type === 'join')?.joinType).toBe('INNER JOIN');
    });

    it('restores semi joins against derived tables', () => {
        const result = parse('SELECT a.id FROM a LEFT SEMI JOIN (SELECT id FROM b) x ON a.id=x.id');
        expect(result.nodes.find(node => node.type === 'join')?.joinType).toBe('LEFT SEMI JOIN');
    });

    it('handles case-insensitive qualified stars and qualified exclusions', () => {
        const result = parse('WITH t AS (SELECT id, Secret FROM src) SELECT T.* EXCEPT (`secret`) FROM t');
        expect(result.columnLineage.map(column => column.outputColumn)).toEqual(['id']);
        const joined = parse('WITH a AS (SELECT id FROM src_a), b AS (SELECT id FROM src_b) '
            + 'SELECT * EXCEPT (a.id) FROM a JOIN b ON a.id=b.id');
        expect(joined.columnLineage).toEqual([
            expect.objectContaining({ outputColumn: 'id', sources: [expect.objectContaining({ table: 'b', column: 'id' })] }),
        ]);
    });

    it('keeps time travel separated by catalog, schema and nested scope', () => {
        const result = parse('WITH history AS (SELECT id FROM main.sales.orders VERSION AS OF 12) '
            + 'SELECT cur.id FROM main.archive.orders cur JOIN history h ON cur.id=h.id');
        const tables = flatten(result.nodes).filter(node => node.type === 'table' && node.label === 'orders');
        expect(tables.filter(node => node.details?.includes('Time travel: Version 12'))).toHaveLength(1);
        expect(tables.find(node => node.alias === 'cur')?.details ?? []).not.toContain('Time travel: Version 12');
    });

    it('keeps genuine CROSS joins beside quoted keyword aliases', () => {
        const result = parse('WITH q AS (SELECT "CROSS".id FROM a AS "CROSS" INNER JOIN b) '
            + 'SELECT q.id FROM q CROSS JOIN c');
        expect(flatten(result.nodes).filter(node => node.type === 'join').map(node => node.joinType)).toEqual(['INNER JOIN', 'CROSS JOIN']);
        const reference = new ReferenceExtractor().extractReferencesWithStatus(
            'SELECT "CROSS".id FROM a AS "CROSS" INNER JOIN b', 'query.sql', 'Databricks'
        );
        expect(reference.references.find(item => item.tableName === 'a')?.alias).toBe('CROSS');
    });

    it('keeps scoped join annotations aligned after nested CTE hoisting', () => {
        const result = parse('SELECT x.id FROM (WITH c AS '
            + '(SELECT a.id FROM a LEFT ANTI JOIN b t ON a.id=t.id) SELECT id FROM c) x '
            + 'JOIN b y ON x.id=y.id');
        expect(flatten(result.nodes).filter(node => node.type === 'join').map(node => node.joinType))
            .toEqual(['LEFT ANTI JOIN', 'INNER JOIN']);
    });
});
