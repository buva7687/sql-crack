import { parseSqlBatch } from '../../../src/webview/sqlParser';
import { ReferenceExtractor } from '../../../src/workspace/extraction/referenceExtractor';
import { SchemaExtractor } from '../../../src/workspace/extraction/schemaExtractor';
import type { FlowNode, SqlDialect } from '../../../src/webview/types';

// A missing table is worse than a parse warning: the graph looks complete. For
// each common statement shape this checks that every table is found, or that
// the result admits it is partial, in SQL Flow and in Workspace extraction.

const ALL: SqlDialect[] = ['MySQL', 'PostgreSQL', 'TransactSQL', 'MariaDB', 'SQLite', 'Snowflake', 'BigQuery', 'Hive', 'Redshift', 'Athena', 'Trino', 'Oracle', 'Teradata', 'Databricks'];
const except = (...excluded: SqlDialect[]) => ALL.filter(dialect => !excluded.includes(dialect));

type Shape = { sql: string; tables: string[]; dialects: SqlDialect[] };

const shapes: Shape[] = [
    { sql: 'DELETE FROM tgt WHERE id = 1', tables: ['tgt'], dialects: except('BigQuery') },
    { sql: 'DELETE FROM tgt WHERE id IN (SELECT id FROM src)', tables: ['tgt', 'src'], dialects: except('BigQuery') },
    { sql: 'DELETE FROM sch.tgt WHERE EXISTS (SELECT 1 FROM src s WHERE s.id = tgt.id)', tables: ['tgt', 'src'], dialects: ALL },
    { sql: 'DELETE tgt FROM tgt JOIN src ON tgt.id = src.id', tables: ['tgt', 'src'], dialects: ['MySQL', 'TransactSQL'] },
    { sql: 'DELETE FROM tgt USING src WHERE tgt.id = src.id', tables: ['tgt', 'src'], dialects: ['PostgreSQL', 'Snowflake', 'Redshift', 'MySQL'] },
    { sql: 'UPDATE tgt SET a = 1 WHERE id = 2', tables: ['tgt'], dialects: ALL },
    { sql: 'UPDATE tgt SET a = 1 WHERE id IN (SELECT id FROM src)', tables: ['tgt', 'src'], dialects: ALL },
    { sql: 'UPDATE tgt SET a = src.a FROM src WHERE tgt.id = src.id', tables: ['tgt', 'src'], dialects: ['PostgreSQL', 'TransactSQL', 'SQLite', 'Snowflake', 'Redshift'] },
    { sql: 'UPDATE tgt t JOIN src s ON t.id = s.id SET t.a = s.a', tables: ['tgt', 'src'], dialects: ['MySQL', 'MariaDB'] },
    { sql: 'UPDATE t SET a = s.a FROM tgt t JOIN src s ON t.id = s.id', tables: ['tgt', 'src'], dialects: ['TransactSQL'] },
    { sql: 'INSERT INTO tgt SELECT * FROM src', tables: ['tgt', 'src'], dialects: ALL },
    { sql: 'INSERT INTO tgt (a, b) SELECT a, b FROM src JOIN oth ON src.id = oth.id', tables: ['tgt', 'src', 'oth'], dialects: ALL },
    { sql: 'INSERT INTO tgt WITH c AS (SELECT * FROM src) SELECT * FROM c', tables: ['tgt', 'src'], dialects: ['MySQL', 'PostgreSQL', 'Snowflake', 'BigQuery', 'Hive', 'Redshift', 'Trino', 'Oracle', 'Databricks', 'SQLite'] },
    { sql: 'WITH c AS (SELECT * FROM src) INSERT INTO tgt SELECT * FROM c', tables: ['tgt', 'src'], dialects: ['PostgreSQL', 'SQLite', 'Databricks', 'Hive'] },
    { sql: 'INSERT INTO tgt SELECT * FROM src ON CONFLICT (id) DO UPDATE SET a = (SELECT x FROM oth)', tables: ['tgt', 'src'], dialects: ['PostgreSQL', 'SQLite'] },
    { sql: 'WITH d AS (DELETE FROM src RETURNING *) INSERT INTO tgt SELECT * FROM d', tables: ['src', 'tgt'], dialects: ['PostgreSQL'] },
    { sql: 'INSERT OVERWRITE TABLE tgt SELECT * FROM src', tables: ['tgt', 'src'], dialects: ['Databricks', 'Hive'] },
    { sql: 'MERGE INTO tgt USING src ON tgt.id = src.id WHEN MATCHED THEN UPDATE SET a = src.a', tables: ['tgt', 'src'], dialects: ['PostgreSQL', 'TransactSQL', 'Snowflake', 'BigQuery', 'Redshift', 'Trino', 'Oracle', 'Teradata', 'Databricks'] },
    { sql: 'CREATE VIEW vw AS SELECT * FROM src', tables: ['src'], dialects: ALL },
    // Plain column names: `*` made the SQL Server grammar fail instead of misreading the view.
    { sql: 'CREATE VIEW vw AS SELECT id FROM src', tables: ['src'], dialects: ALL },
    { sql: 'CREATE VIEW s.vw AS WITH c AS (SELECT id FROM src) SELECT id FROM c', tables: ['src'], dialects: ALL },
    { sql: 'CREATE OR REPLACE VIEW vw AS SELECT * FROM src', tables: ['src'], dialects: ['MySQL', 'PostgreSQL', 'MariaDB', 'Snowflake', 'BigQuery', 'Redshift', 'Trino', 'Oracle', 'Databricks'] },
    { sql: 'CREATE MATERIALIZED VIEW vw AS SELECT * FROM src', tables: ['src'], dialects: ['PostgreSQL', 'Snowflake', 'BigQuery', 'Redshift', 'Oracle', 'Trino', 'Databricks'] },
    { sql: 'CREATE TABLE tbl AS SELECT * FROM src', tables: ['src'], dialects: except('TransactSQL', 'Teradata') },
    { sql: 'CREATE TABLE tbl AS (SELECT * FROM src) WITH DATA', tables: ['src'], dialects: ['Teradata'] },
    { sql: 'SELECT * INTO tbl FROM src', tables: ['src'], dialects: ['TransactSQL', 'PostgreSQL', 'Redshift'] },
    { sql: 'SELECT * FROM src UNION SELECT * FROM oth EXCEPT SELECT * FROM thr', tables: ['src', 'oth', 'thr'], dialects: ['PostgreSQL', 'TransactSQL', 'Snowflake', 'SQLite', 'Trino', 'Databricks'] },
    { sql: 'SELECT * FROM src WHERE id IN (SELECT id FROM oth) AND EXISTS (SELECT 1 FROM thr)', tables: ['src', 'oth', 'thr'], dialects: ALL },
    { sql: 'SELECT (SELECT max(x) FROM oth) AS m FROM src', tables: ['src', 'oth'], dialects: ALL },
    { sql: 'SELECT * FROM src LEFT JOIN oth USING (id)', tables: ['src', 'oth'], dialects: except('TransactSQL') },
    { sql: 'SELECT * FROM (SELECT * FROM src) x JOIN (SELECT * FROM oth) y ON x.id = y.id', tables: ['src', 'oth'], dialects: ALL },
    { sql: 'SELECT a FROM src GROUP BY a HAVING count(*) > (SELECT avg(x) FROM oth)', tables: ['src', 'oth'], dialects: ALL },
    { sql: 'SELECT * FROM src JOIN oth ON src.id = (SELECT max(id) FROM thr)', tables: ['src', 'oth', 'thr'], dialects: ALL },
    { sql: 'SELECT * FROM src WHERE (a, b) IN (SELECT a, b FROM oth)', tables: ['src', 'oth'], dialects: except('TransactSQL') },
    { sql: 'SELECT * FROM src, LATERAL (SELECT * FROM oth WHERE oth.id = src.id) l', tables: ['src', 'oth'], dialects: ['PostgreSQL', 'MySQL', 'Snowflake', 'Trino', 'Databricks'] },
    { sql: 'SELECT * FROM src CROSS APPLY (SELECT TOP 1 * FROM oth WHERE oth.id = src.id) l', tables: ['src', 'oth'], dialects: ['TransactSQL'] },
    { sql: 'SELECT a FROM src QUALIFY row_number() OVER (PARTITION BY a ORDER BY b) = 1', tables: ['src'], dialects: ['Snowflake', 'BigQuery', 'Databricks', 'Teradata', 'Redshift'] },
    { sql: 'SELECT * FROM src PIVOT (SUM(a) FOR b IN (1, 2)) p', tables: ['src'], dialects: ['Snowflake', 'TransactSQL', 'Oracle', 'BigQuery', 'Databricks'] },
    { sql: 'WITH RECURSIVE c AS (SELECT * FROM src UNION ALL SELECT s.* FROM oth s JOIN c ON s.p = c.id) SELECT * FROM c', tables: ['src', 'oth'], dialects: ['PostgreSQL', 'MySQL', 'SQLite', 'Trino', 'Snowflake', 'BigQuery'] },
    { sql: 'SELECT * FROM src\nSELECT * FROM oth', tables: ['src', 'oth'], dialects: ['TransactSQL'] },
    { sql: 'SET NOCOUNT ON\nSELECT * FROM src', tables: ['src'], dialects: ['TransactSQL'] },
    { sql: 'TRUNCATE TABLE tgt\nINSERT INTO tgt SELECT * FROM src', tables: ['tgt', 'src'], dialects: ['TransactSQL'] },
    { sql: 'BEGIN;\nINSERT INTO tgt SELECT * FROM src;\nCOMMIT;', tables: ['tgt', 'src'], dialects: ['PostgreSQL', 'MySQL', 'Snowflake', 'Redshift'] },
];

const cases = shapes.flatMap(({ sql, tables, dialects }) => dialects.map(dialect => [dialect, sql, tables] as const));

function lastPart(name: string): string {
    return name.toLowerCase().replace(/["`\[\]]/g, '').split('.').pop()!;
}

function flowTables(sql: string, dialect: SqlDialect): { found: Set<string>; partial: boolean } {
    const found = new Set<string>();
    let partial = false;
    const visit = (nodes: FlowNode[]): void => {
        for (const node of nodes) {
            if (node.type === 'table') { found.add(lastPart(node.label)); }
            visit(node.children ?? []);
        }
    };
    for (const query of parseSqlBatch(sql, dialect).queries) {
        visit(query.nodes);
        for (const name of query.tableUsage.keys()) { found.add(lastPart(name)); }
        partial ||= Boolean(query.partial || query.error);
    }
    return { found, partial };
}

describe('every table of a common statement is found or reported as partial', () => {
    it.each(cases)('SQL Flow %s: %j', (dialect, sql, tables) => {
        const { found, partial } = flowTables(sql, dialect);
        const missing = tables.filter(table => !found.has(table));
        expect({ missing: partial ? [] : missing }).toEqual({ missing: [] });
        // A clause keyword must never become a table.
        expect([...found].filter(name => ['from', 'table', 'into', 'set', 'using', 'where', 'select'].includes(name))).toEqual([]);
    });

    it.each(cases)('Workspace %s: %j', (dialect, sql, tables) => {
        const { references, warnings } = new ReferenceExtractor().extractReferencesWithStatus(sql, 'f.sql', dialect);
        const { definitions } = new SchemaExtractor().extractDefinitionsWithStatus(sql, 'f.sql', dialect);
        const found = new Set([...references.map(ref => lastPart(ref.tableName)), ...definitions.map(def => lastPart(def.name))]);
        const missing = tables.filter(table => !found.has(table));
        expect({ missing: warnings.length > 0 ? [] : missing }).toEqual({ missing: [] });
    });
});

describe('basic statements parse fully, without the fallback parser', () => {
    const basic = shapes.filter(({ sql }) => /^(?:DELETE FROM tgt WHERE|UPDATE tgt SET a = 1 WHERE|INSERT INTO tgt SELECT \* FROM src$|SELECT \* FROM src WHERE id IN)/.test(sql));
    // node-sql-parser's Trino grammar rejects EXISTS (...); Trino reports it as partial.
    const basicCases = basic.flatMap(({ sql, dialects }) => dialects
        .filter(dialect => !(dialect === 'Trino' && /\bEXISTS\b/.test(sql)))
        .map(dialect => [dialect, sql] as const));

    it.each(basicCases)('%s: %j', (dialect, sql) => {
        expect(flowTables(sql, dialect).partial).toBe(false);
        expect(new ReferenceExtractor().extractReferencesWithStatus(sql, 'f.sql', dialect).warnings).toEqual([]);
    });
});
