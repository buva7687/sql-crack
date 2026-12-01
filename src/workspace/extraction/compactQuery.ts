import type { IndexedQueryAnalysis, QueryAnalysis } from './types';

/** Keep extraction's full result available to callers; compact only at the worker boundary. */
export function compactQueryAnalysis(query: QueryAnalysis): IndexedQueryAnalysis {
    const { inputTables: droppedInputTables, outputColumns: droppedOutputColumns, ctes, subqueries, setOperationBranches, ...retained } = query;
    return {
        ...retained,
        ctes: ctes.map(cte => ({ ...cte, query: compactQueryAnalysis(cte.query) })),
        subqueries: subqueries.map(compactQueryAnalysis),
        ...(setOperationBranches ? { setOperationBranches: setOperationBranches.map(compactQueryAnalysis) } : {}),
    };
}
