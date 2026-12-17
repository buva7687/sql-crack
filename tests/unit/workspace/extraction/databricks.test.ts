import { SchemaExtractor, ReferenceExtractor } from '../../../../src/workspace/extraction';
import { getQualifiedKey } from '../../../../src/workspace/identifiers';

describe('Databricks Workspace extraction', () => {
    it.each([
        ['CREATE TABLE ${catalog}.${schema}.orders (id INT)', { catalog: '${catalog}', schema: '${schema}', name: 'orders' }],
        ['CREATE TABLE orders_${suffix} (id INT)', { name: 'orders_${suffix}' }],
        ['CREATE TABLE IDENTIFIER(:t) (id INT)', { name: 'IDENTIFIER(:t)' }],
    ] as const)('preserves the symbolic target and source line of %s', (statement, identity) => {
        const result = new SchemaExtractor().extractDefinitionsWithStatus(`-- heading\n${statement};`, 'models.sql', 'Databricks');
        expect(result.warnings).toEqual([]);
        expect(result.definitions).toEqual([
            expect.objectContaining({ ...identity, lineNumber: 2, sql: `${statement};` }),
        ]);
    });

    it('connects quoted definitions and differently cased three-part references', () => {
        const sql = 'CREATE TABLE `Main`.`Sales`.`Orders` (id INT); '
            + 'CREATE VIEW main.sales.Recent AS SELECT id FROM MAIN.SALES.ORDERS;';
        const definitions = new SchemaExtractor().extractDefinitionsWithStatus(sql, 'models.sql', 'Databricks');
        const references = new ReferenceExtractor().extractReferencesWithStatus(sql, 'models.sql', 'Databricks');

        expect(definitions.warnings).toEqual([]);
        expect(references.warnings).toEqual([]);
        expect(definitions.definitions).toEqual([
            expect.objectContaining({ type: 'table', catalog: 'Main', schema: 'Sales', name: 'Orders' }),
            expect.objectContaining({ type: 'view', catalog: 'main', schema: 'sales', name: 'Recent' }),
        ]);
        const definition = definitions.definitions[0];
        const reference = references.references.find(item => item.tableName === 'ORDERS');
        expect(reference).toBeDefined();
        expect(getQualifiedKey(definition.name, definition.schema, definition)).toBe('main.sales.orders');
        expect(getQualifiedKey(reference!.tableName, reference!.schema, reference!)).toBe('main.sales.orders');
    });
});
