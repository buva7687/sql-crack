import { compactQueryAnalysis, ReferenceExtractor, SchemaExtractor } from '../../../../src/workspace/extraction';
import { LineageBuilder } from '../../../../src/workspace/lineage';
import type { WorkspaceIndex, FileAnalysis } from '../../../../src/workspace/types';

describe('indexed query compaction', () => {
    it('reduces persisted data while preserving CTE, subquery and UNION column lineage', () => {
        const sql = `CREATE TABLE orders (id INT, amount INT);
            CREATE TABLE rates (tax INT);
            CREATE TABLE archive (id INT, amount INT);
            CREATE VIEW result AS
            WITH c(x,y) AS (SELECT id, amount FROM orders)
            SELECT c.x, c.y + (SELECT MAX(tax) FROM rates) AS total FROM c
            UNION ALL SELECT id, amount FROM archive`;
        const queries = new ReferenceExtractor().extractReferencesWithStatus(sql, '/query.sql', 'PostgreSQL').queries;
        const original = JSON.stringify(queries);
        const compact = queries.map(compactQueryAnalysis);
        expect(JSON.stringify(queries)).toBe(original);
        expect(JSON.stringify(compact).length).toBeLessThan(original.length * 0.8);
        const assertCompact = (value: unknown): void => {
            if (!value || typeof value !== 'object') { return; }
            expect(value).not.toHaveProperty('inputTables');
            expect(value).not.toHaveProperty('outputColumns');
            Object.values(value).forEach(assertCompact);
        };
        assertCompact(compact);
        const definitions = new SchemaExtractor().extractDefinitions(sql, '/query.sql', 'PostgreSQL');
        const file: FileAnalysis = {
            filePath: '/query.sql', fileName: 'query.sql', lastModified: 0, contentHash: 'test',
            definitions, references: new ReferenceExtractor().extractReferences(sql, '/query.sql', 'PostgreSQL'), queries,
        };
        const index = (analysis: FileAnalysis): WorkspaceIndex => ({
            version: 1, lastUpdated: 0, fileCount: 1,
            files: new Map([['/query.sql', analysis]]), fileHashes: new Map(),
            definitionMap: new Map(definitions.map(def => [def.name, [def]])), referenceMap: new Map(),
        });
        const before = new LineageBuilder().buildFromIndex(index(file));
        const after = new LineageBuilder().buildFromIndex(index({ ...file, queries: JSON.parse(JSON.stringify(compact)) }));
        expect(after.nodes).toEqual(before.nodes);
        expect(after.edges).toEqual(before.edges);
        expect(after.columnEdges).toEqual(before.columnEdges);
        expect(after.columnEdges.length).toBeGreaterThan(0);
        // The same owner may rebuild after a file change. Its adjacency cache
        // must not retain the old graph's columns or edges.
        const builder = new LineageBuilder();
        builder.buildFromIndex(index(file));
        const resolvedEdge = before.columnEdges.find(e => e.targetColumnId && e.sourceColumnId)!;
        expect(resolvedEdge).toBeDefined();
        const target = before.nodes.get(resolvedEdge.targetColumnId!)!;
        expect(target.type).toBe('column');
        const originalPaths = builder.getColumnLineage(target.parentId!, target.name);
        expect(originalPaths.some(path => path.edges.length > 0)).toBe(true);
        expect(builder.getColumnLineage(target.parentId!, target.name)).toEqual(originalPaths);
        builder.buildFromIndex({ ...index(file), files: new Map(), definitionMap: new Map() });
        expect(builder.getColumnLineage(target.parentId!, target.name)).toEqual([]);
        builder.buildFromIndex(index({ ...file, queries: compact }));
        expect(builder.getColumnLineage(target.parentId!, target.name)).toEqual(originalPaths);
    });

    it('does not answer from the previous graph after a rebuild changes the source', () => {
        const index = (source: string): WorkspaceIndex => {
            const sql = `CREATE TABLE a (x INT); CREATE TABLE z (x INT); CREATE VIEW v AS SELECT x FROM ${source};`;
            const definitions = new SchemaExtractor().extractDefinitions(sql, '/q.sql', 'PostgreSQL');
            const { references, queries } = new ReferenceExtractor().extractReferencesWithStatus(sql, '/q.sql', 'PostgreSQL');
            const file: FileAnalysis = { filePath: '/q.sql', fileName: 'q.sql', lastModified: 0, contentHash: '', definitions, references, queries };
            return {
                version: 1, lastUpdated: 0, fileCount: 1, files: new Map([['/q.sql', file]]), fileHashes: new Map(),
                definitionMap: new Map(definitions.map(def => [def.name, [def]])), referenceMap: new Map(),
            };
        };
        const builder = new LineageBuilder();
        const upstream = (source: string): string[] => {
            builder.buildFromIndex(index(source));
            const view = [...builder.nodes.values()].find(node => node.name === 'v')!;
            return builder.getColumnLineage(view.id, 'x')[0].nodes.map(node => node.id);
        };
        expect(upstream('a')).toEqual(['column:v.x', 'column:a.x']);
        expect(upstream('z')).toEqual(['column:v.x', 'column:z.x']);
    });
});
