/**
 * Item #1: Regex-Based Partial Parser Fallback
 * 
 * Tests for the regex fallback parser that activates when AST parsing fails.
 * This ensures users always see some visualization instead of an empty screen.
 */

import { parseSql } from '../../../src/webview/sqlParser';
import { regexFallbackParse } from '../../../src/webview/parser/dialects/fallback';
import type { SqlDialect } from '../../../src/webview/types/parser';

describe('Item #1: Regex-Based Partial Parser Fallback', () => {
    it.each([
        ['MySQL', String.raw`SELECT 'it\'s -- literal' FROM orders -- JOIN ghost`],
        ['PostgreSQL', String.raw`SELECT 'C:\' FROM orders -- JOIN ghost`],
        ['PostgreSQL', String.raw`SELECT E'it\'s -- literal' FROM orders -- JOIN ghost`],
        ['PostgreSQL', 'SELECT ARRAY[1, /* JOIN ghost */ 2] FROM orders'],
        ['TransactSQL', 'SELECT [col--name] FROM orders -- JOIN ghost'],
    ] as const)('preserves real source tables around dialect-specific quotes (%s)', (dialect, sql) => {
        const result = regexFallbackParse(sql, dialect);
        const tables = result.nodes.filter(node => node.type === 'table').map(node => node.label);
        expect(tables).toContain('orders');
        expect(tables).not.toContain('ghost');
    });

    describe('Basic Fallback Functionality', () => {
        it('should extract tables from FROM clause when parsing fails', () => {
            // Use invalid SQL that will fail parsing - use syntax that definitely fails
            const sql = 'SELECT * FROM INVALID_SYNTAX_HERE WHERE id = :=: INVALID';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            // Should still return nodes
            expect(result.nodes.length).toBeGreaterThan(0);
            
            // Should have partial flag set
            expect(result.partial).toBe(true);
            
            // Should extract table name
            const tableNode = result.nodes.find((n: any) => n.label === 'INVALID_SYNTAX_HERE');
            expect(tableNode).toBeDefined();
        });

        it('should extract multiple tables from JOIN clauses', () => {
            const sql = 'SELECT * FROM users JOIN orders ON users.id = orders.user_id INVALID_SYNTAX';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThanOrEqual(2);
            
            const tables = result.nodes.map((n: any) => n.label);
            expect(tables).toContain('users');
            expect(tables).toContain('orders');
        });

        it('should detect INSERT statement type', () => {
            const sql = 'INSERT INTO table1 INVALID_SYNTAX_HERE SELECT * FROM table2';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
        });

        it('should detect UPDATE statement type', () => {
            const sql = 'UPDATE INVALID_TABLE SET INVALID_SYNTAX';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
        });

        it('should detect DELETE statement type', () => {
            // Use invalid syntax that will fail parsing
            const sql = 'DELETE FROM INVALID_TABLE WHERE ID :=: INVALID';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
        });
    });

    describe('MERGE Statement Handling', () => {
        it('should extract MERGE target and source tables', () => {
            const sql = 'MERGE INTO target USING source ON target.id = source.id WHEN MATCHED THEN UPDATE SET target.value = source.value';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            
            const tables = result.nodes.map((n: any) => n.label);
            expect(tables).toContain('target');
            expect(tables).toContain('source');
        });

        it('should handle MERGE with subquery source', () => {
            // Use MySQL to exercise the regex fallback path (PostgreSQL now uses the compatibility parser)
            const sql = 'MERGE INTO target USING (SELECT * FROM source_table WHERE active = true) AS src ON target.id = src.id WHEN MATCHED THEN UPDATE SET target.value = src.value';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
        });

        it('uses the final top-level ON as the MERGE predicate', () => {
            const sql = 'MERGE INTO target t USING source_a a JOIN source_b b ON a.id = b.id ON t.id = a.id WHEN MATCHED THEN UPDATE SET t.value = a.value';
            const result = parseSql(sql, 'MySQL' as SqlDialect);
            const mergeNode = result.nodes.find((node: any) => node.operationType === 'MERGE');

            expect(mergeNode?.description).toContain('ON: t.id = a.id');
            expect(mergeNode?.description).not.toContain('ON: a.id = b.id');
        });
    });

    describe('Routine DDL Fallback', () => {
        it('creates a fallback routine node for unsupported MySQL CREATE FUNCTION statements', () => {
            const sql = `
                CREATE FUNCTION calculate_discount(price DECIMAL(10,2), discount_pct INT)
                RETURNS DECIMAL(10,2)
                DETERMINISTIC
                RETURN price * (1 - discount_pct / 100.0);
            `;
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
            expect(result.error).toBeUndefined();

            const routineNode = result.nodes.find((n: any) => n.label === 'FUNCTION calculate_discount');
            expect(routineNode).toBeDefined();
            expect(routineNode?.type).toBe('result');
            expect(routineNode?.operationType).toBe('CREATE_OBJECT');
            expect(routineNode?.details).toContain('Returns: DECIMAL(10,2)');
            expect(routineNode?.details).toContain('RETURN price * (1 - discount_pct / 100.0)');

            const routineHint = result.hints.find((h: any) => h.message.includes('FUNCTION DDL detected'));
            expect(routineHint).toBeDefined();
        });

        it('handles CREATE DEFINER routine syntax in fallback parsing', () => {
            const sql = `
                CREATE DEFINER=\`root\`@\`localhost\` FUNCTION full_name(first_name VARCHAR(50), last_name VARCHAR(50))
                RETURNS VARCHAR(101)
                RETURN CONCAT(first_name, ' ', last_name);
            `;
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            const routineNode = result.nodes.find((n: any) => n.label === 'FUNCTION full_name');
            expect(routineNode).toBeDefined();
            expect(routineNode?.details).toContain('Returns: VARCHAR(101)');
        });
    });

    describe('CTE Detection', () => {
        it('should detect CTE names', () => {
            // Use truly invalid syntax - invalid token in CTE
            const sql = 'WITH cte_name AS (SELECT :=: INVALID) SELECT * FROM cte_name';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            
            const cteNode = result.nodes.find((n: any) => n.label === 'cte_name');
            expect(cteNode).toBeDefined();
            expect(cteNode?.tableCategory).toBe('cte_reference');
        });

        it('should handle multiple CTEs', () => {
            const sql = 'WITH cte1 AS (INVALID), cte2 AS (INVALID) SELECT * FROM cte1 JOIN cte2 ON cte1.id = cte2.id';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            
            const labels = result.nodes.map((n: any) => n.label);
            expect(labels).toContain('cte1');
            expect(labels).toContain('cte2');
        });
    });

    describe('JOIN Relationship Detection', () => {
        it('should create edges for JOIN relationships', () => {
            const sql = 'SELECT * FROM users JOIN orders ON users.id = orders.user_id JOIN products ON orders.product_id = products.id INVALID_SYNTAX';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.edges.length).toBeGreaterThan(0);
            
            // Check that edges have JOIN type
            const joinEdges = result.edges.filter((e: any) => e.clauseType === 'join');
            expect(joinEdges.length).toBeGreaterThan(0);
        });

        it('should handle multiple JOINs', () => {
            const sql = 'SELECT * FROM table1 JOIN table2 ON table1.id = table2.id JOIN table3 ON table2.id = table3.id INVALID';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.edges.length).toBeGreaterThanOrEqual(2);
        });
    });

    describe('Stats Calculation', () => {
        it('should calculate table count correctly', () => {
            const sql = 'SELECT * FROM table1 JOIN table2 ON table1.id = table2.id INVALID';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.stats.tables).toBe(2);
        });

        it('should calculate JOIN count correctly', () => {
            const sql = 'SELECT * FROM table1 JOIN table2 ON table1.id = table2.id JOIN table3 ON table2.id = table3.id INVALID';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.stats.joins).toBeGreaterThanOrEqual(2);
        });

        it('does not count CTE-flow or MERGE-flow edges as JOINs', () => {
            const cteResult = parseSql(
                'WITH cte AS (SELECT * FROM source_table) SELECT * FROM cte WHERE :=: INVALID_SYNTAX',
                'MySQL' as SqlDialect
            );
            const mergeResult = parseSql(
                'MERGE INTO target USING source ON target.id = source.id WHEN MATCHED THEN UPDATE SET target.value = source.value',
                'MySQL' as SqlDialect
            );

            expect(cteResult.edges.some((edge: any) => edge.clauseType === 'flow')).toBe(true);
            expect(cteResult.stats.joins).toBe(0);
            expect(mergeResult.edges.some((edge: any) => edge.clauseType === 'merge_source')).toBe(true);
            expect(mergeResult.stats.joins).toBe(0);
        });

        it('should detect CTEs in stats', () => {
            const sql = 'WITH cte1 AS (INVALID), cte2 AS (INVALID) SELECT * FROM cte1 INVALID';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.stats.ctes).toBe(2); // Both CTEs detected
        });

        it('should calculate complexity score', () => {
            const sql = 'SELECT * FROM table1 JOIN table2 ON table1.id = table2.id JOIN table3 ON table2.id = table3.id INVALID';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.stats.complexityScore).toBeGreaterThan(0);
            expect(['Simple', 'Moderate', 'Complex', 'Very Complex']).toContain(result.stats.complexity);
        });
    });

    describe('Hints and Messages', () => {
        it('should include partial visualization warning', () => {
            // Use truly invalid syntax
            const sql = 'SELECT * FROM table1 WHERE :=: INVALID_TOKEN';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            
            // Should have warning about partial visualization
            const partialWarning = result.hints.find((h: any) => 
                h.message.includes('Partial visualization') || h.type === 'warning'
            );
            expect(partialWarning).toBeDefined();
        });

        it('should include original parse error', () => {
            // Use truly invalid syntax
            const sql = 'SELECT * FROM table1 WHERE :=: INVALID_TOKEN';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            
            // Should have error hint
            const errorHint = result.hints.find((h: any) => h.type === 'error');
            expect(errorHint).toBeDefined();
        });

        it('should provide helpful suggestion in hints', () => {
            // Use truly invalid syntax
            const sql = 'SELECT * FROM table1 WHERE :=: INVALID_TOKEN';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            
            // At least one hint should have a suggestion
            const hintWithSuggestion = result.hints.find((h: any) => h.suggestion);
            expect(hintWithSuggestion).toBeDefined();
        });
    });

    describe('Edge Cases', () => {
        it('should handle empty SQL gracefully', () => {
            const result = parseSql('', 'PostgreSQL' as SqlDialect);
            
            // Empty SQL should not use fallback (handled earlier in parse flow)
            expect(result.nodes.length).toBe(0);
        });

        it('should handle SQL with no tables', () => {
            const sql = 'INVALID SQL WITH NO TABLES';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.stats.tables).toBe(0);
        });

        it('should handle quoted table names', () => {
            const sql = 'SELECT * FROM `table_name` JOIN "another_table" ON :=: INVALID';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            
            const labels = result.nodes.map((n: any) => n.label);
            expect(labels).toContain('table_name');
            expect(labels).toContain('another_table');
        });

        it('should handle schema-qualified table names', () => {
            // Three-part names now trigger dialect retry (Snowflake/TransactSQL),
            // so use SQL that fails across all dialects to test regex fallback.
            const sql = 'SELECT * FROM schema.table_name JOIN schema2.table2 ON INVALID SYNTAX HERE @@@';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);

            const labels = result.nodes.map((n: any) => n.label);
            expect(labels).toContain('table_name');
            expect(labels).toContain('table2');
        });

        it('handles unquoted unicode identifiers in fallback table extraction', () => {
            const sql = 'SELECT * FROM 顧客 JOIN 注文 ON 顧客.id = 注文.customer_id WHERE :=: INVALID';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            const labels = result.nodes.map((n: any) => n.label);
            expect(labels).toContain('顧客');
            expect(labels).toContain('注文');
        });

        it('should handle completely mangled SQL', () => {
            const sql = 'INVALID SYNTAX EVERYWHERE @#$%^&*()';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            // Should return some result, not crash
            expect(result.nodes).toBeDefined();
            expect(result.hints).toBeDefined();
        });
    });

    describe('T-SQL Temp Tables (issue #65)', () => {
        it('should preserve #temptable names and not strip them as comments', () => {
            const sql = `
                DROP TABLE IF EXISTS #mytable;
                CREATE TABLE #mytable AS
                SELECT a.amount_1, a.amount_2
                FROM myschema.anothertable AS a;

                INSERT INTO myschema.targettable
                SELECT * FROM #mytable WHERE amount_1 > 0;
            `;
            const result = parseSql(sql, 'TransactSQL' as SqlDialect);

            // Should not be stuck / should return nodes
            expect(result.nodes.length).toBeGreaterThan(0);

            const labels = result.nodes.map((n: any) => n.label);
            // #mytable should appear as a recognized table, not be stripped as a comment
            const hasTemp = labels.some((l: string) => l.includes('mytable'));
            expect(hasTemp).toBe(true);
        });

        it('should preserve SQL Server ##global_temp names end to end', () => {
            const sql = `
                CREATE TABLE ##global_temp (id INT);
                SELECT id FROM ##global_temp;
            `;
            const result = parseSql(sql, 'TransactSQL' as SqlDialect);
            const labels = result.nodes.map((node: any) => node.label);

            expect(labels).toContain('##global_temp');
            expect(labels).not.toContain('#');
        });

        it('should still strip actual # comments (MySQL style)', () => {
            const sql = 'SELECT * FROM users # this is a comment\nWHERE id = 1';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.nodes.length).toBeGreaterThan(0);
            const labels = result.nodes.map((n: any) => n.label);
            expect(labels).toContain('users');
            // The comment text should NOT appear as a table
            expect(labels).not.toContain('this');
            expect(labels).not.toContain('comment');
        });
    });

    describe('Valid SQL Should Not Use Fallback', () => {
        it('should parse valid SQL normally without fallback', () => {
            const sql = 'SELECT * FROM users WHERE id = 1';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            // Should NOT be partial
            expect(result.partial).toBeUndefined();
            expect(result.nodes.length).toBeGreaterThan(0);
        });

        it('should parse valid JOINs without fallback', () => {
            const sql = 'SELECT * FROM users JOIN orders ON users.id = orders.user_id';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBeUndefined();
            expect(result.nodes.length).toBeGreaterThan(0);
            expect(result.edges.length).toBeGreaterThan(0);
        });

        it('should parse valid CTEs without fallback', () => {
            const sql = 'WITH cte AS (SELECT * FROM users) SELECT * FROM cte';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBeUndefined();
            expect(result.nodes.length).toBeGreaterThan(0);
        });
    });

    describe('Multiple Dialects', () => {
        it('should work with PostgreSQL dialect', () => {
            const sql = 'SELECT * FROM table1 WHERE :=: INVALID';
            const result = parseSql(sql, 'PostgreSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
        });

        it('should work with MySQL dialect', () => {
            const sql = 'SELECT * FROM table1 WHERE :=: INVALID';
            const result = parseSql(sql, 'MySQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
        });

        it('should work with BigQuery dialect', () => {
            const sql = 'SELECT * FROM `project.dataset.table1` WHERE :=: INVALID';
            const result = parseSql(sql, 'BigQuery' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
        });

        it('should work with TransactSQL dialect', () => {
            const sql = 'SELECT * FROM table1 WHERE :=: INVALID';
            const result = parseSql(sql, 'TransactSQL' as SqlDialect);

            expect(result.partial).toBe(true);
            expect(result.nodes.length).toBeGreaterThan(0);
        });

        it('keeps the table name in a SQL Server double-dot reference', () => {
            const result = regexFallbackParse('SELECT * FROM mydb..orders', 'TransactSQL');
            expect(result.nodes.some(node => node.type === 'table' && node.label === 'orders')).toBe(true);
            expect(result.nodes.some(node => node.type === 'table' && node.label === 'mydb')).toBe(false);
        });
    });
});

describe('Regex fallback: SELECT ... INTO procedural variables', () => {
    const tables = (sql: string, dialect: SqlDialect) =>
        regexFallbackParse(sql, dialect).nodes.filter(node => node.type === 'table').map(node => node.label);

    it('does not treat declaration text inside a literal as a real variable', () => {
        const sql = "SELECT 'DECLARE archive INT' AS note, * INTO archive FROM orders OPTION (RECOMPILE)";
        expect(tables(sql, 'TransactSQL')).toEqual(['orders', 'archive']);
    });

    it('does not show PL/SQL variables and parameters as tables', () => {
        const sql = [
            'CREATE OR REPLACE PROCEDURE refresh_stats(p_region IN VARCHAR2, p_total OUT NUMBER) IS',
            '  v_count NUMBER;',
            '  v_max orders.amount%TYPE;',
            'BEGIN',
            '  SELECT COUNT(*), MAX(amount) INTO v_count, v_max FROM orders WHERE region = p_region;',
            '  SELECT SUM(amount) INTO p_total FROM refunds;',
            '  UPDATE stats SET c = v_count;',
            'END;',
        ].join('\n');

        expect(tables(sql, 'Oracle')).toEqual(['orders', 'refunds', 'stats']);
    });

    it('does not show MySQL DECLAREd variables as tables', () => {
        const sql = 'CREATE PROCEDURE p(IN p_id INT) BEGIN DECLARE total, cnt INT; SELECT SUM(x), COUNT(*) INTO total, cnt FROM sales WHERE id = p_id; INSERT INTO audit VALUES (total); END';
        expect(tables(sql, 'MySQL')).toEqual(['sales', 'audit']);
    });

    it('keeps SELECT INTO new tables inside procedures', () => {
        const sql = [
            'CREATE PROCEDURE dbo.load AS',
            'BEGIN',
            '  DECLARE @ids TABLE (id INT);',
            '  SELECT * INTO #staging FROM orders;',
            '  INSERT INTO @ids SELECT id FROM #staging;',
            'END',
        ].join('\n');
        expect(tables(sql, 'TransactSQL')).toEqual(['orders', '#staging']);
    });
});
