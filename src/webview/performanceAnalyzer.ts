import { FlowNode, FlowEdge, OptimizationHint } from './types';
import { unwrapIdentifierValue } from './parser/astUtils';
import { isLambdaParameterRef } from '../shared';

export interface IndexSuggestion {
    columns: string[];
    indexType: 'btree' | 'hash' | 'composite';
    reason: 'filter' | 'join' | 'sort' | 'group';
    message: string;
    suggestion: string;
}

export interface PerformanceAnalysisResult {
    hints: OptimizationHint[];
    indexSuggestions: IndexSuggestion[];
}

function normalizeColumnReference(columnRef: any): string | null {
    if (!columnRef || typeof columnRef !== 'object') {
        return typeof columnRef === 'string' ? columnRef : null;
    }

    // `x` in `exists(items, x -> x.flag)` is a lambda parameter, not a column.
    if (columnRef.type !== 'column_ref' || isLambdaParameterRef(columnRef)) {
        return null;
    }

    const table = unwrapIdentifierValue(columnRef.table);
    const column = unwrapIdentifierValue(columnRef.column);

    if (!column) {
        return null;
    }
    return table ? `${table}.${column}` : column;
}

function extractColumnHintLabel(columnRef: any): string | null {
    const normalized = normalizeColumnReference(columnRef);
    if (!normalized) {
        return null;
    }
    return normalized.includes('.') ? normalized.split('.').pop() || normalized : normalized;
}

function getAstList(value: any): any[] {
    if (Array.isArray(value)) {
        return value;
    }
    if (value && Array.isArray(value.columns)) {
        return value.columns;
    }
    return [];
}

function getJoinType(node: FlowNode): string {
    const raw = node.joinType || node.label || '';
    const upper = String(raw).toUpperCase();
    if (upper.includes('CROSS JOIN') || upper === 'CROSS') {
        return 'CROSS';
    }
    if (upper.includes('LEFT JOIN') || upper === 'LEFT') {
        return 'LEFT';
    }
    if (upper.includes('RIGHT JOIN') || upper === 'RIGHT') {
        return 'RIGHT';
    }
    if (upper.includes('FULL JOIN') || upper === 'FULL') {
        return 'FULL';
    }
    if (upper.includes('INNER JOIN') || upper === 'INNER') {
        return 'INNER';
    }
    return upper;
}

function isCountStarArg(args: any): boolean {
    const expr = args?.expr;
    return expr === '*' || expr?.type === 'star' || expr?.value === '*';
}

// Helper function to extract column references from an expression
function extractColumnReferences(expr: any): string[] {
    const columns: string[] = [];
    const seen = new Set<any>();

    function walk(node: any): void {
        if (!node) {return;}
        if (typeof node !== 'object') {return;}
        if (seen.has(node)) {return;}
        seen.add(node);

        if (Array.isArray(node)) {
            node.forEach(walk);
            return;
        }

        if (node.type === 'column_ref') {
            const normalized = normalizeColumnReference(node);
            if (normalized) {
                columns.push(normalized);
            }
        }

        for (const value of Object.values(node)) {
            walk(value);
        }
    }

    walk(expr);
    return columns;
}

// Helper function to extract table name from a column reference
function getTableFromColumn(columnRef: string): string | null {
    if (columnRef.includes('.')) {
        return columnRef.split('.')[0];
    }
    return null;
}

// Helper function to check if a condition uses aggregates
function hasAggregateFunctions(expr: any): boolean {
    if (!expr) {return false;}
    
    if (expr.type === 'aggr_func') {
        return true;
    }
    
    if (expr.left && hasAggregateFunctions(expr.left)) {return true;}
    if (expr.right && hasAggregateFunctions(expr.right)) {return true;}
    if (expr.expr && hasAggregateFunctions(expr.expr)) {return true;}
    if (expr.args && Array.isArray(expr.args)) {
        return expr.args.some((arg: any) => hasAggregateFunctions(arg));
    }
    
    return false;
}

// Helper function to find nodes by type
function findNodesByType(nodes: FlowNode[], type: FlowNode['type']): FlowNode[] {
    return nodes.filter(n => n.type === type);
}

// Index helpers so repeated lineage walks do not rescan the node/edge arrays
// once per filter node.
function indexNodesById(nodes: FlowNode[]): Map<string, FlowNode> {
    return new Map(nodes.map(node => [node.id, node]));
}

function indexEdgesByTarget(edges: FlowEdge[]): Map<string, FlowEdge[]> {
    const byTarget = new Map<string, FlowEdge[]>();
    for (const edge of edges) {
        const bucket = byTarget.get(edge.target);
        if (bucket) {
            bucket.push(edge);
        } else {
            byTarget.set(edge.target, [edge]);
        }
    }
    return byTarget;
}

// Helper function to trace lineage from a filter node to source tables
function traceFilterLineage(
    filterNode: FlowNode,
    nodesById: Map<string, FlowNode>,
    edgesByTarget: Map<string, FlowEdge[]>
): string[] {
    const sourceTables: string[] = [];
    const visited = new Set<string>();

    function traverse(nodeId: string) {
        if (visited.has(nodeId)) {return;}
        visited.add(nodeId);

        const node = nodesById.get(nodeId);
        if (!node) {return;}

        if (node.type === 'table') {
            sourceTables.push(node.label);
            return;
        }

        // Find incoming edges
        const incomingEdges = edgesByTarget.get(nodeId) || [];
        incomingEdges.forEach(edge => {
            traverse(edge.source);
        });
    }

    traverse(filterNode.id);
    return sourceTables;
}

// 1. Filter Pushdown Detection
function detectFilterPushdownOpportunities(
    ast: any,
    nodes: FlowNode[],
    edges: FlowEdge[],
    hints: OptimizationHint[]
): void {
    const filterNodes = findNodesByType(nodes, 'filter');
    const nodesById = indexNodesById(nodes);
    const edgesByTarget = indexEdgesByTarget(edges);

    filterNodes.forEach(filterNode => {
        // Check if filter is after a JOIN
        const incomingEdges = edgesByTarget.get(filterNode.id) || [];
        const hasJoinBefore = incomingEdges.some(edge => {
            const sourceNode = nodesById.get(edge.source);
            return sourceNode?.type === 'join';
        });

        if (hasJoinBefore && filterNode.details) {
            const sourceTables = traceFilterLineage(filterNode, nodesById, edgesByTarget);
            
            // If filter only references one table but comes after JOIN, suggest pushdown
            if (sourceTables.length === 1) {
                hints.push({
                    type: 'warning',
                    message: `Filter on ${sourceTables[0]} could be applied before JOIN`,
                    suggestion: 'Move filter to a subquery or apply earlier in execution to reduce intermediate result size',
                    category: 'performance',
                    severity: 'medium',
                    nodeId: filterNode.id
                });
                
                // Add warning to the filter node
                if (!filterNode.warnings) {filterNode.warnings = [];}
                filterNode.warnings.push({
                    type: 'filter-pushdown',
                    severity: 'medium',
                    message: 'Filter could be pushed down before JOIN'
                });
            }
        }
    });
    
    // Check HAVING clauses for conditions that don't use aggregates
    if (ast.having) {
        const havingExpr = ast.having;
        if (!hasAggregateFunctions(havingExpr)) {
            hints.push({
                type: 'info',
                message: 'HAVING clause without aggregate functions',
                suggestion: 'Consider moving this condition to WHERE clause for better performance',
                category: 'performance',
                severity: 'medium'
            });
        }
    }
}

// 2. Join Order Optimization Hints
function analyzeJoinOrder(
    ast: any,
    nodes: FlowNode[],
    hints: OptimizationHint[]
): void {
    if (!ast.from || !Array.isArray(ast.from)) {return;}
    
    const joinNodes = findNodesByType(nodes, 'join');
    const tableNodes = findNodesByType(nodes, 'table');
    
    // Build a map of tables with filters
    const tablesWithFilters = new Set<string>();
    const filterNodes = findNodesByType(nodes, 'filter');
    
    filterNodes.forEach(filterNode => {
        if (filterNode.details) {
            const filterText = filterNode.details.join(' ').toLowerCase();
            tableNodes.forEach(tableNode => {
                const tableName = tableNode.label.toLowerCase();
                if (filterText.includes(tableName)) {
                    tablesWithFilters.add(tableName);
                }
            });
        }
    });
    
    // Check if unfiltered tables are joined before filtered tables
    let hasCrossJoinEarly = false;
    
    joinNodes.forEach((joinNode, index) => {
        // Check for CROSS JOINs appearing early
        if (getJoinType(joinNode) === 'CROSS' && index < joinNodes.length - 1) {
            hasCrossJoinEarly = true;
        }
    });
    
    if (hasCrossJoinEarly) {
        const crossJoinNode = joinNodes.find(n => getJoinType(n) === 'CROSS');
        hints.push({
            type: 'warning',
            message: 'CROSS JOIN appears before other JOINs',
            suggestion: 'CROSS JOINs should be as late as possible to avoid Cartesian explosion',
            category: 'performance',
            severity: 'high',
            nodeId: crossJoinNode?.id
        });
        
        // Add warning to the join node
        if (crossJoinNode) {
            if (!crossJoinNode.warnings) {crossJoinNode.warnings = [];}
            crossJoinNode.warnings.push({
                type: 'join-order',
                severity: 'high',
                message: 'CROSS JOIN should be later in join order'
            });
        }
    }
    
    // Suggest joining filtered tables first
    if (tablesWithFilters.size > 0 && joinNodes.length > 1) {
        hints.push({
            type: 'info',
            message: 'Tables with WHERE filters detected',
            suggestion: 'Consider joining filtered tables first to reduce intermediate result size',
            category: 'performance',
            severity: 'low'
        });
    }
}

// 3. Repeated Table Scan Detection
// Note: This function receives existingHints to check for duplicate subquery hints
// from detectAdvancedIssues() and merge them into comprehensive hints
function extractRepeatedTableHintSignature(message: string): { tableName: string; count: number } | null {
    // Matches:
    // - Table "orders" scanned 2 times
    // - Table "orders" is scanned 2 times
    // - Table 'orders' is accessed 2 times
    const match = message.match(/^table\s+["']([^"']+)["']\s+(?:is\s+)?(?:scanned|accessed)\s+(\d+)\s+times\b/i);
    if (!match) {
        return null;
    }

    const tableName = match[1]?.toLowerCase();
    const count = Number.parseInt(match[2] ?? '', 10);
    if (!tableName || Number.isNaN(count)) {
        return null;
    }

    return { tableName, count };
}

function detectRepeatedScans(
    _ast: any,
    tableUsage: Map<string, number>,
    hints: OptimizationHint[],
    existingHints: OptimizationHint[]
): void {
    tableUsage.forEach((count, tableName) => {
        if (count > 1) {
            const tableNameLower = tableName.toLowerCase();
            const hasExistingRepeatedTableHint = existingHints.some(h => {
                const signature = extractRepeatedTableHintSignature(h.message);
                return signature?.tableName === tableNameLower;
            });

            // Advanced issue detection already emitted a repeated-scan hint for this table.
            // Skip adding a second "accessed/scanned N times" hint with different wording.
            if (hasExistingRepeatedTableHint) {
                return;
            }

            // Check if there's already a duplicate/similar subquery hint for this table
            const hasDuplicateSubqueryHint = existingHints.some(h => {
                const msgLower = h.message.toLowerCase();
                return (msgLower.includes('duplicate') || msgLower.includes('similar')) &&
                       msgLower.includes('subquer') &&
                       msgLower.includes(tableNameLower);
            });

            if (hasDuplicateSubqueryHint) {
                // Merge: Create a comprehensive hint that covers both issues
                hints.push({
                    type: 'warning',
                    message: `Table '${tableName}' is scanned ${count} times via duplicate subqueries`,
                    suggestion: 'Extract the repeated subqueries into a single CTE to scan once and reuse. This improves both performance and maintainability.',
                    category: 'performance',
                    severity: count > 2 ? 'high' : 'medium'
                });

                // Mark the existing duplicate subquery hint for removal (by setting a flag)
                existingHints.forEach(h => {
                    const msgLower = h.message.toLowerCase();
                    if ((msgLower.includes('duplicate') || msgLower.includes('similar')) &&
                        msgLower.includes('subquer') &&
                        msgLower.includes(tableNameLower)) {
                        // Mark for removal by setting a special property
                        (h as any)._merged = true;
                    }
                });
            } else {
                // No duplicate subquery hint, add standalone repeated scan hint
                hints.push({
                    type: 'warning',
                    message: `Table '${tableName}' is accessed ${count} times`,
                    suggestion: 'Consider using a CTE to scan the table once and reuse the result',
                    category: 'performance',
                    severity: count > 2 ? 'high' : 'medium'
                });
            }
        }
    });
}

// 4. Subquery to JOIN Conversion
function detectSubqueryConversionOpportunities(
    ast: any,
    hints: OptimizationHint[]
): void {
    function analyzeSubquery(subquery: any, context: string): void {
        if (!subquery || typeof subquery !== 'object') {return;}
        
        const expr = subquery.expr || subquery;
        const right = expr.right || expr.args;
        const candidate = right?.ast || right?.subquery || right?.value?.[0]?.ast || right?.value?.[0];
        const select = candidate?.type === 'select' ? candidate : undefined;
        
        // Check for IN subquery
        if (expr.operator === 'IN' && select) {
            const subq = select;
            if (subq.from && subq.columns && subq.columns.length === 1) {
                const leftColumn = extractColumnHintLabel(expr.left) || 'column';
                const rightColumn = extractColumnHintLabel(subq.columns[0]?.expr) || 'column';
                hints.push({
                    type: 'info',
                    message: 'IN subquery could be converted to JOIN',
                    suggestion: `Check a semijoin on ${leftColumn} and ${rightColumn}, or join distinct subquery keys while preserving its filters and NULL behavior.`,
                    category: 'performance',
                    severity: 'medium'
                });
            }
        }
        
        // Check for EXISTS subquery
        if ((expr.operator === 'EXISTS' || unwrapIdentifierValue(expr.name)?.toUpperCase() === 'EXISTS') && select) {
            const subq = select;
            if (subq.where) {
                hints.push({
                    type: 'info',
                    message: 'EXISTS subquery could be converted to JOIN',
                    suggestion: 'Check whether the execution plan already uses a semijoin. A JOIN rewrite must preserve subquery filters and avoid multiplying rows',
                    category: 'performance',
                    severity: 'medium'
                });
            }
        }
        
        // Check for scalar subquery in SELECT
        if (context === 'select' && (subquery.type === 'subquery' || subquery.ast?.type === 'select')) {
            hints.push({
                type: 'info',
                message: 'Scalar subquery in SELECT list',
                suggestion: 'Check the execution plan before rewriting as a LEFT JOIN, preserving scalar cardinality and aggregate behavior',
                category: 'performance',
                severity: 'medium'
            });
        }
        
        // Check for NOT IN with nullable columns
        if (expr.operator === 'NOT IN' && select) {
            hints.push({
                type: 'warning',
                message: 'NOT IN with subquery may have unexpected NULL behavior',
                suggestion: 'Consider using NOT EXISTS or LEFT JOIN ... WHERE ... IS NULL for correct NULL handling',
                category: 'quality',
                severity: 'high'
            });
        }
        if (expr.left && typeof expr.left === 'object') { analyzeSubquery(expr.left, context); }
        if (expr.right && typeof expr.right === 'object' && !select) { analyzeSubquery(expr.right, context); }
    }
    
    // Analyze WHERE clause subqueries
    if (ast.where) {
        analyzeSubquery(ast.where, 'where');
    }
    
    // Analyze SELECT list subqueries
    if (ast.columns && Array.isArray(ast.columns)) {
        ast.columns.forEach((col: any) => {
            if (col.expr && (col.expr.subquery || col.expr.ast)) {
                analyzeSubquery(col.expr.subquery || col.expr, 'select');
            }
        });
    }
}

// 5. Index Usage Hints
// Consolidated into a single vendor-agnostic hint to avoid repetition
// Works for databases with indexes (PostgreSQL, MySQL) or clustering (Snowflake, BigQuery)
function generateIndexHints(
    ast: any,
    hints: OptimizationHint[]
): IndexSuggestion[] {
    const indexSuggestions: IndexSuggestion[] = [];
    const columnsByPurpose: Record<string, Set<string>> = {
        filter: new Set(),
        join: new Set(),
        sort: new Set(),
        group: new Set()
    };

    // Extract WHERE columns
    if (ast.where) {
        const columns = extractColumnReferences(ast.where);
        columns.forEach(col => columnsByPurpose.filter.add(col));
    }

    // Extract JOIN columns
    if (ast.from && Array.isArray(ast.from)) {
        ast.from.forEach((fromItem: any) => {
            if (fromItem.join && fromItem.on) {
                const columns = extractColumnReferences(fromItem.on);
                columns.forEach(col => columnsByPurpose.join.add(col));
            }
        });
    }

    // Extract ORDER BY columns
    const orderByItems = getAstList(ast.orderby);
    if (orderByItems.length > 0) {
        orderByItems.forEach((orderItem: any) => {
            const columns = extractColumnReferences(orderItem.expr || orderItem);
            columns.forEach(col => columnsByPurpose.sort.add(col));
        });
    }

    // Extract GROUP BY columns
    const groupByItems = getAstList(ast.groupby);
    if (groupByItems.length > 0) {
        groupByItems.forEach((groupItem: any) => {
            const columns = extractColumnReferences(groupItem.expr || groupItem);
            columns.forEach(col => columnsByPurpose.group.add(col));
        });
    }

    // Collect all unique columns and build consolidated suggestion
    const allColumns = new Set<string>();
    const purposeDetails: string[] = [];

    if (columnsByPurpose.filter.size > 0) {
        const cols = Array.from(columnsByPurpose.filter);
        cols.forEach(c => allColumns.add(c));
        purposeDetails.push(`filter: ${cols.join(', ')}`);
        indexSuggestions.push({
            columns: cols,
            indexType: cols.length > 1 ? 'composite' : 'btree',
            reason: 'filter',
            message: `Columns used in WHERE: ${cols.join(', ')}`,
            suggestion: 'Consider indexing for filter optimization'
        });
    }

    if (columnsByPurpose.join.size > 0) {
        const cols = Array.from(columnsByPurpose.join);
        cols.forEach(c => allColumns.add(c));
        purposeDetails.push(`join: ${cols.join(', ')}`);
        indexSuggestions.push({
            columns: cols,
            indexType: 'btree',
            reason: 'join',
            message: `Columns used in JOIN: ${cols.join(', ')}`,
            suggestion: 'Consider indexing for join optimization'
        });
    }

    if (columnsByPurpose.sort.size > 0) {
        const cols = Array.from(columnsByPurpose.sort);
        cols.forEach(c => allColumns.add(c));
        purposeDetails.push(`sort: ${cols.join(', ')}`);
        indexSuggestions.push({
            columns: cols,
            indexType: 'btree',
            reason: 'sort',
            message: `Columns used in ORDER BY: ${cols.join(', ')}`,
            suggestion: 'Consider indexing for sort optimization'
        });
    }

    if (columnsByPurpose.group.size > 0) {
        const cols = Array.from(columnsByPurpose.group);
        cols.forEach(c => allColumns.add(c));
        purposeDetails.push(`group: ${cols.join(', ')}`);
        indexSuggestions.push({
            columns: cols,
            indexType: 'btree',
            reason: 'group',
            message: `Columns used in GROUP BY: ${cols.join(', ')}`,
            suggestion: 'Consider indexing for group optimization'
        });
    }

    // Only add a single consolidated hint if there are indexable columns
    if (allColumns.size > 0) {
        const uniqueColumns = Array.from(allColumns);
        hints.push({
            type: 'info',
            message: `Columns that may benefit from indexing/clustering: ${uniqueColumns.join(', ')}`,
            suggestion: `Usage: ${purposeDetails.join('; ')}. Check your database's optimization options (indexes, clustering keys, sort keys).`,
            category: 'performance',
            severity: 'low'
        });
    }

    return indexSuggestions;
}

// 6. Function in WHERE Clause Detection (Non-Sargable Expressions)
function detectNonSargableExpressions(
    ast: any,
    hints: OptimizationHint[]
): void {
    function checkExpression(expr: any, context: string): void {
        if (!expr) {return;}
        
        // Check for function calls wrapping columns
        if (expr.type === 'function') {
            // Handle function name - it might be a string or an object
            let funcName: string | null = unwrapIdentifierValue(expr.name)?.toUpperCase() || null;
            if (!funcName && typeof expr.name === 'string') {
                funcName = expr.name.toUpperCase();
            } else if (!funcName && expr.name && typeof expr.name === 'object' && expr.name.name) {
                funcName = String(expr.name.name).toUpperCase();
            } else if (!funcName && expr.name) {
                funcName = String(expr.name).toUpperCase();
            }
            
            if (!funcName) {return;}
            
            const rawArgs = expr.args?.expr || expr.args;
            const args = rawArgs?.type === 'expr_list' ? rawArgs.value?.[0] : Array.isArray(rawArgs) ? rawArgs[0] : rawArgs;
            
            if (args && args.type === 'column_ref') {
                const columnName = extractColumnHintLabel(args) || 'column';

                // Common non-sargable patterns - functions that prevent index usage
                if (funcName === 'YEAR' || funcName === 'MONTH' || funcName === 'DAY' ||
                    funcName === 'DATE' || funcName === 'DATEPART' || funcName === 'EXTRACT') {
                    // Date extraction functions
                    hints.push({
                        type: 'warning',
                        message: `Function ${funcName}() on column ${columnName} prevents index usage`,
                        suggestion: `Use an equivalent date range for ${columnName} matching the original predicate; verify the execution plan and any expression indexes`,
                        category: 'performance',
                        severity: 'high',
                        nodeId: undefined
                    });
                } else if (funcName === 'UPPER' || funcName === 'LOWER' || funcName === 'UCASE' || funcName === 'LCASE') {
                    // Case conversion functions
                    hints.push({
                        type: 'warning',
                        message: `Function ${funcName}() on column prevents index usage`,
                        suggestion: 'Consider using case-insensitive collation or storing normalized values',
                        category: 'performance',
                        severity: 'medium'
                    });
                } else if (funcName === 'TRIM' || funcName === 'LTRIM' || funcName === 'RTRIM' ||
                           funcName === 'SUBSTRING' || funcName === 'SUBSTR' || funcName === 'LEFT' || funcName === 'RIGHT') {
                    // String manipulation functions
                    hints.push({
                        type: 'warning',
                        message: `Function ${funcName}() on column prevents index usage`,
                        suggestion: 'Store pre-processed values or use computed columns with indexes',
                        category: 'performance',
                        severity: 'medium'
                    });
                } else if (funcName === 'CAST' || funcName === 'CONVERT' || funcName === 'TO_CHAR' ||
                           funcName === 'TO_NUMBER' || funcName === 'TO_DATE') {
                    // Type conversion functions
                    hints.push({
                        type: 'warning',
                        message: `${funcName}() on column prevents index usage`,
                        suggestion: 'Ensure column types match comparison values to avoid implicit conversion',
                        category: 'performance',
                        severity: 'high'
                    });
                } else if (funcName === 'COALESCE' || funcName === 'NVL' || funcName === 'ISNULL' || funcName === 'IFNULL') {
                    // Null handling functions in WHERE clause
                    hints.push({
                        type: 'info',
                        message: `${funcName}() on column may prevent index usage`,
                        suggestion: 'Consider IS NULL / IS NOT NULL conditions or nullable column design',
                        category: 'performance',
                        severity: 'medium'
                    });
                } else if (funcName === 'CONCAT' || funcName === 'REPLACE' || funcName === 'REVERSE') {
                    // Other string functions
                    hints.push({
                        type: 'warning',
                        message: `Function ${funcName}() on column prevents index usage`,
                        suggestion: 'Store derived values in a computed/generated column with an index',
                        category: 'performance',
                        severity: 'medium'
                    });
                } else if (funcName !== 'COUNT' && funcName !== 'SUM' && funcName !== 'AVG' &&
                           funcName !== 'MAX' && funcName !== 'MIN' && funcName !== 'ROW_NUMBER' &&
                           funcName !== 'RANK' && funcName !== 'DENSE_RANK') {
                    // Generic warning for other functions on columns
                    hints.push({
                        type: 'info',
                        message: `Function ${funcName}() on column may prevent index usage`,
                        suggestion: 'Consider rewriting to avoid function on indexed column',
                        category: 'performance',
                        severity: 'low'
                    });
                }
            }
        }

        // Check for implicit type conversions (arithmetic on columns)
        if (expr.type === 'binary_expr' && expr.left?.type === 'column_ref') {
            const op = expr.operator;
            const right = expr.right;

            // Detect patterns like: column + 0, column * 1, column / 1, column || ''
            if ((op === '+' || op === '-') && right?.type === 'number' && right.value === 0) {
                hints.push({
                    type: 'warning',
                    message: 'Arithmetic operation on column may cause implicit type conversion',
                    suggestion: 'Ensure proper type matching to avoid index scan',
                    category: 'performance',
                    severity: 'medium'
                });
            } else if ((op === '*' || op === '/') && right?.type === 'number' && right.value === 1) {
                hints.push({
                    type: 'info',
                    message: 'Redundant arithmetic operation on column',
                    suggestion: 'Remove unnecessary multiplication/division by 1',
                    category: 'performance',
                    severity: 'low'
                });
            } else if (op === '||' && right?.type === 'string' && right.value === '') {
                hints.push({
                    type: 'warning',
                    message: 'String concatenation on column prevents index usage',
                    suggestion: 'Remove concatenation with empty string if used for type conversion',
                    category: 'performance',
                    severity: 'medium'
                });
            }
        }
        
        // Check for LIKE with leading wildcard
        if (expr.operator === 'LIKE' && expr.right && typeof expr.right.value === 'string') {
            const pattern = expr.right.value;
            if (pattern.startsWith('%')) {
                hints.push({
                    type: 'warning',
                    message: 'LIKE pattern starts with wildcard (%)',
                    suggestion: 'Leading wildcards prevent index usage. Consider full-text search or reverse index',
                    category: 'performance',
                    severity: 'high'
                });
            }
        }
        
        // Check for OR conditions spanning different columns
        if (expr.operator === 'OR') {
            const leftCols = extractColumnReferences(expr.left);
            const rightCols = extractColumnReferences(expr.right);
            
            if (leftCols.length > 0 && rightCols.length > 0) {
                const leftTables = leftCols.map(c => getTableFromColumn(c)).filter(Boolean);
                const rightTables = rightCols.map(c => getTableFromColumn(c)).filter(Boolean);
                
                if (leftTables.length > 0 && rightTables.length > 0 && 
                    !leftTables.some(t => rightTables.includes(t))) {
                    hints.push({
                        type: 'info',
                        message: 'OR condition spans different columns',
                        suggestion: 'Consider using UNION or separate indexes for better performance',
                        category: 'performance',
                        severity: 'medium'
                    });
                }
            }
        }
        
        // Recursively check nested expressions
        if (expr.left) {checkExpression(expr.left, context);}
        if (expr.right) {checkExpression(expr.right, context);}
        if (expr.expr) {checkExpression(expr.expr, context);}
    }
    
    if (ast.where) {
        checkExpression(ast.where, 'where');
    }
}

// 7. Aggregate Optimization Hints
function analyzeAggregatePerformance(
    ast: any,
    hints: OptimizationHint[]
): void {
    if (!ast.columns || !Array.isArray(ast.columns)) {return;}
    
    let hasCountStar = false;
    let hasCountDistinct = false;
    let groupByColumnCount = 0;
    
    ast.columns.forEach((col: any) => {
        if (col.expr && col.expr.type === 'aggr_func') {
            // Handle function name - it might be a string or an object
            let funcName: string | null = null;
            if (typeof col.expr.name === 'string') {
                funcName = col.expr.name.toUpperCase();
            } else if (col.expr.name && typeof col.expr.name === 'object' && col.expr.name.name) {
                funcName = String(col.expr.name.name).toUpperCase();
            } else if (col.expr.name) {
                funcName = String(col.expr.name).toUpperCase();
            }
            
            if (!funcName) {return;}
            
            if (funcName === 'COUNT') {
                if (isCountStarArg(col.expr.args)) {
                    hasCountStar = true;
                } else if (col.expr.args && col.expr.args.distinct) {
                    hasCountDistinct = true;
                }
            }
        }
    });
    
    // Check GROUP BY column count
    const groupByItems = getAstList(ast.groupby);
    if (groupByItems.length > 0) {
        groupByColumnCount = groupByItems.length;
        if (groupByColumnCount > 5) {
            hints.push({
                type: 'warning',
                message: `GROUP BY with ${groupByColumnCount} columns`,
                suggestion: 'High cardinality grouping may impact performance. Review if all columns are necessary',
                category: 'performance',
                severity: 'medium'
            });
        }
    }
    
    // Check if aggregation happens without WHERE filter
    if (!ast.where && (ast.groupby || hasCountStar || hasCountDistinct)) {
        hints.push({
            type: 'info',
            message: 'Aggregate query without WHERE clause',
            suggestion: 'Consider adding WHERE clause to reduce rows before aggregation',
            category: 'performance',
            severity: 'low'
        });
    }
    
    // COUNT(*) vs COUNT(col) suggestion
    if (hasCountStar) {
        // This is actually good, no hint needed
    } else if (hasCountDistinct) {
        hints.push({
            type: 'info',
            message: 'COUNT(DISTINCT) detected',
            suggestion: 'COUNT(DISTINCT) is expensive. Consider approximate alternatives if exact count is not required',
            category: 'performance',
            severity: 'medium'
        });
    }
}

// Main analysis function
// existingHints: Hints already generated by generateHints() and detectAdvancedIssues()
// These are used to merge overlapping hints (e.g., duplicate subquery + repeated scan)
export function analyzePerformance(
    ast: any,
    nodes: FlowNode[],
    edges: FlowEdge[],
    tableUsage: Map<string, number>,
    existingHints: OptimizationHint[] = []
): PerformanceAnalysisResult {
    const hints: OptimizationHint[] = [];
    const indexSuggestions: IndexSuggestion[] = [];

    // Run all analyzers
    detectFilterPushdownOpportunities(ast, nodes, edges, hints);
    analyzeJoinOrder(ast, nodes, hints);
    detectRepeatedScans(ast, tableUsage, hints, existingHints);
    detectSubqueryConversionOpportunities(ast, hints);
    const indexHints = generateIndexHints(ast, hints);
    indexSuggestions.push(...indexHints);
    detectNonSargableExpressions(ast, hints);
    analyzeAggregatePerformance(ast, hints);

    return { hints, indexSuggestions };
}
