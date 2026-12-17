import { detectDialect, parseSqlBatch } from '../../../src/webview/sqlParser';
import { rewriteDatabricksSyntax } from '../../../src/webview/parser/dialects/databricks';
import { ReferenceExtractor, SchemaExtractor } from '../../../src/workspace/extraction';
import type { FlowNode, ParseResult } from '../../../src/webview/types';
import { growthAt8x, LINEAR_GROWTH_LIMIT } from '../../helpers/workBounds';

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

function workspaceReferences(sql: string): string[] {
    return new ReferenceExtractor().extractReferencesWithStatus(sql, 'pipeline.sql', 'Databricks').references
        .map(reference => `${reference.referenceType}:${[reference.schema, reference.tableName].filter(Boolean).join('.')}@${reference.lineNumber}`);
}

describe('Databricks time travel values', () => {
    it.each([
        ["TIMESTAMP AS OF TIMESTAMP '2026-01-01 00:00:00'", "TIMESTAMP '2026-01-01 00:00:00'"],
        ['VERSION AS OF :ver', 'Version :ver'],
        ['VERSION AS OF ${ver}', 'Version ${ver}'],
    ])('preserves the history detail and the real alias for %s', (clause, detail) => {
        const result = parse(`SELECT o.id FROM main.sales.orders ${clause} AS o`);
        const table = result.nodes.find(node => node.type === 'table');
        expect(table).toMatchObject({ label: 'orders', alias: 'o' });
        expect(table?.details).toContain(`Time travel: ${detail}`);
    });
});

describe('REPLACE WHERE with a subquery predicate', () => {
    it('keeps the join type of the inserted query', () => {
        const result = parse('INSERT INTO t REPLACE WHERE d IN (SELECT d FROM dates) '
            + 'SELECT s.* FROM s LEFT ANTI JOIN bad ON s.id = bad.id');
        expect(flatten(result.nodes).filter(node => node.type === 'join').map(node => node.joinType)).toEqual(['LEFT ANTI JOIN']);
    });
});

describe('CREATE GLOBAL TEMPORARY VIEW', () => {
    const SQL = 'CREATE GLOBAL TEMPORARY VIEW gv AS SELECT id FROM main.s.o';

    it('parses in SQL Flow', () => {
        const result = parse(SQL);
        expect(tables(result)).toEqual(['o:read']);
        expect(flatten(result.nodes).some(node => node.label === 'VIEW gv')).toBe(true);
    });

    it('is defined in Workspace', () => {
        const { definitions } = new SchemaExtractor().extractDefinitionsWithStatus(
            `${SQL};\nCREATE OR REPLACE GLOBAL TEMP VIEW gv2 AS SELECT 1 AS x;`, 'v.sql', 'Databricks');
        expect(definitions.map(definition => `${definition.type}:${definition.name}@${definition.lineNumber}`))
            .toEqual(['view:gv@1', 'view:gv2@2']);
    });
});

describe('APPLY CHANGES INTO', () => {
    const SQL = 'APPLY CHANGES INTO live.target\nFROM stream(live.cdc)\nKEYS (id)\n'
        + "APPLY AS DELETE WHEN op = 'DELETE'\nSEQUENCE BY ts\nCOLUMNS * EXCEPT (op)\nSTORED AS SCD TYPE 2";

    it('writes the target and reads the source in SQL Flow', () => {
        expect(tables(parse(SQL))).toEqual(['cdc:read', 'target:write']);
    });

    it('finds a target named like a keyword', () => {
        expect(tables(parse('apply changes into changes from cdc keys (id) sequence by ts'))).toEqual(['cdc:read', 'changes:write']);
    });

    it('writes the target and reads the source in Workspace', () => {
        expect(workspaceReferences(`${SQL};\nSELECT * FROM live.target;`)).toEqual([
            'insert:live.target@1', 'select:live.cdc@2', 'select:live.target@8',
        ]);
    });
});

describe('identifiers named like RLIKE and REGEXP', () => {
    it('parses a column named regexp beside the RLIKE operator', () => {
        const result = parse("SELECT regexp, id FROM t WHERE regexp RLIKE '^a' AND id NOT RLIKE 'x'");
        expect(result.columnLineage.map(column => column.outputColumn)).toEqual(['regexp', 'id']);
    });

    it('rewrites only operators', () => {
        expect(rewriteDatabricksSyntax("SELECT rlike, regexp FROM t WHERE a REGEXP 'x' OR b RLIKE c.pattern").sql)
            .toBe("SELECT rlike, regexp FROM t WHERE a LIKE 'x' OR b LIKE c.pattern");
    });
});

describe('unclosed parentheses', () => {
    it('rewrite in linear time', () => {
        const sql = (count: number) => `SELECT ${'CAST('.repeat(count)}${'STRUCT('.repeat(count)} FROM t`;
        expect(growthAt8x(1000, sql, rewriteDatabricksSyntax)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    });
});

describe('Hive-family detection', () => {
    it('picks Databricks when Hive and Databricks syntax are the only signals', () => {
        const detection = detectDialect('SELECT a.id, x FROM a LATERAL VIEW OUTER explode(a.xs) e AS x LEFT SEMI JOIN b ON a.id = b.id');
        expect(detection).toMatchObject({ dialect: 'Databricks', confidence: 'high' });
    });

    it('still picks Hive for Hive-only syntax', () => {
        expect(detectDialect('SELECT u.id, tag FROM users u LATERAL VIEW explode(u.tags) t AS tag')).toMatchObject({ dialect: 'Hive', confidence: 'high' });
        expect(detectDialect("CREATE TABLE t (id INT) ROW FORMAT DELIMITED FIELDS TERMINATED BY ',' STORED AS TEXTFILE LOCATION '/x'")
            .dialect).toBe('Hive');
    });
});
