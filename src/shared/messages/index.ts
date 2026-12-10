// Barrel re-export for typed message protocols

export type {
    SqlFlowWebviewMessage,
    SqlFlowHostMessage
} from './sqlFlowMessages';

export type {
    WorkspaceWebviewMessage,
    WorkspaceHostMessage,
    ImpactEntry,
    ImpactReportResult,
    WorkspaceUxMetricMetadata
} from './workspaceMessages';

export type {
    WorkspaceRequestId,
    WorkspaceRecoveryReason
} from './workspaceViewState';
