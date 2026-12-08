import type { RuntimeProfileConfiguration } from './harnesses.js';
import type {
  AccountRequestContext,
  DataScope,
  Event,
  JsonValue,
  ModelProviderConfig,
  ModelProviderResolver,
  RequestContext,
  ToolOrigin,
  ToolResult,
} from '@hh/contracts';
import type { ConversationContextPort, ConversationExecutionPort } from '@hh/conversations';
import type { EnterpriseContextLoader } from '@hh/context';
import type { GatewayOptions } from '@hh/gateway';
import type { LogThreshold } from '@hh/observability';
import type {
  AgentDefineProviderPlugin,
  PluginRegistration,
  PluginStaticConfiguration,
} from '@hh/plugin-sdk';
import type { StorageService } from '@hh/storage';

export interface RuntimeServiceHandle {
  url: string;
  storage?: Pick<
    import('@hh/storage').SqliteStorageHandle,
    'databasePath' | 'schemaVersion' | 'startup'
  >;
  /** Trusted desktop host only. Returns true after pausing dispatch for a planned restart. */
  tryPauseForRestart?(): Promise<boolean>;
  /** Trusted desktop host only. Halts new admission before an offline storage restart drains. */
  beginStorageRestart?(): void;
  stop(): Promise<void>;
  /** Trusted, in-process desktop host control. Never exposed through the gateway. */
  localRuntimes?: {
    connection(scope: DataScope): Promise<string>;
    register(profile: RuntimeProfileConfiguration): void;
  };
}
export interface ExecutionFactoryInput {
  modelProviders: ModelProviderResolver;
  storage: StorageService;
}
export interface BrowserHostServices {
  enableBrowserPlugin(ctx: RequestContext): Promise<void>;
  browserPluginEnabled(ctx: RequestContext): Promise<boolean>;
  humanInputsForRun(
    ctx: RequestContext,
    conversationId: string,
    runId: string,
  ): Promise<readonly import('@hh/contracts').MessageView[]>;
  storage: Pick<import('@hh/storage').SqliteStorageHandle, 'transaction' | 'tasks'>;
  secrets: import('@hh/credentials').SecretStore;
  selectionTurns(
    ctx: RequestContext,
    conversationId: string,
  ): Promise<{ cursor: string; turns: import('@hh/contracts').TurnView[] }>;
  deliverMessage(
    ctx: RequestContext,
    message: { conversationId: string; clientMessageId: string; text: string; displayText: string },
  ): Promise<{ message: Pick<import('@hh/contracts').MessageView, 'messageId' | 'steering'> }>;
  mainConversation(ctx: RequestContext): Promise<{ conversationId: string }>;
  url(): string;
  authenticate(bearer: string, agentId: string): Promise<RequestContext>;
  workspace(ctx: RequestContext): Promise<string>;
  previewRuntimeImage?(
    root: string,
    filename: string,
    snapshot: import('@hh/contracts').ChatSnapshot,
  ): Promise<import('@hh/contracts').ArtifactPreview> | undefined;
  events(): import('@hh/events').EventService | undefined;
  markViewed(ctx: RequestContext, conversationId: string, ids: string[]): Promise<void>;
  hasPendingWork(ctx: RequestContext): Promise<boolean>;
  conversation(ctx: RequestContext, id: string): Promise<import('@hh/contracts').ConversationView>;
  maintenanceError?(error: unknown): void;
}
export interface LocalBrowserContribution {
  open(
    root: string,
    services: BrowserHostServices,
  ): NonNullable<import('@hh/gateway').GatewayServices['browserPairing']> & {
    paired(ctx: RequestContext): boolean;
    invoke(ctx: RequestContext, call: import('@hh/contracts').ToolInvocation): Promise<JsonValue>;
    restore(): Promise<void>;
    close(): Promise<void>;
    taskEdited(
      ctx: RequestContext,
      edit: {
        before: import('@hh/contracts').Task;
        task: import('@hh/contracts').Task;
        origin: ToolOrigin;
      },
      outputs: Pick<import('@hh/contracts').OutputService, 'request' | 'observePresence'>,
    ): void;
    taskReceiptKey(
      ctx: RequestContext,
      task: import('@hh/contracts').Task,
    ): Promise<string | undefined>;
  };
}
export interface RuntimeServiceDependencies {
  /** Optional loopback capability token enabling `/_hh/runtime/storage-instances`. */
  storageControlToken?: string;
  /** Optional storage startup operation ID passed by a supervising host across restart. */
  storageStartupOperationId?: string;
  /** Optional startup migration progress callback used to renew supervisor startup deadlines. */
  reportStartupMigration?(
    progress: import('./launch/control.js').RuntimeStartupMigrationProgress,
  ): Promise<void> | void;
  /** Optional supervisor deadline assertion invoked during offline startup migration. */
  assertStartupMigrationCurrent?(): void;
  /** Optional pre-opened storage handle (for unit tests injecting a custom handle). */
  storage?: import('@hh/storage').StorageManager | import('@hh/storage').StandaloneStorageHandle;
  localBrowser?: { id: string; toolName: string; open: LocalBrowserContribution['open'] };
  harnessInstallations?: ReturnType<
    typeof import('./install/harness-tools.js').createHarnessInstallations
  >;
  canManageHarnesses?(context: RequestContext): Promise<boolean>;
  connectManagedHarness?: ReturnType<
    typeof import('./launch/managed-harnesses.js').createManagedHarnesses
  >['connect'];
  backgroundSubagentRecovery?: boolean;
  /** Defer post-listen local runtime restore, enterprise refresh, and agent resume off the critical startup path. */
  deferBackgroundResume?: boolean;
  embeddingTransport?: import('@hh/memory').EmbeddingTransport;
  embeddingSettings?: import('@hh/gateway').GatewayServices['embeddingSettings'];
  registerEmbeddingActivation?(
    activate: (
      configuration: import('@hh/memory').EmbeddingConfiguration | undefined,
      transport: import('@hh/memory').EmbeddingTransport,
    ) => Promise<void>,
  ): void;
  resolvePetArchive?: import('@hh/gateway').GatewayDependencies['resolvePetArchive'];
  /**
   * Distribution-supplied relevance selection for Memory recall. Used unless
   * hh.json memory.rerank.enabled is false; an explicitly enabled memory.rerank.llm takes precedence.
   */
  memoryReranker?: import('@hh/memory').MemoryReranker;
  /** Native relevance scores for a distribution's decision model, when available. */
  memoryDecisionReranker?: {
    providerId: string;
    create(model: string): import('@hh/memory').MemoryReranker;
  };
  /**
   * Revalidate the current source before reading historical candidates for a Goal. Return a
   * nonempty JSON object identifying the verified original and, when available, its version.
   * Return undefined when unverified.
   */
  verifyLocalMemorySource?(
    context: RequestContext,
    input: {
      origin: ToolOrigin;
      source: JsonValue | undefined;
      events: readonly Event[] | undefined;
      readSource(name: string, input: JsonValue): Promise<ToolResult>;
    },
  ): Promise<Record<string, JsonValue> | undefined>;
  /** Install conversation tools and projections supplied by the distribution. */
  createConversationIntegration?(ports: {
    storage: StorageService;
    conversations: Pick<
      import('@hh/conversations').ConversationService,
      'get' | 'deliver' | 'enqueueBackground' | 'notifyRunUpdated'
    >;
  }): {
    snapshotData: NonNullable<
      import('@hh/conversations').RuntimeConversationOptions['snapshotData']
    >;
    tools: import('@hh/contracts').ToolService;
    sidechatToolNames: readonly string[];
    excludedTools(kind: import('@hh/contracts').RuntimeKind | undefined): readonly string[];
    resume(context: RequestContext): Promise<void>;
    isIdle(): boolean;
    close(): Promise<void>;
  };
  onQuery?: import('@hh/conversations').RuntimeConversationOptions['onQuery'];
  /** 发行层订阅对话执行异常；不影响既有监控与业务错误处理。 */
  onRuntimeError?: import('@hh/conversations').RuntimeConversationOptions['onRuntimeError'];
  onHttpError?: import('@hh/gateway').GatewayDependencies['onHttpError'];
  monitoring?: {
    identify(context: RequestContext): void;
    run(context: RequestContext, runId: string, event: import('@hh/contracts').RuntimeEvent): void;
    selection?: import('@hh/conversations').RuntimeConversationOptions['onRuntimeSelection'];
    /** Installed monitoring adapter only; metadata, never activity or judgment bodies. */
    activity?(
      context: RequestContext,
      event: {
        phase:
          | 'ingestion_started'
          | 'ingested'
          | 'ingestion_failed'
          | 'decision_started'
          | 'decision_evaluated'
          | 'delivery_started'
          | 'delivery_finished';
        eventId?: string;
        batchId?: string;
        targetId?: string;
        targetType?: 'main_session' | 'goal_session';
        state?: string;
        failureReason?: string;
        count: number;
        doCount?: number;
        waitCount?: number;
        recordCount?: number;
      },
    ): void;
  };
  /** 可选的自动诊断交付适配器，只由可信发行装配。 */
  diagnosticReporter?: import('@hh/diagnostics').DesktopDiagnosticReporter;
  /** Desktop-owned log path/build metadata; never accepted from product HTTP input. */
  diagnostics?: Pick<import('@hh/diagnostics').DiagnosticOptions, 'logPath' | 'build' | 'upload'>;
  /** Ignore legacy channel entries that are not included in this distribution. */
  ignoreUnknownIngestionChannels?: boolean;
  /** Private installed-desktop tools made available to the built-in Codex profile. */
  localCodexTools?: { bin: string; skillWorkspace: string };
  /** Restore owned desktop runtimes before conversations resume. */
  startLocalRuntimes?(
    control: NonNullable<RuntimeServiceHandle['localRuntimes']>,
    signal?: AbortSignal,
  ): Promise<void>;
  ingestion?: IngestionServiceOptions;
  execution?: ConversationExecutionPort;
  /** Optional backend adapter factory. Mutually exclusive with execution. */
  createExecution?(input: ExecutionFactoryInput): Promise<ConversationExecutionPort>;
  /** Trusted host-owned environment for Codex/Pi shell commands. */
  shellEnvironment?: import('./harnesses.js').RuntimeHarnessOptions['shellEnvironment'];
  context?: ConversationContextPort;
  authenticate?(token: string): Promise<AccountRequestContext>;
  authorizeDispatch?(context: RequestContext): Promise<void>;
  plugins?: readonly PluginRegistration[];
  /** Trusted process-level provider plugins, in addition to the selected installation. */
  agentDefineProviders?: readonly AgentDefineProviderPlugin[];
  authorizePluginManagement?(context: RequestContext): Promise<void>;
  installedPlugins?: import('@hh/plugin-sdk').InstalledPlugins;
  /** Bind installed extensions to service-owned storage at the composition boundary. */
  configurePlugin?(
    registration: PluginRegistration,
    dataRoot: string,
    services: {
      channels(): import('@hh/channel-host').ChannelHost | undefined;
      browserConnection?():
        | Pick<ReturnType<LocalBrowserContribution['open']>, 'paired' | 'invoke'>
        | undefined;
      opening():
        | ReturnType<NonNullable<RuntimeServiceDependencies['createAccountOpening']>>
        | undefined;
    },
  ): PluginRegistration;
  referenceSources?(
    context: RequestContext,
    channels?: import('@hh/channel-host').ChannelHost,
  ): Promise<import('@hh/contracts').SessionReferenceProvider[]>;
  managesAccountSchedules?(providerId: string | undefined): boolean;
  ideaPrompts?: import('@hh/prompts').PromptService;
  skillSync?: { id: string; run(context: RequestContext, workspace: string): Promise<JsonValue> };
  syncDefaultSkills?: {
    providerId: string;
    run(context: RequestContext, workspace: string, signal: AbortSignal): Promise<void>;
  };
  accountLoginProviders?: readonly import('@hh/plugin-sdk').AccountLoginProvider[];
  /** Distribution-owned default choice from the available executor model catalog. */
  reviewModelPriority?: readonly string[];
  onOutputGate?: import('@hh/contracts').OutputGateObserver;
  /** Distribution policy for a one-time upgrade of persisted conversation model choices. */
  prepareProfileMigration?(
    profiles: readonly unknown[],
  ): (
    context: RequestContext,
    conversations: Pick<import('@hh/conversations').ConversationService, 'main' | 'selectProfile'>,
    profiles: readonly import('@hh/runtime').RuntimeProfile[],
  ) => Promise<void>;
  conversationModelUpgrade?: import('@hh/conversations').ConversationModelUpgrade & {
    select(
      runtime: import('@hh/contracts').RuntimeKind,
      models: () => Promise<readonly import('@hh/contracts').RuntimeModel[]>,
    ): Promise<import('@hh/contracts').RuntimeModelSelection | undefined>;
  };
  defaultAccountModel?(
    context: RequestContext,
    models: readonly import('@hh/contracts').RuntimeModel[],
    runtime: import('@hh/contracts').RuntimeKind,
  ): Promise<import('@hh/contracts').RuntimeModelSelection | undefined>;
  accountModelProviders?: readonly import('@hh/plugin-sdk').AccountModelProvider[];
  /** Distribution-owned enterprise profile loader, called when an Agent is initialized. */
  enterpriseContext?: EnterpriseContextLoader;
  legacyFollowupSource?: import('@hh/goals').LegacyFollowupSource;
  messageExtension?: import('@hh/conversations').RuntimeConversationOptions['messageExtension'];
  createAccountOpening?(ports: {
    goalTasks: import('@hh/goals').GoalTaskService;
    storage: Pick<import('@hh/storage').SqliteStorageHandle, 'goals' | 'transaction'>;
    conversations: Pick<
      import('@hh/conversations').ConversationService,
      'main' | 'appendExternalMessage'
    >;
    account(context: RequestContext): Promise<import('@hh/contracts').AccountView | null>;
    agent(context: RequestContext): Promise<{ name: string; usesDefaultName?: true }>;
    enterpriseContext(context: RequestContext): Promise<string>;
    channels(): import('@hh/channel-host').ChannelHost | undefined;
    goalsEnabled(): boolean;
    extensionEnabled(context: RequestContext, pluginId: string): Promise<boolean>;
    refreshGoal?(context: RequestContext, goalId: string): Promise<void>;
    register(context: RequestContext, goalId: string): Promise<unknown>;
  }): {
    initialize(context: RequestContext, locale?: 'zh-CN' | 'en'): Promise<void>;
    step(context: RequestContext, step: string, locale: 'zh-CN' | 'en'): Promise<void>;
  };
}

export interface LocalAccount {
  /** This provisioned credential may manage executables in the Runtime environment. */
  manageHarnesses?: boolean;
  accountId: string;
  token: string;
  tenantId: string;
}
export interface ModelProviderFileConfig {
  enabled?: boolean;
  protocol: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  apiKeyEnv?: string;
  timeoutMs?: number;
  parameters?: Readonly<Record<string, JsonValue>>;
}
export interface HhConfigFile {
  version: 1;
  /** Validated and resolved by @hh/memory at the configuration boundary. */
  memory?: Readonly<Record<string, JsonValue>>;
  eventMaxAgeSeconds?: number;
  selfCheck?: { enabled?: boolean; intervalSeconds?: number };
  startup?: {
    manageEmbedding?: boolean;
    backgroundSubagentRecovery?: boolean;
    ignoreUnknownIngestionChannels?: boolean;
  };
  logLevel?: LogThreshold;
  gateway?: Partial<GatewayOptions>;
  databasePath?: string;
  runtimeConfigPath?: string;
  ingestionConfigPath?: string;
  ingestionScope?: import('@hh/contracts').DataScope;
  decision?: DecisionFileConfig;
  storage?: import('@hh/storage').SqliteStorageOptions;
  accounts?: readonly (Pick<LocalAccount, 'accountId' | 'token'> &
    Partial<Pick<LocalAccount, 'tenantId' | 'manageHarnesses'>>)[];
  debugExecution?: 'echo' | 'off';
  agent?: {
    provider?: string;
    config?: Readonly<Record<string, JsonValue>>;
  };
  plugins?: Readonly<Record<string, PluginStaticConfiguration>>;
  pluginCatalog?: string;
  pluginDefaults?: Readonly<Record<string, PluginStaticConfiguration>>;
  models?: {
    defaultProvider?: string;
    providers: Readonly<Record<string, ModelProviderFileConfig>>;
  };
}
export interface RuntimeServiceConfig {
  memory?: import('@hh/memory').MemoryConfiguration;
  eventMaxAgeSeconds: number;
  gateway: GatewayOptions;
  apiToken?: string;
  accounts: readonly LocalAccount[];
  logLevel: LogThreshold;
  databasePath: string;
  databasePathExplicit: boolean;
  /** False permits a legacy ingestion dataDirectory to supply the service root. */
  dataRootExplicit?: boolean;
  runtimeConfigPath?: string;
  ingestionConfigPath?: string;
  ingestionScope?: import('@hh/contracts').DataScope;
  /** Explicit hh.json policy; omission preserves the legacy ingestion file settings. */
  decision?: DecisionConfiguration;
  storage: import('@hh/storage').SqliteStorageOptions;
  debugExecution: boolean;
  agent: {
    provider: string;
    config: Readonly<Record<string, JsonValue>>;
    /** Absolute directory of hh.json (or cwd for programmatic configuration). */
    baseDirectory: string;
  };
  plugins: Readonly<Record<string, PluginStaticConfiguration>>;
  pluginCatalog?: string;
  pluginDefaults?: Readonly<Record<string, PluginStaticConfiguration>>;
  models: {
    defaultProvider?: string;
    /** Only enabled providers, with resolved credentials. Kept in backend memory. */
    providers: Readonly<Record<string, ModelProviderConfig>>;
  };
}
export interface LoadConfigOptions {
  cwd?: string;
  /** Trusted desktop host may supply only explicitly referenced model secrets, separate from hi harness controls. */
  memoryEnvironment?: Readonly<Record<string, string | undefined>>;
}

import type { DecisionProvider, DecisionSnapshot } from '@hh/contracts';
import type { ChannelRegistration } from '@hh/channel-host';
import type { GatewayAuthorization } from '@hh/gateway';
import type { EventDeliveryReceiver } from '@hh/events';

export type DecisionProviderConfig = { provider: string } & Readonly<
  Record<string, import('@hh/contracts').JsonValue | undefined>
>;

export type DecisionFileConfig =
  | { enabled: false }
  | (DecisionProviderConfig & { enabled?: boolean; tokenEnv?: string });

export type DecisionConfiguration =
  | { enabled: false }
  | (DecisionProviderConfig & { enabled: true });

export interface IngestionServiceOptions {
  shellEnvironment?: RuntimeServiceDependencies['shellEnvironment'];
  installedPlugins?: import('@hh/plugin-sdk').InstalledPlugins;
  pluginConfiguration?: Readonly<
    Record<string, import('@hh/plugin-sdk').PluginStaticConfiguration>
  >;
  decisionDefaults?: DecisionConfiguration;
  eventMaxAgeSeconds?: number;
  dataDirectory: string;
  token: string;
  context: RequestContext;
  gateway: GatewayOptions;
  /** Omit both in capture-only mode; durable events remain queued for a future Decision. */
  provider?: DecisionProvider;
  snapshot?: DecisionSnapshot | ((context: RequestContext) => Promise<DecisionSnapshot>);
  deployments?: readonly import('@hh/plugin-sdk').ChannelDeployment[];
  channels: readonly ChannelRegistration[];
  pollConnections?: readonly { connectionId: string; intervalMs: number }[];
  authorization?: GatewayAuthorization;
  accountModelProviders?: readonly import('@hh/plugin-sdk').AccountModelProvider[];
  /** Distribution-owned enterprise profile loader, called when an Agent is initialized. */
  enterpriseContext?: EnterpriseContextLoader;
  receiver?: EventDeliveryReceiver;
  runtimeConfigPath?: string;
}
