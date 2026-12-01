import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getQualifiedKey } from '../../../src/workspace/identifiers';
import { parseSqlBatch } from '../../../src/webview/sqlParser';
import { ReferenceExtractor, SchemaExtractor } from '../../../src/workspace/extraction';
import { LineageBuilder } from '../../../src/workspace/lineage/lineageBuilder';
import type { SqlDialect } from '../../../src/webview/types';
import type { FileAnalysis, WorkspaceIndex } from '../../../src/workspace/types';

/**
 * The SQL Server grammar has no CREATE VIEW rule. It read the words of a plain
 * view as variable assignments, so nothing failed and the view was lost.
 */
const FILE = '/audit/view.sql';

function flow(sql: string, dialect: SqlDialect = 'TransactSQL') {
    return parseSqlBatch(sql, dialect).queries.map(query => ({
        partial: Boolean(query.partial || query.error),
        labels: query.nodes.map(node => node.label),
        operations: query.nodes.flatMap(node => node.operationType ?? []),
        columns: query.columnLineage.map(column => column.outputColumn),
    }));
}

function workspace(sql: string, dialect: SqlDialect = 'TransactSQL') {
    const references = new ReferenceExtractor().extractReferencesWithStatus(sql, FILE, dialect);
    const definitions = new SchemaExtractor().extractDefinitionsWithStatus(sql, FILE, dialect);
    return {
        reads: references.references.map(ref => [ref.schema, ref.tableName].filter(Boolean).join('.')),
        readLines: references.references.map(ref => ref.lineNumber),
        definitions: definitions.definitions.map(def => ({
            type: def.type, name: [def.schema, def.name].filter(Boolean).join('.'),
            columns: def.columns.map(column => column.name), line: def.lineNumber,
        })),
        warnings: [...references.warnings, ...definitions.warnings],
    };
}

async function columnEdges(sql: string, dialect: SqlDialect): Promise<string[]> {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-view-'));
    const filePath = path.join(directory, 'view.sql');
    fs.writeFileSync(filePath, sql);
    try {
        const { references, queries } = new ReferenceExtractor().extractReferencesWithStatus(sql, filePath, dialect);
        const definitions = new SchemaExtractor().extractDefinitions(sql, filePath, dialect);
        const analysis = { filePath, fileName: 'view.sql', lastModified: 1, contentHash: '', fileSize: sql.length, definitions, references, queries } as FileAnalysis;
        const index = {
            version: 1, lastUpdated: 1, fileCount: 1, files: new Map([[filePath, analysis]]), fileHashes: new Map(), referenceMap: new Map(),
            definitionMap: new Map(definitions.map(def => [getQualifiedKey(def.name, def.schema, def), [def]])),
        } as WorkspaceIndex;
        const graph = await new LineageBuilder({ includeExternal: true, includeColumns: true, dialect }).buildFromIndexAsync(index);
        return graph.edges.map(edge => `${edge.sourceId} -> ${edge.targetId}`).sort();
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

describe('SQL Server CREATE VIEW', () => {
    it.each([
        ['CREATE VIEW v AS SELECT id FROM src', 'v', ['src'], ['id']],
        ['CREATE VIEW dbo.v AS SELECT id FROM dbo.src;', 'dbo.v', ['dbo.src'], ['id']],
        ['CREATE OR ALTER VIEW v AS SELECT id FROM src', 'v', ['src'], ['id']],
        ['CREATE VIEW v (a, b) AS SELECT id, name FROM src', 'v', ['src'], ['a', 'b']],
        ['CREATE VIEW dbo.v WITH SCHEMABINDING, VIEW_METADATA AS SELECT id FROM dbo.src WITH CHECK OPTION', 'dbo.v', ['dbo.src'], ['id']],
        ['CREATE VIEW v AS WITH c AS (SELECT id FROM src) SELECT id FROM c', 'v', ['src'], ['id']],
        ['CREATE VIEW [dbo].[v] AS SELECT s.id, o.x AS y FROM src s JOIN o ON o.id = s.id WHERE s.a > 1', 'dbo.v', ['src', 'o'], ['id', 'y']],
        ['CREATE VIEW v AS SELECT a, SUM(b) AS t FROM src GROUP BY a', 'v', ['src'], ['a', 't']],
        ['CREATE VIEW v AS SELECT TOP 10 id FROM src ORDER BY id', 'v', ['src'], ['id']],
    ])('is read in both views: %s', (sql, name, reads, columns) => {
        expect(flow(sql)).toEqual([expect.objectContaining({
            partial: false, labels: expect.arrayContaining([`VIEW ${name}`]), operations: ['CREATE_VIEW'],
        })]);
        expect(flow(sql)[0].columns.length).toBeGreaterThan(0);
        expect(workspace(sql)).toMatchObject({
            reads, warnings: [], definitions: [{ type: 'view', name, columns, line: 1 }],
        });
    });

    it('keeps source lines and the original SQL', () => {
        const sql = '-- nightly\nCREATE\n  /* keep */ OR ALTER\n  VIEW dbo.v AS\nSELECT id\nFROM src\nGO\nSELECT id FROM dbo.v';
        expect(flow(sql).map(query => query.partial)).toEqual([false, false]);
        expect(parseSqlBatch(sql, 'TransactSQL').queries[0].sql).toContain('OR ALTER');
        expect(workspace(sql)).toMatchObject({
            reads: ['src', 'dbo.v'], readLines: [6, 8], warnings: [], definitions: [{ name: 'dbo.v', line: 2 }],
        });
    });

    it.each(['CREATE VIEW', 'CREATE OR ALTER VIEW'])('keeps the sources of a %s over a UNION', header => {
        const sql = `${header} v AS SELECT id FROM a UNION ALL SELECT id FROM b`;
        expect(workspace(sql)).toMatchObject({ reads: ['a', 'b'], warnings: [], definitions: [{ name: 'v', columns: ['id'] }] });
    });

    it('still reports ALTER VIEW as an alteration', () => {
        expect(flow('ALTER VIEW v AS SELECT id FROM src')[0]).toMatchObject({ partial: false, operations: ['ALTER'] });
    });

    it('produces the same Workspace lineage as PostgreSQL', async () => {
        const sql = 'CREATE VIEW v AS SELECT s.id, o.x AS y FROM src s JOIN other o ON o.id = s.id';
        const edges = await columnEdges(sql, 'TransactSQL');
        expect(edges.length).toBeGreaterThan(2);
        expect(edges).toEqual(await columnEdges(sql, 'PostgreSQL'));
    });
});

describe('SQL Server statements its grammar misreads', () => {
    it.each([
        ['CREATE TRIGGER tr ON t AFTER INSERT AS INSERT INTO log SELECT id FROM inserted', ['inserted', 'log']],
        ['CREATE MATERIALIZED VIEW v AS SELECT id FROM src s', ['src']],
        ['WITH c AS (SELECT id FROM src) INSERT INTO tgt VALUES (1)', ['src', 'tgt']],
        ['WITH c AS (SELECT id FROM src) INSERT INTO tgt (id) OUTPUT inserted.id INTO log SELECT id FROM c', ['src', 'tgt']],
    ])('are partial with a warning instead of silently empty: %s', (sql, tables) => {
        const result = workspace(sql);
        expect(result.reads).toEqual(expect.arrayContaining(tables));
        expect(result.warnings.length).toBeGreaterThan(0);
        expect(flow(sql).some(query => query.partial)).toBe(true);
    });

    it('reports one misread statement among several', () => {
        const sql = 'CREATE PROC p AS BEGIN WITH c AS (SELECT id FROM src1) INSERT INTO t1 VALUES (1); SELECT id FROM src2; END';
        expect(workspace(sql).warnings.length).toBeGreaterThan(0);
        expect(flow(sql)[0].partial).toBe(true);
        expect(flow(sql)[0].labels).toEqual(expect.arrayContaining(['src1', 'src2', 't1']));
    });

    it.each(['OPEN cur', 'CLOSE cur', 'FETCH NEXT FROM cur INTO x', 'GRANT SELECT ON src TO reader'])('keeps a procedure complete around %s', command => {
        const sql = `CREATE PROC p AS BEGIN INSERT INTO tgt SELECT id FROM src; ${command}; END`;
        expect(flow(sql)[0]).toMatchObject({ partial: false, labels: expect.arrayContaining(['src', 'tgt']) });
        expect(workspace(sql).warnings).toEqual([]);
    });

    it.each([
        'GRANT SELECT ON src TO reader', 'DENY INSERT ON src TO reader', 'REVOKE SELECT ON src FROM reader',
        'OPEN cur', 'CLOSE cur', 'FETCH NEXT FROM cur INTO @x', 'RETURN 1',
    ])('do not add tables or warnings when nothing is read: %s', sql => {
        expect(workspace(sql)).toEqual({ reads: [], readLines: [], definitions: [], warnings: [] });
    });
});
