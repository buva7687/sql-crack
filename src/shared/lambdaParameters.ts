/**
 * Lambda parameters of higher-order functions such as
 * `transform(items, x -> x.price * 2)` (Databricks, Snowflake, Trino).
 *
 * node-sql-parser reads `->` as a low-binding binary operator, so the lambda
 * body can spill past the `->` node into the rest of the argument:
 * `x -> x.price * 2` parses as `(x -> x.price) * 2`. Each parameter and every
 * reference to it in that argument is a `column_ref` like any table column.
 * References are marked here, without changing the AST, so lineage and column
 * extraction can skip them while expression text stays as written.
 */

const HIGHER_ORDER_FUNCTIONS = new Set([
    'aggregate', 'reduce', 'transform', 'transform_keys', 'transform_values', 'filter', 'array_filter',
    'exists', 'forall', 'any_match', 'all_match', 'none_match', 'zip_with', 'map_filter',
    'map_zip_with', 'array_sort', 'array_exists', 'array_forall', 'array_transform',
]);

/**
 * Dialects with `param -> body` lambdas. In PostgreSQL, MySQL, MariaDB,
 * SQLite and Redshift `->` is a JSON operator, so `payload -> 'k'` inside
 * `EXISTS (...)` is not a lambda.
 */
const LAMBDA_DIALECTS = new Set(['Databricks', 'Snowflake', 'Trino', 'Athena', 'Hive']);

const lambdaParameterRefs = new WeakSet<object>();

/**
 * True when `node` is a lambda parameter or a reference to one, or another
 * name that is not a table column (see {@link markNonTableColumnRef}).
 */
export function isLambdaParameterRef(node: unknown): boolean {
    return Boolean(node && typeof node === 'object' && lambdaParameterRefs.has(node));
}

/**
 * Mark a column reference that names a generated value rather than a table
 * column, such as a Databricks `LATERAL VIEW explode(xs) t AS x` output.
 * Consumers that skip lambda parameters skip it too.
 */
export function markNonTableColumnRef(node: object): void {
    lambdaParameterRefs.add(node);
}

function functionName(node: any): string | undefined {
    const parts = node?.name?.name;
    const last = Array.isArray(parts) ? parts[parts.length - 1] : node?.name;
    const value = typeof last === 'string' ? last : last?.value;
    return typeof value === 'string' ? value.toLowerCase() : undefined;
}

function plainName(value: unknown): string | undefined {
    if (typeof value === 'string') { return value; }
    const inner = (value as any)?.expr?.value ?? (value as any)?.value;
    return typeof inner === 'string' ? inner : undefined;
}

/** Parameter names from the left side of `->`: `x` or `(x, y)`. */
function lambdaParameters(left: any): string[] | null {
    const items = Array.isArray(left?.value) ? left.value : [left];
    const names: string[] = [];
    for (const item of items) {
        if (!item || (item.type !== 'default' && (item.type !== 'column_ref' || item.table))) { return null; }
        const name = plainName(item.type === 'column_ref' ? item.column : item);
        if (!name) { return null; }
        names.push(name.toLowerCase());
    }
    return names.length > 0 ? names : null;
}

/** The outermost `->` in an argument, which binds the lambda's parameters. */
function findLambdaArrow(arg: any): any {
    const queue = [arg];
    for (let index = 0; index < queue.length; index++) {
        const node = queue[index];
        if (!node || typeof node !== 'object') { continue; }
        if (node.type === 'binary_expr' && node.operator === '->') { return node; }
        // A nested call's lambda belongs to that call, and a subquery
        // argument (`EXISTS (SELECT ...)`) has no lambda of this call.
        if (node.type === 'function' || node.type === 'aggr_func' || node.type === 'select' || 'ast' in node) { continue; }
        for (const value of Object.values(node)) {
            if (value && typeof value === 'object') { queue.push(value); }
        }
    }
    return null;
}

function markReferences(node: any, parameters: ReadonlySet<string>, seen: Set<object>): void {
    if (!node || typeof node !== 'object' || seen.has(node)) { return; }
    seen.add(node);
    if (Array.isArray(node)) {
        node.forEach(item => markReferences(item, parameters, seen));
        return;
    }
    if (node.type === 'column_ref' || node.type === 'default') {
        const qualifier = plainName(node.db ?? node.schema ?? node.table)?.toLowerCase();
        const column = plainName(node.type === 'default' ? node : node.column)?.toLowerCase();
        if (qualifier ? parameters.has(qualifier) : column !== undefined && parameters.has(column)) {
            lambdaParameterRefs.add(node);
        }
        return;
    }
    for (const value of Object.values(node)) { markReferences(value, parameters, seen); }
}

/**
 * Mark lambda parameter references in every higher-order function call of `ast`.
 * `dialect` is a normalized dialect name; omit it when the caller already
 * knows the SQL is from a dialect with lambdas.
 */
export function annotateLambdaParameters(ast: unknown, dialect?: string): void {
    if (dialect !== undefined && !LAMBDA_DIALECTS.has(dialect)) { return; }
    const seen = new Set<object>();
    const visit = (node: any): void => {
        if (!node || typeof node !== 'object' || seen.has(node)) { return; }
        seen.add(node);
        if (Array.isArray(node)) { node.forEach(visit); return; }
        if (node.type === 'lambda') {
            const parameters = lambdaParameters(node.args);
            if (parameters) { markReferences(node.expr, new Set(parameters), new Set()); }
        } else if (node.type === 'function' && HIGHER_ORDER_FUNCTIONS.has(functionName(node) ?? '')) {
            const args = node.args?.value ?? node.args?.expr;
            for (const arg of Array.isArray(args) ? args : args ? [args] : []) {
                const arrow = findLambdaArrow(arg);
                const parameters = arrow && lambdaParameters(arrow.left);
                if (parameters) { markReferences(arg, new Set(parameters), new Set()); }
            }
        }
        for (const value of Object.values(node)) { visit(value); }
    };
    visit(ast);
}
