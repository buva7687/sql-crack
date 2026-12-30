/**
 * Databricks LATERAL VIEW joins have no JOIN keyword. Their nodes must claim
 * their own clause line, or Cmd/Ctrl+click on them does nothing and the
 * regular joins after them jump to the wrong line.
 */
import * as fs from 'fs';
import * as path from 'path';
import { parseSqlBatch } from '../../../src/webview/sqlParser';
import type { FlowNode } from '../../../src/webview/types';

function joinLines(sql: string): Record<string, number | undefined> {
    const { queries } = parseSqlBatch(sql, 'Databricks');
    expect(queries).toHaveLength(1);
    const lines: Record<string, number | undefined> = {};
    const walk = (nodes: FlowNode[]): void => nodes.forEach(node => {
        if (node.type === 'join') { lines[node.label] = node.startLine; }
        if (node.children) { walk(node.children); }
    });
    walk(queries[0].nodes);
    return lines;
}

describe('Databricks LATERAL VIEW source lines', () => {
    it('gives the example file Q6 LATERAL VIEW node and its edges the clause line', () => {
        const sql = fs.readFileSync(path.join(__dirname, '../../../examples/databricks-delta.sql'), 'utf8');
        const query = parseSqlBatch(sql, 'Databricks').queries[5];
        const node = query.nodes.find(n => n.type === 'join');
        expect(node?.label).toBe('LATERAL VIEW');
        expect(sql.split('\n')[(node?.startLine ?? 0) - 1]).toContain('LATERAL VIEW explode(o.items)');
        const edges = query.edges.filter(edge => edge.target === node?.id && edge.clauseType);
        expect(edges.length).toBeGreaterThan(0);
        expect(edges.every(edge => edge.startLine === node?.startLine)).toBe(true);
    });

    it('keeps regular joins on their own lines when lateral views sit between them', () => {
        expect(joinLines(`SELECT o.order_id, i.sku, t.tag, c.name
FROM orders o
JOIN customers c
  ON c.id = o.customer_id
LATERAL VIEW explode(o.items) items_view AS i
LATERAL VIEW OUTER explode(o.tags) tags_view AS t
LEFT JOIN regions r ON r.id = c.region_id`)).toEqual({
            'INNER JOIN': 3,
            'LATERAL VIEW': 5,
            'LATERAL VIEW OUTER': 6,
            'LEFT JOIN': 7,
        });
    });

    it('matches OUTER and plain views when OUTER comes first', () => {
        expect(joinLines(`SELECT o.id, t.tag, i.sku
FROM orders o
LATERAL VIEW OUTER explode(o.tags) tv AS t
LATERAL VIEW explode(o.items) iv AS i`)).toEqual({ 'LATERAL VIEW OUTER': 3, 'LATERAL VIEW': 4 });
    });

    it('uses the LATERAL VIEW line, not a later JOIN, when the view spans lines', () => {
        expect(joinLines(`SELECT o.id, x.v
FROM orders o
LATERAL VIEW
  posexplode(o.vals) pv AS pos, x
JOIN customers c ON c.id = o.cid`)).toEqual({ 'LATERAL VIEW': 3, 'INNER JOIN': 5 });
    });

    it('gives lateral views inside a CTE body their own lines', () => {
        expect(joinLines(`WITH items AS (
  SELECT o.id, i.sku
  FROM orders o
  LATERAL VIEW OUTER explode(o.tags) ov AS g
  LATERAL VIEW explode(o.items) iv AS i
)
SELECT x.id, t.tag
FROM items x
LATERAL VIEW explode(x.tags) tv AS t`)).toEqual({
            'LATERAL VIEW OUTER ov': 4,
            'LATERAL VIEW iv': 5,
            'LATERAL VIEW': 9,
        });
    });

    it('ignores LATERAL VIEW in comments and string literals', () => {
        expect(joinLines(`-- LATERAL VIEW is used below
SELECT o.id, 'LATERAL VIEW' AS note, i.sku
FROM orders o
LATERAL VIEW explode(o.items) iv AS i`)).toEqual({ 'LATERAL VIEW': 4 });
    });
});
