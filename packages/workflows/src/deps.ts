/**
 * Workflow dependency injection types.
 *
 * Defines narrow interfaces for what the workflow engine needs from external systems.
 * Callers in @archon/core satisfy these structurally -- no adapter wrappers needed.
 *
 * Provider types are imported directly from @archon/providers/types (contract layer).
 * No more mirror copies -- single source of truth for IAgentProvider, MessageChunk, etc.
 */
import type { IWorkflowStore } from './store';
import type { ModelReasoningEffort, WebSearchMode } from './schemas';
import type { RunAuthorityPolicy } from './schemas/workflow';
import type { FrozenSpecSource } from './reliability/run-authority';
import type {
  IAgentProvider,
  MessageChunk,
  TokenUsage,
  SendQueryOptions,
  NodeConfig,
  ProviderDefaultsMap,
  ProviderCapabilities,
} from '@archon/providers/types';

// Re-export provider types so existing workflow engine consumers don't break
export type {
  IAgentProvider,
  MessageChunk,
  TokenUsage,
  SendQueryOptions,
  NodeConfig,
  ProviderDefaultsMap,
  ProviderCapabilities,
};

// Backwards compat alias -- deprecated, prefer direct import from @archon/providers/types
export type WorkflowTokenUsage = TokenUsage;

// ---------------------------------------------------------------------------
// Platform-specific types (NOT mirrors -- unique to workflow engine)
// ---------------------------------------------------------------------------

export interface WorkflowMessageMetadata {
  category?:
    | 'tool_call_formatted'
    | 'workflow_status'
    | 'workflow_dispatch_status'
    | 'isolation_context'
    | 'workflow_result';
  segment?: 'new' | 'auto';
  workflowDispatch?: { workerConversationId: string; workflowName: string };
  workflowResult?: { workflowName: string; runId: string };
  /**
   * Inline action buttons for platforms that support them (Telegram).
   * Adapters that do not support inline buttons ignore this field.
   * callbackData is delivered back through the inbound message handler when tapped.
   */
  inlineButtons?: { text: string; callbackData: string }[];
}

// ---------------------------------------------------------------------------
// Narrow platform interface (subset of IPlatformAdapter)
// ---------------------------------------------------------------------------

export interface IWorkflowPlatform {
  sendMessage(
    conversationId: string,
    message: string,
    metadata?: WorkflowMessageMetadata
  ): Promise<void>;
  getStreamingMode(): 'stream' | 'batch';
  getPlatformType(): string;
  sendStructuredEvent?(conversationId: string, event: MessageChunk): Promise<void>;
  emitRetract?(conversationId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Narrow config interface (subset of MergedConfig)
// ---------------------------------------------------------------------------

export interface WorkflowConfig {
  /** Default assistant provider (validated against provider registry at runtime) */
  assistant: string;
  baseBranch?: string;
  docsPath?: string;
  envVars?: Record<string, string>;
  commands: { folder?: string };
  defaults?: {
    loadDefaultWorkflows?: boolean;
    loadDefaultCommands?: boolean;
  };
  // Intersection: generic map for community providers + typed built-in entries.
  // Built-ins are typed so executor/dag-executor get type-safe config access for
  // Claude settingSources, Codex reasoningEffort, etc. without casts.
  // Community providers use the generic [string] index signature.
  assistants: ProviderDefaultsMap & {
    claude: {
      model?: string;
      settingSources?: ('project' | 'user')[];
    };
    codex: {
      model?: string;
      modelReasoningEffort?: ModelReasoningEffort;
      webSearchMode?: WebSearchMode;
      additionalDirectories?: string[];
    };
  };
}

// ---------------------------------------------------------------------------
// Agent provider factory type
// ---------------------------------------------------------------------------

export type AgentProviderFactory = (provider: string) => IAgentProvider;

// ---------------------------------------------------------------------------
// WorkflowDeps -- the single injection point
// ---------------------------------------------------------------------------

export interface WorkflowDeps {
  /** Server-owned main-lane GitHub boundary; model/provider launchers never receive it. */
  runCredentialFreeBashNode?: (input: {
    nodeId: string;
    workflowRun: import('./schemas').WorkflowRun;
    cwd: string;
    artifactsDir: string;
    scriptFile: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    checkoutOutput: string;
  }) => Promise<{ stdout: string; stderr: string }>;
  store: IWorkflowStore;
  getAgentProvider: AgentProviderFactory;
  loadConfig: (cwd: string) => Promise<WorkflowConfig>;
  freezeWorkOrderSource?: (
    policy: RunAuthorityPolicy,
    userMessage: string
  ) => Promise<FrozenSpecSource>;
  /**
   * Checked when a run resumes on its stored authority (no freeze). Throws to
   * refuse the resume before any node runs (bdc-xo#7161).
   */
  checkResumeAuthority?: (input: {
    readonly woId: string;
    readonly specHash: string;
    readonly artifactsDir: string;
  }) => Promise<void>;
  /** Internal execution guard installed by the run-lease wrapper. */
  isRunLeaseValid?: () => boolean;
  /** Why the lease was lost, when it was (installed by the run-lease wrapper). */
  getRunLeaseLoss?: () => import('./run-lease').RunLeaseLoss | null;
  /** Lease timing overrides for tests (the lease wrapper reads them; production leaves this unset). */
  runLeaseTiming?: { leaseDurationMs?: number; heartbeatIntervalMs?: number; now?: () => Date };
}
