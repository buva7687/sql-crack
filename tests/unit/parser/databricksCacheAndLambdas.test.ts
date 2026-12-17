import { parseSqlBatch } from '../../../src/webview/sqlParser';
import { ReferenceExtractor, SchemaExtractor } from '../../../src/workspace/extraction';
import type { FlowNode, ParseResult, SqlDialect } from '../../../src/webview/types';

function flatten(nodes: FlowNode[]): FlowNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
}

function parse(sql: string, dialect: SqlDialect = 'Databricks'): ParseResult {
    const result = parseSqlBatch(sql, dialect).queries[0];
    expect(result.error).toBeUndefined();
    expect(result.partial).toBeFalsy();
    return result;
}

function tables(result: ParseResult): string[] {
    return flatten(result.nodes)
        .filter(node => node.type === 'table')
        .map(node => `${node.label}:${node.accessMode ?? 'read'}`)
        .sort();
}

function lineage(result: ParseResult): string[] {
    return result.columnLineage.map(column =>
        `${column.outputColumn}<-${column.sources.map(source => `${source.table}.${source.column}`).join('+')}`);
}

function workspace(sql: string, dialect: SqlDialect = 'Databricks') {
    const { references } = new ReferenceExtractor().extractReferencesWithStatus(sql, 'q.sql', dialect);
    return references.map(reference =>
        `${reference.referenceType}:${reference.tableName}[${(reference.columns ?? []).map(column =>
            `${column.tableName ? `${column.tableName}.` : ''}${column.columnName}`).join(',')}]`);
}

describe('Databricks CACHE TABLE', () => {
    const CACHE_AS_SELECT = 'CACHE TABLE hot AS SELECT * FROM main.sales.orders WHERE amount > 10';

    it('reads the query of CACHE TABLE ... AS SELECT in SQL Flow', () => {
        expect(tables(parse(CACHE_AS_SELECT))).toEqual(['orders:read']);
        expect(flatten(parse(CACHE_AS_SELECT).nodes).some(node => /\bhot\b/.test(node.label))).toBe(true);
    });

    it('reads the query of CACHE LAZY TABLE with OPTIONS and no AS', () => {
        const sql = "CACHE LAZY TABLE hot OPTIONS ('storageLevel' 'DISK_ONLY') SELECT id FROM main.sales.orders";
        expect(tables(parse(sql))).toEqual(['orders:read']);
    });

    it('keeps a plain CACHE TABLE as a session command', () => {
        const result = parse('CACHE TABLE main.sales.orders');
        expect(flatten(result.nodes).map(node => node.label)).toEqual(['Session Setup']);
        expect(flatten(parse('CACHE LAZY TABLE main.sales.orders').nodes).map(node => node.label)).toEqual(['Session Setup']);
        expect(flatten(parse('CACHE TABLE `my cache`').nodes).map(node => node.label)).toEqual(['Session Setup']);
    });

    it('records the read and the cached table in Workspace', () => {
        const sql = `${CACHE_AS_SELECT};\nCACHE TABLE main.sales.customers;\nSELECT * FROM hot;`;
        expect(workspace(sql).filter(reference => reference.startsWith('select:')).map(reference => reference.split('[')[0]))
            .toEqual(['select:orders', 'select:hot']);
        const { definitions } = new SchemaExtractor().extractDefinitionsWithStatus(sql, 'q.sql', 'Databricks');
        expect(definitions.map(definition => definition.name)).toEqual(['hot']);
    });
});

describe('lambda parameters', () => {
    const HOF = 'SELECT id, transform(items, x -> x.price * 2) AS doubled, '
        + 'filter(items, (i, idx) -> i.qty > idx) AS kept, '
        + 'aggregate(xs, 0, (acc, v) -> acc + v) AS total FROM orders';

    it.each(['Databricks', 'Snowflake'] as SqlDialect[])('are not source columns in %s lineage', dialect => {
        expect(lineage(parse(HOF, dialect))).toEqual([
            'id<-orders.id', 'doubled<-orders.items', 'kept<-orders.items', 'total<-orders.xs',
        ]);
    });

    it('do not hide a real column with the same name outside the lambda', () => {
        expect(lineage(parse('SELECT x, transform(items, x -> x + 1) AS y FROM t')))
            .toEqual(['x<-t.x', 'y<-t.items']);
    });

    it('resolve nested lambdas and outer columns used inside a lambda', () => {
        expect(lineage(parse('SELECT transform(groups, g -> filter(g.items, i -> i.qty > o.min_qty)) AS r FROM orders o')))
            .toEqual(['r<-orders.groups+orders.min_qty']);
    });

    it('are not suggested for indexing', () => {
        const result = parse('SELECT o.id FROM orders o WHERE exists(o.items, it -> it.flag) AND o.amount > 1');
        expect(result.hints.find(hint => /benefit from indexing/.test(hint.message))?.message)
            .toBe('Columns that may benefit from indexing/clustering: o.items, o.amount');
    });

    it('leave PostgreSQL JSON arrows alone', () => {
        expect(lineage(parse("SELECT coalesce(data -> 'a', data -> 'b') AS v FROM docs", 'PostgreSQL')))
            .toEqual(['v<-docs.data+docs.data']);
    });

    it('are not Workspace transformation inputs', () => {
        const { queries } = new ReferenceExtractor().extractReferencesWithStatus(`CREATE VIEW v AS ${HOF}`, 'q.sql', 'Databricks');
        expect(queries.flatMap(query => query.transformations).map(transformation =>
            `${transformation.outputColumn}<-${transformation.inputColumns.map(column => column.columnName).join('+')}`))
            .toEqual(['id<-id', 'doubled<-items', 'kept<-items', 'total<-xs']);
    });

    it.each([
        ['Athena', 'filter(items, x -> x > 0)', ['items']],
        ['Databricks', 'transform(items, x -> x.address.city)', ['items']],
        ['Databricks', 'transform(items, `x` -> `x`.price)', ['items']],
        ['Snowflake', 'transform(items, x -> x:a:b)', ['items']],
        ['Trino', 'transform(items, x -> x + adjustment)', ['items', 'adjustment']],
    ] as const)('keeps only real inputs for %s lambda %s', (dialect, expression, columns) => {
        const sql = `SELECT ${expression} AS result FROM orders`;
        expect(lineage(parse(sql, dialect))).toEqual([`result<-${columns.map(column => `orders.${column}`).join('+')}`]);
        const { queries, warnings } = new ReferenceExtractor().extractReferencesWithStatus(sql, 'q.sql', dialect);
        expect(warnings).toEqual([]);
        expect(queries[0].transformations[0].inputColumns.map(column => column.columnName)).toEqual(columns);
    });
});
