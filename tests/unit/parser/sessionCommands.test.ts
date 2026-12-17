import { createMergedDdlResult, createMergedSessionResult, getDdlStatementInfo, getSessionCommandInfo } from '../../../src/webview/parser/statements/ddl';
import type { SqlDialect } from '../../../src/webview/types';

type Case = [dialect: SqlDialect, sql: string, type: string, description: string];

const anyDialect: Case[] = [
    ['MySQL', 'USE DATABASE sales', 'USE DATABASE', 'Switch to database: sales'],
    ['MySQL', 'USE SCHEMA staging', 'USE SCHEMA', 'Switch to schema: staging'],
    ['MySQL', 'USE sales', 'USE', 'Use: sales'],
    ['PostgreSQL', 'SET search_path = reporting, public', 'SET', 'Set search_path = reporting, public'],
    ['PostgreSQL', 'SET LOCAL statement_timeout TO 5', 'SET', 'Set LOCAL statement_timeout TO 5'],
    ['Snowflake', 'UNSET batch_id', 'UNSET', 'Unset variable: batch_id'],
    ['MySQL', 'SHOW VARIABLES LIKE \'max%\'', 'SHOW VARIABLES', 'Show variables LIKE \'max%\''],
    ['MySQL', 'SHOW DATABASES', 'SHOW DATABASES', 'Show databases'],
    ['MySQL', 'SHOW TABLES IN sales', 'SHOW TABLES', 'Show tables IN sales'],
    ['MySQL', 'SHOW VIEWS', 'SHOW VIEWS', 'Show views'],
    ['MySQL', 'SHOW COLUMNS FROM orders', 'SHOW COLUMNS', 'Show columns in orders'],
    ['MySQL', 'SHOW GRANTS FOR admin', 'SHOW GRANTS', 'Show grants FOR admin'],
    ['MySQL', 'SHOW PROCESSLIST', 'SHOW', 'Show: PROCESSLIST'],
    ['MySQL', 'DESCRIBE orders', 'DESCRIBE', 'Describe table: orders'],
    ['MySQL', 'DESC orders', 'DESCRIBE', 'Describe table: orders'],
    ['PostgreSQL', 'RESET ALL', 'RESET', 'Reset: ALL'],
    ['PostgreSQL', 'COMMENT ON TABLE orders IS \'x\'', 'COMMENT ON', 'Comment on TABLE: orders'],
    ['PostgreSQL', 'START TRANSACTION', 'START TRANSACTION', 'Start transaction'],
    ['TransactSQL', 'COMMIT TRAN', 'COMMIT', 'Commit transaction'],
    ['TransactSQL', 'ROLLBACK TRANSACTION', 'ROLLBACK', 'Rollback transaction'],
    ['PostgreSQL', 'ROLLBACK TO SAVEPOINT before_load', 'ROLLBACK', 'Rollback transaction TO SAVEPOINT before_load'],
    ['PostgreSQL', 'SAVEPOINT before_load', 'SAVEPOINT', 'Create savepoint: before_load'],
    ['PostgreSQL', 'RELEASE SAVEPOINT before_load', 'RELEASE SAVEPOINT', 'Release savepoint: before_load'],
];

/** Commands that mean something only in the dialects they are listed under. */
const gated: Case[] = [
    ['Snowflake', 'USE WAREHOUSE load_wh', 'USE WAREHOUSE', 'Switch to warehouse: load_wh'],
    ['Snowflake', 'USE ROLE analyst', 'USE ROLE', 'Switch to role: analyst'],
    ['Snowflake', 'USE SECONDARY ROLES ALL', 'USE SECONDARY ROLES', 'Set secondary roles: ALL'],
    ['Snowflake', 'ALTER SESSION SET TIMEZONE = \'UTC\'', 'ALTER SESSION', 'Alter session: TIMEZONE = \'UTC\''],
    ['Snowflake', 'ALTER SESSION UNSET TIMEZONE', 'ALTER SESSION', 'Unset session param: TIMEZONE'],
    ['Snowflake', 'SHOW PARAMETERS LIKE \'T%\'', 'SHOW PARAMETERS', 'Show parameters LIKE \'T%\''],
    ['Snowflake', 'SHOW ROLES', 'SHOW ROLES', 'Show roles'],
    ['Snowflake', 'SHOW WAREHOUSES', 'SHOW WAREHOUSES', 'Show warehouses'],
    ['Oracle', 'ALTER TABLE orders ENABLE ROW MOVEMENT', 'ALTER TABLE', 'ENABLE ROW MOVEMENT on table: orders'],
    ['Redshift', 'ALTER TABLE orders APPEND FROM staging', 'ALTER TABLE APPEND', 'Append from staging into orders'],
    ['TransactSQL', 'EXEC load_orders 5', 'EXECUTE', 'Execute: load_orders 5'],
    ['TransactSQL', 'EXECUTE load_orders', 'EXECUTE', 'Execute: load_orders'],
    ['TransactSQL', 'PRINT \'done\'', 'PRINT', 'Print: \'done\''],
    ['TransactSQL', 'GO', 'GO', 'Batch separator'],
    ['PostgreSQL', '\\copy orders', 'PSQL COMMAND', 'psql: \\copy orders'],
    ['PostgreSQL', 'LISTEN jobs', 'LISTEN', 'Listen to channel: jobs'],
    ['PostgreSQL', 'NOTIFY jobs', 'NOTIFY', 'Notify channel: jobs'],
    ['PostgreSQL', 'VACUUM orders', 'VACUUM', 'Vacuum: orders'],
    ['PostgreSQL', 'ANALYZE orders', 'ANALYZE', 'Analyze: orders'],
    ['PostgreSQL', 'ANALYZE', 'ANALYZE', 'Analyze'],
    ['PostgreSQL', 'REINDEX TABLE orders', 'REINDEX', 'Reindex: TABLE orders'],
    ['PostgreSQL', 'CLUSTER orders', 'CLUSTER', 'Cluster: orders'],
    ['MySQL', 'FLUSH TABLES', 'FLUSH', 'Flush: TABLES'],
    ['MariaDB', 'PURGE BINARY LOGS TO \'x\'', 'PURGE', 'Purge: BINARY LOGS TO \'x\''],
    ['Teradata', 'DATABASE sales', 'DATABASE', 'Switch to database: sales'],
    ['Teradata', 'COLLECT STATISTICS ON orders', 'COLLECT STATISTICS', 'Collect statistics'],
    ['Teradata', 'RENAME TABLE orders TO orders_old', 'RENAME', 'Rename TABLE: orders'],
    ['BigQuery', 'ASSERT 1 = 1', 'ASSERT', 'Assert: 1 = 1'],
    ['Hive', 'ADD JAR /tmp/x.jar', 'ADD RESOURCE', 'Add JAR: /tmp/x.jar'],
    ['Hive', 'MSCK REPAIR TABLE orders', 'MSCK REPAIR', 'Repair table: orders'],
    ['Hive', 'REFRESH TABLE orders', 'REFRESH TABLE', 'Refresh table: orders'],
    ['Hive', 'INVALIDATE METADATA orders', 'INVALIDATE METADATA', 'Invalidate metadata: orders'],
    ['Databricks', 'OPTIMIZE sales.orders ZORDER BY (day)', 'OPTIMIZE', 'Optimize table: sales.orders (Z-order by day)'],
    ['Databricks', 'VACUUM orders RETAIN 168 HOURS', 'VACUUM', 'Vacuum table: orders'],
    ['Databricks', 'ANALYZE TABLE orders COMPUTE STATISTICS', 'ANALYZE TABLE', 'Compute statistics: orders'],
    ['Databricks', 'REFRESH STREAMING TABLE orders', 'REFRESH', 'Refresh streaming table: orders'],
    ['Databricks', 'CACHE LAZY TABLE orders', 'CACHE TABLE', 'Cache table: orders'],
    ['Databricks', 'UNCACHE TABLE IF EXISTS orders', 'UNCACHE TABLE', 'Uncache table: orders'],
    ['Databricks', 'RESTORE TABLE orders TO VERSION AS OF 4', 'RESTORE TABLE', 'Restore orders to version 4'],
    ['Databricks', 'CONVERT TO DELTA parquet.`/x`', 'CONVERT TO DELTA', 'Convert to Delta: parquet.`/x`'],
    ['Databricks', 'FSCK REPAIR TABLE orders', 'REPAIR TABLE', 'Repair table: orders'],
    ['Databricks', 'DESCRIBE HISTORY orders', 'DESCRIBE', 'Describe history: orders'],
    ['Databricks', 'USE CATALOG prod', 'USE', 'Switch to catalog: prod'],
];

describe('session command classification', () => {
    it.each([...anyDialect, ...gated])('%s: %s', (dialect, sql, type, description) => {
        expect(getSessionCommandInfo(sql, dialect)).toEqual({ type, description });
    });

    it.each(gated)('%s-only: %s means something else, or nothing, in SQLite', (_dialect, sql, type, description) => {
        expect(getSessionCommandInfo(sql, 'SQLite')).not.toEqual({ type, description });
    });

    it.each([
        '-- prepare\n/* session */ USE sales',
        '  \n\tuse sales',
    ])('ignores leading comments and case: %j', sql => {
        expect(getSessionCommandInfo(sql, 'MySQL')).toEqual({ type: 'USE', description: 'Use: sales' });
    });

    it.each<[SqlDialect, string]>([
        ['MySQL', 'SELECT * FROM show_tables'],
        ['MySQL', 'INSERT INTO t SELECT 1'],
        ['MySQL', 'WITH use_x AS (SELECT 1) SELECT * FROM use_x'],
        ['PostgreSQL', 'UPDATE t SET a = 1'],
        ['Databricks', 'CACHE TABLE hot AS SELECT * FROM orders'],
        ['Databricks', 'CACHE LAZY TABLE hot SELECT * FROM orders'],
        ['MySQL', ''],
    ])('%s: does not treat %j as a session command', (dialect, sql) => {
        expect(getSessionCommandInfo(sql, dialect)).toBeNull();
    });

    it('merges a run of commands into one node spanning all of their lines', () => {
        const commands = ['USE sales', 'SET x = 1\n  ', 'SHOW TABLES'].map(sql => ({ sql, ...getSessionCommandInfo(sql, 'MySQL')! }));
        const result = createMergedSessionResult(commands, 'MySQL');
        expect(result.nodes).toHaveLength(1);
        expect(result.nodes[0]).toMatchObject({ label: 'Session Setup', startLine: 1, endLine: 4 });
        expect(result.nodes[0].description!.split('\n')).toEqual(['• Use: sales', '• Set x = 1', '• Show tables']);
        expect(result.edges).toEqual([]);
        expect(result.hints[0].message).toBe('3 session commands');
    });
});

describe('DDL statement info for merged DDL nodes', () => {
    it.each<[string, ReturnType<typeof getDdlStatementInfo>]>([
        ['CREATE TABLE IF NOT EXISTS "sales".orders (id INT)', { type: 'CREATE', keyword: 'TABLE', objectName: 'sales.orders' }],
        ['CREATE OR REPLACE VIEW [dbo].[v] AS SELECT 1', { type: 'CREATE', keyword: 'VIEW', objectName: 'dbo.v' }],
        ['CREATE MATERIALIZED   VIEW mv AS SELECT 1', { type: 'CREATE', keyword: 'MATERIALIZED VIEW', objectName: 'mv' }],
        ['create external table ext(id int)', { type: 'CREATE', keyword: 'EXTERNAL TABLE', objectName: 'ext' }],
        ['ALTER TABLE `orders` ADD COLUMN x INT', { type: 'ALTER', keyword: 'TABLE', objectName: 'orders' }],
        ['DROP VIEW IF EXISTS v;', { type: 'DROP', keyword: 'VIEW', objectName: 'v' }],
        ['TRUNCATE orders;', { type: 'TRUNCATE', keyword: 'TABLE', objectName: 'orders' }],
        ['-- note\nTRUNCATE TABLE orders', { type: 'TRUNCATE', keyword: 'TABLE', objectName: 'orders' }],
        ['SELECT * FROM created_table', null],
        ['DELETE FROM orders', null],
    ])('%j', (sql, expected) => {
        expect(getDdlStatementInfo(sql)).toEqual(expected);
    });

    it('summarises the merged statements by kind', () => {
        const commands = ['CREATE TABLE a (x INT)', 'CREATE TABLE b (x INT)', 'DROP VIEW v'].map(sql => ({ sql, ...getDdlStatementInfo(sql)! }));
        const { nodes } = createMergedDdlResult(commands, 'PostgreSQL');
        expect(nodes).toHaveLength(1);
        expect(`${nodes[0].label} ${nodes[0].description}`).toMatch(/2 CREATE TABLEs/);
        expect(`${nodes[0].label} ${nodes[0].description}`).toMatch(/1 DROP VIEW/);
    });
});
