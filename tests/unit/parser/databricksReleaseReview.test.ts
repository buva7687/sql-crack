/**
 * Variant shapes from the 1.1.0 release review. Each Databricks feature is
 * checked through the paths that parse it (main SELECT, materialized views,
 * INSERT OVERWRITE, DELETE subqueries), at the layer the user sees: table and
 * join nodes, time-travel details, column lineage, hints and Workspace output.
 */
import { detectDialect, parseSqlBatch } from '../../../src/webview/sqlParser';
import { rewriteDatabricksSyntax } from '../../../src/webview/parser/dialects/databricks';
import { extractQueryLabel } from '../../../src/webview/ui/batchTabs';
import { ReferenceExtractor, SchemaExtractor } from '../../../src/workspace/extraction';
import type { FlowNode, ParseResult, SqlDialect } from '../../../src/webview/types';

function flatten(nodes: FlowNode[]): FlowNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
}

function parseAll(sql: string, dialect: SqlDialect = 'Databricks'): ParseResult[] {
    const { queries } = parseSqlBatch(sql, dialect);
    for (const query of queries) {
        expect(query.error).toBeUndefined();
        expect(query.partial).toBeFalsy();
    }
    return queries;
}

function parse(sql: string, dialect: SqlDialect = 'Databricks'): ParseResult {
    return parseAll(sql, dialect)[0];
}

function tables(result: ParseResult): string[] {
    return flatten(result.nodes)
        .filter(node => node.type === 'table')
        .map(node => `${node.label}:${node.accessMode ?? 'read'}`)
        .sort();
}

function joins(result: ParseResult): string[] {
    return flatten(result.nodes).filter(node => node.type === 'join').map(node => node.joinType ?? '');
}

function timeTravel(result: ParseResult): string[] {
    return flatten(result.nodes)
        .filter(node => node.type === 'table')
        .flatMap(node => (node.details ?? []).filter(detail => detail.startsWith('Time travel')).map(detail => `${node.label}: ${detail}`));
}

function lineage(result: ParseResult): string[] {
    return result.columnLineage.map(column =>
        `${column.outputColumn}<-${column.sources.map(source => `${source.table}.${source.column}`).join('+')}`);
}

function indexingHint(result: ParseResult): string | undefined {
    return result.hints.find(hint => hint.message.startsWith('Columns that may benefit from indexing'))?.message;
}

function workspace(sql: string, dialect: SqlDialect = 'Databricks') {
    const references = new ReferenceExtractor().extractReferencesWithStatus(sql, 'review.sql', dialect);
    const schema = new SchemaExtractor().extractDefinitionsWithStatus(sql, 'review.sql', dialect);
    return {
        refs: references.references.map(reference => {
            const name = [reference.catalog, reference.schema, reference.tableName].filter(Boolean).join('.');
            const columns = reference.columns?.length ? `[${reference.columns.map(column => column.columnName).join(',')}]` : '';
            return `${reference.referenceType}:${name}@${reference.lineNumber}${columns}`;
        }),
        defs: schema.definitions.map(definition => `${definition.type}:${definition.name}@${definition.lineNumber}`),
        warnings: [...references.warnings, ...schema.warnings],
        transformations: references.queries.flatMap(query => query.transformations.map(transformation =>
            `${transformation.outputColumn}<-${transformation.inputColumns.map(column => column.columnName).join('+')}`)),
    };
}

describe('Databricks semantics in secondary SELECT parsers', () => {
    it('keeps an anti join inside a materialized view', () => {
        const result = parse('CREATE MATERIALIZED VIEW mv AS SELECT a.id FROM a LEFT ANTI JOIN b ON a.id = b.id');
        expect(joins(result)).toEqual(['LEFT ANTI JOIN']);
        expect(lineage(result)).toEqual(['id<-a.id']);
    });

    it('traces backtick columns of a materialized view', () => {
        expect(lineage(parse('CREATE MATERIALIZED VIEW mv AS SELECT `order id`, total FROM orders')))
            .toEqual(['order id<-orders.order id', 'total<-orders.total']);
    });

    it('keeps time travel inside a materialized view', () => {
        expect(timeTravel(parse('CREATE MATERIALIZED VIEW mv AS SELECT o.id FROM orders VERSION AS OF 3 o')))
            .toEqual(['orders: Time travel: Version 3']);
    });

    it('keeps a semi join inside INSERT OVERWRITE', () => {
        const result = parse('INSERT OVERWRITE t SELECT s.`a b` FROM s LEFT SEMI JOIN x ON s.id = x.id');
        expect(tables(result)).toEqual(['s:read', 't:write', 'x:read']);
        expect(joins(result)).toEqual(['LEFT SEMI JOIN']);
    });

    it('keeps a semi join in the leading CTEs of INSERT OVERWRITE', () => {
        const result = parse('WITH c AS (SELECT id FROM s LEFT SEMI JOIN x ON s.id = x.id) INSERT OVERWRITE t SELECT * FROM c');
        expect(tables(result)).toContain('t:write');
        expect(joins(result)).toEqual(['LEFT SEMI JOIN']);
    });

    it('keeps time travel and anti joins inside DELETE subqueries', () => {
        const travelled = parse("DELETE FROM t WHERE id IN (SELECT `k` FROM s TIMESTAMP AS OF '2026-01-01')");
        expect(tables(travelled)).toEqual(['s:read', 't:write']);
        expect(timeTravel(travelled)).toEqual(["s: Time travel: Timestamp '2026-01-01'"]);
        expect(joins(parse('DELETE FROM t WHERE id IN (SELECT s.id FROM s LEFT ANTI JOIN x ON s.id = x.id)')))
            .toEqual(['LEFT ANTI JOIN']);
    });
});

describe('Databricks join and time-travel placement', () => {
    it.each([
        ['a UNION ALL branch', 'SELECT a.id FROM a LEFT SEMI JOIN b ON a.id = b.id UNION ALL SELECT c.id FROM c LEFT ANTI JOIN d ON c.id = d.id',
            ['LEFT SEMI JOIN', 'LEFT ANTI JOIN']],
        ['a Jinja relation', "SELECT a.id FROM {{ ref('a') }} a LEFT SEMI JOIN b ON a.id = b.id", ['LEFT SEMI JOIN']],
        ['lowercase keywords', 'select a.id from a left semi join b on a.id = b.id', ['LEFT SEMI JOIN']],
        ['a hoisted nested CTE', 'SELECT * FROM (WITH x AS (SELECT id FROM a LEFT ANTI JOIN b ON a.id = b.id) SELECT id FROM x) q '
            + 'JOIN c ON q.id = c.id LEFT SEMI JOIN d ON c.id = d.id', ['LEFT ANTI JOIN', 'INNER JOIN', 'LEFT SEMI JOIN']],
    ])('keeps join types in %s', (_label, sql, expected) => {
        expect(joins(parse(sql))).toEqual(expected);
    });

    it('keeps each statement\'s join types in a multi-statement file', () => {
        const [first, second] = parseAll('SELECT a.id FROM a LEFT SEMI JOIN b ON a.id = b.id;\n'
            + 'SELECT c.id FROM c JOIN d ON c.id = d.id LEFT ANTI JOIN e ON c.id = e.id;');
        expect(joins(first)).toEqual(['LEFT SEMI JOIN']);
        expect(joins(second)).toEqual(['INNER JOIN', 'LEFT ANTI JOIN']);
    });

    it('attaches time travel to the right relation in CTEs, subqueries and joins', () => {
        const cte = parse("WITH h AS (SELECT * FROM orders TIMESTAMP AS OF '2026-01-01') SELECT h.id FROM h LEFT ANTI JOIN orders o ON h.id = o.id");
        expect(timeTravel(cte)).toEqual(["orders: Time travel: Timestamp '2026-01-01'"]);
        expect(joins(cte)).toEqual(['LEFT ANTI JOIN']);
        expect(timeTravel(parse('SELECT * FROM (SELECT id FROM orders VERSION AS OF 1) a '
            + 'LEFT SEMI JOIN (SELECT id FROM orders VERSION AS OF 2) b ON a.id = b.id')))
            .toEqual(['orders: Time travel: Version 1', 'orders: Time travel: Version 2']);
        expect(timeTravel(parse('SELECT o.id FROM `main`.`sales`.`orders` VERSION AS OF 2 AS o '
            + "JOIN x TIMESTAMP AS OF '2026-01-01' ON o.id = x.id")))
            .toEqual(['orders: Time travel: Version 2', "x: Time travel: Timestamp '2026-01-01'"]);
    });
});

describe('Databricks string literals and delimited identifiers', () => {
    it.each([
        ["SELECT 'it''s', \"it's\", `it's` FROM t", "SELECT 'it''s', 'it''s', \"it's\" FROM t"],
        ['SELECT "a\\\\" AS x, "x\\"y" AS y FROM t', "SELECT 'a\\\\' AS x, 'x\"y' AS y FROM t"],
        ['SELECT * FROM t WHERE a = "x" -- "comment"\n', "SELECT * FROM t WHERE a = 'x' -- \"comment\"\n"],
        ['SELECT "unterminated FROM t', 'SELECT "unterminated FROM t'],
    ])('rewrites %s', (sql, expected) => {
        expect(rewriteDatabricksSyntax(sql).sql).toBe(expected);
    });
});

describe('Databricks lambda variants', () => {
    it('lets a lambda parameter shadow a table alias', () => {
        const sql = 'SELECT transform(o.items, o -> o.price) AS p FROM orders o';
        expect(lineage(parse(sql))).toEqual(['p<-orders.items']);
        expect(workspace(sql).transformations).toEqual(['p<-items']);
    });

    it('keeps real inputs of a finish lambda', () => {
        const sql = 'SELECT aggregate(items, 0, (acc, x) -> acc + x, acc -> acc * rate) AS r FROM orders';
        expect(lineage(parse(sql))).toEqual(['r<-orders.items+orders.rate']);
        expect(workspace(sql).transformations).toEqual(['r<-items+rate']);
    });

    it('keeps lambda parameters out of indexing hints in WHERE', () => {
        expect(indexingHint(parse('SELECT id FROM orders WHERE exists(items, x -> x.qty > minimum)')))
            .toBe('Columns that may benefit from indexing/clustering: items, minimum');
    });

    it('still reads a subquery inside a lambda body in Workspace', () => {
        expect(workspace('SELECT transform(items, x -> x + (SELECT max(v) FROM limits)) AS r FROM orders').refs)
            .toEqual(['select:orders@1', 'select:limits@1[v]']);
    });
});

describe('Databricks detection boundaries', () => {
    it.each([
        ['Trino Iceberg time travel', 'SELECT * FROM t FOR VERSION AS OF 3'],
        ['SQL Server temporal tables', "SELECT * FROM t FOR SYSTEM_TIME AS OF '2026-01-01'"],
        ['MySQL OPTIMIZE TABLE', 'OPTIMIZE TABLE t'],
        ['PostgreSQL VACUUM', 'VACUUM ANALYZE t'],
        ['Snowflake USE SCHEMA', 'USE SCHEMA analytics'],
        ['Snowflake COPY FILE_FORMAT', 'COPY INTO t FROM @stage FILE_FORMAT = (TYPE = CSV)'],
    ])('does not pick Databricks for %s', (_label, sql) => {
        expect(detectDialect(sql).dialect).not.toBe('Databricks');
    });

    it('keeps Hive CLUSTER BY as Hive and liquid clustering as Databricks', () => {
        expect(detectDialect('SELECT * FROM t CLUSTER BY k')).toMatchObject({ dialect: 'Hive', confidence: 'high' });
        expect(detectDialect('CREATE TABLE t (id INT) CLUSTER BY (id)')).toMatchObject({ dialect: 'Databricks', confidence: 'high' });
        expect(detectDialect('CREATE TABLE t (id INT) USING DELTA')).toMatchObject({ dialect: 'Databricks', confidence: 'high' });
        expect(detectDialect('RESTORE TABLE t TO VERSION AS OF 3')).toMatchObject({ dialect: 'Databricks', confidence: 'high' });
    });
});

describe('Databricks query tab labels', () => {
    it.each([
        ['WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a', 'INSERT t'],
        ['WITH a AS (SELECT 1) INSERT OVERWRITE TABLE db.t SELECT * FROM a', 'INSERT db.t'],
        ["WITH a AS (SELECT 'INSERT INTO x' AS s) SELECT * FROM a", 'CTE a'],
        ['WITH insert_rows AS (SELECT 1) SELECT * FROM insert_rows', 'CTE insert_rows'],
        ['CREATE OR REFRESH STREAMING TABLE st AS SELECT 1', 'CREATE st'],
        ['MERGE WITH SCHEMA EVOLUTION INTO tgt USING s ON 1=1', 'MERGE tgt'],
    ])('labels %s', (sql, label) => {
        expect(extractQueryLabel(sql, 1)).toBe(label);
    });
});

describe('Databricks Workspace extraction across statement kinds', () => {
    it('keeps lines and definitions in a file mixing session commands, CACHE and views', () => {
        const result = workspace('USE CATALOG main;\nSET x = 1;\nCACHE TABLE c AS SELECT id FROM s;\nSELECT * FROM c;\n'
            + 'OPTIMIZE t ZORDER BY (k);\nCREATE VIEW v AS SELECT `a b` FROM c;');
        expect(result.warnings).toEqual([]);
        expect(result.refs).toEqual(['select:s@3[id]', 'select:c@4[*]', 'select:c@6[a b]']);
        expect(result.defs).toEqual(['table:c@3', 'view:v@6']);
    });

    it('reads a MERGE with a subquery source and NOT MATCHED BY SOURCE', () => {
        const result = workspace('MERGE INTO t USING (SELECT `k`, v FROM s) src ON t.k = src.k '
            + 'WHEN MATCHED THEN UPDATE SET * WHEN NOT MATCHED BY SOURCE THEN DELETE');
        expect(result.warnings).toEqual([]);
        expect(result.refs).toEqual(['select:s@1[k,v]', 'merge:t@1']);
    });

    it('writes the target of INSERT OVERWRITE with a static partition', () => {
        const result = workspace("INSERT OVERWRITE TABLE t PARTITION (d = '2026') SELECT id, `v v` FROM s");
        expect(result.warnings).toEqual([]);
        expect(result.refs).toEqual(['insert:t@1', 'select:s@1[id,v v]']);
    });

    it('keeps variable-qualified references whole', () => {
        expect(workspace('SELECT id FROM ${cat}.${sch}.orders WHERE d = "${d}"').refs)
            .toEqual(['select:${cat}.${sch}.orders@1[id,d]']);
    });
});

describe('MERGE keyword boundaries in Workspace', () => {
    it.each(['PostgreSQL', 'MySQL', 'TransactSQL', 'Snowflake'] as SqlDialect[])(
        'does not treat a table or column named merge as a MERGE in %s', dialect => {
            const tablesOf = (sql: string) => workspace(sql, dialect).refs.map(ref => ref.replace(/@.*$/, ''));
            expect(tablesOf('SELECT * FROM merge m JOIN x USING (id)')).toEqual(['select:merge', 'join:x']);
            expect(tablesOf('SELECT merge total FROM a JOIN b USING (id)')).toEqual(['select:a', 'join:b']);
        }
    );
});

describe('review fixes', () => {
    it.each(['PostgreSQL', 'MySQL', 'SQLite', 'Redshift'] as SqlDialect[])(
        'reads a JSON -> inside EXISTS as a column, not a lambda, in %s', dialect => {
            expect(indexingHint(parse("SELECT t.x FROM t WHERE EXISTS (SELECT 1 FROM u WHERE payload -> 'k' = t.x AND u.flag = 1)", dialect)))
                .toBe('Columns that may benefit from indexing/clustering: payload, t.x, u.flag');
        }
    );

    it('still finds lambdas inside an EXISTS subquery in Databricks', () => {
        expect(indexingHint(parse('SELECT id FROM u WHERE EXISTS (SELECT 1 FROM v WHERE v.k = u.id AND transform(xs, x -> x) IS NOT NULL)')))
            .toBe('Columns that may benefit from indexing/clustering: v.k, u.id, xs');
    });

    it.each(['Databricks', 'Snowflake'] as SqlDialect[])('parses DELETE in Workspace without a fallback warning in %s', dialect => {
        const plain = workspace('DELETE FROM t WHERE id = 1', dialect);
        expect(plain.warnings).toEqual([]);
        expect(plain.refs).toEqual(['delete:t@1']);
        const subquery = workspace('DELETE FROM main.s.t WHERE id IN (SELECT k FROM s)', dialect);
        expect(subquery.warnings).toEqual([]);
        expect(subquery.refs).toEqual(['delete:main.s.t@1', 'select:s@1[k]']);
    });

    it('keeps Databricks backticks and joins in a Workspace DELETE subquery', () => {
        const result = workspace('DELETE FROM `my tbl` WHERE `the id` IN (SELECT id FROM s LEFT ANTI JOIN x ON s.id = x.id)');
        expect(result.warnings).toEqual([]);
        expect(result.refs).toEqual(['delete:my tbl@1', 'select:s@1[id]', 'join:x@1[id]']);
    });

    it.each(['PostgreSQL', 'Redshift', 'Oracle', 'Trino'] as SqlDialect[])('names subquery columns instead of [object Object] in %s', dialect => {
        expect(workspace('DELETE FROM t WHERE id IN (SELECT k FROM s)', dialect).refs).toContain('select:s@1[k]');
        const nested = workspace('SELECT name FROM employees WHERE salary > (SELECT AVG(salary) FROM employees e2 WHERE e2.dept_id = 1)', dialect);
        expect(nested.refs.join(' ')).not.toContain('[object');
    });

    it('records Databricks COPY INTO as a write to its target only', () => {
        const named = workspace("COPY INTO main.s.t FROM 's3://b/x' FILEFORMAT = CSV FORMAT_OPTIONS ('header' = 'true')");
        expect(named.warnings).toEqual([]);
        expect(named.refs).toEqual(['insert:main.s.t@1']);
        const query = workspace("COPY INTO t\nFROM (SELECT id FROM 's3://b/x')\nFILEFORMAT = PARQUET");
        expect(query.warnings).toEqual([]);
        expect(query.refs).toEqual(['insert:t@1']);
        const quoted = workspace("-- load\nCOPY INTO `cat`.`sch`.`my t` FROM 's3://b' FILEFORMAT = JSON;\nSELECT * FROM `cat`.`sch`.`my t`;");
        expect(quoted.warnings).toEqual([]);
        expect(quoted.refs).toEqual(['insert:cat.sch.my t@2', 'select:cat.sch.my t@3[*]']);
    });

    it('does not list LATERAL VIEW outputs as columns of the base table', () => {
        expect(workspace('SELECT u.id, tag FROM users u LATERAL VIEW explode(u.tags) t AS tag').refs).toEqual(['select:users@1[id]']);
        expect(workspace("SELECT u.id, t.tag, pos FROM users u LATERAL VIEW posexplode(u.tags) t AS pos, tag WHERE t.tag <> 'x'").refs)
            .toEqual(['select:users@1[id]']);
        expect(workspace('CREATE VIEW v AS SELECT u.id, tag FROM users u LATERAL VIEW OUTER explode(u.tags) t AS tag').refs)
            .toEqual(['select:users@1[id]']);
    });

    it('scopes LATERAL VIEW outputs to the statement that declares them', () => {
        expect(workspace('SELECT u.id, tag FROM users u LATERAL VIEW explode(u.tags) t AS tag;\nSELECT tag, id FROM labels;').refs)
            .toEqual(['select:users@1[id]', 'select:labels@2[tag,id]']);
        // A table that reuses the view's alias keeps its own columns.
        expect(workspace('SELECT u.id, tag FROM users u LATERAL VIEW explode(u.tags) t AS tag;\nSELECT tag, t.id FROM labels t;').refs)
            .toEqual(['select:users@1[id]', 'select:labels@2[tag,id]']);
    });

    it('keeps LATERAL VIEW outputs out of SQL Flow indexing hints', () => {
        expect(indexingHint(parse("SELECT u.id, tag FROM users u LATERAL VIEW explode(u.tags) t AS tag WHERE tag = 'a' AND u.k = 1")))
            .toBe('Columns that may benefit from indexing/clustering: u.k');
    });
});
