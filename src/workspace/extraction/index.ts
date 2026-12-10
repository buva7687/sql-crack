// Extraction Module - Exports all extraction functionality

// Types
export type {
    ColumnInfo,
    ForeignKeyRef,
    SchemaDefinition,
    TableReference,
    ReferenceType,
    FileAnalysis,
    SqlDialect,
    ColumnDefinition
} from './types';

// Constants
export { DEFAULT_EXTRACTION_OPTIONS } from './types';

// Utility functions
export { toColumnDefinition, toColumnInfo } from './types';

// Extractors
export { SchemaExtractor } from './schemaExtractor';
export { ReferenceExtractor } from './referenceExtractor';
export { compactQueryAnalysis } from './compactQuery';
