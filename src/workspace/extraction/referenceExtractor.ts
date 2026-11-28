// Reference Extractor - Extract table references from SQL queries

import { Parser } from 'node-sql-parser';
import {
    TableReference,
    ReferenceType,
    SqlDialect,
    AliasMap,
    ExtractionOptions,
    DEFAULT_EXTRACTION_OPTIONS,
    ColumnReference,
    ColumnUsageContext,
    ColumnInfo,
    QueryAnalysis,
    StatementType,
    Transformation
} from './types';
import { ColumnIdentifier, readColumnIdentifier } from './astIdentifiers';
import { ColumnExtractor } from './columnExtractor';
import { TransformExtractor } from './transformExtractor';
import { countStartsAtOrBefore, dialectSupportsBackslashEscapes, dialectSupportsHashComments, escapeRegex, getDollarQuoteDelimiterAt, getSetOperationTree, maskSqlCommentsPreservingPositions, quotedStringAllowsBackslashEscapes, TextOffsetIndex, unwrapIdentifierValue } from '../../shared';
import type { SetOperationTree, StripSqlCommentsOptions } from '../../shared';
import { selectMultiTableUpdateTargets } from '../../shared/dmlTargets';
import { parseWorkspaceStatement, preprocessSqlForWorkspaceParsing } from '../parserConfig';
import { collectBacktickIdentifiers } from '../../webview/parser/dialects/databricks';
import { buildMergeSourceQuery, findMergeStart, splitMergeStatement } from './mergeStatement';
import type { MergeStatementParts } from './mergeStatement';
import { getIdentifierSemantics, getQualifiedKey } from '../identifiers';
import { REFERENCE_SQL_RESERVED_WORDS, TERADATA_RESERVED_WORDS } from './constants';
import type {
    AstStatement,
    AstTableRef,
    AstColumn,
    AstExpression,
    AstTableIdentifier,
    AstCTE,
    AstSelectStatement
} from './astTypes';

function isWildcardProjection(column: AstColumn): boolean {
    return column.type === 'star' || (column.expr?.type === 'column_ref' && column.expr.column === '*');
}

interface TableLineLookup {
    sql: string;
    contextLineByTable: Map<string, Map<number, Map<ReferenceType, Array<{ offset: number; line: number }>>>>;
    nextContextIndex: Map<string, number>;
    fallbackLineByTable: Map<string, Map<number, number>>;
}

interface TableReferenceLocation {
    lineNumber: number;
    charIndex: number;
    nameQuoted: boolean;
    schemaQuoted: boolean;
    catalogQuoted: boolean;
}

interface QueryScope {
    cteNames?: ReadonlySet<string>;
    compoundOutputNames?: readonly ColumnIdentifier[];
    declaredCteColumns?: readonly ColumnIdentifier[];
    depth?: number;
    outerAliases?: ReadonlyMap<string, string>;
}

interface ParsedStatement {
    statement: AstStatement;
    statementIndex: number;
}

const REFERENCE_SQL_IDENTIFIER_PATTERN =
    '(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[(?:[^\\]]|\\]\\])*\\]|[#A-Za-z_@$][#A-Za-z0-9_$@]*)';

/**
 * Extracts table references from SQL queries (SELECT, INSERT, UPDATE, DELETE)
 */
export class ReferenceExtractor {
    private parser: Parser;
    private options: ExtractionOptions;
    private columnExtractor: ColumnExtractor;
    private transformExtractor: TransformExtractor;
    private _activeDialect: SqlDialect = 'MySQL'; // Per-call dialect for reserved word scoping
    private tableLineLookup: TableLineLookup | null = null;
    private locationSearchSource: string | null = null;
    private hasQuotedSourceIdentifiers = false;
    private locationSearchSql: string = '';
    private locationStatementBoundaries: number[] = [];
    /** Per-extraction line lookup; cleared after each call so file text is not retained. */
    private readonly offsets = new TextOffsetIndex();
    /**
     * Statement alias maps, built once per statement AST instead of once per
     * FROM/JOIN item (which made wide FROM lists quadratic). Keyed weakly by the
     * AST node so maps are released with it.
     */
    private statementAliasMaps = new WeakMap<object, Map<string, string>>();
    /** Includes CTE references omitted from the physical dependency list. */
    private queryRelationKeys = new WeakMap<object, string>();
    /** Original USING metadata for exact source nodes in synthetic MERGE SELECTs. */
    private mergeSourceLocations = new WeakMap<object, TableReferenceLocation>();
    /** Databricks backtick names in the file being extracted. */
    private backtickIdentifiers: Set<string> | undefined;

    constructor(options: Partial<ExtractionOptions> = {}) {
        this.parser = new Parser();
        this.options = { ...DEFAULT_EXTRACTION_OPTIONS, ...options };
        this.columnExtractor = new ColumnExtractor();
        this.transformExtractor = new TransformExtractor();
    }

    /** Extract CTE name string from AST CTE name node (may be string or { value: string }) */
    private getCTENameString(name: AstCTE['name']): string | undefined {
        if (typeof name === 'string') {return this.unquoteIdentifier(name);}
        if (typeof name === 'object' && name !== null) {return unwrapIdentifierValue(name);}
        return undefined;
    }

    private isQuotedAstIdentifier(value: unknown): boolean {
        if (typeof value === 'string') {return this.isQuotedIdentifier(value);}
        if (!value || typeof value !== 'object') {return false;}
        const type = 'type' in value ? String(value.type).toLowerCase() : '';
        return type.includes('quote') || type.includes('backtick') || type === 'bracket_identifier';
    }

    private getIdentifierIdentity(value: string, quoted = false): string {
        const semantics = getIdentifierSemantics(this._activeDialect);
        return getQualifiedKey(value, undefined, { ...semantics, nameQuoted: quoted });
    }

    private getCTEIdentity(name: AstCTE['name']): string | undefined {
        const value = this.getCTENameString(name);
        return value ? this.getIdentifierIdentity(value, this.isQuotedAstIdentifier(name)) : undefined;
    }

    private addCTEName(cteNames: Set<string>, name: AstCTE['name']): void {
        const identity = this.getCTEIdentity(name);
        if (identity) {cteNames.add(identity);}
    }

    private isCTEReference(cteNames: Set<string>, reference: TableReference): boolean {
        return cteNames.has(getQualifiedKey(reference.tableName, reference.schema, {
            ...reference,
            ...getIdentifierSemantics(this._activeDialect),
        }));
    }

    private getWithClauses(stmt: AstStatement): AstCTE[] {
        const clauses = stmt?.with || (stmt?.type?.toLowerCase() === 'with' ? stmt.ctes : undefined);
        return clauses ? (Array.isArray(clauses) ? clauses : [clauses]) : [];
    }

    private isRecursiveCte(cte: AstCTE, statement: AstStatement): boolean {
        // WITH RECURSIVE applies to every CTE in the list, but the parser only
        // flags the first one, so check the whole clause.
        if (cte.recursive || statement.recursive
            || this.getWithClauses(statement).some(clause => clause.recursive)
            || this._activeDialect === 'TransactSQL' || this._activeDialect === 'Oracle') {
            return true;
        }
        // Snowflake and SQLite make RECURSIVE optional: a compound body that
        // names its own CTE is recursive. A parenthesized arm such as
        // `UNION ALL (SELECT ...)` is held in FROM rather than _next.
        const body = this.getCteStatement(cte) as { _next?: unknown; set_op?: unknown } | null;
        return (this._activeDialect === 'Snowflake' || this._activeDialect === 'SQLite')
            && Boolean(body?._next || body?.set_op || getSetOperationTree(body, this._activeDialect));
    }

    private hasForwardCteReferences(clauses: AstCTE[]): boolean {
        return (this._activeDialect === 'PostgreSQL' || this._activeDialect === 'BigQuery')
            && clauses.some(cte => cte.recursive);
    }

    private getCteStatement(cte: AstCTE): AstStatement | null {
        return (cte.stmt?.ast || cte.stmt || cte.ast
            || cte.definition?.ast || cte.definition || null) as AstStatement | null;
    }

    /**
     * Check if a name is a SQL reserved word (dialect-scoped for Teradata-only keywords)
     */
    private isReservedWord(name: string): boolean {
        const lower = name.toLowerCase();
        if (REFERENCE_SQL_RESERVED_WORDS.has(lower)) { return true; }
        if (this._activeDialect === 'Teradata' && TERADATA_RESERVED_WORDS.has(lower)) { return true; }
        return false;
    }


    /**
     * Extract all table references from SQL
     */
    extractReferences(
        sql: string,
        filePath: string,
        dialect: SqlDialect = this.options.dialect
    ): TableReference[] {
        return this.extractReferencesWithStatus(sql, filePath, dialect).references;
    }

    /**
     * Extract references and expose primary-parser fallback use per invocation.
     * Returning status avoids shared mutable warning state during concurrent scans.
     */
    extractReferencesWithStatus(
        sql: string,
        filePath: string,
        dialect: SqlDialect = this.options.dialect
    ): { references: TableReference[]; warnings: string[]; queries: QueryAnalysis[] } {
        this.offsets.clear();
        try {
            return this.extractReferencesUncached(sql, filePath, dialect);
        } finally {
            this.offsets.clear();
        }
    }

    private extractReferencesUncached(
        sql: string,
        filePath: string,
        dialect: SqlDialect
    ): { references: TableReference[]; warnings: string[]; queries: QueryAnalysis[] } {
        this._activeDialect = dialect;
        this.queryRelationKeys = new WeakMap();
        this.mergeSourceLocations = new WeakMap();
        this.tableLineLookup = null;
        this.locationSearchSource = null;
        const references: TableReference[] = [];
        const warnings: string[] = [];
        const parsedStatements: ParsedStatement[] = [];
        const { sql: normalizedSql } = preprocessSqlForWorkspaceParsing(sql, dialect);
        this.backtickIdentifiers = dialect === 'Databricks' ? collectBacktickIdentifiers(sql) : undefined;

        // Pre-collect CTE names via regex BEFORE attempting AST parse.
        // This ensures the catch block (regex fallback) has CTE names available
        // even when the AST parser fails on complex multi-statement files.
        const sqlNoComments = this.maskSqlStringLiterals(maskSqlCommentsPreservingPositions(normalizedSql, this.getCommentMaskOptions()));
        const reservedWords = new Set(['select', 'from', 'where', 'join', 'inner', 'left', 'right', 'outer', 'on', 'as', 'with', 'recursive']);
        const statementBoundaries = this.getStatementBoundaries(sqlNoComments);
        this.locationSearchSource = normalizedSql;
        this.hasQuotedSourceIdentifiers = /["`\[]/.test(normalizedSql);
        this.locationSearchSql = sqlNoComments;
        this.locationStatementBoundaries = statementBoundaries;
        const getStatementIndex = (charIndex: number): number => this.getStatementIndex(statementBoundaries, charIndex);
        const scopedCteNames = new Map<number, Set<string>>();
        const cteBodyLineRanges = new Map<string, Array<{ startLine: number; endLine: number }>>();
        const addScopedCteName = (rawName: string, charIndex: number): void => {
            const statementIndex = getStatementIndex(charIndex);
            const names = scopedCteNames.get(statementIndex) || new Set<string>();
            names.add(this.getIdentifierIdentity(
                this.unquoteIdentifier(rawName),
                this.isQuotedIdentifier(rawName)
            ));
            scopedCteNames.set(statementIndex, names);
        };
        const scopedCteKey = (statementIndex: number, identity: string): string => `${statementIndex}|${identity}`;

        const ctePattern = new RegExp(
            `WITH\\s+(?:RECURSIVE\\s+)?(${REFERENCE_SQL_IDENTIFIER_PATTERN})\\s+AS\\s*\\(`,
            'gi'
        );
        let match;
        while ((match = ctePattern.exec(sqlNoComments)) !== null) {
            const rawCteName = match[1];
            const cteName = this.unquoteIdentifier(rawCteName);
            if (cteName && !reservedWords.has(cteName.toLowerCase())) {
                const normalizedName = this.getIdentifierIdentity(cteName, this.isQuotedIdentifier(rawCteName));
                const statementIndex = getStatementIndex(match.index);
                addScopedCteName(rawCteName, match.index);
                const openParenIndex = match.index + match[0].length - 1;
                const closeParenIndex = this.findMatchingParen(sqlNoComments, openParenIndex);
                if (closeParenIndex !== -1) {
                    this.addCteBodyLineRange(cteBodyLineRanges, sqlNoComments, scopedCteKey(statementIndex, normalizedName), openParenIndex, closeParenIndex);
                }
            }
        }

        const multiCtePattern = new RegExp(
            `,\\s*(${REFERENCE_SQL_IDENTIFIER_PATTERN})\\s+AS\\s*\\(`,
            'gi'
        );
        while ((match = multiCtePattern.exec(sqlNoComments)) !== null) {
            const rawCteName = match[1];
            const cteName = this.unquoteIdentifier(rawCteName);
            if (cteName && !reservedWords.has(cteName.toLowerCase())) {
                const normalizedName = this.getIdentifierIdentity(cteName, this.isQuotedIdentifier(rawCteName));
                const statementIndex = getStatementIndex(match.index);
                addScopedCteName(rawCteName, match.index);
                const openParenIndex = match.index + match[0].length - 1;
                const closeParenIndex = this.findMatchingParen(sqlNoComments, openParenIndex);
                if (closeParenIndex !== -1) {
                    this.addCteBodyLineRange(cteBodyLineRanges, sqlNoComments, scopedCteKey(statementIndex, normalizedName), openParenIndex, closeParenIndex);
                }
            }
        }

        const subqueryAliasPattern = /\)\s+AS\s+(\w+)(?=\s|$|,|\n|WHERE|JOIN|ON)/gi;
        while ((match = subqueryAliasPattern.exec(sqlNoComments)) !== null) {
            const aliasName = match[1];
            if (aliasName && !reservedWords.has(aliasName.toLowerCase())) {
                const beforeMatch = sqlNoComments.substring(Math.max(0, match.index - 500), match.index);
                const fromContext = /\bFROM\s+\(/i.test(beforeMatch) ||
                                  /\bUPDATE\s+[\w\s]+\s+FROM\s+\(/i.test(beforeMatch) ||
                                  /FROM\s*\([\s\S]*?\)\s*AS\s*$/i.test(beforeMatch.slice(-200));
                if (fromContext) {
                    addScopedCteName(aliasName, match.index);
                }
            }
        }

        this.extractUpdateFromAliases(sqlNoComments, addScopedCteName, reservedWords);

        const dbDialect = this.mapDialect(dialect);
        let fallbackReferences: TableReference[] | undefined;
        const structuredMergeStatements = new Set<number>();
        // Parse independently: unsupported syntax must not erase successful statements.
        for (let stmtIndex = 0; stmtIndex < statementBoundaries.length; stmtIndex++) {
            const start = statementBoundaries[stmtIndex];
            const end = statementBoundaries[stmtIndex + 1] ?? normalizedSql.length;
            const structuralStatement = sqlNoComments.slice(start, end).replace(/;\s*$/, '');
            if (!structuralStatement.trim()) {continue;}
            const referenceStart = references.length;
            const parsedStart = parsedStatements.length;
            // No node-sql-parser grammar parses MERGE (T-SQL misreads it as variable
            // assignments). Parse its sources as one SELECT instead; the target
            // comes from the statement-scoped MERGE pass below.
            const mergeParts = splitMergeStatement(structuralStatement, this.getCommentMaskOptions());
            if (mergeParts && this.extractMergeSources(normalizedSql, start, end, mergeParts, filePath, dbDialect, references, stmtIndex)) {
                structuredMergeStatements.add(stmtIndex);
                continue;
            }
            try {
                const ast = parseWorkspaceStatement(this.parser, normalizedSql.slice(start, end), dbDialect, this.backtickIdentifiers);
                const statements = (Array.isArray(ast) ? ast : [ast]).filter(Boolean) as AstStatement[];
                for (const stmt of statements) {
                    parsedStatements.push({ statement: stmt, statementIndex: stmtIndex });
                    const aliasMap = this.createAliasMap();
                    this.extractFromStatement(stmt, filePath, normalizedSql, references, aliasMap, 0, stmtIndex);
                }
            } catch (error) {
                // Roll back only this statement before adding its regex approximation.
                references.length = referenceStart;
                parsedStatements.length = parsedStart;
                warnings.push(this.formatParserWarning(`Reference statement ${stmtIndex + 1}`, error));
                fallbackReferences ??= this.extractWithRegex(normalizedSql, filePath);
                const regexRefs = fallbackReferences.filter(reference => reference.statementIndex === stmtIndex);
                for (const ref of regexRefs) {
                    const tableIdentity = getQualifiedKey(ref.tableName, ref.schema, {
                        ...ref,
                        ...getIdentifierSemantics(dialect),
                    });
                    const statementIndex = ref.statementIndex ?? 0;
                    const isShadowedCteUsage = scopedCteNames.get(statementIndex)?.has(tableIdentity)
                        && !this.isInsideCteBodyLineRange(cteBodyLineRanges, scopedCteKey(statementIndex, tableIdentity), ref.lineNumber);
                    if (!isShadowedCteUsage) {references.push(ref);}
                }
            }
        }

        // The masked pass supplies MERGE targets and any USING sources the
        // structured pass did not handle, including MERGE inside blocks.
        references.push(...this.extractMergeWithRegex(normalizedSql, filePath, structuredMergeStatements, scopedCteNames));

        const identifierSemantics = getIdentifierSemantics(dialect);
        for (const reference of references) {
            Object.assign(reference, identifierSemantics);
        }

        const deduplicatedReferences = this.deduplicateReferences(references);
        return {
            references: deduplicatedReferences,
            warnings,
            queries: this.buildQueryAnalyses(parsedStatements, deduplicatedReferences, warnings),
        };
    }

    /**
     * Preserve the query/transform information already available from the AST
     * parse so workspace column lineage can consume it without parsing a file a
     * third time in WorkspaceScanner.
     */
    private buildQueryAnalyses(
        statements: ParsedStatement[],
        references: TableReference[],
        warnings: string[]
    ): QueryAnalysis[] {
        const referencesByStatement = new Map<number, TableReference[]>();
        for (const reference of references) {
            const statementIndex = reference.statementIndex ?? 0;
            const bucket = referencesByStatement.get(statementIndex) || [];
            bucket.push(reference);
            referencesByStatement.set(statementIndex, bucket);
        }
        return statements.map(({ statement, statementIndex }) => {
            const statementReferences = referencesByStatement.get(statementIndex) || [];
            try {
                return this.buildQueryAnalysis(statement, statementIndex, statementReferences);
            } catch (error) {
                warnings.push(this.formatParserWarning(`Query analysis for statement ${statementIndex + 1}`, error));
                return this.createEmptyQueryAnalysis(statement, statementIndex, statementReferences);
            }
        });
    }

    private buildQueryAnalysis(
        statement: AstStatement,
        statementIndex: number,
        statementReferences: TableReference[],
        scope: QueryScope = {}
    ): QueryAnalysis {
        const { cteNames, compoundOutputNames, declaredCteColumns, depth = 0, outerAliases } = scope;
        const originalSelect = this.getAnalysisSelectStatement(statement);
        const tree = getSetOperationTree(originalSelect, this._activeDialect);
        const valueStatements = tree ? this.getValueStatements(tree) : [];
        const selectStatement = valueStatements[0] || originalSelect;
        const cteSource = originalSelect?.with ? originalSelect : statement;
        const withClauses = this.getWithClauses(cteSource);
        const nestedCteNamesInScope = new Set(cteNames);
        if (this.hasForwardCteReferences(withClauses)) {
            withClauses.forEach(cte => this.addCTEName(nestedCteNamesInScope, cte.name));
        }
        const ctes = depth >= this.options.maxSubqueryDepth ? [] : withClauses.flatMap(cte => {
            const cteStatement = this.getCteStatement(cte);
            if (!cteStatement) {return [];}
            const isRecursive = this.isRecursiveCte(cte, cteSource);
            const cteScope = new Set(nestedCteNamesInScope);
            if (isRecursive) {this.addCTEName(cteScope, cte.name);}
            const columns = cte.columns?.map(readColumnIdentifier);
            const declaredColumns = columns?.every((column): column is ColumnIdentifier => column !== undefined)
                ? columns : undefined;
            const query = this.buildQueryAnalysis(cteStatement, statementIndex, statementReferences, {
                cteNames: cteScope, declaredCteColumns: declaredColumns, depth: depth + 1,
            });
            this.addCTEName(nestedCteNamesInScope, cte.name);
            return [{
                name: this.getCTENameString(cte.name) || 'cte',
                nameQuoted: this.isQuotedAstIdentifier(cte.name),
                canonicalKey: this.getCTEIdentity(cte.name),
                ...(declaredColumns ? { columns: declaredColumns.map(column => column.name) } : {}),
                query,
                isRecursive,
                lineNumber: query.lineNumber,
            }];
        });
        const targetColumnNames = this.getTargetColumnNames(statement);
        const destinationNames = compoundOutputNames ?? declaredCteColumns ?? targetColumnNames;
        const implicitInsert = statement.type?.toLowerCase() === 'insert' && targetColumnNames.length === 0;
        const projections = Array.isArray(selectStatement?.columns) ? selectStatement.columns : [];
        const firstWildcard = projections.findIndex(isWildcardProjection);
        // SQL names explicit projections even after a wildcard. Positional
        // destinations can only use the prefix before an unexpanded wildcard.
        const positional = compoundOutputNames !== undefined || destinationNames.length > 0 || implicitInsert;
        const explicitProjections = positional && firstWildcard >= 0
            ? projections.slice(0, firstWildcard)
            : projections.filter(column => !isWildcardProjection(column));
        const projectionStatement = selectStatement && { ...selectStatement, columns: explicitProjections };
        const allInputTables = statementReferences.filter(reference =>
            reference.alsoRead || (reference.referenceType !== 'insert'
            && reference.referenceType !== 'update'
            && reference.referenceType !== 'delete'
            && reference.referenceType !== 'merge')
        );
        const lineNumber = statementReferences.reduce(
            (earliest, reference) => Math.min(earliest, reference.lineNumber || earliest),
            Number.MAX_SAFE_INTEGER
        );
        const queryLineNumber = lineNumber === Number.MAX_SAFE_INTEGER ? 1 : lineNumber;
        const localAliases = this.buildQueryAliasMap(selectStatement || statement, statementReferences);
        const tableAliases = outerAliases ? new Map([...outerAliases, ...localAliases]) : localAliases;
        const directSourceTableNames = [...new Set(
            [...localAliases.values()]
                .filter((name): name is string => typeof name === 'string' && name.length > 0)
        )];
        const directSourceNames = new Set(directSourceTableNames);
        const inputTableNames = new Set(allInputTables.map(reference => getQualifiedKey(reference.tableName, reference.schema, reference)));
        const scopedInputTables = directSourceTableNames.length > 0
            ? allInputTables.filter(reference => directSourceNames.has(getQualifiedKey(reference.tableName, reference.schema, reference)))
            : allInputTables;
        // A direct source naming an in-scope CTE has no TableReference by
        // design, so an empty scoped result is accurate rather than a lookup
        // failure. Widen to the whole statement only when a source cannot be
        // accounted for as either a reference or a CTE.
        const unresolvedDirectSources = directSourceTableNames.filter(name =>
            !nestedCteNamesInScope.has(name)
            && !inputTableNames.has(name)
        );
        const inputTables = scopedInputTables.length > 0 || unresolvedDirectSources.length === 0
            ? scopedInputTables
            : allInputTables;

        let outputColumns: ColumnInfo[] = projectionStatement
            ? this.columnExtractor.extractSelectColumns(projectionStatement, tableAliases)
            : [];
        let transformations: Transformation[] = projectionStatement
            ? this.transformExtractor.extractTransformations(projectionStatement, tableAliases)
            : this.extractUpdateTransformations(
                statement,
                // Only alias resolution for SET expressions needs the MySQL
                // multi-table list; source scoping above must keep subquery
                // tables such as `WHERE id IN (SELECT ... FROM other)`.
                this.buildQueryAliasMap(this.getMultiTableUpdateAliasSource(statement), statementReferences),
                queryLineNumber
            );

        const sourceTableNames = new Set(inputTables.map(reference => getQualifiedKey(reference.tableName, reference.schema, reference)));
        const soleSourceTable = directSourceTableNames.length === 1
            ? directSourceTableNames[0]
            : (sourceTableNames.size === 1 ? [...sourceTableNames][0] : undefined);
        if (compoundOutputNames !== undefined) {
            transformations = transformations.slice(0, compoundOutputNames.length);
        }
        const subqueries: QueryAnalysis[] = [];
        const derivedAliases = new Map<string, number>();
        const from = selectStatement?.from;
        const fromItems = Array.isArray(from) ? from : from ? [from] : [];
        const addSubquery = (subquery: AstStatement, inheritedAliases?: ReadonlyMap<string, string>): number | undefined => {
            if (depth >= this.options.maxSubqueryDepth) {return undefined;}
            const analyzed = this.buildQueryAnalysis(
                subquery, statementIndex, statementReferences, {
                    cteNames: nestedCteNamesInScope, depth: depth + 1, outerAliases: inheritedAliases,
                }
            );
            subqueries.push(analyzed);
            return subqueries.length - 1;
        };
        for (const item of fromItems) {
            const subquery = this.getNestedSelect(item?.expr);
            const alias = unwrapIdentifierValue(item?.as);
            if (!subquery || !alias) {continue;}
            const index = addSubquery(subquery);
            if (index !== undefined) {
                derivedAliases.set(this.getIdentifierIdentity(alias, this.isQuotedAstIdentifier(item.as)), index);
            }
        }
        const soleDerivedSource = fromItems.length === 1 && derivedAliases.size === 1
            ? derivedAliases.values().next().value : undefined;
        transformations = transformations.map((transformation, index) => {
            const destinationName = destinationNames[index];
            const inputColumns: ColumnReference[] = transformation.inputColumns.map(column => {
                const alias = unwrapIdentifierValue(column.tableAlias);
                const derivedIndex = alias
                    ? derivedAliases.get(this.getIdentifierIdentity(alias, this.isQuotedAstIdentifier(column.tableAlias)))
                    : soleDerivedSource;
                return {
                    ...column,
                    ...(derivedIndex === undefined
                        ? { tableName: column.tableName || soleSourceTable }
                        : { tableName: undefined, subqueryIndex: derivedIndex }),
                    lineNumber: column.lineNumber || queryLineNumber,
                };
            });
            for (const scalar of this.findScalarSubqueries(explicitProjections[index]?.expr)) {
                const subqueryIndex = addSubquery(scalar, tableAliases);
                if (subqueryIndex === undefined) {continue;}
                inputColumns.push({
                    columnName: subqueries[subqueryIndex].transformations[0]?.outputColumn || '',
                    subqueryIndex,
                    subqueryProjection: 0,
                    usedIn: 'select',
                    lineNumber: queryLineNumber,
                });
            }
            return {
                ...transformation,
                ...(destinationName ? {
                    outputColumn: destinationName.name,
                    outputAlias: destinationName.name,
                    outputNameQuoted: destinationName.nameQuoted,
                } : {}),
                ...(projectionStatement && (firstWildcard < 0 || index < firstWildcard) ? { projectionOrdinal: index } : {}),
                inputColumns,
                lineNumber: transformation.lineNumber || queryLineNumber,
            };
        });

        if (destinationNames.length > 0) {
            const namedColumns = destinationNames.map((identifier, index) => {
                const transformation = transformations[index];
                return {
                    ...identifier,
                    dataType: 'unknown',
                    nullable: true,
                    primaryKey: false,
                    ...(transformation ? {
                        expression: transformation.expression,
                        isComputed: transformation.operation !== 'direct',
                        lineNumber: transformation.lineNumber,
                    } : {}),
                };
            });
            outputColumns = declaredCteColumns
                ? [...namedColumns, ...outputColumns.slice(namedColumns.length)]
                : namedColumns;
        } else if (outputColumns.length === 0 && transformations.length > 0) {
            outputColumns = transformations.map(transformation => ({
                name: transformation.outputColumn,
                dataType: 'unknown',
                nullable: true,
                primaryKey: false,
                expression: transformation.expression,
                isComputed: transformation.operation !== 'direct',
                lineNumber: transformation.lineNumber,
            }));
        }

        const inputColumns = this.collectQueryInputColumns(
            selectStatement,
            transformations,
            soleSourceTable,
            queryLineNumber
        );

        const setOperationBranches: QueryAnalysis[] = [];
        // The first arm names compound outputs. Its explicit prefix has known
        // ordinals even when the wildcard makes the remaining positions unknown.
        const knownNames = transformations.filter(transform => transform.projectionOrdinal !== undefined)
            .map(transform => ({ name: transform.outputColumn, nameQuoted: transform.outputNameQuoted }));
        const outputNames = destinationNames.length > 0 && (!declaredCteColumns || destinationNames.length >= knownNames.length)
            ? destinationNames : knownNames;
        const branchStatements = valueStatements.slice(1);
        for (const branch of branchStatements) {
            const analysis = this.buildQueryAnalysis(
                branch, statementIndex, statementReferences, {
                    cteNames: nestedCteNamesInScope, compoundOutputNames: implicitInsert ? undefined : outputNames,
                    depth, outerAliases,
                }
            );
            setOperationBranches.push(analysis);
        }

        return {
            statementType: this.getQueryStatementType(statement),
            statementIndex,
            outputColumns,
            ...(implicitInsert ? { implicitInsertTargetColumns: true } : {}),
            inputTables,
            inputColumns,
            transformations,
            ctes,
            subqueries,
            ...(setOperationBranches.length > 0 ? { setOperationBranches } : {}),
            lineNumber: queryLineNumber,
        };
    }

    private getNestedSelect(expression: AstTableRef['expr']): AstStatement | undefined {
        const candidate = expression?.ast || expression;
        return candidate?.type?.toLowerCase() === 'select' ? candidate as AstStatement : undefined;
    }

    private findScalarSubqueries(expression: AstExpression | undefined): AstStatement[] {
        const subqueries: AstStatement[] = [];
        const pending: unknown[] = [expression];
        const visited = new Set<object>();
        while (pending.length > 0) {
            const value = pending.pop();
            if (!value || typeof value !== 'object' || visited.has(value)) {continue;}
            visited.add(value);
            const subquery = this.getNestedSelect(value as AstExpression);
            if (subquery) {
                subqueries.push(subquery);
                continue;
            }
            pending.push(...Object.values(value));
        }
        return subqueries;
    }

    private getValueStatements(tree: SetOperationTree): AstSelectStatement[] {
        const statements: AstSelectStatement[] = [];
        const pending = [tree];
        while (pending.length > 0) {
            const current = pending.pop()!;
            if ('statement' in current) {statements.push(current.statement as AstSelectStatement); continue;}
            // EXCEPT and INTERSECT filter left rows. Physical references still
            // retain both operands, but only UNION supplies right-side values.
            if (/^UNION\b/i.test(current.operator)) {pending.push(current.right);}
            pending.push(current.left);
        }
        return statements;
    }

    /** Preserve the canonical relation identity instead of resolving aliases to basenames. */
    private buildQueryAliasMap(statement: AstStatement, references: TableReference[]): Map<string, string> {
        const referenceKeys = new Map<string, Set<string>>();
        const lookupKey = (name: string, schema?: string, catalog?: string, alias?: string): string =>
            JSON.stringify([name, schema, catalog, alias]);
        for (const reference of references) {
            const canonicalKey = getQualifiedKey(reference.tableName, reference.schema, reference);
            for (const alias of new Set([undefined, reference.alias])) {
                const key = lookupKey(reference.tableName, reference.schema, reference.catalog, alias);
                const keys = referenceKeys.get(key) || new Set<string>();
                keys.add(canonicalKey);
                referenceKeys.set(key, keys);
            }
        }
        return this.columnExtractor.buildAliasMap(statement, (item: AstTableRef) => {
            const sourceKey = this.queryRelationKeys.get(item);
            if (sourceKey !== undefined) {return sourceKey;}
            const tableName = this.getTableName(item);
            if (!tableName) {return null;}
            const schema = item.schema || item.db || undefined;
            const catalog = item.schema ? item.db || undefined : undefined;
            const keys = referenceKeys.get(lookupKey(tableName, schema, catalog, unwrapIdentifierValue(item.as)))
                || referenceKeys.get(lookupKey(tableName, schema, catalog)) || new Set<string>();
            if (keys.size === 1) {return keys.values().next().value!;}
            if (keys.size > 1) {return null;}
            // Bare AST table strings can have lost their delimiters. Without
            // captured source metadata, do not guess a different physical/CTE key.
            return null;
        });
    }

    private createEmptyQueryAnalysis(
        statement: AstStatement,
        statementIndex: number,
        statementReferences: TableReference[]
    ): QueryAnalysis {
        const lineNumber = statementReferences.reduce(
            (earliest, reference) => Math.min(earliest, reference.lineNumber || earliest),
            Number.MAX_SAFE_INTEGER
        );
        return {
            statementType: this.getQueryStatementType(statement),
            statementIndex,
            outputColumns: [],
            inputTables: statementReferences,
            inputColumns: [],
            transformations: [],
            ctes: [],
            subqueries: [],
            lineNumber: lineNumber === Number.MAX_SAFE_INTEGER ? 1 : lineNumber,
        };
    }

    private getAnalysisSelectStatement(statement: AstStatement): AstSelectStatement | null {
        if (statement?.type?.toLowerCase() === 'select') {
            return statement as AstSelectStatement;
        }
        for (const candidate of [statement?.select, statement?.query_expr, statement?.values]) {
            if (candidate && typeof candidate === 'object' && candidate.type?.toLowerCase() === 'select') {
                return candidate as AstSelectStatement;
            }
        }
        return null;
    }

    private getQueryStatementType(statement: AstStatement): StatementType {
        const type = statement?.type?.toLowerCase();
        if (type === 'create') {
            const keyword = String(statement.keyword || '').toLowerCase();
            if (keyword === 'view') {return 'create_view';}
            if (keyword === 'table') {return 'create_table';}
        }
        if (type === 'select' || type === 'insert' || type === 'update'
            || type === 'delete' || type === 'merge') {
            return type;
        }
        return 'unknown';
    }

    private getTargetColumnNames(statement: AstStatement): ColumnIdentifier[] {
        const statementType = statement?.type?.toLowerCase();
        const isInsert = statementType === 'insert';
        const isCreateView = statementType === 'create'
            && String(statement.keyword || '').toLowerCase() === 'view';
        if ((!isInsert && !isCreateView) || !Array.isArray(statement.columns)) {
            return [];
        }
        return statement.columns.map(readColumnIdentifier)
            .filter((column): column is ColumnIdentifier => column !== undefined);
    }

    /**
     * MySQL multi-table UPDATE (`UPDATE a JOIN b ... SET a.x = b.y`) has no FROM
     * clause; its aliases live on stmt.table, so expose them for alias lookup.
     */
    private getMultiTableUpdateAliasSource(statement: AstStatement): AstStatement {
        if (statement?.type?.toLowerCase() === 'update' && !statement.from
            && Array.isArray(statement.table) && statement.table.length > 1) {
            return { ...statement, from: statement.table } as AstStatement;
        }
        return statement;
    }

    private extractUpdateTransformations(
        statement: AstStatement,
        tableAliases: Map<string, string>,
        lineNumber: number
    ): Transformation[] {
        if (statement?.type?.toLowerCase() !== 'update' || !Array.isArray(statement.set)) {
            return [];
        }
        const transformations: Transformation[] = [];
        for (const assignment of statement.set) {
            const outputColumn = unwrapIdentifierValue(assignment.column);
            const expression = assignment.value as AstExpression | undefined;
            if (!outputColumn || !expression) {continue;}
            transformations.push({
                outputColumn,
                outputTable: this.getUpdateAssignmentTarget(assignment.table, statement, tableAliases),
                inputColumns: this.transformExtractor.parseExpression(expression, tableAliases),
                operation: this.transformExtractor.classifyTransformation(expression),
                expression: this.expressionToSql(expression),
                lineNumber,
            });
        }
        return transformations;
    }

    private getUpdateAssignmentTarget(
        qualifier: unknown, statement: AstStatement, aliases: Map<string, string>
    ): string | undefined {
        if (statement.from || !Array.isArray(statement.table) || statement.table.length < 2) {return undefined;}
        const name = unwrapIdentifierValue(qualifier);
        return name ? aliases.get(name) || aliases.get(name.toLowerCase()) : undefined;
    }

    private expressionToSql(expression: AstExpression): string {
        try {
            return this.parser.exprToSQL(expression as any);
        } catch {
            return expression.type || 'expression';
        }
    }

    private collectQueryInputColumns(
        selectStatement: AstSelectStatement | null,
        transformations: Transformation[],
        soleSourceTable: string | undefined,
        lineNumber: number
    ): ColumnReference[] {
        const columns: ColumnReference[] = transformations.flatMap(transformation => transformation.inputColumns);
        if (selectStatement) {
            for (const context of ['select', 'where', 'join', 'group', 'order', 'having'] as ColumnUsageContext[]) {
                columns.push(...this.columnExtractor.extractUsedColumns(selectStatement, context));
            }
        }

        const unique = new Map<string, ColumnReference>();
        for (const column of columns) {
            const normalized = {
                ...column,
                tableName: column.tableName || soleSourceTable,
                lineNumber: column.lineNumber || lineNumber,
            };
            const key = `${normalized.tableName || ''}|${normalized.columnName}|${normalized.usedIn}`;
            if (!unique.has(key)) {
                unique.set(key, normalized);
            }
        }
        return [...unique.values()];
    }

    private formatParserWarning(scope: string, error: unknown): string {
        const message = error instanceof Error ? error.message : String(error || 'Unknown parser error');
        const compactMessage = message.replace(/\s+/g, ' ').trim().slice(0, 500);
        return `${scope} parser failed; regex fallback used: ${compactMessage || 'Unknown parser error'}`;
    }

    /**
     * Recursively collect all CTE names from a statement tree
     */
    /**
     * Create empty alias tracking map
     */
    private createAliasMap(): AliasMap {
        return {
            tables: new Map(),
            cteNames: new Set(),
            columns: new Map()
        };
    }

    private cloneAliasMap(aliasMap: AliasMap): AliasMap {
        return {
            tables: new Map(aliasMap.tables),
            columns: new Map(aliasMap.columns),
            cteNames: new Set(aliasMap.cteNames),
        };
    }

    private findMatchingParen(sql: string, openParenIndex: number): number {
        let depth = 0;
        for (let i = openParenIndex; i < sql.length; i++) {
            if (sql[i] === '(') {
                depth++;
                continue;
            }
            if (sql[i] === ')') {
                depth--;
                if (depth === 0) {
                    return i;
                }
            }
        }
        return -1;
    }

    private addCteBodyLineRange(
        cteBodyLineRanges: Map<string, Array<{ startLine: number; endLine: number }>>,
        sql: string,
        cteName: string,
        openParenIndex: number,
        closeParenIndex: number
    ): void {
        const startLine = this.getLineNumberAtIndex(sql, openParenIndex + 1);
        const endLine = this.getLineNumberAtIndex(sql, closeParenIndex);
        const ranges = cteBodyLineRanges.get(cteName) || [];
        ranges.push({ startLine, endLine });
        cteBodyLineRanges.set(cteName, ranges);
    }

    private isInsideCteBodyLineRange(
        cteBodyLineRanges: Map<string, Array<{ startLine: number; endLine: number }>>,
        cteName: string,
        lineNumber: number
    ): boolean {
        const ranges = cteBodyLineRanges.get(cteName) || [];
        return ranges.some(range => lineNumber >= range.startLine && lineNumber <= range.endLine);
    }

    /**
     * Map SqlDialect to node-sql-parser database option
     */
    private mapDialect(dialect: SqlDialect): string {
        const dialectMap: Record<string, string> = {
            'MySQL': 'mysql',
            'PostgreSQL': 'postgresql',
            'TransactSQL': 'transactsql',
            'MariaDB': 'mariadb',
            'SQLite': 'sqlite',
            'Snowflake': 'snowflake',
            'Databricks': 'snowflake',
            'BigQuery': 'bigquery',
            'Hive': 'hive',
            'Redshift': 'redshift',
            'Athena': 'athena',
            'Trino': 'trino',
            'Oracle': 'postgresql',
            'Teradata': 'mysql'
        };
        return dialectMap[dialect] || 'mysql';
    }

    /**
     * Extract references from a single statement
     */
    private extractFromStatement(
        stmt: AstStatement,
        filePath: string,
        sql: string,
        references: TableReference[],
        aliasMap: AliasMap,
        depth: number,
        statementIndex: number = 0
    ): void {
        if (!stmt) {return;}
        if (depth > this.options.maxSubqueryDepth) {return;}

        const withClauses = this.getWithClauses(stmt);
        if (withClauses.length > 0) {
            aliasMap = this.cloneAliasMap(aliasMap);
            const forwardReferences = this.hasForwardCteReferences(withClauses);
            if (forwardReferences) {
                withClauses.forEach(cte => this.addCTEName(aliasMap.cteNames, cte.name));
            }
            for (const cte of withClauses) {
                const cteAliasMap = this.cloneAliasMap(aliasMap);
                if (this.isRecursiveCte(cte, stmt)) {
                    this.addCTEName(cteAliasMap.cteNames, cte.name);
                }
                const cteStmt = this.getCteStatement(cte);
                if (cteStmt) {
                    this.extractFromStatement(cteStmt, filePath, sql, references, cteAliasMap, depth + 1, statementIndex);
                }
                this.addCTEName(aliasMap.cteNames, cte.name);
            }
        }
        if (stmt.type?.toLowerCase() === 'with') {
            this.extractFromStatement(stmt.statement || stmt.query, filePath, sql, references, aliasMap, depth, statementIndex);
            return;
        }

        if (!stmt.type) {return;}
        const stmtType = stmt.type.toLowerCase();

        switch (stmtType) {
            case 'select':
                this.extractFromSelect(stmt, filePath, sql, references, aliasMap, depth, statementIndex);
                break;
            case 'insert':
                this.extractFromInsert(stmt, filePath, sql, references, aliasMap, depth, statementIndex);
                break;
            case 'update':
                this.extractFromUpdate(stmt, filePath, sql, references, aliasMap, depth, statementIndex);
                break;
            case 'delete':
                this.extractFromDelete(stmt, filePath, sql, references, aliasMap, depth, statementIndex);
                break;
            case 'merge':
                // MERGE AST shapes vary by parser dialect. The statement-scoped
                // masked fallback appended by extractReferences handles it.
                break;
            case 'create':
                // Extract references from CREATE VIEW/CTAS AS SELECT. node-sql-parser
                // emits CTAS SELECT bodies as query_expr for several dialects.
                if (stmt.select || stmt.query || stmt.query_expr) {
                    this.extractFromStatement(
                        stmt.select || stmt.query || stmt.query_expr,
                        filePath,
                        sql,
                        references,
                        aliasMap,
                        depth + 1,
                        statementIndex
                    );
                }
                break;
        }
    }

    /**
     * Extract references from SELECT statement
     */
    private extractFromSelect(
        stmt: AstStatement,
        filePath: string,
        sql: string,
        references: TableReference[],
        aliasMap: AliasMap,
        depth: number,
        statementIndex: number = 0
    ): void {
        // FROM clause
        if (stmt.from) {
            const fromItems = Array.isArray(stmt.from) ? stmt.from : [stmt.from];
            for (const item of fromItems) {
                this.extractFromItem(
                    item,
                    filePath,
                    sql,
                    references,
                    aliasMap,
                    'select',
                    depth,
                    statementIndex,
                    stmt
                );
            }
        }

        // Subqueries in SELECT columns
        if (stmt.columns && Array.isArray(stmt.columns) && stmt.columns.length > 0 && typeof stmt.columns[0] !== 'string') {
            this.extractFromColumns(stmt.columns as AstColumn[], filePath, sql, references, aliasMap, depth, statementIndex);
        }

        // WHERE clause (may contain subqueries)
        if (stmt.where) {
            this.extractFromExpression(stmt.where as AstExpression, filePath, sql, references, aliasMap, depth, statementIndex);
        }

        // HAVING clause
        if (stmt.having) {
            this.extractFromExpression(stmt.having as AstExpression, filePath, sql, references, aliasMap, depth, statementIndex);
        }

        // UNION/INTERSECT/EXCEPT
        if (stmt._next) {
            this.extractFromStatement(stmt._next, filePath, sql, references, aliasMap, depth, statementIndex);
        }

        // Note: set_op is a string like 'union', not an AST node.
        // The _next block above already handles the right-side statement.
    }

    /**
     * Extract references from INSERT statement
     */
    private extractFromInsert(
        stmt: AstStatement,
        filePath: string,
        sql: string,
        references: TableReference[],
        aliasMap: AliasMap,
        depth: number,
        statementIndex: number = 0
    ): void {
        // Target table
        if (stmt.table) {
            const tables = Array.isArray(stmt.table) ? stmt.table : [stmt.table];
            for (const t of tables) {
                const tableRef = typeof t === 'string' ? { table: t } as AstTableRef : t;
                const ref = this.createTableReference(tableRef, filePath, sql, 'insert', 'INSERT INTO', statementIndex);
                if (ref?.tableName) {
                    const isCTE = this.isCTEReference(aliasMap.cteNames, ref);
                    if (!isCTE) {
                        references.push(ref);
                    }
                }
            }
        }

        // SELECT subquery for INSERT...SELECT
        if (stmt.values) {
            const values = stmt.values as AstStatement;
            if (values.type === 'select' || values.ast) {
                this.extractFromStatement(
                    (values.ast || values) as AstStatement,
                    filePath,
                    sql,
                    references,
                    aliasMap,
                    depth + 1,
                    statementIndex
                );
            }
        }
    }

    /**
     * Extract references from UPDATE statement
     */
    private extractFromUpdate(
        stmt: AstStatement,
        filePath: string,
        sql: string,
        references: TableReference[],
        aliasMap: AliasMap,
        depth: number,
        statementIndex: number = 0
    ): void {
        // Target table
        if (stmt.table) {
            const fromAliases = this.collectFromAliases(stmt.from);
            const tables = (Array.isArray(stmt.table) ? stmt.table : [stmt.table]).map(t =>
                typeof t === 'string' ? { table: t } as AstTableRef : t as AstTableRef
            );
            // MySQL `UPDATE a JOIN b ... SET a.x = b.y` lists the joined source
            // tables in stmt.table too; only SET-qualified tables are written.
            const targetTables = stmt.from
                ? tables
                : selectMultiTableUpdateTargets(tables, stmt.set, entry => this.getTableName(entry));
            for (const tableRef of tables) {
                if (!targetTables.includes(tableRef)) {
                    this.extractFromItem(
                        tableRef,
                        filePath,
                        sql,
                        references,
                        aliasMap,
                        'select',
                        depth,
                        statementIndex
                    );
                    continue;
                }
                const targetName = this.getTableName(tableRef);
                const resolvedAlias = targetName ? fromAliases.get(targetName.toLowerCase()) : undefined;
                const ref = this.createTableReference(
                    resolvedAlias || tableRef,
                    filePath,
                    sql,
                    'update',
                    'UPDATE',
                    statementIndex
                );
                if (tableRef.on) {
                    this.extractFromExpression(tableRef.on, filePath, sql, references, aliasMap, depth, statementIndex);
                }
                if (ref && !stmt.from && targetTables.length > 1) {
                    ref.alsoRead = true;
                }
                if (ref?.tableName) {
                    const isCTE = this.isCTEReference(aliasMap.cteNames, ref);
                    if (!isCTE) {
                        references.push(ref);
                        // Track alias if present
                        if (tableRef.as) {
                            aliasMap.tables.set((tableRef.as as string).toLowerCase(), { tableName: ref.tableName });
                        }
                    }
                }
            }
        }

        // FROM clause (PostgreSQL, SQL Server style UPDATE...FROM)
        // IMPORTANT: Process FROM clause BEFORE WHERE clause to track subquery aliases
        if (stmt.from) {
            const fromItems = Array.isArray(stmt.from) ? stmt.from : [stmt.from];
            for (const item of fromItems) {
                // Now process the FROM item (this will process the subquery)
                this.extractFromItem(
                    item,
                    filePath,
                    sql,
                    references,
                    aliasMap,
                    'select',
                    depth,
                    statementIndex
                );
            }
        }

        // WHERE clause
        if (stmt.where) {
            this.extractFromExpression(stmt.where, filePath, sql, references, aliasMap, depth, statementIndex);
        }
    }

    /**
     * FROM entries named (by table or alias) in a multi-table DELETE's target
     * list. Falls back to every entry when targets cannot be matched.
     */
    private selectDeleteTargets(stmt: AstStatement, fromTables: AstTableRef[]): AstTableRef[] {
        if (!stmt.from || !stmt.table || fromTables.length <= 1) {
            return fromTables;
        }
        const targetKeys = new Set(
            (Array.isArray(stmt.table) ? stmt.table : [stmt.table])
                .map(t => (typeof t === 'string' ? t : this.getTableName(t as AstTableRef)))
                .filter((name): name is string => typeof name === 'string' && name.length > 0)
                .map(name => name.toLowerCase())
        );
        const matched = fromTables.filter(entry => {
            const alias = typeof entry.as === 'string' ? entry.as.toLowerCase() : null;
            const name = this.getTableName(entry)?.toLowerCase() ?? null;
            return (alias !== null && targetKeys.has(alias)) || (name !== null && targetKeys.has(name));
        });
        return matched.length > 0 ? matched : fromTables;
    }

    /**
     * Extract references from DELETE statement
     */
    private extractFromDelete(
        stmt: AstStatement,
        filePath: string,
        sql: string,
        references: TableReference[],
        aliasMap: AliasMap,
        depth: number,
        statementIndex: number = 0
    ): void {
        // Target table
        const tableSource = stmt.from || stmt.table;
        if (tableSource) {
            const tables = (Array.isArray(tableSource) ? tableSource : [tableSource]).map(t =>
                typeof t === 'string' ? { table: t } as AstTableRef : t as AstTableRef
            );
            const deleteTargets = this.selectDeleteTargets(stmt, tables);
            for (const tableRef of tables) {
                if (!deleteTargets.includes(tableRef)) {
                    // `DELETE t FROM tgt t JOIN src s ...` only deletes from the
                    // listed targets; the joined tables are read sources.
                    this.extractFromItem(
                        tableRef,
                        filePath,
                        sql,
                        references,
                        aliasMap,
                        'select',
                        depth,
                        statementIndex
                    );
                    continue;
                }
                const ref = this.createTableReference(tableRef, filePath, sql, 'delete', 'DELETE FROM', statementIndex);
                if (ref?.tableName) {
                    const isCTE = this.isCTEReference(aliasMap.cteNames, ref);
                    if (!isCTE) {
                        references.push(ref);
                    }
                }
            }
        }

        // USING clause (PostgreSQL)
        if (stmt.using) {
            const usingItems = Array.isArray(stmt.using) ? stmt.using : [stmt.using];
            for (const item of usingItems) {
                this.extractFromItem(
                    item,
                    filePath,
                    sql,
                    references,
                    aliasMap,
                    'select',
                    depth,
                    statementIndex
                );
            }
        }

        // WHERE clause
        if (stmt.where) {
            this.extractFromExpression(stmt.where, filePath, sql, references, aliasMap, depth, statementIndex);
        }
    }

    /**
     * Extract references from a FROM clause item
     */
    private extractFromItem(
        item: AstTableRef,
        filePath: string,
        sql: string,
        references: TableReference[],
        aliasMap: AliasMap,
        defaultType: ReferenceType,
        depth: number,
        statementIndex: number = 0,
        parentStmt?: AstStatement
    ): void {
        if (!item) {return;}

        // Determine reference type (join or select)
        const refType: ReferenceType = item.join ? 'join' : defaultType;
        const context = item.join ? `${item.join.toUpperCase()} JOIN` : 'FROM';

        // Direct table reference
        const ref = this.createTableReference(item, filePath, sql, refType, context, statementIndex);
        if (ref && ref.tableName !== 'unknown') {
            // Skip if it's a CTE name (check both current aliasMap and global CTE names)
            const isCTE = this.isCTEReference(aliasMap.cteNames, ref);

            if (!isCTE) {
                // Extract columns if enabled and parent statement is provided
                if (this.options.extractColumns && parentStmt) {
                    ref.columns = this.extractColumnsFromTable(item, parentStmt, aliasMap);
                }

                references.push(ref);
            }
            // If it's a CTE, skip adding as a table reference

            // Track alias
            if (item.as && typeof item.as === 'string') {
                aliasMap.tables.set(item.as.toLowerCase(), { tableName: ref.tableName });
            }
        }

        // Subquery
        if (item.expr?.type === 'select' || item.expr?.ast) {
            const subStmt = item.expr?.ast || item.expr;
            const subAliasMap = this.cloneAliasMap(aliasMap);

            this.extractFromStatement(
                subStmt,
                filePath,
                sql,
                references,
                subAliasMap,
                depth + 1,
                statementIndex
            );
        }

        // JOIN condition may contain subqueries
        if (item.on) {
            this.extractFromExpression(item.on, filePath, sql, references, aliasMap, depth, statementIndex);
        }
    }

    private collectFromAliases(fromItems: AstStatement['from']): Map<string, AstTableRef> {
        const aliases = new Map<string, AstTableRef>();
        const items = Array.isArray(fromItems) ? fromItems : (fromItems ? [fromItems] : []);
        for (const item of items) {
            const aliasName = unwrapIdentifierValue(item?.as);
            if (!aliasName) {
                continue;
            }
            const tableName = this.getTableName(item);
            if (!tableName) {
                continue;
            }
            aliases.set(aliasName.toLowerCase(), item);
        }
        return aliases;
    }

    /**
     * Create a TableReference from AST item
     */
    private createTableReference(
        item: AstTableRef,
        filePath: string,
        sql: string,
        refType: ReferenceType,
        context: string,
        statementIndex: number = 0
    ): TableReference | null {
        const tableName = this.getTableName(item);
        if (!tableName) {return null;}
        const catalog = item.schema ? item.db || undefined : undefined;
        const schema = item.schema || item.db || undefined;
        const searchContext = refType === 'join'
            ? 'JOIN'
            : refType === 'insert'
                ? 'INSERT INTO'
                : refType === 'update'
                    ? 'UPDATE'
                    : refType === 'delete'
                        ? 'DELETE FROM'
                        : 'FROM';
        const mergeSourceLocation = this.mergeSourceLocations.get(item);
        const needsSourceMetadata = Boolean(schema || catalog || this.hasQuotedSourceIdentifiers);
        const location = mergeSourceLocation ?? (needsSourceMetadata
            ? this.findTableReferenceLocation(
                sql,
                tableName,
                searchContext,
                schema,
                statementIndex,
                catalog
            )
            : null);

        const reference: TableReference = {
            tableName,
            alias: typeof item.as === 'string' ? item.as : undefined,
            schema,
            catalog,
            nameQuoted: location?.nameQuoted ?? false,
            schemaQuoted: location?.schemaQuoted ?? false,
            catalogQuoted: location?.catalogQuoted ?? false,
            referenceType: refType,
            filePath,
            lineNumber: mergeSourceLocation?.lineNumber ?? this.findTableLine(
                sql, tableName, statementIndex, refType, schema, catalog, location?.lineNumber
            ),
            context: mergeSourceLocation ? 'MERGE USING' : context,
            statementIndex
        };
        this.queryRelationKeys.set(item, getQualifiedKey(reference.tableName, reference.schema, {
            ...reference, ...getIdentifierSemantics(this._activeDialect),
        }));
        return reference;
    }

    /**
     * Extract references from SELECT columns (may contain subqueries)
     */
    private extractFromColumns(
        columns: AstColumn[],
        filePath: string,
        sql: string,
        references: TableReference[],
        aliasMap: AliasMap,
        depth: number,
        statementIndex: number = 0
    ): void {
        if (!Array.isArray(columns)) {return;}

        for (const col of columns) {
            if (!col) {continue;}

            // Scalar subquery in column
            if (col.expr?.type === 'select') {
                this.extractFromStatement(
                    col.expr,
                    filePath,
                    sql,
                    references,
                    aliasMap,
                    depth + 1,
                    statementIndex
                );
            }

            // Expression with subquery
            if (col.expr) {
                this.extractFromExpression(col.expr, filePath, sql, references, aliasMap, depth, statementIndex);
            }
        }
    }

    /**
     * Extract references from expressions (WHERE, HAVING, etc.)
     */
    private extractFromExpression(
        expr: AstExpression,
        filePath: string,
        sql: string,
        references: TableReference[],
        aliasMap: AliasMap,
        depth: number,
        statementIndex: number = 0
    ): void {
        if (!expr) {return;}
        if (depth > this.options.maxSubqueryDepth) {return;}

        // Check for column references with table qualifiers (e.g., customer_totals.customer_id)
        // These should NOT create table references if the table name is a known alias/CTE
        if (expr.type === 'column_ref' && expr.table) {
            const tableName = this.getTableNameFromItem(expr.table);
            if (tableName) {
                const tableIdentity = this.getIdentifierIdentity(
                    this.unquoteIdentifier(tableName),
                    this.isQuotedAstIdentifier(expr.table)
                );
                // Skip if it's a CTE or subquery alias
                if (aliasMap.cteNames.has(tableIdentity)) {
                    // This is a column reference to a CTE/subquery alias, not a real table
                    // Don't extract it as a table reference
                    return;
                }
            }
        }

        // Subquery in expression
        if (expr.type === 'select') {
            this.extractFromStatement(expr, filePath, sql, references, aliasMap, depth + 1, statementIndex);
            return;
        }

        // EXISTS, IN, ANY, ALL with subquery
        if (expr.right?.type === 'select') {
            this.extractFromStatement(expr.right, filePath, sql, references, aliasMap, depth + 1, statementIndex);
        }
        if (expr.left?.type === 'select') {
            this.extractFromStatement(expr.left, filePath, sql, references, aliasMap, depth + 1, statementIndex);
        }

        // Scalar subquery
        if (expr.ast?.type === 'select') {
            this.extractFromStatement(expr.ast, filePath, sql, references, aliasMap, depth + 1, statementIndex);
        }

        // Expression lists can contain select wrappers under `.ast`, such as IN (SELECT ...)
        if (Array.isArray(expr.value)) {
            for (const item of expr.value) {
                if (item?.ast?.type === 'select') {
                    this.extractFromStatement(item.ast, filePath, sql, references, aliasMap, depth + 1, statementIndex);
                    continue;
                }
                if (item && typeof item === 'object') {
                    this.extractFromExpression(item, filePath, sql, references, aliasMap, depth, statementIndex);
                }
            }
        }

        // Nested expression in parentheses and aggregate argument wrappers
        if (expr.expr?.type === 'select') {
            this.extractFromStatement(expr.expr, filePath, sql, references, aliasMap, depth + 1, statementIndex);
        } else if (expr.expr && typeof expr.expr === 'object') {
            this.extractFromExpression(expr.expr, filePath, sql, references, aliasMap, depth, statementIndex);
        }

        // Recursive for AND/OR/binary expressions
        if (expr.left && typeof expr.left === 'object') {
            this.extractFromExpression(expr.left, filePath, sql, references, aliasMap, depth, statementIndex);
        }
        if (expr.right && typeof expr.right === 'object') {
            this.extractFromExpression(expr.right, filePath, sql, references, aliasMap, depth, statementIndex);
        }

        // CASE branches use cond/result fields rather than binary left/right.
        if (expr.cond && typeof expr.cond === 'object') {
            this.extractFromExpression(expr.cond, filePath, sql, references, aliasMap, depth, statementIndex);
        }
        if (expr.result && typeof expr.result === 'object') {
            this.extractFromExpression(expr.result, filePath, sql, references, aliasMap, depth, statementIndex);
        }

        // node-sql-parser represents CASE args as an array, aggregate args as
        // { expr }, and scalar-function args as { type: 'expr_list', value: [] }.
        if (expr.args) {
            const args = Array.isArray(expr.args)
                ? expr.args
                : Array.isArray(expr.args.value)
                    ? expr.args.value
                    : expr.args.expr !== undefined
                        ? (Array.isArray(expr.args.expr) ? expr.args.expr : [expr.args.expr])
                        : [expr.args];
            for (const arg of args) {
                if (arg && typeof arg === 'object') {
                    this.extractFromExpression(arg, filePath, sql, references, aliasMap, depth, statementIndex);
                }
            }
        }
    }

    /**
     * Get table name from AST item
     */
    private getTableName(item: AstTableRef | string): string | null {
        if (!item) {return null;}
        if (typeof item === 'string') {return item;}

        if (item.table) {
            const tableObject = typeof item.table === 'object' ? item.table : undefined;
            const tableName = unwrapIdentifierValue(item.table)
                || unwrapIdentifierValue(tableObject?.table)
                || unwrapIdentifierValue(tableObject?.name);
            if (tableName) {return tableName;}
        }

        const name = unwrapIdentifierValue(item.name);
        if (name) {return name;}

        return null;
    }

    private normalizeTableLineLookupKey(tableName: string): string {
        const raw = String(tableName || '').trim();
        const parts = raw.split('.');
        const finalPart = parts[parts.length - 1] || raw;
        return finalPart.replace(/^["'`]+|["'`]+$/g, '').toLowerCase();
    }

    private qualifiedLineLookupKey(tableName: string, schema?: string, catalog?: string): string {
        return [catalog, schema, tableName]
            .filter((part): part is string => Boolean(part))
            .map(part => this.unquoteIdentifier(part).toLowerCase())
            .join('.');
    }

    private addContextLine(
        map: TableLineLookup['contextLineByTable'],
        key: string,
        statementIndex: number,
        kind: ReferenceType,
        offset: number,
        line: number
    ): void {
        const byStatement = map.get(key) || new Map();
        const byKind = byStatement.get(statementIndex) || new Map();
        const occurrences = byKind.get(kind) || [];
        occurrences.push({ offset, line });
        byKind.set(kind, occurrences);
        byStatement.set(statementIndex, byKind);
        map.set(key, byStatement);
    }

    private addTableLine(
        map: Map<string, Map<number, number>>,
        tableName: string | undefined,
        statementIndex: number,
        lineNumber: number
    ): void {
        if (!tableName) {
            return;
        }
        const key = this.normalizeTableLineLookupKey(tableName);
        if (!key) {
            return;
        }
        const linesByStatement = map.get(key) || new Map<number, number>();
        if (!linesByStatement.has(statementIndex)) {
            linesByStatement.set(statementIndex, lineNumber);
            map.set(key, linesByStatement);
        }
    }

    private getTableLineLookup(sql: string): TableLineLookup {
        if (this.tableLineLookup?.sql === sql) {
            return this.tableLineLookup;
        }

        const lookup = this.buildTableLineLookup(sql);
        this.tableLineLookup = lookup;
        return lookup;
    }

    private getStatementBoundaries(sql: string): number[] {
        const boundaries = [0];
        let inString = false;
        let stringChar = '';
        let inBracketIdentifier = false;
        const supportsBracketIdentifiers = this.supportsBracketIdentifiers();

        for (let index = 0; index < sql.length; index++) {
            const char = sql[index];
            if (this.supportsDollarQuotes() && !inString && !inBracketIdentifier && char === '$') {
                const delimiter = getDollarQuoteDelimiterAt(sql, index);
                if (delimiter) {
                    const close = sql.indexOf(delimiter, index + delimiter.length);
                    index = close === -1 ? sql.length : close + delimiter.length - 1;
                    continue;
                }
            }
            if (supportsBracketIdentifiers && !inString && char === '[') {
                inBracketIdentifier = true;
                continue;
            }
            if (inBracketIdentifier) {
                if (char === ']' && sql[index + 1] === ']') {
                    index++;
                } else if (char === ']') {
                    inBracketIdentifier = false;
                }
                continue;
            }
            if (char === "'" || char === '"' || char === '`') {
                if (!inString) {
                    inString = true;
                    stringChar = char;
                } else if (char === stringChar) {
                    if (sql[index + 1] === stringChar) {
                        index++;
                    } else {
                        inString = false;
                    }
                }
                continue;
            }
            if (!inString && !inBracketIdentifier && char === ';') {
                boundaries.push(index + 1);
            }
        }

        return boundaries;
    }

    private supportsBracketIdentifiers(): boolean {
        return this._activeDialect === 'TransactSQL' || this._activeDialect === 'SQLite';
    }

    private getStatementIndex(boundaries: number[], charIndex: number): number {
        // Boundaries are ascending statement start offsets; binary search keeps
        // per-token lookups logarithmic on files with thousands of statements.
        return Math.max(0, countStartsAtOrBefore(boundaries, charIndex) - 1);
    }

    private buildTableLineLookup(sql: string): TableLineLookup {
        const contextLineByTable: TableLineLookup['contextLineByTable'] = new Map();
        const fallbackLineByTable = new Map<string, Map<number, number>>();
        const cacheHit = this.locationSearchSource === sql;
        const searchableSql = cacheHit
            ? this.locationSearchSql
            : this.maskSqlStringLiterals(maskSqlCommentsPreservingPositions(sql, this.getCommentMaskOptions()));
        const statementBoundaries = cacheHit
            ? this.locationStatementBoundaries
            : this.getStatementBoundaries(searchableSql);
        const identifier = REFERENCE_SQL_IDENTIFIER_PATTERN;
        const qualifiedIdentifier = `${identifier}(?:\\s*\\.\\s*${identifier}){0,2}`;
        const contextPatterns: Array<{ kind: ReferenceType; pattern: RegExp }> = [
            { kind: 'select', pattern: new RegExp(`\\bFROM\\s+(${qualifiedIdentifier})(?![\\w$#@])`, 'gi') },
            { kind: 'join', pattern: new RegExp(`\\b(?:INNER|LEFT|RIGHT|FULL|CROSS|OUTER)?\\s*JOIN\\s+(${qualifiedIdentifier})(?![\\w$#@])`, 'gi') },
            { kind: 'insert', pattern: new RegExp(`\\bINSERT\\s+INTO\\s+(${qualifiedIdentifier})(?![\\w$#@])`, 'gi') },
            { kind: 'update', pattern: new RegExp(`\\bUPDATE\\s+(${qualifiedIdentifier})(?![\\w$#@])`, 'gi') },
            { kind: 'delete', pattern: new RegExp(`\\bDELETE\\s+FROM\\s+(${qualifiedIdentifier})(?![\\w$#@])`, 'gi') },
        ];
        const fallbackPattern = /["'`]?([#A-Za-z_][#A-Za-z0-9_$]*)["'`]?/g;
        const identifierParts = new RegExp(identifier, 'g');

        const record = (rawQualified: string, kind: ReferenceType, offset: number): void => {
            const parts = rawQualified.match(identifierParts);
            if (!parts?.length) { return; }
            const key = parts.map(part => this.unquoteIdentifier(part).toLowerCase()).join('.');
            this.addContextLine(
                contextLineByTable, key,
                this.getStatementIndex(statementBoundaries, offset), kind,
                offset, this.getLineNumberAtIndex(searchableSql, offset)
            );
        };

        for (const { kind, pattern } of contextPatterns) {
            pattern.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(searchableSql)) !== null) {
                const rawQualified = match[1];
                const tableIndex = match.index + match[0].lastIndexOf(rawQualified)
                    + rawQualified.lastIndexOf(rawQualified.match(identifierParts)?.slice(-1)[0] || rawQualified);
                record(rawQualified, kind, tableIndex);
            }
        }

        // Commas in SELECT lists and function calls are not table references.
        // Track FROM-list state at each parenthesis level in one pass so wide
        // comma lists remain linear to index.
        const fromList = [false];
        const commaTable = new RegExp(`\\s*(${qualifiedIdentifier})(?![\\w$#@])`, 'y');
        for (let index = 0; index < searchableSql.length;) {
            const ch = searchableSql[index];
            if (ch === '"' || ch === '`' || ch === '[') {
                const close = ch === '[' ? ']' : ch;
                index++;
                while (index < searchableSql.length) {
                    if (searchableSql[index] === close) {
                        if (searchableSql[index + 1] === close) { index += 2; continue; }
                        index++;
                        break;
                    }
                    index++;
                }
                continue;
            }
            if (ch === '(') { fromList.push(false); index++; continue; }
            if (ch === ')') { if (fromList.length > 1) { fromList.pop(); } index++; continue; }
            if (ch === ';') { fromList.length = 1; fromList[0] = false; index++; continue; }
            if (/[A-Za-z_]/.test(ch)) {
                const start = index++;
                while (index < searchableSql.length && /[\w$#@]/.test(searchableSql[index])) { index++; }
                const word = searchableSql.slice(start, index).toUpperCase();
                if (word === 'FROM' || word === 'USING') {
                    fromList[fromList.length - 1] = true;
                } else if (/^(?:SELECT|WHERE|GROUP|HAVING|ORDER|LIMIT|QUALIFY|UNION|INTERSECT|EXCEPT|MINUS|RETURNING|VALUES|SET)$/.test(word)) {
                    fromList[fromList.length - 1] = false;
                }
                continue;
            }
            if (ch === ',' && fromList[fromList.length - 1]) {
                commaTable.lastIndex = index + 1;
                const match = commaTable.exec(searchableSql);
                if (match) {
                    const rawQualified = match[1];
                    const lastPart = rawQualified.match(identifierParts)?.slice(-1)[0] || rawQualified;
                    const tableIndex = match.index + match[0].lastIndexOf(rawQualified)
                        + rawQualified.lastIndexOf(lastPart);
                    record(rawQualified, 'select', tableIndex);
                }
            }
            index++;
        }

        for (const byStatement of contextLineByTable.values()) {
            for (const byKind of byStatement.values()) {
                for (const occurrences of byKind.values()) {
                    occurrences.sort((a, b) => a.offset - b.offset);
                }
            }
        }

        fallbackPattern.lastIndex = 0;
        let tokenMatch: RegExpExecArray | null;
        while ((tokenMatch = fallbackPattern.exec(searchableSql)) !== null) {
            this.addTableLine(
                fallbackLineByTable,
                tokenMatch[1],
                this.getStatementIndex(statementBoundaries, tokenMatch.index),
                this.getLineNumberAtIndex(searchableSql, tokenMatch.index)
            );
        }

        return { sql, contextLineByTable, nextContextIndex: new Map(), fallbackLineByTable };
    }

    /**
     * Find line number where table is referenced in the correct SQL context.
     * 
     * This method fixes incorrect line number issues by:
     * 1. Searching for the table name in the correct SQL context (FROM, JOIN, INSERT INTO, UPDATE, DELETE FROM)
     *    instead of just any occurrence of the table name
     * 2. Skipping comment lines to avoid false matches
     * 3. Using word boundaries to prevent partial matches
     * 
     * Previous issues:
     * - Matched first occurrence of table name anywhere (including comments or wrong contexts)
     * - Could match table name in comments (e.g., "-- FROM employees")
     * - Could match table name in wrong contexts (e.g., column names containing the table name)
     * 
     * @param sql The original SQL content (with comments intact)
     * @param tableName The table name to find
     * @returns Line number (1-based) where the table is referenced, or 1 if not found
     */
    private findTableLine(
        sql: string,
        tableName: string,
        statementIndex: number,
        refType: ReferenceType,
        schema?: string,
        catalog?: string,
        locatedLine?: number
    ): number {
        const key = this.qualifiedLineLookupKey(tableName, schema, catalog);
        const lookup = this.getTableLineLookup(sql);
        const contextLines = lookup.contextLineByTable.get(key)?.get(statementIndex)?.get(refType);
        const cursorKey = `${key}|${statementIndex}|${refType}`;
        const nextIndex = lookup.nextContextIndex.get(cursorKey) || 0;
        if (contextLines && nextIndex < contextLines.length) {
            lookup.nextContextIndex.set(cursorKey, nextIndex + 1);
            return contextLines[nextIndex].line;
        }
        const fallbackLines = lookup.fallbackLineByTable.get(this.normalizeTableLineLookupKey(tableName));
        return locatedLine
            ?? fallbackLines?.get(statementIndex)
            ?? fallbackLines?.values().next().value
            ?? 1;
    }

    private isQuotedIdentifier(identifier: string | undefined): boolean {
        if (!identifier) {return false;}
        const trimmed = identifier.trim();
        return (trimmed.startsWith('"') && trimmed.endsWith('"'))
            || (trimmed.startsWith('`') && trimmed.endsWith('`'))
            || (trimmed.startsWith('[') && trimmed.endsWith(']'));
    }

    private unquoteIdentifier(identifier: string): string {
        const trimmed = identifier.trim();
        if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
            return trimmed.slice(1, -1).replace(/""/g, '"');
        }
        if (trimmed.startsWith('`') && trimmed.endsWith('`')) {
            return trimmed.slice(1, -1).replace(/``/g, '`');
        }
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            return trimmed.slice(1, -1).replace(/]]/g, ']');
        }
        return trimmed;
    }

    private identifierMatches(rawIdentifier: string | undefined, expected: string | undefined): boolean {
        if (!rawIdentifier || expected === undefined) {
            return rawIdentifier === undefined && expected === undefined;
        }
        const unquoted = this.unquoteIdentifier(rawIdentifier);
        return this.isQuotedIdentifier(rawIdentifier)
            ? unquoted === expected
            : unquoted.toLowerCase() === expected.toLowerCase();
    }

    private isTopLevelFromListPosition(sql: string, statementStart: number, position: number): boolean {
        let depth = 0;
        let fromListActive = false;
        const supportsBracketIdentifiers = this.supportsBracketIdentifiers();

        for (let index = statementStart; index < position;) {
            const char = sql[index];
            if (char === '"' || char === '`' || (supportsBracketIdentifiers && char === '[')) {
                const closing = char === '[' ? ']' : char;
                index++;
                while (index < position) {
                    if (sql[index] === closing) {
                        if (sql[index + 1] === closing) {
                            index += 2;
                            continue;
                        }
                        index++;
                        break;
                    }
                    index++;
                }
                continue;
            }
            if (char === '(') {
                depth++;
                index++;
                continue;
            }
            if (char === ')') {
                depth = Math.max(0, depth - 1);
                index++;
                continue;
            }
            if (depth === 0 && /[A-Za-z_]/.test(char)) {
                const start = index++;
                while (index < position && /[A-Za-z0-9_$#@]/.test(sql[index])) {
                    index++;
                }
                const keyword = sql.slice(start, index).toUpperCase();
                if (keyword === 'FROM') {
                    fromListActive = true;
                } else if (['WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'QUALIFY', 'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING'].includes(keyword)) {
                    fromListActive = false;
                }
                continue;
            }
            index++;
        }

        return depth === 0 && fromListActive;
    }

    /**
     * Backslash escapes only exist in some dialects. Elsewhere `'\'` is a
     * complete literal; treating it as an escape flips string parity and masks
     * every later reference in the file.
     */
    private supportsBackslashEscapes(): boolean {
        return dialectSupportsBackslashEscapes(this._activeDialect);
    }

    private supportsDollarQuotes(): boolean {
        return this._activeDialect !== 'MySQL' && this._activeDialect !== 'MariaDB';
    }

    private getCommentMaskOptions(): StripSqlCommentsOptions {
        return {
            backslashEscapes: this.supportsBackslashEscapes(),
            dollarQuotes: this.supportsDollarQuotes(),
            nestedBlockComments: this._activeDialect !== 'MySQL' && this._activeDialect !== 'MariaDB',
            // In PostgreSQL `#` is XOR; masking it as a comment hid the rest of
            // the line, including table names and the statement's `;`.
            hashComments: dialectSupportsHashComments(this._activeDialect),
        };
    }

    /** Mask value literals while retaining delimited identifiers and offsets. */
    private maskSqlStringLiterals(sql: string): string {
        const backslashEscapes = this.supportsBackslashEscapes();
        const masked = sql.split('');
        const blankRange = (start: number, end: number): void => {
            for (let index = start; index < end; index++) {
                if (masked[index] !== '\n' && masked[index] !== '\r') {
                    masked[index] = ' ';
                }
            }
        };

        for (let index = 0; index < sql.length;) {
            if (sql[index] === "'") {
                const escapesAllowed = quotedStringAllowsBackslashEscapes(sql, index, backslashEscapes);
                const start = index++;
                while (index < sql.length) {
                    if (sql[index] === "'" && sql[index + 1] === "'") {
                        index += 2;
                    } else if (sql[index] === "'") {
                        index++;
                        break;
                    } else if (escapesAllowed && sql[index] === '\\' && index + 1 < sql.length) {
                        index += 2;
                    } else {
                        index++;
                    }
                }
                blankRange(start, index);
                continue;
            }

            if (this.supportsDollarQuotes() && sql[index] === '$') {
                const delimiter = getDollarQuoteDelimiterAt(sql, index);
                if (delimiter) {
                    const start = index;
                    const close = sql.indexOf(delimiter, index + delimiter.length);
                    index = close === -1 ? sql.length : close + delimiter.length;
                    blankRange(start, index);
                    continue;
                }
            }
            index++;
        }

        return masked.join('');
    }

    /**
     * Extract a MERGE statement's sources by parsing its CTEs, USING source and
     * ON/WHEN subqueries as one SELECT. Returns false when that SELECT does not parse.
     */
    private extractMergeSources(
        sql: string,
        start: number,
        end: number,
        parts: MergeStatementParts,
        filePath: string,
        dbDialect: string,
        references: TableReference[],
        statementIndex: number
    ): boolean {
        const statementSql = sql.slice(start, end);
        const referenceStart = references.length;
        try {
            const ast = parseWorkspaceStatement(this.parser, buildMergeSourceQuery(statementSql, parts), dbDialect, this.backtickIdentifiers);
            const statements = (Array.isArray(ast) ? ast : [ast]).filter(Boolean) as AstStatement[];
            if (!parts.sourceIsQuery) {
                // Read at the known source offset; quoted names may contain spaces or dots.
                const sourceStart = start + parts.sourceStart;
                const sourceSql = this.locationSearchSql.slice(sourceStart, start + parts.sourceEnd);
                const identifier = REFERENCE_SQL_IDENTIFIER_PATTERN;
                const match = new RegExp(`^(${identifier})(?:\\s*\\.\\s*(${identifier}))?(?:\\s*\\.\\s*(${identifier}))?`).exec(sourceSql);
                if (match) {
                    const location: TableReferenceLocation = {
                        charIndex: sourceStart,
                        lineNumber: this.getLineNumberAtIndex(sql, sourceStart),
                        nameQuoted: this.isQuotedIdentifier(match[3] || match[2] || match[1]),
                        schemaQuoted: this.isQuotedIdentifier(match[3] ? match[2] : match[2] ? match[1] : undefined),
                        catalogQuoted: this.isQuotedIdentifier(match[3] ? match[1] : undefined),
                    };
                    for (const stmt of statements) {
                        const source = Array.isArray(stmt.from) ? stmt.from[0] : stmt.from;
                        if (source) { this.mergeSourceLocations.set(source, location); }
                    }
                }
            }
            for (const stmt of statements) {
                this.extractFromStatement(stmt, filePath, sql, references, this.createAliasMap(), 0, statementIndex);
            }
        } catch {
            references.length = referenceStart;
            return false;
        }
        return true;
    }

    private extractMergeWithRegex(
        sql: string,
        filePath: string,
        structuredStatements: Set<number> = new Set(),
        scopedCteNames: Map<number, Set<string>> = new Map()
    ): TableReference[] {
        const references: TableReference[] = [];
        const cacheHit = this.locationSearchSource === sql;
        const searchableSql = cacheHit
            ? this.locationSearchSql
            : this.maskSqlStringLiterals(maskSqlCommentsPreservingPositions(sql, this.getCommentMaskOptions()));
        const statementBoundaries = cacheHit
            ? this.locationStatementBoundaries
            : this.getStatementBoundaries(searchableSql);
        const qualifiedPattern = `(${REFERENCE_SQL_IDENTIFIER_PATTERN})`
            + `(?:\\s*\\.\\s*(${REFERENCE_SQL_IDENTIFIER_PATTERN}))?`
            + `(?:\\s*\\.\\s*(${REFERENCE_SQL_IDENTIFIER_PATTERN}))?`;
        const parts = (match: RegExpExecArray): {
            rawName: string; rawSchema?: string; rawCatalog?: string;
        } => ({
            rawCatalog: match[3] ? match[1] : undefined,
            rawSchema: match[3] ? match[2] : (match[2] ? match[1] : undefined),
            rawName: match[3] || match[2] || match[1],
        });
        const targetRegex = new RegExp(
            `\\bMERGE(?:\\s+WITH\\s+SCHEMA\\s+EVOLUTION)?(?:\\s+INTO)?\\s+${qualifiedPattern}`,
            'iy'
        );
        const embeddedUsingRegex = new RegExp(`\\s+(?:(?:AS\\s+)?${REFERENCE_SQL_IDENTIFIER_PATTERN}\\s+)?USING\\b`, 'iy');
        const sourceRegex = new RegExp(qualifiedPattern, 'iy');
        for (let statementIndex = 0; statementIndex < statementBoundaries.length; statementIndex++) {
            const start = statementBoundaries[statementIndex];
            const statement = searchableSql.slice(start, statementBoundaries[statementIndex + 1]);
            if (!/\bMERGE\b/i.test(statement)) { continue; }
            const masked = maskSqlCommentsPreservingPositions(statement, { ...this.getCommentMaskOptions(), maskQuotedText: true });
            const mergeStart = findMergeStart(masked);
            targetRegex.lastIndex = mergeStart ?? 0;
            let match = mergeStart === null ? null : targetRegex.exec(statement);
            let sourceOffset: number | undefined;
            if (mergeStart === null) {
                // A procedure body, IF branch or previous unterminated statement
                // may precede MERGE. Require its USING header to distinguish it
                // from a column named MERGE in the preceding SQL.
                for (const keyword of masked.matchAll(/(?<![\w.$@:#])\bMERGE\b/gi)) {
                    targetRegex.lastIndex = keyword.index;
                    const candidate = targetRegex.exec(statement);
                    if (!candidate) { continue; }
                    const { rawName } = parts(candidate);
                    if (!this.isQuotedIdentifier(rawName) && this.isReservedWord(rawName)) { continue; }
                    let targetEnd = targetRegex.lastIndex;
                    const hint = /^\s*WITH\s*\(/i.exec(masked.slice(targetEnd));
                    if (hint) {
                        const close = this.findMatchingParen(masked, targetEnd + hint[0].length - 1);
                        if (close === -1) { continue; }
                        targetEnd = close + 1;
                    }
                    embeddedUsingRegex.lastIndex = targetEnd;
                    if (!embeddedUsingRegex.test(statement)) { continue; }
                    match = candidate;
                    sourceOffset = embeddedUsingRegex.lastIndex;
                    break;
                }
            }
            if (!match) { continue; }
            const { rawName, rawSchema, rawCatalog } = parts(match);
            const tableName = this.unquoteIdentifier(rawName);
            references.push({
                tableName,
                schema: rawSchema ? this.unquoteIdentifier(rawSchema) : undefined,
                catalog: rawCatalog ? this.unquoteIdentifier(rawCatalog) : undefined,
                nameQuoted: this.isQuotedIdentifier(rawName),
                schemaQuoted: this.isQuotedIdentifier(rawSchema),
                catalogQuoted: this.isQuotedIdentifier(rawCatalog),
                referenceType: 'merge',
                filePath,
                lineNumber: this.getLineNumberAtIndex(searchableSql, start + match.index),
                context: 'MERGE INTO',
                statementIndex,
            });
            if (structuredStatements.has(statementIndex)) { continue; }
            // Start after the target so USING inside a CTE or quoted target
            // cannot be mistaken for this statement's source clause.
            if (sourceOffset === undefined) {
                const using = /\bUSING\s+/i.exec(masked.slice(targetRegex.lastIndex));
                if (!using) { continue; }
                sourceOffset = targetRegex.lastIndex + using.index + using[0].trimEnd().length;
            }
            sourceRegex.lastIndex = sourceOffset;
            while (/\s/.test(statement[sourceRegex.lastIndex] ?? '')) { sourceRegex.lastIndex++; }
            const sourceMatch = sourceRegex.exec(statement);
            if (!sourceMatch) { continue; }
            const { rawName: sourceName, rawSchema: sourceSchema, rawCatalog: sourceCatalog } = parts(sourceMatch);
            const sourceTable = this.unquoteIdentifier(sourceName);
            // USING a CTE of the same statement reads the CTE, not a table.
            if (!sourceSchema && scopedCteNames.get(statementIndex)?.has(
                this.getIdentifierIdentity(sourceTable, this.isQuotedIdentifier(sourceName)))) {
                continue;
            }
            references.push({
                tableName: sourceTable,
                schema: sourceSchema ? this.unquoteIdentifier(sourceSchema) : undefined,
                catalog: sourceCatalog ? this.unquoteIdentifier(sourceCatalog) : undefined,
                nameQuoted: this.isQuotedIdentifier(sourceName),
                schemaQuoted: this.isQuotedIdentifier(sourceSchema),
                catalogQuoted: this.isQuotedIdentifier(sourceCatalog),
                referenceType: 'select',
                filePath,
                lineNumber: this.getLineNumberAtIndex(searchableSql, start + sourceMatch.index),
                context: 'MERGE USING',
                statementIndex,
            });
        }
        return references;
    }


    /**
     * Regex-based fallback for reference extraction
     */
    private extractWithRegex(sql: string, filePath: string): TableReference[] {
        const references: TableReference[] = [];
        const functionFromKeywords = ['extract', 'substring', 'trim', 'position'];

        // Strip comments to prevent false matches like "UPDATE without WHERE" in comments
        const sqlNoComments = this.maskSqlStringLiterals(maskSqlCommentsPreservingPositions(sql, this.getCommentMaskOptions()));

        const statementBoundaries = this.getStatementBoundaries(sqlNoComments);
        const lineStarts = [0];
        for (let index = 0; index < sqlNoComments.length; index++) {
            if (sqlNoComments[index] === '\n') {
                lineStarts.push(index + 1);
            }
        }

        // Helper to find statement index for a given character position
        // NOTE: charIndex should be from sqlNoComments (comment-stripped SQL) since
        // statementBoundaries are calculated from sqlNoComments. This is fine for statementIndex
        // (used for grouping), but NOT for line numbers (which must use original SQL).
        const getStatementIndex = (charIndex: number): number =>
            this.getStatementIndex(statementBoundaries, charIndex);

        const getLineNumber = (charIndex: number): number => {
            let low = 0;
            let high = lineStarts.length;
            while (low < high) {
                const middle = Math.floor((low + high) / 2);
                if (lineStarts[middle] <= charIndex) {
                    low = middle + 1;
                } else {
                    high = middle;
                }
            }
            return low;
        };

        const hasPriorTopLevelStatementVerb = (charIndex: number): boolean => {
            const statementIndex = getStatementIndex(charIndex);
            const statementStart = statementBoundaries[statementIndex] ?? 0;
            let depth = 0;
            const supportsBracketIdentifiers = this.supportsBracketIdentifiers();

            for (let index = statementStart; index < charIndex;) {
                const char = sqlNoComments[index];
                if (char === '"' || char === '`' || (supportsBracketIdentifiers && char === '[')) {
                    const closingQuote = char === '[' ? ']' : char;
                    index++;
                    while (index < charIndex) {
                        if (sqlNoComments[index] === closingQuote) {
                            if (sqlNoComments[index + 1] === closingQuote) {
                                index += 2;
                                continue;
                            }
                            index++;
                            break;
                        }
                        index++;
                    }
                    continue;
                }
                if (char === '(') {
                    depth++;
                    index++;
                    continue;
                }
                if (char === ')') {
                    depth = Math.max(0, depth - 1);
                    index++;
                    continue;
                }
                if (depth === 0 && /[A-Za-z_]/.test(char)) {
                    const tokenStart = index++;
                    while (index < charIndex && /[A-Za-z0-9_$#@]/.test(sqlNoComments[index])) {
                        index++;
                    }
                    const token = sqlNoComments.slice(tokenStart, index).toUpperCase();
                    if (['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(token)) {
                        return true;
                    }
                    continue;
                }
                index++;
            }

            return false;
        };

        const isFunctionFrom = (matchIndex: number): boolean => {
            // matchIndex comes from regex matches against sqlNoComments, so line slicing
            // must use sqlNoComments too. Mixing with original SQL causes index drift.
            const lineStart = sqlNoComments.lastIndexOf('\n', matchIndex) + 1;
            const lineEnd = sqlNoComments.indexOf('\n', matchIndex);
            const end = lineEnd === -1 ? sqlNoComments.length : lineEnd;
            const line = sqlNoComments.slice(lineStart, end);
            const fromPos = matchIndex - lineStart;
            const lowerLine = line.toLowerCase();

            for (const fn of functionFromKeywords) {
                const fnIndex = lowerLine.lastIndexOf(fn, fromPos);
                if (fnIndex === -1) {continue;}
                const parenIndex = lowerLine.indexOf('(', fnIndex + fn.length);
                if (parenIndex === -1 || parenIndex > fromPos) {continue;}
                const closeParenIndex = lowerLine.indexOf(')', parenIndex + 1);
                if (closeParenIndex !== -1 && closeParenIndex < fromPos) {continue;}
                return true;
            }

            return false;
        };

        const qualifiedTablePattern =
            `(${REFERENCE_SQL_IDENTIFIER_PATTERN})`
                + (this._activeDialect === 'TransactSQL'
                    ? `(?:\\s*\\.\\s*(${REFERENCE_SQL_IDENTIFIER_PATTERN})?)?`
                    : `(?:\\s*\\.\\s*(${REFERENCE_SQL_IDENTIFIER_PATTERN}))?`)
                + `(?:\\s*\\.\\s*(${REFERENCE_SQL_IDENTIFIER_PATTERN}))?`;
        /**
         * Record one table match. `baseIndex` is added to `match.index` when the
         * pattern ran over a slice of sqlNoComments (e.g. a DELETE ... USING list).
         */
        const pushTableMatch = (
            match: RegExpExecArray,
            baseIndex: number,
            referenceType: ReferenceType,
            context: string,
            hasAlias: boolean
        ): void => {
            const matchIndex = baseIndex + match.index;
            const rawCatalog = match[3] ? match[1] : undefined;
            const rawSchema = match[3] ? match[2] : (match[2] ? match[1] : undefined);
            const rawName = match[3] || match[2] || match[1];
            const tableName = this.unquoteIdentifier(rawName);
            const nameQuoted = this.isQuotedIdentifier(rawName);
            if (this.isReservedWord(tableName) && !nameQuoted) {
                return;
            }
            const schema = rawSchema ? this.unquoteIdentifier(rawSchema) : undefined;
            const catalog = rawCatalog ? this.unquoteIdentifier(rawCatalog) : undefined;
            const statementIndex = getStatementIndex(matchIndex);
            // The fallback regex runs against a position-preserving mask, so the
            // captured identifier already provides its exact source location.
            // Re-searching the complete SQL for every match made this path O(n²).
            const aliasOffset = hasAlias && match[4]
                ? match[0].lastIndexOf(match[4])
                : match[0].length;
            const tableOffset = match[0].lastIndexOf(rawName, Math.max(0, aliasOffset - 1));
            const tableIndex = matchIndex + Math.max(0, tableOffset);
            references.push({
                tableName,
                alias: hasAlias ? match[4] : undefined,
                schema,
                catalog,
                nameQuoted,
                schemaQuoted: this.isQuotedIdentifier(rawSchema),
                catalogQuoted: this.isQuotedIdentifier(rawCatalog),
                referenceType,
                filePath,
                lineNumber: getLineNumber(tableIndex),
                context,
                statementIndex,
            });
        };

        const appendMatches = (
            pattern: RegExp,
            referenceType: ReferenceType,
            context: string,
            hasAlias: boolean,
            skipFunctionFrom = false
        ): void => {
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(sqlNoComments)) !== null) {
                if (skipFunctionFrom && isFunctionFrom(match.index)) {
                    continue;
                }
                if (referenceType === 'update' && hasPriorTopLevelStatementVerb(match.index)) {
                    continue;
                }
                pushTableMatch(match, 0, referenceType, context, hasAlias);
            }
        };

        appendMatches(
            // `DELETE FROM t` is the delete target (recorded below), not a read.
            new RegExp(`(?<!\\bDELETE\\s+)\\bFROM\\s+${qualifiedTablePattern}(?:\\s+(?:AS\\s+)?([A-Za-z_][\\w$#@]*))?`, 'gi'),
            'select',
            'FROM',
            true,
            true
        );
        appendMatches(
            new RegExp(`\\b(?:INNER|LEFT|RIGHT|FULL|CROSS|OUTER)?\\s*JOIN\\s+${qualifiedTablePattern}(?:\\s+(?:AS\\s+)?([A-Za-z_][\\w$#@]*))?`, 'gi'),
            'join',
            'JOIN',
            true
        );
        appendMatches(new RegExp(`\\bINSERT\\s+INTO\\s+${qualifiedTablePattern}`, 'gi'), 'insert', 'INSERT INTO', false);
        appendMatches(new RegExp(`\\bUPDATE\\s+${qualifiedTablePattern}`, 'gi'), 'update', 'UPDATE', false);
        appendMatches(new RegExp(`\\bDELETE\\s+FROM\\s+${qualifiedTablePattern}`, 'gi'), 'delete', 'DELETE FROM', false);

        // PostgreSQL `DELETE FROM t USING a, b WHERE ...`: every USING entry
        // is a read source. The AST parser rejects this form, so without this
        // the fallback dropped the source tables entirely.
        const deleteUsingPattern = new RegExp(
            `\\bDELETE\\s+FROM\\s+${qualifiedTablePattern}(?:\\s+(?:AS\\s+)?[A-Za-z_][\\w$#@]*)?\\s+USING\\s+`,
            'gi'
        );
        let usingMatch: RegExpExecArray | null;
        while ((usingMatch = deleteUsingPattern.exec(sqlNoComments)) !== null) {
            const listStart = usingMatch.index + usingMatch[0].length;
            const remainder = sqlNoComments.slice(listStart);
            const clauseEnd = /\b(?:WHERE|RETURNING)\b|;/i.exec(remainder);
            const listText = remainder.slice(0, clauseEnd ? clauseEnd.index : remainder.length);
            const itemPattern = new RegExp(
                `(?:^|,)\\s*${qualifiedTablePattern}(?:\\s+(?:AS\\s+)?([A-Za-z_][\\w$#@]*))?`,
                'gi'
            );
            let itemMatch: RegExpExecArray | null;
            while ((itemMatch = itemPattern.exec(listText)) !== null) {
                pushTableMatch(itemMatch, listStart, 'select', 'USING', true);
            }
        }

        return references;
    }

    /**
     * Find table reference location in original SQL (not comment-stripped).
     * Searches for the table name in the correct SQL context and returns both line number and char index.
     * 
     * This fixes the bug where match.index from sqlNoComments was used with getLineNumberAtIndex(originalSql, ...)
     * causing character index misalignment and wrong line numbers.
     * 
     * @param sql The original SQL content (with comments intact)
     * @param tableName The table name to find
     * @param context The SQL context ('FROM', 'JOIN', 'INSERT INTO', 'UPDATE', 'DELETE FROM')
     * @param schema Optional schema name
     * @returns Object with lineNumber (1-based) and charIndex (0-based), or null if not found
     */
    private findTableReferenceLocation(
        sql: string,
        tableName: string,
        context: string,
        schema?: string,
        statementIndex: number = 0,
        catalog?: string
    ): TableReferenceLocation | null {
        const identifierPattern = (identifier: string): string => {
            const escaped = escapeRegex(identifier);
            const doubleQuoted = escapeRegex(identifier.replace(/"/g, '""'));
            const backtickQuoted = escapeRegex(identifier.replace(/`/g, '``'));
            const bracketQuoted = escapeRegex(identifier.replace(/]/g, ']]'));
            return `(?:"${doubleQuoted}"|\`${backtickQuoted}\`|\\[${bracketQuoted}\\]|${escaped})`;
        };
        const tablePart = `(?<table>${identifierPattern(tableName)})`;
        const catalogPart = catalog
            ? `(?<catalog>${identifierPattern(catalog)})\\s*\\.\\s*`
            : '';
        const schemaPart = schema
            ? `(?<schema>${identifierPattern(schema)})\\s*\\.\\s*`
            : catalog
                ? ''
                : `(?:(?<schema>${REFERENCE_SQL_IDENTIFIER_PATTERN})\\s*\\.\\s*)?`;
        const qualifiedTablePart = `${catalogPart}${schemaPart}${tablePart}`;
        const cacheHit = this.locationSearchSource === sql;
        const searchableSql = cacheHit
            ? this.locationSearchSql
            : this.maskSqlStringLiterals(maskSqlCommentsPreservingPositions(sql, this.getCommentMaskOptions()));
        const statementBoundaries = cacheHit
            ? this.locationStatementBoundaries
            : this.getStatementBoundaries(searchableSql);
        
        let pattern: RegExp;
        switch (context) {
            case 'FROM':
                pattern = new RegExp(`(?:\\bFROM\\s+|,\\s*)${qualifiedTablePart}(?![\\w$#@])`, 'gi');
                break;
            case 'JOIN':
                pattern = new RegExp(`\\b(?:INNER|LEFT|RIGHT|FULL|CROSS|OUTER)?\\s*JOIN\\s+${qualifiedTablePart}(?![\\w$#@])`, 'gi');
                break;
            case 'INSERT INTO':
                pattern = new RegExp(`\\bINSERT\\s+INTO\\s+${qualifiedTablePart}(?![\\w$#@])`, 'gi');
                break;
            case 'UPDATE':
                pattern = new RegExp(`\\bUPDATE\\s+${qualifiedTablePart}(?![\\w$#@])`, 'gi');
                break;
            case 'DELETE FROM':
                pattern = new RegExp(`\\bDELETE\\s+FROM\\s+${qualifiedTablePart}(?![\\w$#@])`, 'gi');
                break;
            default:
                return null;
        }

        // Matches cannot span an unquoted `;`, so scanning can start at the
        // requested statement and stop once matches move past it instead of
        // rescanning the whole file for every reference.
        pattern.lastIndex = statementBoundaries[statementIndex] ?? 0;
        let m: RegExpExecArray | null;
        while ((m = pattern.exec(searchableSql)) !== null) {
            const rawTable = m.groups?.table || tableName;
            const rawSchema = m.groups?.schema;
            const rawCatalog = m.groups?.catalog;
            const tableOffset = m[0].lastIndexOf(rawTable);
            const tableIndex = m.index + Math.max(0, tableOffset);
            const matchStatementIndex = this.getStatementIndex(statementBoundaries, tableIndex);
            if (matchStatementIndex > statementIndex) {
                break;
            }
            const statementStart = statementBoundaries[matchStatementIndex] ?? 0;
            const isCommaFromEntry = context === 'FROM' && m[0].trimStart().startsWith(',');
            if (matchStatementIndex === statementIndex
                && (!isCommaFromEntry || this.isTopLevelFromListPosition(searchableSql, statementStart, m.index))
                && this.identifierMatches(rawTable, tableName)
                && this.identifierMatches(rawSchema, schema)
                && this.identifierMatches(rawCatalog, catalog)) {
                const lineNum = this.getLineNumberAtIndex(searchableSql, tableIndex);
                return {
                    lineNumber: lineNum,
                    charIndex: tableIndex,
                    nameQuoted: this.isQuotedIdentifier(rawTable),
                    schemaQuoted: this.isQuotedIdentifier(rawSchema),
                    catalogQuoted: this.isQuotedIdentifier(rawCatalog),
                };
            }
        }

        return null;
    }

    /**
     * Get line number at character index.
     * 
     * IMPORTANT: The charIndex must be from the SAME sql string passed to this method.
     * Do NOT use charIndex from a comment-stripped or modified version of the SQL
     * with the original SQL string, as this will cause incorrect line numbers.
     * 
     * @param sql The SQL string to search in
     * @param charIndex Character index (0-based) in the sql string
     * @returns Line number (1-based) where the character index falls
     */
    private getLineNumberAtIndex(sql: string, charIndex: number): number {
        return this.offsets.lineNumberAt(sql, charIndex);
    }

    /**
     * Extract columns used from a specific table in a statement
     */
    private extractColumnsFromTable(
        tableItem: AstTableRef,
        stmt: AstStatement,
        _aliasMap: AliasMap
    ): ColumnReference[] {
        if (!stmt || !this.options.extractColumns) {
            return [];
        }

        const tableName = this.getTableNameFromItem(tableItem);
        const tableAlias = typeof tableItem.as === 'string' ? tableItem.as : undefined;

        let tableAliases = this.statementAliasMaps.get(stmt);
        if (!tableAliases) {
            tableAliases = this.columnExtractor.buildAliasMap(stmt);
            this.statementAliasMaps.set(stmt, tableAliases);
        }

        // Apply this table's alias only for this call, then restore, so each
        // FROM item sees exactly the map a fresh buildAliasMap() + set() gave it.
        if (!tableAlias || !tableName) {
            return this.collectColumnsForTable(stmt, tableName, tableAlias, tableAliases);
        }
        const hadAlias = tableAliases.has(tableAlias);
        const previousTarget = tableAliases.get(tableAlias);
        tableAliases.set(tableAlias, tableName);
        try {
            return this.collectColumnsForTable(stmt, tableName, tableAlias, tableAliases);
        } finally {
            if (hadAlias) {
                tableAliases.set(tableAlias, previousTarget as string);
            } else {
                tableAliases.delete(tableAlias);
            }
        }
    }

    private collectColumnsForTable(
        stmt: AstStatement,
        tableName: string | undefined,
        tableAlias: string | undefined,
        tableAliases: Map<string, string>
    ): ColumnReference[] {
        const columns: ColumnReference[] = [];

        // Extract columns from SELECT clause
        if (stmt.columns && Array.isArray(stmt.columns)) {
            for (const col of stmt.columns) {
                if (typeof col === 'string' || !col.expr) {continue;}
                const usedCols = this.extractColumnsFromExpression(col.expr as AstExpression, tableAliases, 'select');
                for (const usedCol of usedCols) {
                    if (this.isColumnFromTable(usedCol, tableName || undefined, tableAlias || undefined, tableAliases)) {
                        columns.push(usedCol);
                    }
                }
            }
        }

        // Extract columns from WHERE clause
        if (stmt.where) {
            const whereCols = this.extractColumnsFromExpression(stmt.where, tableAliases, 'where');
            for (const col of whereCols) {
                if (this.isColumnFromTable(col, tableName, tableAlias, tableAliases)) {
                    columns.push(col);
                }
            }
        }

        // Extract columns from JOIN conditions
        if (stmt.join) {
            for (const join of stmt.join) {
                if (join.on) {
                    const joinCols = this.extractColumnsFromExpression(join.on, tableAliases, 'join');
                    for (const col of joinCols) {
                        if (this.isColumnFromTable(col, tableName, tableAlias, tableAliases)) {
                            columns.push(col);
                        }
                    }
                }
            }
        }

        // Extract columns from GROUP BY
        if (stmt.groupby) {
            const groupCols = this.columnExtractor.extractUsedColumns(stmt, 'group');
            for (const col of groupCols) {
                if (this.isColumnFromTable(col, tableName, tableAlias, tableAliases)) {
                    columns.push(col);
                }
            }
        }

        // Extract columns from HAVING
        if (stmt.having) {
            const havingCols = this.columnExtractor.extractUsedColumns({ having: stmt.having }, 'having');
            for (const col of havingCols) {
                if (this.isColumnFromTable(col, tableName, tableAlias, tableAliases)) {
                    columns.push(col);
                }
            }
        }

        // Extract columns from ORDER BY
        if (stmt.orderby) {
            const orderCols = this.columnExtractor.extractUsedColumns({ orderby: stmt.orderby }, 'order');
            for (const col of orderCols) {
                if (this.isColumnFromTable(col, tableName, tableAlias, tableAliases)) {
                    columns.push(col);
                }
            }
        }

        // Deduplicate columns
        return this.deduplicateColumns(columns);
    }

    /**
     * Extract columns from an expression
     */
    private extractColumnsFromExpression(
        expr: AstExpression,
        tableAliases: Map<string, string>,
        context: ColumnUsageContext
    ): ColumnReference[] {
        if (!expr) {return [];}

        const columns: ColumnReference[] = [];

        if (expr.type === 'column_ref') {
            const columnName = expr.column || expr.value;
            if (columnName) {
                columns.push({
                    columnName,
                    tableName: expr.table ? this.getTableNameFromItem(expr.table) : undefined,
                    tableAlias: expr.table?.alias || expr.table,
                    usedIn: context,
                    lineNumber: 0
                });
            }
        } else if (expr.type === 'binary_expr') {
            columns.push(...this.extractColumnsFromExpression(expr.left, tableAliases, context));
            columns.push(...this.extractColumnsFromExpression(expr.right, tableAliases, context));
        } else if (expr.type === 'function' || expr.type === 'aggr_func') {
            if (expr.args && expr.args.expr) {
                const args = Array.isArray(expr.args.expr) ? expr.args.expr : [expr.args.expr];
                for (const arg of args) {
                    columns.push(...this.extractColumnsFromExpression(arg, tableAliases, context));
                }
            }
        }

        return columns;
    }

    /**
     * Check if a column reference belongs to a specific table
     */
    private isColumnFromTable(
        col: ColumnReference,
        tableName: string | undefined,
        tableAlias: string | undefined,
        tableAliases: Map<string, string>
    ): boolean {
        if (!tableName) {return true;} // If no table specified, include all columns

        // An explicit alias identifies one FROM item, even when several items
        // resolve to the same physical table (for example a self-join).
        if (col.tableAlias && tableAliases.has(col.tableAlias)) {
            return col.tableAlias === tableAlias;
        }
        if (col.tableName && tableAliases.has(col.tableName)) {
            return col.tableName === tableAlias;
        }

        // Check if column explicitly references this table
        if (col.tableName === tableName) {
            return true;
        }

        // Check if column references this table's alias
        if (col.tableAlias === tableAlias) {
            return true;
        }

        // If column has no table qualifier, it might belong to this table
        if (!col.tableName && !col.tableAlias) {
            return true;
        }

        return false;
    }

    /**
     * Get table name from AST item
     */
    private getTableNameFromItem(item: AstTableIdentifier): string | undefined {
        if (!item) {return undefined;}
        if (typeof item === 'string') {return item;}

        if (item.table) {
            return this.getTableNameFromItem(item.table as AstTableIdentifier);
        }

        if (item.value) {
            return item.value;
        }

        return undefined;
    }

    /**
     * Deduplicate columns by name and context
     */
    private deduplicateColumns(columns: ColumnReference[]): ColumnReference[] {
        const seen = new Set<string>();
        return columns.filter(col => {
            const key = `${col.columnName}|${col.usedIn}`;
            if (seen.has(key)) {return false;}
            seen.add(key);
            return true;
        });
    }

    /**
     * Remove duplicate references and filter out SQL reserved words
     */
    private deduplicateReferences(references: TableReference[]): TableReference[] {
        const seen = new Set<string>();
        return references.filter(ref => {
            // Structured AST references and regex fallbacks have already applied
            // context-aware reserved-word filtering. Keep legal one-character
            // names and delimited reserved identifiers here.
            if (!ref.tableName) {
                return false;
            }

            if (this.isReservedWord(ref.tableName) && !ref.nameQuoted) {
                return false;
            }

            // Filter out names that are purely numeric
            if (/^\d+$/.test(ref.tableName) && !ref.nameQuoted) {
                return false;
            }

            const relationKey = getQualifiedKey(ref.tableName, ref.schema, ref);
            const key = `${relationKey}|${ref.referenceType}|${ref.statementIndex ?? 0}|${ref.lineNumber}`;
            if (seen.has(key)) {return false;}
            seen.add(key);
            return true;
        });
    }

    /**
     * Extract subquery aliases from UPDATE...FROM patterns using balanced parenthesis matching
     * More efficient than regex with large ranges that can cause catastrophic backtracking
     */
    private extractUpdateFromAliases(
        sql: string,
        addAlias: (name: string, charIndex: number) => void,
        reservedWords: Set<string>
    ): void {
        const statementBoundaries = this.getStatementBoundaries(sql);
        const updatePattern = /\bUPDATE\b/gi;
        let updateMatch: RegExpExecArray | null;
        while ((updateMatch = updatePattern.exec(sql)) !== null) {
            const updateIndex = updateMatch.index;
            const statementIndex = this.getStatementIndex(statementBoundaries, updateIndex);
            const statementEnd = statementBoundaries[statementIndex + 1] ?? sql.length;
            const fromPattern = /\bFROM\b/gi;
            fromPattern.lastIndex = updateIndex + updateMatch[0].length;
            const fromMatch = fromPattern.exec(sql);
            if (!fromMatch || fromMatch.index >= statementEnd) {
                continue;
            }
            const fromIndex = fromMatch.index;

            // This helper is specifically for UPDATE ... FROM (subquery) alias
            // declarations. Do not borrow a parenthesis from a later expression.
            const openParenIndex = sql.indexOf('(', fromIndex + fromMatch[0].length);
            if (openParenIndex === -1 || openParenIndex >= statementEnd
                || !/^\s*$/.test(sql.slice(fromIndex + fromMatch[0].length, openParenIndex))) {
                continue;
            }

            // Find the matching closing paren using balanced counting
            let parenCount = 0;
            let closeParenIndex = -1;
            for (let i = openParenIndex; i < statementEnd; i++) {
                if (sql[i] === '(') {parenCount++;}
                else if (sql[i] === ')') {
                    parenCount--;
                    if (parenCount === 0) {
                        closeParenIndex = i;
                        break;
                    }
                }
            }

            if (closeParenIndex !== -1) {
                // Check for alias after the closing paren. SQL allows both
                // "AS alias" and bare "alias" forms.
                const afterParen = sql.substring(closeParenIndex + 1, closeParenIndex + 50).trim();
                const aliasMatch = afterParen.match(/^(?:AS\s+)?(\w+)/i);
                if (aliasMatch) {
                    const aliasName = aliasMatch[1].toLowerCase();
                    if (!reservedWords.has(aliasName)) {
                        addAlias(aliasName, updateIndex);
                    }
                }
            }
        }
    }
}
