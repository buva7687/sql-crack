import { ReferenceExtractor } from '../../../../src/workspace/extraction/referenceExtractor';
import { SchemaExtractor } from '../../../../src/workspace/extraction/schemaExtractor';
import { buildMergeSourceQuery, splitMergeStatement } from '../../../../src/workspace/extraction/mergeStatement';
import type { SqlDialect } from '../../../../src/webview/types';
import { getQualifiedKey } from '../../../../src/workspace/identifiers';

const DIALECTS: SqlDialect[] = ['Snowflake', 'TransactSQL', 'Oracle', 'BigQuery', 'PostgreSQL', 'Databricks', 'MySQL'];

function summarize(sql: string, dialect: SqlDialect) {
    const result = new ReferenceExtractor().extractReferencesWithStatus(sql, 'merge.sql', dialect);
    return {
        warnings: result.warnings,
        refs: result.references.map(ref => `${ref.referenceType}:${ref.tableName}`).sort(),
        references: result.references,
    };
}

describe('Workspace MERGE references', () => {
    it('keeps schema warnings clear for a MERGE with delimiter-quoted keywords', () => {
        const sql = 'WITH "update" AS (SELECT id FROM "source on hold") '
            + 'MERGE INTO "using" t USING "update" s ON t.id = s.id WHEN MATCHED THEN DELETE';
        expect(new SchemaExtractor().extractDefinitionsWithStatus(sql, 'merge.sql', 'Snowflake')).toEqual({
            definitions: [], warnings: [],
        });
        const { refs, warnings } = summarize(sql, 'Snowflake');
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['merge:using', 'select:source on hold']);
    });

    it.each(['merge b', 'a.merge b'])('does not interpret SELECT %s as a write', column => {
        const { refs, warnings } = summarize(`SELECT ${column} FROM real_tbl a`, 'PostgreSQL');
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['select:real_tbl']);
    });

    it.each([
        ['TransactSQL', 'CREATE PROCEDURE sync_orders AS\nBEGIN\n', '\nEND'],
        ['Snowflake', 'BEGIN\n', '\nEND;'],
        ['Oracle', 'BEGIN\n', '\nEND;'],
        ['TransactSQL', 'IF 1 = 1\n', ''],
        ['TransactSQL', 'SELECT id FROM earlier\n', ''],
    ] as const)('extracts embedded MERGE references in %s after %j', (dialect, prefix, suffix) => {
        const sql = `${prefix}MERGE INTO tgt t\nUSING src s ON t.id = s.id WHEN MATCHED THEN DELETE;${suffix}`;
        const lineNumber = prefix.split('\n').length;
        const { references } = summarize(sql, dialect);
        // Structured and fallback paths may discover reads before writes.
        expect(references.filter(ref => ref.context.startsWith('MERGE'))
            .sort((left, right) => left.referenceType.localeCompare(right.referenceType))).toEqual([
            expect.objectContaining({ referenceType: 'merge', tableName: 'tgt', lineNumber, statementIndex: 0 }),
            expect.objectContaining({ referenceType: 'select', tableName: 'src', lineNumber: lineNumber + 1, statementIndex: 0 }),
        ]);
    });

    it('keeps quoted names and offsets in a block with comments, literals and target hints', () => {
        const sql = `BEGIN
    PRINT 'MERGE INTO fake USING bad_src ON 1 = 1';
    -- MERGE INTO another_fake USING bad_src ON 1 = 1
    IF 1 = 1 MERGE [dbo].[order.target] WITH (INDEX(pk_orders)) AS t
    USING /* source */ [staging].[raw orders] AS s
    ON t.id = s.id WHEN MATCHED THEN DELETE;
END`;
        const { references } = summarize(sql, 'TransactSQL');
        expect(references.filter(ref => ref.context.startsWith('MERGE'))).toEqual([
            expect.objectContaining({ referenceType: 'merge', tableName: 'order.target', schema: 'dbo', nameQuoted: true, lineNumber: 4, statementIndex: 1 }),
            expect.objectContaining({ referenceType: 'select', tableName: 'raw orders', schema: 'staging', nameQuoted: true, lineNumber: 5, statementIndex: 1 }),
        ]);
    });

    it('preserves the identity of a quoted named source', () => {
        const { warnings, references } = summarize(
            'MERGE INTO tgt USING "lowercase" s ON tgt.id = s.id WHEN MATCHED THEN DELETE;',
            'Snowflake'
        );
        expect(warnings).toEqual([]);
        const source = references.find(ref => ref.tableName === 'lowercase')!;
        expect(source.nameQuoted).toBe(true);
        expect(getQualifiedKey(source.tableName, source.schema, source)).toBe('lowercase');
    });

    it('keeps a CTE table separate from a same-named source in another schema', () => {
        const { warnings, references } = summarize(`WITH x AS (
 SELECT * FROM a.src
)
MERGE INTO tgt t
USING b.src s
ON t.id = s.id
WHEN MATCHED THEN DELETE;`, 'Snowflake');
        expect(warnings).toEqual([]);
        expect(references.filter(ref => ref.tableName === 'src')).toEqual([
            expect.objectContaining({ schema: 'a', context: 'FROM', lineNumber: 2 }),
            expect.objectContaining({ schema: 'b', context: 'MERGE USING', lineNumber: 5 }),
        ]);
    });

    it.each(['Snowflake', 'PostgreSQL'] as SqlDialect[])('preserves quoted catalog, schema and table names in %s', dialect => {
        const { warnings, references } = summarize(
            'MERGE INTO tgt USING "Main" /* catalog */ . "Sales" . "Orders" s ON tgt.id = s.id WHEN MATCHED THEN DELETE;',
            dialect
        );
        expect(warnings).toEqual([]);
        const source = references.find(ref => ref.tableName === 'Orders')!;
        expect(source).toMatchObject({ catalog: 'Main', schema: 'Sales', nameQuoted: true, schemaQuoted: true, catalogQuoted: true });
        expect(getQualifiedKey(source.tableName, source.schema, source)).toBe('Main.Sales.Orders');
    });

    it.each([
        ['Snowflake', '"raw.orders"', 'raw.orders'],
        ['PostgreSQL', '"raw orders"', 'raw orders'],
        ['MySQL', '`raw orders`', 'raw orders'],
        ['TransactSQL', '[raw orders]', 'raw orders'],
    ] as const)('handles delimited source names in %s: %s', (dialect, identifier, tableName) => {
        const { warnings, references } = summarize(
            `MERGE INTO tgt\nUSING /* source */ ${identifier} s\nON tgt.id = s.id WHEN MATCHED THEN DELETE;`,
            dialect
        );
        expect(warnings).toEqual([]);
        expect(references.find(ref => ref.tableName === tableName)).toMatchObject({
            schema: undefined, nameQuoted: true, schemaQuoted: false, catalogQuoted: false, context: 'MERGE USING', lineNumber: 2,
        });
    });

    it('resolves a quoted source CTE before adding physical references', () => {
        const { warnings, refs, references } = summarize(
            'WITH "recent" AS (SELECT id FROM raw_tbl) MERGE INTO tgt USING "recent" s ON tgt.id = s.id WHEN MATCHED THEN DELETE;',
            'Snowflake'
        );
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['merge:tgt', 'select:raw_tbl']);
        expect(references.find(ref => ref.tableName === 'raw_tbl')?.context).toBe('FROM');
    });

    it('keeps each occurrence when a CTE, the source and a WHEN subquery read the same table', () => {
        const { warnings, references } = summarize(`WITH x AS (
 SELECT id FROM src
)
MERGE INTO tgt t
USING src s
ON t.id = s.id
WHEN MATCHED AND EXISTS (SELECT id FROM src WHERE id = s.id) THEN DELETE;`, 'Snowflake');
        expect(warnings).toEqual([]);
        expect(references.filter(ref => ref.tableName === 'src').map(ref => [ref.context, ref.lineNumber])).toEqual([
            ['FROM', 2], ['MERGE USING', 5], ['FROM', 7],
        ]);
    });

    it.each(DIALECTS)('reads a named source without a fallback warning in %s', dialect => {
        const { warnings, refs, references } = summarize(
            'MERGE INTO tgt t USING src s ON t.id = s.id WHEN MATCHED THEN UPDATE SET v = s.v WHEN NOT MATCHED THEN INSERT (id, v) VALUES (s.id, s.v);',
            dialect
        );
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['merge:tgt', 'select:src']);
        expect(references.find(ref => ref.tableName === 'src')?.context).toBe('MERGE USING');
    });

    it.each(DIALECTS)('reads tables inside a subquery source in %s', dialect => {
        const { warnings, refs } = summarize(
            'MERGE INTO tgt t USING (SELECT a.id, b.v FROM src1 a JOIN src2 b ON a.id = b.id) s ON t.id = s.id WHEN MATCHED THEN UPDATE SET v = s.v;',
            dialect
        );
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['join:src2', 'merge:tgt', 'select:src1']);
    });

    it.each(DIALECTS)('does not list a CTE source as a table in %s', dialect => {
        const { warnings, refs } = summarize(
            'WITH cte AS (SELECT id, v FROM raw_tbl) MERGE INTO tgt t USING cte s ON t.id = s.id WHEN MATCHED THEN UPDATE SET v = s.v;',
            dialect
        );
        expect(warnings).toEqual([]);
        expect(refs).toEqual(['merge:tgt', 'select:raw_tbl']);
    });

    it.each(DIALECTS)('reads subqueries in WHEN conditions in %s', dialect => {
        const { refs } = summarize(
            'MERGE INTO tgt t USING src s ON t.id = s.id WHEN MATCHED AND s.id IN (SELECT id FROM blocked) THEN DELETE;',
            dialect
        );
        expect(refs).toEqual(['merge:tgt', 'select:blocked', 'select:src']);
    });

    it('is not hidden by comments before the statement or after the source', () => {
        const sql = `-- Load the latest shipments
-- into inventory
MERGE INTO inventory AS tgt
USING warehouse_shipments AS src -- staged nightly
ON tgt.sku = src.sku
WHEN MATCHED AND src.sku IN (SELECT sku FROM recalled) -- skip recalls
THEN DELETE;`;
        const { warnings, references } = summarize(sql, 'Snowflake');
        expect(warnings).toEqual([]);
        expect(references.map(ref => `${ref.referenceType}:${ref.tableName}@${ref.lineNumber}`).sort()).toEqual([
            'merge:inventory@3',
            'select:recalled@6',
            'select:warehouse_shipments@4',
        ]);
    });

    it('keeps the target and source when the source does not parse as a SELECT', () => {
        const { refs } = summarize(
            'MERGE INTO tgt t USING src s WITH (NOLOCK, BOGUS(((x ON t.id = s.id WHEN MATCHED THEN DELETE;',
            'PostgreSQL'
        );
        expect(refs).toEqual(expect.arrayContaining(['merge:tgt', 'select:src']));
    });

    it('scopes each MERGE in a file to its own statement', () => {
        const { references } = summarize(
            'MERGE INTO a USING s1 ON a.id = s1.id WHEN MATCHED THEN DELETE;\nMERGE INTO b USING s2 ON b.id = s2.id WHEN MATCHED THEN DELETE;',
            'Snowflake'
        );
        expect(references.map(ref => `${ref.statementIndex}:${ref.referenceType}:${ref.tableName}`).sort()).toEqual([
            '0:merge:a', '0:select:s1', '1:merge:b', '1:select:s2',
        ]);
    });
});

describe('splitMergeStatement', () => {
    it('ignores statements that are not MERGE', () => {
        expect(splitMergeStatement('SELECT * FROM a JOIN b USING (id)')).toBeNull();
        expect(splitMergeStatement('WITH m AS (SELECT 1) SELECT * FROM m')).toBeNull();
        expect(splitMergeStatement('WITH m AS (MERGE INTO x USING y ON 1 = 1) SELECT 1')).toBeNull();
    });

    it('builds a SELECT over the CTEs, source and subqueries', () => {
        const sql = 'WITH c AS (SELECT * FROM r) MERGE INTO t USING (SELECT * FROM c) s ON (t.id = s.id) WHEN MATCHED AND EXISTS (SELECT 1 FROM x) THEN DELETE';
        const parts = splitMergeStatement(sql)!;
        expect(parts.sourceIsQuery).toBe(true);
        expect(buildMergeSourceQuery(sql, parts)).toBe(
            'WITH c AS (SELECT * FROM r)\nSELECT 1 FROM (SELECT * FROM c) s\nWHERE EXISTS (SELECT 1 FROM x)'
        );
    });
});
