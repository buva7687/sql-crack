import { parseSqlBatch } from '../../../src/webview/sqlParser';
import { ReferenceExtractor } from '../../../src/workspace/extraction';
import type { FlowNode, ParseResult } from '../../../src/webview/types';

function flatten(nodes: FlowNode[]): FlowNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
}

function parse(sql: string): ParseResult {
    const result = parseSqlBatch(sql, 'Databricks').queries[0];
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

describe('Databricks DELETE', () => {
    it('parses a DELETE with a WHERE clause', () => {
        expect(tables(parse('DELETE FROM main.gold.events WHERE event_date < current_date()'))).toEqual(['events:write']);
    });

    it('reads tables from a DELETE subquery', () => {
        const result = parse('DELETE FROM main.gold.t WHERE id IN (SELECT s.id FROM main.silver.src s)');
        expect(tables(result)).toEqual(['src:read', 't:write']);
    });

    it('keeps Databricks join types and time travel inside a DELETE subquery', () => {
        const result = parse('DELETE FROM main.gold.t WHERE id IN (SELECT s.id FROM main.silver.src VERSION AS OF 3 s '
            + 'LEFT ANTI JOIN main.silver.bad b ON s.id = b.id)');
        const nodes = flatten(result.nodes);
        expect(nodes.filter(node => node.type === 'join').map(node => node.joinType)).toEqual(['LEFT ANTI JOIN']);
        expect(nodes.find(node => node.label === 'src')?.details).toContain('Time travel: Version 3');
    });
});

describe('Databricks backtick column lineage', () => {
    it('resolves unqualified backtick columns to their source', () => {
        expect(lineage(parse('SELECT `id`, `name` FROM t'))).toEqual(['id<-t.id', 'name<-t.name']);
    });

    it('keeps names with spaces and aliases', () => {
        expect(lineage(parse('SELECT `order id`, `Customer Name` AS cust FROM main.sales.orders')))
            .toEqual(['order id<-orders.order id', 'cust<-orders.Customer Name']);
    });

    it('resolves backtick columns inside expressions', () => {
        expect(lineage(parse('SELECT concat(`first name`, \' \', `last`) AS full_name FROM people')))
            .toEqual(['full_name<-people.first name+people.last']);
    });

    it('keeps backtick CTE names as CTE references', () => {
        const result = parse('WITH `Recent` AS (SELECT `id` FROM main.sales.orders) SELECT r.`id` FROM `Recent` r');
        expect(tables(result)).toEqual(['Recent:read', 'orders:read']);
        expect(flatten(result.nodes).find(node => node.label === 'Recent')?.tableCategory).toBe('cte_reference');
        expect(lineage(result)).toEqual(['id<-Recent.id']);
    });

    it('reads backtick columns in a DELETE parsed by the fallback grammar', () => {
        const result = parse('DELETE FROM main.gold.t WHERE `order id` IN (SELECT `id` FROM main.silver.src)');
        expect(tables(result)).toEqual(['src:read', 't:write']);
        const select = flatten(result.nodes).find(node => node.type === 'select');
        expect(select?.columns?.map(column => column.name)).toEqual(['id']);
    });

    it('still treats double-quoted text as a string literal', () => {
        expect(lineage(parse('SELECT "N/A" AS label, `id` FROM t WHERE region = "EU"'))).toEqual(['label<-', 'id<-t.id']);
    });

    it('distinguishes a backtick column from a string with the same spelling', () => {
        expect(lineage(parse('SELECT `EU` AS code, "EU" AS label, `a"b` FROM regions')))
            .toEqual(['code<-regions.EU', 'label<-', 'a"b<-regions.a"b']);
    });
});

describe('Databricks backtick columns in Workspace', () => {
    it('keeps literals out of column references across statements', () => {
        const { references } = new ReferenceExtractor().extractReferencesWithStatus(
            'SELECT `EU` FROM regions; SELECT id FROM orders WHERE region = "EU";', 'queries.sql', 'Databricks'
        );
        expect(references.find(reference => reference.tableName === 'orders')?.columns?.map(column => column.columnName))
            .toEqual(['id', 'region']);
    });

    it('lists backtick columns read by a view', () => {
        const { references } = new ReferenceExtractor().extractReferencesWithStatus(
            "CREATE VIEW v AS SELECT `order id`, `name`, total FROM main.sales.orders WHERE `status` = 'x'",
            'view.sql',
            'Databricks'
        );
        const orders = references.find(reference => reference.tableName === 'orders');
        expect(orders?.columns?.map(column => `${column.columnName}:${column.usedIn}`)).toEqual([
            'order id:select', 'name:select', 'total:select', 'status:where',
        ]);
    });
});
