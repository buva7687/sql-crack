import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { detectDialect, parseSql, parseSqlBatch } from '../../../src/webview/sqlParser';
import { SchemaExtractor, ReferenceExtractor } from '../../../src/workspace/extraction';
import { getJoinColorFeature, getJoinDescriptionFeature } from '../../../src/webview/features/rendererMetadata';
import type { FlowNode, SqlDialect } from '../../../src/webview/types';

const dialect = 'Databricks' as SqlDialect;
const examples = join(__dirname, '../../../examples');

function flatten(nodes: FlowNode[]): FlowNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
}

function summarize(sql: string) {
    const result = parseSql(sql, dialect, { allowDialectFallback: false });
    const nodes = flatten(result.nodes);
    return {
        result,
        partial: result.partial === true || Boolean(result.error),
        reads: nodes.filter(node => node.type === 'table' && node.accessMode !== 'write')
            .map(node => node.tableCategory === 'table_function' ? `fn:${node.label}` : node.label),
        writes: nodes.filter(node => node.accessMode === 'write').map(node => node.label),
        joins: nodes.filter(node => node.type === 'join').map(node => node.joinType),
    };
}

// Typical Databricks statements from the 1.1.0 plan. Each lists the relations
// the graph must show; none may fall back to a partial result.
const compatibility: Array<{ name: string; sql: string; reads: string[]; writes?: string[]; joins?: string[] }> = [
    { name: 'three-part names', sql: 'SELECT o.id FROM main.sales.orders o JOIN main.sales.customers c ON c.id = o.customer_id', reads: ['orders', 'customers'], joins: ['INNER JOIN'] },
    { name: 'backtick identifiers', sql: 'SELECT `order id` FROM `main`.`sales`.`orders`', reads: ['orders'] },
    { name: 'QUALIFY', sql: 'SELECT id, ROW_NUMBER() OVER (PARTITION BY k ORDER BY ts DESC) AS rn FROM t QUALIFY rn = 1', reads: ['t'] },
    { name: 'colon paths', sql: 'SELECT raw:customer.name::string AS name, raw:items[0].sku FROM bronze.events', reads: ['events'] },
    { name: ':: casts', sql: 'SELECT amount::decimal(10,2) FROM t', reads: ['t'] },
    { name: 'LATERAL VIEW', sql: 'SELECT id, item FROM orders LATERAL VIEW explode(items) x AS item', reads: ['orders', 'fn:x'], joins: ['LATERAL VIEW'] },
    { name: 'LATERAL VIEW OUTER after a join', sql: 'SELECT * FROM a JOIN b ON a.id = b.id LATERAL VIEW OUTER explode(b.items) e AS item', reads: ['a', 'b', 'fn:e'], joins: ['INNER JOIN', 'LATERAL VIEW OUTER'] },
    { name: 'LATERAL table function', sql: 'SELECT o.id, i.col FROM orders o, LATERAL explode(o.items) AS i', reads: ['orders', 'fn:i'] },
    { name: 'lambdas', sql: 'SELECT transform(arr, x -> x + 1) AS a, filter(arr, x -> x > 0) FROM t', reads: ['t'] },
    { name: 'struct and map constructors', sql: "SELECT named_struct('a', 1, 'b', 2) AS s, map('k', 'v') AS m, array(1,2) AS a FROM t", reads: ['t'] },
    { name: 'VERSION AS OF', sql: 'SELECT * FROM main.sales.orders VERSION AS OF 12', reads: ['orders'] },
    { name: 'TIMESTAMP AS OF', sql: "SELECT * FROM main.sales.orders TIMESTAMP AS OF '2026-01-01'", reads: ['orders'] },
    { name: '@v version suffix', sql: 'SELECT * FROM orders@v12', reads: ['orders'] },
    { name: 'MERGE with SET * and INSERT *', sql: 'MERGE INTO main.s.tgt t USING main.s.src s ON t.id = s.id WHEN MATCHED THEN UPDATE SET * WHEN NOT MATCHED THEN INSERT *', reads: ['src'], writes: ['tgt', 'MERGE INTO tgt'] },
    { name: 'MERGE ... NOT MATCHED BY SOURCE', sql: 'MERGE INTO tgt t USING src s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.v = s.v WHEN NOT MATCHED BY SOURCE THEN DELETE', reads: ['src'], writes: ['tgt', 'MERGE INTO tgt'] },
    { name: 'Delta CTAS', sql: "CREATE OR REPLACE TABLE main.s.gold USING DELTA PARTITIONED BY (dt) TBLPROPERTIES ('delta.autoOptimize.optimizeWrite' = 'true') AS SELECT * FROM main.s.silver", reads: ['silver'], writes: ['TABLE main.s.gold'] },
    { name: 'Delta CREATE TABLE', sql: 'CREATE TABLE IF NOT EXISTS main.s.t (id BIGINT GENERATED ALWAYS AS IDENTITY, name STRING, tags ARRAY<STRING>, m MAP<STRING,INT>) USING DELTA CLUSTER BY (id)', reads: [], writes: ['TABLE main.s.t'] },
    { name: 'INSERT OVERWRITE TABLE', sql: 'INSERT OVERWRITE TABLE main.s.t SELECT * FROM main.s.stage', reads: ['stage'], writes: ['t'] },
    { name: 'INSERT OVERWRITE without TABLE', sql: 'INSERT OVERWRITE main.s.t SELECT * FROM main.s.stage', reads: ['stage'], writes: ['t'] },
    { name: 'INSERT OVERWRITE with PARTITION', sql: "INSERT OVERWRITE TABLE main.s.t PARTITION (dt = '2026-01-01') SELECT id FROM main.s.stage", reads: ['stage'], writes: ['t'] },
    { name: 'INSERT ... REPLACE WHERE', sql: "INSERT INTO main.s.t REPLACE WHERE dt = '2026-01-01' SELECT * FROM stage", reads: ['stage'], writes: ['INSERT', 't'] },
    { name: 'COPY INTO', sql: "COPY INTO main.s.t FROM '/Volumes/raw/x' FILEFORMAT = PARQUET", reads: ['/Volumes/raw/x'], writes: ['t'] },
    { name: 'OPTIMIZE', sql: 'OPTIMIZE main.s.t ZORDER BY (id)', reads: [] },
    { name: 'VACUUM', sql: 'VACUUM main.s.t RETAIN 168 HOURS', reads: [] },
    { name: 'streaming table', sql: "CREATE OR REFRESH STREAMING TABLE bronze AS SELECT * FROM STREAM read_files('/Volumes/raw/x', format => 'json')", reads: ['fn:read_files'], writes: ['TABLE bronze'] },
    { name: 'materialized view', sql: 'CREATE MATERIALIZED VIEW mv AS SELECT k, count(*) c FROM t GROUP BY ALL', reads: ['t'], writes: ['VIEW mv'] },
    { name: 'GROUP BY ALL / ORDER BY ALL', sql: 'SELECT k, count(*) AS c FROM t GROUP BY ALL ORDER BY ALL', reads: ['t'] },
    { name: 'PIVOT', sql: "SELECT * FROM sales PIVOT (sum(amount) FOR quarter IN ('Q1', 'Q2'))", reads: ['sales'] },
    { name: 'SELECT * EXCEPT', sql: 'SELECT * EXCEPT (secret) FROM t', reads: ['t'] },
    { name: 'temporary view', sql: 'CREATE OR REPLACE TEMPORARY VIEW v AS SELECT * FROM t', reads: ['t'], writes: ['VIEW v'] },
    { name: 'read_files', sql: "SELECT * FROM read_files('/Volumes/x', format => 'csv')", reads: ['fn:read_files'] },
    { name: 'ILIKE and <=>', sql: "SELECT * FROM t WHERE name ILIKE '%a%' AND x <=> y", reads: ['t'] },
    { name: 'parameters', sql: 'SELECT * FROM t WHERE id = :id AND dt = ${run_date}', reads: ['t'] },
    { name: 'IDENTIFIER()', sql: 'SELECT * FROM IDENTIFIER(:tbl)', reads: ['IDENTIFIER(:tbl)'] },
    { name: 'LEFT SEMI JOIN', sql: 'SELECT * FROM a LEFT SEMI JOIN b ON a.id = b.id', reads: ['a', 'b'], joins: ['LEFT SEMI JOIN'] },
    { name: 'LEFT ANTI JOIN', sql: 'SELECT * FROM a LEFT ANTI JOIN b ON a.id = b.id', reads: ['a', 'b'], joins: ['LEFT ANTI JOIN'] },
    { name: 'TABLESAMPLE', sql: 'SELECT * FROM t TABLESAMPLE (10 PERCENT) REPEATABLE (7)', reads: ['t'] },
    { name: 'WITH before INSERT', sql: 'WITH s AS (SELECT * FROM stage) INSERT INTO main.s.t SELECT * FROM s', reads: ['stage', 's'], writes: ['INSERT', 't'] },
    { name: 'STRUCT with field names', sql: 'SELECT STRUCT(1 AS x, upper(name) AS y) AS s FROM t', reads: ['t'] },
    { name: 'date functions', sql: "SELECT date_trunc('MONTH', ts), current_timestamp(), try_cast(x AS INT), ts::date FROM t", reads: ['t'] },
    { name: 'DESCRIBE HISTORY', sql: 'DESCRIBE HISTORY main.s.t', reads: [] },
    { name: 'USE CATALOG', sql: 'USE CATALOG main', reads: [] },
    { name: 'plural INTERVAL units', sql: 'SELECT * FROM t WHERE ts >= current_date() - INTERVAL 90 DAYS', reads: ['t'] },
    { name: 'pipeline expectations', sql: 'CREATE OR REFRESH STREAMING TABLE s (CONSTRAINT ok EXPECT (id IS NOT NULL) ON VIOLATION DROP ROW) AS SELECT * FROM STREAM(raw)', reads: ['raw'], writes: ['TABLE s'] },
];

describe('Databricks compatibility suite', () => {
    it.each(compatibility)('$name', ({ sql, reads, writes, joins }) => {
        const summary = summarize(sql);
        expect(summary.partial).toBe(false);
        expect(summary.reads.sort()).toEqual([...reads].sort());
        if (writes) { expect(summary.writes.sort()).toEqual([...writes].sort()); }
        if (joins) { expect(summary.joins).toEqual(joins); }
        // The SQL shown to the user is never the rewritten text.
        expect(summary.result.sql).toBe(sql);
    });

    it('keeps the join type, time travel detail and object kind that the proxy grammar drops', () => {
        const travel = summarize('SELECT * FROM main.sales.orders cur JOIN main.sales.orders VERSION AS OF 12 AS prev ON cur.id = prev.id');
        const tables = flatten(travel.result.nodes).filter(node => node.type === 'table');
        expect(tables.find(node => node.alias === 'prev')?.details).toContain('Time travel: Version 12');
        expect(tables.find(node => node.alias === 'cur')?.details ?? []).not.toContain('Time travel: Version 12');

        const stream = summarize('CREATE OR REFRESH STREAMING TABLE bronze AS SELECT * FROM raw');
        expect(flatten(stream.result.nodes).find(node => node.accessMode === 'write')?.description).toBe('Databricks streaming table');
    });

    it('shows complex column types as written', () => {
        const table = summarize('CREATE TABLE t (id BIGINT, tags ARRAY<STRING>, s STRUCT<a: INT, b: MAP<STRING, INT>>, v VARIANT) USING DELTA');
        const details = table.result.nodes[0].details ?? [];
        expect(details).toEqual(expect.arrayContaining(['tags ARRAY<STRING>', 'v VARIANT']));
        expect(details.join(' ')).toContain('STRUCT<A: INT, B: MAP<STRING, INT>>');
    });

    it('rewrites every statement of a file and keeps Workspace line numbers', () => {
        const sql = [
            'CREATE TABLE main.s.a (id INT, tags ARRAY<STRING>)',
            "USING DELTA",
            "LOCATION 's3://bucket/a'",
            "TBLPROPERTIES ('k' = 'v');",
            '',
            'CREATE OR REFRESH STREAMING TABLE main.s.b',
            "COMMENT 'b'",
            'AS SELECT * FROM STREAM(main.s.a);',
            '',
            'OPTIMIZE main.s.b ZORDER BY (id);',
            'WITH x AS (SELECT * FROM main.s.b) INSERT INTO main.s.c SELECT * FROM x;',
        ].join('\n');
        const schema = new SchemaExtractor().extractDefinitionsWithStatus(sql, '/a.sql', dialect);
        const references = new ReferenceExtractor().extractReferencesWithStatus(sql, '/a.sql', dialect);

        expect([...schema.warnings, ...references.warnings]).toEqual([]);
        expect(schema.definitions.map(def => [def.name, def.lineNumber])).toEqual([['a', 1], ['b', 6]]);
        expect(schema.definitions[0].columns.map(column => column.dataType)).toEqual(['INT', 'ARRAY<STRING>']);
        expect(references.references.map(ref => [ref.referenceType, ref.tableName, ref.lineNumber])).toEqual(expect.arrayContaining([
            ['select', 'a', 8], ['insert', 'c', 11], ['select', 'b', 11],
        ]));
        expect(references.references.some(ref => ref.tableName === 'x')).toBe(false);
    });

    it.each(['databricks-delta.sql', 'databricks-pipeline.sql'])('parses every statement of %s', (file) => {
        const sql = readFileSync(join(examples, file), 'utf8');
        const batch = parseSqlBatch(sql, dialect);
        expect(batch.queries.length).toBeGreaterThan(4);
        for (const query of batch.queries) {
            expect(query.partial).toBeUndefined();
            expect(query.error).toBeUndefined();
        }
    });
});

describe('Databricks detection and warnings', () => {
    it.each(['databricks-delta.sql', 'databricks-pipeline.sql'])('detects %s as Databricks', (file) => {
        const detected = detectDialect(readFileSync(join(examples, file), 'utf8'));
        expect(detected).toEqual(expect.objectContaining({ dialect: 'Databricks', confidence: 'high' }));
    });

    it('detects none of the other examples as Databricks', () => {
        const others = readdirSync(examples).filter(file => file.endsWith('.sql') && !file.startsWith('databricks-'));
        expect(others.length).toBeGreaterThan(30);
        for (const file of others) {
            expect([file, detectDialect(readFileSync(join(examples, file), 'utf8')).dialect]).not.toEqual([file, 'Databricks']);
        }
    });

    it.each([
        ['MySQL OPTIMIZE TABLE', 'OPTIMIZE TABLE orders'],
        ['PostgreSQL VACUUM', 'VACUUM ANALYZE orders'],
        ['Trino Iceberg time travel', 'SELECT * FROM orders FOR VERSION AS OF 12'],
        ['Hive LATERAL VIEW', 'SELECT id, item FROM orders LATERAL VIEW explode(items) x AS item DISTRIBUTE BY id'],
        ['Hive CLUSTER BY clause', 'SELECT id FROM orders CLUSTER BY id'],
    ])('does not mistake %s for Databricks', (_name, sql) => {
        expect(detectDialect(sql).dialect).not.toBe('Databricks');
    });

    it('keeps Hive detection for a Hive query clause', () => {
        expect(detectDialect('SELECT id FROM orders DISTRIBUTE BY id SORT BY id').dialect).toBe('Hive');
    });

    it.each([
        ['the : path operator', 'SELECT raw:a.b FROM t'],
        ['STRUCT constructors', 'SELECT STRUCT(1 AS x) AS s FROM t'],
        ['ARRAY<...> casts', 'SELECT CAST(v AS ARRAY<INT>) FROM t'],
        ['PIVOT', "SELECT k FROM t PIVOT (sum(n) FOR q IN ('a'))"],
        ["INTERVAL '...'", "SELECT k FROM t WHERE ts > current_date() - INTERVAL '1' DAY"],
    ])('raises no other-dialect warning for %s', (_name, sql) => {
        const result = parseSql(sql, dialect);
        expect(result.partial).toBeUndefined();
        expect(result.hints.filter(hint => /specific syntax|syntax detected|Auto-retried/.test(hint.message))).toEqual([]);
    });

    it('treats Databricks MERGE as supported', () => {
        const merge = parseSql('MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET *', dialect);
        expect(merge.hints.some(hint => hint.message === 'MERGE statement detected')).toBe(false);
    });

    it('retries Delta syntax as Databricks, and suggests it when fallback is off', () => {
        const retried = parseSql('CREATE TABLE t (id INT) USING DELTA', 'MySQL');
        expect(retried.partial).toBeUndefined();
        expect(retried.hints.some(hint => hint.message === 'Auto-retried parse with Databricks dialect after MySQL parse failure')).toBe(true);

        const hint = parseSql('CREATE TABLE t (id INT) USING DELTA', 'MySQL', { allowDialectFallback: false }).hints
            .find(item => item.message === 'Databricks-specific syntax detected');
        expect(hint?.action).toEqual({ label: 'Switch to Databricks', command: 'switchDialect:Databricks' });
    });
});

describe('Databricks join metadata', () => {
    it('describes semi, anti and lateral-view joins instead of treating them as outer joins', () => {
        expect(getJoinDescriptionFeature('LEFT SEMI JOIN')).toContain('have a match');
        expect(getJoinDescriptionFeature('LEFT ANTI JOIN')).toContain('no match');
        expect(getJoinDescriptionFeature('LATERAL VIEW')).toContain('generator');
        expect(getJoinColorFeature('LEFT SEMI JOIN')).not.toBe(getJoinColorFeature('LEFT JOIN'));
        expect(getJoinColorFeature('LEFT ANTI JOIN')).not.toBe(getJoinColorFeature('LEFT JOIN'));
    });
});

describe('Databricks follow-up gaps', () => {
    it.each([
        ['Databricks', 'WITH recent AS (SELECT * FROM bronze.orders) INSERT OVERWRITE silver.orders SELECT * FROM recent'],
        ['Databricks', "WITH recent AS (SELECT * FROM bronze.orders) INSERT OVERWRITE TABLE silver.orders PARTITION (dt = '2026') SELECT id FROM recent"],
        ['Hive', 'WITH recent AS (SELECT * FROM bronze.orders) INSERT OVERWRITE TABLE silver.orders SELECT * FROM recent'],
    ])('models %s WITH ... INSERT OVERWRITE as an overwrite', (queryDialect, sql) => {
        const result = parseSql(sql, queryDialect as SqlDialect, { allowDialectFallback: false });
        const nodes = flatten(result.nodes);
        expect(result.partial).toBeUndefined();
        expect(nodes.some(node => node.type === 'result' && node.label === 'INSERT OVERWRITE orders')).toBe(true);
        expect(nodes.some(node => node.type === 'cte' && node.label === 'WITH recent')).toBe(true);
        expect(nodes.some(node => node.type === 'table' && node.label === 'orders' && node.accessMode !== 'write')).toBe(true);
    });

    it('merges leading CTEs with a WITH list inside the INSERT OVERWRITE query', () => {
        const result = parseSql('WITH a AS (SELECT * FROM s1) INSERT OVERWRITE t WITH b AS (SELECT * FROM a JOIN s2 ON a.id = s2.id) SELECT * FROM b', dialect, { allowDialectFallback: false });
        const nodes = flatten(result.nodes);
        expect(result.partial).toBeUndefined();
        expect(nodes.filter(node => node.type === 'cte').map(node => node.label).sort()).toEqual(['WITH a', 'WITH b']);
        expect(nodes.some(node => node.type === 'result' && node.label === 'INSERT OVERWRITE t')).toBe(true);
    });

    it('shows LATERAL VIEW column names on the generator node', () => {
        const nodes = flatten(parseSql('SELECT id, pos, item FROM orders LATERAL VIEW posexplode(items) x AS pos, item', dialect).nodes);
        const generator = nodes.find(node => node.tableCategory === 'table_function');
        expect(generator?.details).toEqual(expect.arrayContaining(['Function: posexplode', 'Columns: pos, item']));
        expect(nodes.find(node => node.label === 'orders')?.alias).toBeUndefined();
    });

    it('reads the target of MERGE WITH SCHEMA EVOLUTION', () => {
        const sql = 'MERGE WITH SCHEMA EVOLUTION INTO main.s.tgt USING main.s.src ON tgt.id = src.id WHEN MATCHED THEN UPDATE SET *';
        const flow = parseSql(sql, dialect, { allowDialectFallback: false });
        expect(flow.partial).toBeUndefined();
        expect(flatten(flow.nodes).filter(node => node.accessMode === 'write').map(node => node.label)).toContain('MERGE INTO tgt');

        const references = new ReferenceExtractor().extractReferencesWithStatus(`${sql};`, '/a.sql', dialect).references;
        expect(references.map(ref => [ref.referenceType, ref.tableName])).toEqual(expect.arrayContaining([['merge', 'tgt'], ['select', 'src']]));
    });
});

describe('INSERT OVERWRITE approximation', () => {
    it('does not show leading CTE names as source tables when the query needs approximating', () => {
        const sql = 'WITH recent AS (SELECT * FROM events WHERE ts >= current_timestamp() - INTERVAL 1 DAY) INSERT OVERWRITE main.r.views SELECT url, count(*) FROM recent GROUP BY ALL';
        const nodes = flatten(parseSql(sql, 'MySQL', { allowDialectFallback: false }).nodes);
        expect(nodes.filter(node => node.type === 'table').map(node => node.label).sort()).toEqual(['events', 'views']);
    });
});
