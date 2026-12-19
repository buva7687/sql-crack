// Shared utilities and constants
// Re-export all shared modules for convenient importing

export {
    getReferenceTypeColor,
    getWorkspaceNodeColor
} from './theme';

export {
    escapeRegex,
    safeString,
    truncateCodePoints,
    stripSqlComments,
    maskSqlCommentsPreservingPositions,
    blankPostgresOnly,
    isPostgresJsonPathOperatorAt,
    dialectSupportsHashComments,
    dialectSupportsBackslashEscapes,
    quotedStringAllowsBackslashEscapes,
    getDollarQuoteDelimiterAt,
    getDollarQuotedTokenEnd
} from './stringUtils';
export type { StripSqlCommentsOptions } from './stringUtils';
export {
    ALL_CANONICAL_DIALECTS,
    DEFAULT_AGNOSTIC_LEXING,
    DIALECT_PROFILES,
    getDialectLexingOptions,
    getDialectProfile,
} from './dialectProfile';
export type { CanonicalDialect, DialectLexingProfile, DialectProfile } from './dialectProfile';
export { astifySql, getDeclarationQuery, unwrapIdentifierValue } from './astUtils';
export { isLambdaParameterRef } from './lambdaParameters';
export { getQueryScopeOffsets, visitQueryScopes } from './queryScopes';
export { containsDataStatement, getSqlServerProcedureBodyStart, splitSqlServerSessionStatements, maskSqlServerSessionStatements } from './sqlScripts';
export { getAstIdentifier, getColumnQualifier, getProjectionIdentifier, getRelationIdentifiers, getSqlIdentifierKey, getSqlRelationIdentifiers, getStarQualifier, tokenizeSqlIdentifiers } from './sqlIdentifiers';
export type { SqlIdentifier } from './sqlIdentifiers';
export { getSetOperationTree } from './setOperations';
export type { SetOperationTree } from './setOperations';
export { TextOffsetIndex, countStartsAtOrBefore } from './textOffsets';

export { ICONS, getWorkspaceNodeIcon } from './icons';

export { Z_INDEX } from './zIndex';
