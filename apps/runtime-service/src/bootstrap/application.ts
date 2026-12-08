import { isLocalExecutableFile } from '@hh/fs';
import { homedir } from 'node:os';
import { harnessKinds } from '../install/harness-tools.js';
import { builtInIdeas } from '../plugins/ideas.js';
import { createRuntimeFollowups } from './conversations/followups.js';
import { currentModelUsageSource, withModelUsageSource } from '@hh/model-usage';
import { createGoalTaskService } from '@hh/goals';
import { createDesktopGoals } from './goals/desktop-goals.js';
import { createGoalWorkspace, type GoalMutationHooks } from '@hh/goals';
import { runHarnessInference } from '@hh/execution';
import { createAttentionReader, createAttentionReadReceipts } from '@hh/notifications';
import {
  createIssuedMemoryEvidence,
  withMemoryRead,
  type LocalMemoryReader,
} from './memory/memory-read.js';
import { createMemoryModifyTools } from './memory/memory-modify.js';
import {
  createModelUsageService,
  createBackgroundBudgetService,
  observeForConversation,
} from '@hh/model-usage';
import { transformConversationPrompt } from './conversations/conversation-prompts.js';
import {
  assessRecallWithDecision,
  codexRecallProvider,
  createMainMemoryAssessor,
} from './memory/memory-recall-decision.js';
import type { MemoryContextAssessor } from './memory/memory-context.js';
import { createDecisionModelSettings } from './decisions/decision-settings.js';
import { createManagedPets } from '@hh/plugin-sdk';
import { join, resolve } from 'node:path';
import { createSessionReferenceService } from '@hh/context';
import {
  createMemoryService,
  createRecentMemoryService,
  createEmbeddingProvider,
  createGraphExtractor,
  requestModelJson,
  type EmbeddingProvider,
} from '@hh/memory';
import { createDiagnosticService } from '@hh/diagnostics';
import { createDesktopDiagnosticReports } from './desktop-diagnostic-reports.js';
import { localDirectoryHasEntries, readLocalConfigText, writePrivateTextFile } from '@hh/fs';
import { assembleRuntime, runtimeToken } from './runtime.js';
import { createRuntimeModelSettings } from '@hh/runtime';
import {
  createScopedSecretStore,
  createRuntimeSecretStore,
  prepareIsolatedCodexLogin,
} from '@hh/credentials';
import { prepareMainReplyStyle } from './conversations/reply-style.js';
import { configVariableTool } from './conversations/config-variable.js';
import { createLocalCodexInference } from '../native-inference.js';
import { upgradeEventStorage } from '@hh/events';
import {
  createScheduledConversationRouting,
  startEventProcessing,
  startLoop,
} from './events/event-processing.js';
import { createConfiguredDecisionProvider } from './decisions/decision.js';
import { readAppDisplayLanguage } from './device-environment.js';
import { createDefaultSchedules, defaultScheduleIds } from './schedules/default-schedules.js';
import { createTaskConfirmationService } from '@hh/goals';
import {
  createGoalDefaultSchedules,
  type GoalDefaultSchedules,
} from './goals/goal-default-schedules.js';
import { createTaskNudge, type TaskNudgeService } from './goals/task-nudge.js';
import { createMemoryProcessing } from './memory/memory-processing.js';
import { withMemoryIdeaSuggestions } from './memory/memory-idea-suggestions.js';
import {
  createLlmMemoryModel,
  createMemoryGenerationProjection,
  createMemoryService as createMemoryGenerationService,
  memorySourceTimeInZone,
  parseMemoryGenerationOutput,
  type MemoryModel,
  type MemoryGenerationModelRef,
  type MemoryGenerationProfileModel,
} from '@hh/memory/generation';
import {
  createSkillToolService,
  createSourceToolService,
  createWorkspaceReadToolService,
  type ToolService,
} from '@hh/tools';
import { createWorkspaceReader } from './workspace-read.js';
import {
  deleteSkill,
  installSkill,
  readSkillFile,
  readSkillDocument,
  setSkillEnabled,
  SkillError,
  skillSummaries,
  prewarmSkillCatalog,
} from '@hh/skills';
import { assembleIngestion } from './events/ingestion.js';
import { withGoalContext } from './goals/goal-context.js';
import {
  createConversationEventReceiver,
  queryEventDetails,
  liveDecisionSnapshot,
  withEventContext,
} from './events/event-routing.js';
import { startConfiguredIngestionService } from './events/local-ingestion.js';
import {
  compileConversationContext,
  initializeEnterpriseContext,
  readEnterpriseContext,
  readMemory,
  writeMemory,
} from '@hh/context';
import {
  startGateway,
  type GatewayHandle,
  type GatewayMemory,
  type GatewayMemoryWiki,
} from '@hh/gateway';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ApplicationError,
  dataScopeKey,
  hostTimezone,
  type BackgroundAdmission,
  type DataScope,
  type PromptMemoryRecall,
  type RequestContext,
  type AccountRequestContext,
  type AccountView,
  type AgentDefineProvider,
  type MemoryGenerationModelSelection,
  type MemoryServiceStatus,
} from '@hh/contracts';
import {
  createConversationService,
  type ConversationContextPort,
  type ConversationExecutionPort,
  type ConversationService,
} from '@hh/conversations';
import { createDebugExecution, debugContext } from '@hh/conversations/debug';
import type {
  PlannedMemoryStores,
  PlannedStatsStores,
  SqliteStorageHandle,
  StandaloneStorageHandle,
  StorageManager,
} from '@hh/storage';
import type { StorageInstancesController } from '@hh/contracts';
import { createPluginHost, createAgentDefineProvider, createPluginRegistry } from '@hh/plugin-sdk';
import { createPromptService } from '@hh/prompts';
import {
  configureLogging,
  createLogger,
  observePreparation,
  registerDebugTracing,
} from '@hh/observability';
import { createAgentDirectory, createAccountAuthentication } from '@hh/identity';
import type {
  LocalAccount,
  RuntimeServiceConfig,
  RuntimeServiceDependencies,
  RuntimeServiceHandle,
} from '../api.js';
import { modelProviderResolver } from './models.js';
import { writeRuntimeState } from './runtime-state.js';
import { createExternalAccountLogin } from './account-login.js';
import { installedPlugins } from '../installed-plugins.js';
import { closeRuntimeStorage, openRuntimeStorage } from './storage.js';

import { createMemoryGenerationSettings } from './memory/memory-generation-settings.js';

interface ApplicationStorageBinding {
  readonly handle: SqliteStorageHandle;
  readonly memory: PlannedMemoryStores;
  readonly stats: PlannedStatsStores;
  readonly controller?: StorageInstancesController;
}

function isStandaloneStorageHandle(
  value: StorageManager | StandaloneStorageHandle,
): value is StandaloneStorageHandle {
  return 'manager' in value && 'databasePath' in value;
}

function bindStorageManager(
  manager: StorageManager,
  meta: {
    readonly databasePath: string;
    readonly schemaVersion: number;
    readonly startup: 'initialized' | 'migrated' | 'ready';
    readonly close: () => Promise<void>;
    readonly controller?: StorageInstancesController;
  },
): ApplicationStorageBinding {
  const handle = manager.toStorageHandle({
    databasePath: meta.databasePath,
    schemaVersion: meta.schemaVersion,
    startup: meta.startup,
    close: meta.close,
  });
  return {
    handle,
    memory: manager.memory,
    stats: manager.stats,
    ...(meta.controller ? { controller: meta.controller } : {}),
  };
}

async function openApplicationStorage(
  config: RuntimeServiceConfig,
  dependencies: RuntimeServiceDependencies,
): Promise<ApplicationStorageBinding> {
  if (dependencies.storage) {
    if (isStandaloneStorageHandle(dependencies.storage)) {
      return {
        handle: dependencies.storage,
        memory: dependencies.storage.memory,
        stats: dependencies.storage.stats,
      };
    }
    const injected = dependencies.storage;
    return bindStorageManager(injected, {
      databasePath: config.databasePath,
      schemaVersion: 2,
      startup: 'ready',
      close: async () => {
        await injected.close({ localTimeoutMs: 5_000, remoteTimeoutMs: 2_000 });
      },
    });
  }

  const installed = dependencies.installedPlugins!;
  const isPluginEnabled = (pluginId: string) => config.plugins[pluginId]?.enabled !== false;
  const storagePlugins =
    typeof installed.storages === 'function' ? await installed.storages(isPluginEnabled) : [];

  if (storagePlugins.length === 0) {
    throw new ApplicationError('unavailable', 'storage_plugin_unavailable');
  }

  const legacyV1Policy = config.storage.legacyV1Policy ?? 'migrate';
  const runtimeStorage = await openRuntimeStorage({
    dataRoot: config.storage.dataRoot,
    databasePath: config.databasePath,
    exclusive: true,
    legacyV1Policy,
    ...(legacyV1Policy === 'migrate' ? { fallbackToV1OnMigrationFailure: true } : {}),
    ...(config.storage.legacyScope ? { legacyScope: config.storage.legacyScope } : {}),
    ...(config.storage.legacyWorkspaceId
      ? { legacyWorkspaceId: config.storage.legacyWorkspaceId }
      : {}),
    installedPlugins: installed,
    storagePlugins,
    isPluginEnabled,
    ...(dependencies.reportStartupMigration
      ? { reportStartupMigration: dependencies.reportStartupMigration }
      : {}),
    ...(dependencies.assertStartupMigrationCurrent
      ? { assertStartupMigrationCurrent: dependencies.assertStartupMigrationCurrent }
      : {}),
  });
  return bindStorageManager(runtimeStorage.storage, {
    databasePath: runtimeStorage.databasePath,
    schemaVersion: runtimeStorage.schemaVersion,
    startup: runtimeStorage.startup,
    controller: runtimeStorage.controller,
    close: () => closeRuntimeStorage(runtimeStorage),
  });
}

/** 装配入口：仅加入已实现依赖，禁止把 scaffold 插件注册为可调度能力。 */
function startupPhase(dependencies: RuntimeServiceDependencies, phase: string) {
  if (dependencies.diagnostics?.logPath)
    createLogger('runtime-service').info('desktop.startup_phase', {
      phase,
      workerElapsedMs: Math.round(process.uptime() * 1000),
    });
}

function formatDesktopConnection(
  url: string,
  account: Pick<LocalAccount, 'token'>,
  context: RequestContext,
): string {
  return JSON.stringify({
    url,
    token: account.token,
    agentId: context.scope.agentId,
    scope: context.scope,
  });
}

export async function startRuntimeService(
  config: RuntimeServiceConfig,
  dependencies: RuntimeServiceDependencies = {},
): Promise<RuntimeServiceHandle> {
  const installed = dependencies.installedPlugins ?? (await installedPlugins(config.pluginCatalog));
  if (!dependencies.installedPlugins) startupPhase(dependencies, 'plugin_catalog');
  dependencies = { ...dependencies, installedPlugins: installed };
  if (config.gateway.publicUrl && !config.accounts.length && !dependencies.authenticate)
    throw new Error('Public Gateway requires explicit service authentication');
  // Auto-generated credentials belong to the OS owner of a private installation.
  const privateGateway =
    !config.gateway.publicUrl &&
    ['localhost', '127.0.0.1', '::1'].includes(config.gateway.host ?? '127.0.0.1');
  if (config.ingestionConfigPath && !dependencies.ingestion) {
    if (config.accounts.length > 1 && !config.ingestionScope)
      throw new Error('Configure ingestionScope when multiple accounts are enabled');
    const account = config.accounts[0];
    const scope = config.ingestionScope ?? {
      tenantId: account?.tenantId ?? 'default',
      accountId: account?.accountId ?? 'local-user',
      agentId: 'default',
    };
    return startConfiguredIngestionService(config.ingestionConfigPath, config.gateway, {
      ...(dependencies.shellEnvironment ? { shellEnvironment: dependencies.shellEnvironment } : {}),
      pluginConfiguration: config.plugins,
      installedPlugins: installed,
      ...(config.dataRootExplicit === false ? {} : { dataRoot: config.storage.dataRoot }),
      defaultDataRoot: config.storage.dataRoot,
      ...(config.decision === undefined ? {} : { decision: config.decision }),
      ...(dependencies.ignoreUnknownIngestionChannels ? { ignoreUnknownChannels: true } : {}),
      context: {
        scope,
        principalId: scope.accountId,
        requestId: randomUUID(),
        traceId: randomUUID(),
      },
      start: (options) =>
        startRuntimeService(
          {
            ...config,
            storage: { ...config.storage, dataRoot: options.dataDirectory },
            ...(!config.databasePathExplicit
              ? {
                  databasePath: join(options.dataDirectory, 'db', 'pa.sqlite'),
                }
              : {}),
            accounts: config.accounts.length
              ? config.accounts
              : [
                  {
                    tenantId: scope.tenantId,
                    accountId: scope.accountId,
                    token: options.token,
                    manageHarnesses: privateGateway,
                  },
                ],
          },
          { ...dependencies, ingestion: options },
        ),
    });
  }
  if (!config.accounts.length && config.runtimeConfigPath && !dependencies.authenticate)
    config = {
      ...config,
      accounts: [
        {
          tenantId: 'default',
          accountId: 'local-user',
          token: await runtimeToken(config.storage.dataRoot),
          manageHarnesses: privateGateway,
        },
      ],
    };
  if (config.plugins[config.agent.provider]?.enabled === false)
    throw new Error('agent_provider_disabled');
  const provider = await createAgentDefineProvider({
    providerId: config.agent.provider,
    config: config.agent.config,
    baseDirectory: config.agent.baseDirectory,
    plugins: [...installed.agents(), ...(dependencies.agentDefineProviders ?? [])],
  });
  try {
    startupPhase(dependencies, 'agent_provider');
    const service = await startWithProvider(config, dependencies, provider);
    let stopping: Promise<void> | undefined;
    return {
      url: service.url,
      ...(service.storage ? { storage: service.storage } : {}),
      ...(service.localRuntimes ? { localRuntimes: service.localRuntimes } : {}),
      ...(service.tryPauseForRestart ? { tryPauseForRestart: service.tryPauseForRestart } : {}),
      ...(service.beginStorageRestart ? { beginStorageRestart: service.beginStorageRestart } : {}),
      stop() {
        stopping ??= (async () => {
          try {
            await service.stop();
          } finally {
            await provider.close?.();
          }
        })();
        return stopping;
      },
    };
  } catch (error) {
    await provider.close?.();
    throw error;
  }
}

async function startWithProvider(
  config: RuntimeServiceConfig,
  dependencies: RuntimeServiceDependencies,
  provider: AgentDefineProvider,
): Promise<RuntimeServiceHandle> {
  const debugTracing = registerDebugTracing();
  const debugTraces = {
    list: async (context: RequestContext) =>
      debugTracing.list({ ...context.scope, principalId: context.principalId }),
  };
  configureLogging({ level: config.logLevel });
  const deviceEnvironmentFile = join(
    config.agent.baseDirectory,
    '.runtime/desktop-environment.json',
  );
  let displayLanguage = await readAppDisplayLanguage(deviceEnvironmentFile);
  const log = createLogger('runtime-service');
  log.info('runtime_service.paths_resolved', {
    dataRoot: config.storage.dataRoot,
    databasePath: config.databasePath,
    databasePathExplicit: config.databasePathExplicit,
    runtimeConfigPath: config.runtimeConfigPath,
    ingestionConfigPath: config.ingestionConfigPath,
  });
  if (dependencies.execution && dependencies.createExecution)
    throw new Error('Provide execution or createExecution, not both');
  const usesDebugExecution =
    config.debugExecution &&
    !config.runtimeConfigPath &&
    !dependencies.execution &&
    !dependencies.createExecution;
  let nativeRuntime: Awaited<ReturnType<typeof assembleRuntime>> | undefined;
  let opening:
    | ReturnType<NonNullable<RuntimeServiceDependencies['createAccountOpening']>>
    | undefined;
  const installedExtensions = dependencies.installedPlugins!.extensions();
  const browserRegistration = installedExtensions.find(
    (reg) => reg.definition.manifest.id === dependencies.localBrowser?.id,
  );
  // A local backend serves an installation only while its catalog still declares the tool.
  const browser = browserRegistration?.definition.tools?.some(
    (t) => t.name === dependencies.localBrowser?.toolName,
  )
    ? dependencies.localBrowser
    : undefined;
  const registrations = [
    builtInIdeas(dependencies.ideaPrompts),
    ...installedExtensions.map((registration) =>
      dependencies.configurePlugin
        ? dependencies.configurePlugin(registration, config.storage.dataRoot, {
            channels: () => ingestion?.channels,
            opening: () => opening,
            browserConnection: () => browserConnection,
          })
        : registration,
    ),
    ...(dependencies.plugins ?? []),
  ];
  const registeredIds = new Set<string>();
  for (const registration of registrations) {
    if (registeredIds.has(registration.definition.manifest.id))
      throw new Error('Duplicate plugin registration');
    registeredIds.add(registration.definition.manifest.id);
  }
  const registry = createPluginRegistry(config.plugins);
  dependencies.installedPlugins!.register(registry);
  const pets = createManagedPets(
    dependencies.installedPlugins!.pets(registry),
    resolve(config.storage.dataRoot, 'pets'),
  );
  for (const id of Object.keys(config.pluginDefaults ?? {}))
    if (!registrations.some((registration) => registration.definition.manifest.id === id))
      throw new Error('Plugin defaults require an installed extension');
  const openedStorage = await openApplicationStorage(config, dependencies);
  const storage = openedStorage.handle;
  const storageController = openedStorage.controller;
  const configuredGuest =
    !dependencies.authenticate &&
    !config.gateway.publicUrl &&
    config.accounts.length === 1 &&
    config.accounts[0]?.accountId === 'local-user'
      ? config.accounts[0]
      : undefined;
  async function activeLocalAccount(account: RuntimeServiceConfig['accounts'][number]) {
    if (account.accountId !== 'local-user') return account;
    // A claimed space stays assigned even if the Gateway is later reconfigured.
    return { ...account, accountId: await storage.accounts.currentGuestId(account.tenantId) };
  }
  const activeLocalAccounts = () => Promise.all(config.accounts.map(activeLocalAccount));
  const goalTasks = createGoalTaskService(storage);
  startupPhase(dependencies, 'storage');
  const agents = createAgentDirectory(storage, provider, {
    // A WebView can change language without restarting the service. Only PA creation needs a fresh read.
    read: () => readAppDisplayLanguage(deviceEnvironmentFile),
    get current() {
      return displayLanguage;
    },
  });
  const accounts = createAccountAuthentication(storage.accounts, async (owner) => {
    const context = await agents.resolve(owner, 'default');
    const { workspace } = await agents.getDefinition(context);
    if (await localDirectoryHasEntries(workspace))
      throw new ApplicationError(
        'local_data_conflict',
        'The email account already has workspace files',
      );
  });
  async function readAccount(context: AccountRequestContext): Promise<AccountView | null> {
    const registered = await accounts.account(context);
    if (registered) return registered;
    const local = (await activeLocalAccounts()).find(
      (item) =>
        item.tenantId === context.scope.tenantId &&
        item.accountId === context.scope.accountId &&
        item.accountId === context.principalId,
    );
    const avatarDataUrl = local
      ? await storage.accounts.avatarDataUrl(local.tenantId, local.accountId)
      : null;
    return local
      ? {
          tenantId: local.tenantId,
          accountId: local.accountId,
          username: local.accountId,
          displayName:
            (await storage.accounts.displayName(local.tenantId, local.accountId)) ??
            local.accountId,
          kind: 'local',
          ...(avatarDataUrl ? { avatarDataUrl } : {}),
        }
      : null;
  }
  async function resolveAccount(context: AccountRequestContext): Promise<AccountView | null> {
    return observePreparation('context.read_account', () => readAccount(context));
  }
  const externalLogin =
    !dependencies.authenticate && dependencies.accountLoginProviders?.length
      ? createExternalAccountLogin(accounts, dependencies.accountLoginProviders)
      : undefined;
  const accountContext = (
    account: RuntimeServiceConfig['accounts'][number],
  ): AccountRequestContext => ({
    scope: {
      tenantId: account.tenantId,
      accountId: account.accountId,
    },
    principalId: account.accountId,
    requestId: randomUUID(),
    traceId: randomUUID(),
  });
  const sameToken = (a: string, b: string) =>
    timingSafeEqual(
      createHash('sha256').update(a).digest(),
      createHash('sha256').update(b).digest(),
    );
  const authenticateAccount = async (
    token: string,
  ): Promise<{ account: AccountRequestContext; providerId?: string }> => {
    if (dependencies.authenticate) return { account: await dependencies.authenticate(token) };
    let selected: RuntimeServiceConfig['accounts'][number] | undefined;
    for (const account of config.accounts) if (sameToken(token, account.token)) selected = account;
    if (selected) return { account: accountContext(await activeLocalAccount(selected)) };
    const context = await accounts.authenticate(token);
    const account = await storage.accounts.get(context.scope.tenantId, context.scope.accountId);
    const login = dependencies.accountLoginProviders?.find(
      (provider) => provider.id === account?.externalProvider,
    );
    if (account?.externalProvider && !login)
      throw new ApplicationError('unauthenticated', 'Account login provider is not installed');
    if (login?.isAuthenticated && !(await login.isAuthenticated(context)))
      throw new ApplicationError('unauthenticated', 'External account requires sign-in');
    return { account: context, ...(login ? { providerId: login.id } : {}) };
  };
  const defaultSkillSync = dependencies.syncDefaultSkills;
  const defaultSkillSyncReadyAfter = new Map<string, number>();
  const defaultSkillSyncStop = new AbortController();
  const backgroundStop = new AbortController();
  let backgroundResume: Promise<void> | undefined;
  let earlyResume: Promise<void> | undefined;
  const migrationFailedScopes = new Set<string>();
  const migrationFailedOwners = new Set<string>();
  const migrationSucceededScopes = new Set<string>();
  const earlyUpgradedScopes = new Set<string>();
  const pendingAuthMigrationScopes = new Set<string>();
  const pendingAuthResumeContexts = new Map<string, RequestContext>();
  const requiresProfileMigration = Boolean(dependencies.prepareProfileMigration);
  const requiresModelUpgrade = Boolean(dependencies.conversationModelUpgrade);
  let migrationFailedGlobal = false;
  let refreshMigrationHold: (() => void) | undefined;
  let localRuntimesPending = false;
  const pendingLocalProfiles = new Set<string>();
  let postRestoreMigrationPending = false;
  const activeAccountSessions = new Set<Promise<void>>();
  function scheduleDefaultSkills(
    context: RequestContext,
    workspace: string,
    providerId?: string,
    reopened = false,
  ): void {
    if (!defaultSkillSync || defaultSkillSync.providerId !== providerId) return;
    const signal = defaultSkillSyncStop.signal;
    if (signal.aborted) return;
    const key = JSON.stringify([dataScopeKey(context.scope), workspace]);
    const readyAfter = defaultSkillSyncReadyAfter.get(key);
    if (readyAfter !== undefined && (!reopened || performance.now() < readyAfter)) return;
    const nextRefresh = performance.now() + 5000;
    defaultSkillSyncReadyAfter.set(key, Infinity);
    void Promise.resolve()
      .then(() => defaultSkillSync.run(context, workspace, signal))
      .catch((error: unknown) => {
        if (!signal.aborted)
          log.warn('default_skill_sync_failed', {
            errorType: error instanceof Error ? error.name : 'Unknown',
            ...(error instanceof ApplicationError ? { code: error.code } : {}),
          });
      })
      .finally(() => defaultSkillSyncReadyAfter.set(key, nextRefresh));
  }
  const authenticate = async (token: string, agentId?: string): Promise<RequestContext> => {
    const { account, providerId } = await authenticateAccount(token);
    const context = await agents.resolve(account, agentId);
    if (defaultSkillSync && defaultSkillSync.providerId === providerId) {
      try {
        const definition = await observePreparation('context.read_agent', () =>
          agents.getDefinition(context),
        );
        scheduleDefaultSkills(context, definition.workspace, providerId);
      } catch (error) {
        log.warn('default_skill_sync_failed', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      }
    }
    await publishNative(context);
    await raceAbort(resumeAgent(context), backgroundStop.signal);
    const resumeState = resumeStates.get(nativeKey(context));
    if (
      !localRuntimesPending &&
      resumeState?.completedGeneration === localeGeneration &&
      resumeState.completedLocale === displayLanguage
    ) {
      const upgrade = nativeRuntime?.upgradeConversationModels(context);
      if (upgrade) await raceAbort(upgrade, backgroundStop.signal);
    }
    dependencies.monitoring?.identify(context);
    return context;
  };
  const authorizeLocal = async (context: RequestContext): Promise<void> => {
    if (
      dependencies.authenticate ||
      (!(await activeLocalAccounts()).some(
        (account) =>
          account.accountId === context.scope.accountId &&
          account.accountId === context.principalId &&
          account.tenantId === context.scope.tenantId,
      ) &&
        !(await accounts.account(context)))
    )
      throw new ApplicationError(
        'forbidden',
        'An explicit authorization port is required for this identity',
      );
    await agents.resolve(context, context.scope.agentId);
  };
  let conversations: ConversationService;
  const pluginSecrets = createRuntimeSecretStore(
    join(config.storage.dataRoot, 'auth', 'plugin-secrets.json'),
  );
  const plugins = createPluginHost({
    displayLanguage: () => readAppDisplayLanguage(deviceEnvironmentFile),
    secrets: (context, pluginId) =>
      createScopedSecretStore(pluginSecrets, context, 'plugin', pluginId),
    ideaBindings(pluginId, ideaId) {
      const service = nativeRuntime?.followups;
      if (!service) throw new ApplicationError('unavailable', 'Goal follow-ups are unavailable');
      return service.bindings(pluginId, ideaId);
    },
    registry,
    storage,
    getEvent: async (context, id) => {
      if (!processing) throw new ApplicationError('unavailable', 'Events are unavailable');
      return (await processing.events.get(context, id))?.received.event ?? null;
    },
    invokeChannelTool: (context, name, input) => {
      if (!ingestion) throw new ApplicationError('unavailable', 'Channels are unavailable');
      return ingestion.channels.invokeTool(context, name, input);
    },
    deliver: (context, input) => {
      if (!ingestion) throw new ApplicationError('unavailable', 'Channels are unavailable');
      return ingestion.channels.deliver(context, input);
    },
    requestChannel: (context, connectionId, method, path, input) => {
      if (!ingestion) throw new ApplicationError('unavailable', 'Channels are not available');
      return ingestion.channels.request(context, connectionId, method, path, input);
    },
    pushMessage: (context, input) => {
      if (!conversations)
        throw new ApplicationError('unavailable', 'Conversations are still initializing');
      return conversations.appendExternalMessage(context, input);
    },
    onError: (error, pluginId) =>
      log.error('plugin.error', {
        pluginId,
        errorType: error instanceof Error ? error.name : 'Unknown',
      }),
  });
  try {
    for (const registration of registrations) {
      const id = registration.definition.manifest.id;
      plugins.register({
        ...registration,
        ...(config.pluginDefaults?.[id] ? { defaults: config.pluginDefaults[id] } : {}),
        ...(Object.hasOwn(config.plugins, id) ? { staticConfiguration: config.plugins[id]! } : {}),
      });
    }
  } catch (error) {
    await plugins.close();
    await storage.close();
    throw error;
  }
  async function extensionEnabled(context: RequestContext, pluginId: string) {
    return (await plugins.list(context)).some(
      (plugin) => plugin.manifest.id === pluginId && plugin.state === 'enabled',
    );
  }
  const hookedStorage = plugins.wrapStorage(storage);
  const modelUsageStore = openedStorage.stats.usage;
  const promptCaptureStore = openedStorage.stats.prompts;
  const modelUsage = createModelUsageService({
    store: modelUsageStore,
    prompts: promptCaptureStore,
    onError: () =>
      log.error('model_observation.write_failed', { reason: 'observation_not_persisted' }),
  });
  const backgroundBudget = createBackgroundBudgetService({
    storage,
    usage: modelUsageStore,
  });
  const canStartBackground = async (context: RequestContext): Promise<BackgroundAdmission> => {
    try {
      return await backgroundBudget.checkAdmission(context);
    } catch {
      return { allowed: false, reason: 'background_budget_unavailable' };
    }
  };
  let execution: ConversationExecutionPort | undefined;
  const defaultInference = createLocalCodexInference(
    {
      cwd: config.storage.dataRoot,
      ...(process.env.HH_MEMORY_CODEX_COMMAND
        ? { command: process.env.HH_MEMORY_CODEX_COMMAND }
        : {}),
      commandArgs: ['--no-daemon'],
      timeoutMs: 600_000,
    },
    (home) => prepareIsolatedCodexLogin(home, process.env.HH_LIVE_CODEX_HOME),
    runHarnessInference,
    async () => {
      const entry = await dependencies.harnessInstallations?.discover('codex');
      if (!entry?.command.includes('/ChatGPT.app/')) return entry?.command;
      const standalone = join(homedir(), '.local/bin/codex');
      return (await isLocalExecutableFile(standalone)) ? standalone : undefined;
    },
  );
  let memoryStore: Awaited<ReturnType<typeof createMemoryService>> | undefined;
  let enterpriseContextRefresh: ReturnType<typeof startLoop> | undefined;
  let diagnosticReports: Awaited<ReturnType<typeof createDesktopDiagnosticReports>> | undefined;
  let recentCleanup: ReturnType<typeof startLoop> | undefined;
  const modelSettings = createRuntimeModelSettings({
    storage,
    modelUsage,
    secrets: createRuntimeSecretStore(join(config.storage.dataRoot, 'auth', 'runtime-models.json')),
    providers: dependencies.accountModelProviders ?? [],
    async assertUnused(context, id) {
      if (!nativeRuntime) return;
      const { reviewModel } = await nativeRuntime.outputs.settings(context);
      if (reviewModel && 'configurationId' in reviewModel && reviewModel.configurationId === id)
        throw new ApplicationError(
          'conflict',
          'Change the output review model before deleting this configuration',
        );
      const state = await nativeRuntime.queue.snapshot(context);
      if (
        state.conversations.some((c) => c.runtimeModel?.configurationId === id) ||
        state.runtimeRuns?.some(
          (detail) =>
            detail.session.model?.configurationId === id &&
            !['succeeded', 'failed', 'cancelled'].includes(detail.run.status),
        )
      )
        throw new ApplicationError(
          'conflict',
          '请先切换当前 PA 的模型并等待相关任务结束，再删除配置',
        );
    },
  });
  let ingestion: Awaited<ReturnType<typeof assembleIngestion>> | undefined;
  const discoveredDeployments: import('@hh/plugin-sdk').ChannelDeployment[] = [];
  const closeDiscoveredDeployments = () => Promise.all(discoveredDeployments.map((d) => d.close()));
  let processing: ReturnType<typeof startEventProcessing> | undefined;
  let decisionEnabled: ((context: RequestContext) => Promise<boolean>) | undefined;
  let initializeDefaultSchedules: ReturnType<typeof createDefaultSchedules> | undefined;
  let goalDefaultSchedules: GoalDefaultSchedules | undefined;
  let taskNudge: TaskNudgeService | undefined;
  let resumeTaskConfirmations: ((context: RequestContext) => Promise<void>) | undefined;
  let memoryProcessing: ReturnType<typeof createMemoryProcessing> | undefined;
  let localMemoryReader: LocalMemoryReader | undefined;
  let memoryWriter:
    | ((context: RequestContext) => Promise<import('@hh/memory/generation').MemoryService>)
    | undefined;
  let sourceTools: ToolService | undefined;
  const memoryModifyTools = createMemoryModifyTools({
    service: () => memoryWriter,
    getConversation: (context, id) => conversations.get(context, id),
  });
  const memoryEvidence = createIssuedMemoryEvidence(() => localMemoryReader);
  const memoryTools = withMemoryRead(
    plugins.tools,
    () => localMemoryReader,
    {
      getConversation: (context, id) => conversations.get(context, id),
      goals: storage.goals,
      evidence: memoryEvidence,
    },
    dependencies.verifyLocalMemorySource
      ? {
          verify: dependencies.verifyLocalMemorySource,
          events: () => processing?.events,
          sources: () => sourceTools,
        }
      : undefined,
  );
  try {
    execution =
      dependencies.execution ??
      (dependencies.createExecution
        ? await dependencies.createExecution({
            modelProviders: modelProviderResolver(config.models),
            storage: hookedStorage,
          })
        : usesDebugExecution
          ? createDebugExecution(hookedStorage)
          : undefined);
  } catch {
    await plugins.close();
    await storage.close();
    // Adapter SDK errors can include a credential or URL. Do not propagate them to startup logs.
    throw new Error('Execution adapter initialization failed');
  }
  const prompts = createPromptService();
  const memoryAssessor = dependencies.memoryReranker?.assess
    ? {
        ...dependencies.memoryReranker,
        assess: (
          context: RequestContext,
          input: Parameters<NonNullable<import('@hh/memory').MemoryReranker['assess']>>[1],
        ) =>
          modelUsage.observe(
            context,
            {
              id: 'memory-recall:' + randomUUID(),
              scenario: 'memory_generation',
              source: currentModelUsageSource(context) ?? 'background',
              sessionId: 'memory-recall',
              title: '记忆召回判断',
            },
            () => dependencies.memoryReranker!.assess!(context, input),
          ),
      }
    : dependencies.memoryReranker;
  let mainMemoryAssessor: MemoryContextAssessor | undefined;
  const baseCompiler: ConversationContextPort | undefined =
    dependencies.context ??
    (config.runtimeConfigPath
      ? { compile: compileConversationContext, supportsIncrementalHistory: true }
      : undefined) ??
    (usesDebugExecution
      ? {
          async compile(context, input) {
            const pack = await debugContext.compile(context, input);
            const prompt = await prompts.render({
              ...pack.promptRef,
              variables: { context: pack.instruction },
            });
            return { ...pack, instruction: prompt.text };
          },
        }
      : undefined);
  type ConversationCompileInput = Parameters<ConversationContextPort['compile']>[1];
  let recallLocalMemory:
    | ((
        context: RequestContext,
        input: ConversationCompileInput,
      ) => Promise<PromptMemoryRecall | undefined>)
    | undefined;
  let scopedPreferenceRules:
    | ((context: RequestContext, text: string) => Promise<readonly { content: string }[]>)
    | undefined;
  const compiler: ConversationContextPort | undefined = baseCompiler
    ? withGoalContext(
        storage,
        withEventContext(() => processing?.events, {
          supportsIncrementalHistory: baseCompiler.supportsIncrementalHistory === true,
          async compile(context, input) {
            return observeForConversation(context, input.conversation, async () => {
              const isMain = (input.conversation.purpose ?? 'main') === 'main';
              const recall = recallLocalMemory;
              const memoryRecall =
                input.background || input.conversation.purpose === 'history' || !recall
                  ? undefined
                  : observePreparation('context.recall_memory', () => recall(context, input));
              const compileAndTransform = async () => {
                const [agentDefinition, identity, scopedPreferences, replyStyleText] =
                  await Promise.all([
                    observePreparation('context.read_agent', () => agents.getDefinition(context)),
                    observePreparation('context.read_account', async () => {
                      const account = await readAccount(context);
                      return account
                        ? prompts.render({
                            id: 'conversation.account-identity',
                            version: '1.1.0',
                            variables: {
                              display_name: account.displayName,
                              username: account.username,
                            },
                          })
                        : undefined;
                    }),
                    !input.background &&
                    input.conversation.purpose !== 'history' &&
                    input.trigger.role === 'user' &&
                    !input.trigger.origin &&
                    !input.trigger.quote &&
                    !input.trigger.cardResponse &&
                    !input.trigger.userInputReply
                      ? scopedPreferenceRules?.(context, input.trigger.text)
                      : undefined,
                    isMain
                      ? prepareMainReplyStyle((signal) => agents.readReplyStyle(context, signal))
                      : undefined,
                  ]);
                const {
                  replyStyleText: _suppliedReplyStyle,
                  userIdentity: _suppliedIdentity,
                  memoryRecall: _suppliedMemoryRecall,
                  recentMainMessages: _recentMainMessages,
                  scopedPreferences: _suppliedScopedPreferences,
                  ...currentInput
                } = input;
                const pack = await observePreparation('context.compile_base', () =>
                  baseCompiler.compile(context, {
                    ...currentInput,
                    agentDefinition: structuredClone(agentDefinition),
                    ...(replyStyleText !== undefined ? { replyStyleText } : {}),
                    ...(identity ? { userIdentity: identity.text } : {}),
                    ...(scopedPreferences?.length
                      ? { scopedPreferences: scopedPreferences.map(({ content }) => content) }
                      : {}),
                  }),
                );
                return observePreparation('context.transform_prompt', () =>
                  transformConversationPrompt(
                    plugins,
                    context,
                    input,
                    {
                      ...pack,
                      agentDefinition,
                    },
                    input.background
                      ? undefined
                      : {
                          local: memoryRecall,
                          assessor: isMain
                            ? (mainMemoryAssessor ?? memoryAssessor)
                            : memoryAssessor,
                        },
                    backgroundBudget.executionPolicy,
                  ),
                );
              };
              const [result] = await Promise.all([compileAndTransform(), memoryRecall]);
              return result;
            });
          },
        }),
      )
    : undefined;
  let gateway: GatewayHandle | undefined;
  const attentionReads = createAttentionReadReceipts(storage);
  const browserConnection = browser?.open(config.storage.dataRoot, {
    storage,
    secrets: pluginSecrets,
    browserPluginEnabled: (context) => extensionEnabled(context, browser.id),
    humanInputsForRun: (ctx, id, runId) => conversations.humanInputsForRun(ctx, id, runId),
    async enableBrowserPlugin(ctx) {
      const plugin = (await plugins.list(ctx)).find((p) => p.manifest.id === browser.id);
      if (plugin?.configurationSource === 'runtime' && !plugin.desiredEnabled)
        await plugins.enable(ctx, browser.id);
    },
    selectionTurns: (ctx, id) => conversations.activeTurns(ctx, id),
    mainConversation: (ctx) => conversations.main(ctx),
    deliverMessage: (ctx, message) => conversations.deliver(ctx, { ...message, wake: 'now' }),
    markViewed: attentionReads.mark,
    previewRuntimeImage: (root, filename, snapshot) =>
      nativeRuntime?.previewRuntimeFile(root, filename, snapshot),
    url: () => gateway!.nativeUrl,
    authenticate,
    workspace: async (context) => (await agents.getDefinition(context)).workspace,
    events: () => processing?.events,
    conversation: (ctx, id) => conversations.get(ctx, id),
    hasPendingWork: (ctx) =>
      storage.transaction(
        ctx,
        async (tx) =>
          (await tx.conversationRows({ kind: 'work', nonterminal: true, limit: 1 })).length > 0,
      ),
    maintenanceError: (e) =>
      log.warn('browser_background_work_failed', {
        errorType: e instanceof Error ? e.name : 'Unknown',
      }),
  });
  const skillTools = createSkillToolService({
    read: async (context, name, file, origin) =>
      readSkillDocument(
        (await agents.getDefinition(context)).workspace,
        name,
        file,
        origin?.additionalSkillWorkspace
          ? { additionalWorkspace: origin.additionalSkillWorkspace }
          : {},
      ),
  });
  const configTool = configVariableTool(agents, () => conversations);
  const workspaceTools = createWorkspaceReadToolService({
    read: createWorkspaceReader({
      workspace: async (context) => (await agents.getDefinition(context)).workspace,
      goals: storage.goals,
      goalsRoot: join(storage.databasePath, '..', '..', 'goals'),
      subagentResultsRoot: join(storage.databasePath, '..', '..', 'subagent-results'),
    }),
  });
  const goalHooks: GoalMutationHooks = {
    async onGoalCreated(context, goalId) {
      if (!goalDefaultSchedules)
        throw new ApplicationError('unavailable', 'Goal schedule registration unavailable');
      return goalDefaultSchedules.created(context, goalId);
    },
    async onGoalChanged(context, goalId) {
      try {
        const goal = await storage.goals.get(context.scope, goalId);
        await Promise.all([
          goal
            ? processing?.scheduler.resume(context, {
                type: 'goal_session',
                id: goal.goalSessionId,
              })
            : undefined,
          taskNudge?.goalChanged(context, goalId),
          resumeTaskConfirmations?.(context),
          goalDefaultSchedules?.changed(context, goalId),
        ]);
      } catch (error) {
        log.error('trigger.registration_failed', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
        throw error;
      }
    },
    async onTaskChanged(context, taskId, edit) {
      try {
        if (edit && nativeRuntime)
          browserConnection?.taskEdited(context, edit, nativeRuntime.outputs);
        await taskNudge?.changed(context, taskId);
      } catch (error) {
        log.error('trigger.registration_failed', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
        throw error;
      }
    },
  };
  if (config.runtimeConfigPath && !dependencies.execution && !dependencies.createExecution) {
    try {
      nativeRuntime = await assembleRuntime(
        storage,
        {
          scope: { tenantId: 'default', accountId: 'local-user', agentId: 'default' },
          principalId: 'local-user',
          requestId: randomUUID(),
          traceId: randomUUID(),
        },
        config.runtimeConfigPath,
        {
          storage: hookedStorage,
          memoryEvidence,
          defaultInference,
          deviceEnvironmentFile,
          ...(compiler ? { context: compiler } : {}),
          goalTasks,
          ...goalHooks,
          readOutputReplies: (context, event, id, signal) =>
            ingestion!.channels.readOutputReplies(context, event, id, signal),
          outputChannels: (context) => plugins.outputs(context),
          scheduler: () => processing?.scheduler,
          transformPrompt: (context, prompt) => plugins.transformPrompt(context, prompt),
          sharedProfiles: true,
          ...(dependencies.harnessInstallations
            ? { harnessInstallations: dependencies.harnessInstallations }
            : {}),
          backgroundSubagentRecovery: dependencies.backgroundSubagentRecovery === true,
          ...(dependencies.createConversationIntegration
            ? { createConversationIntegration: dependencies.createConversationIntegration }
            : {}),
          ...(dependencies.shellEnvironment
            ? { shellEnvironment: dependencies.shellEnvironment }
            : {}),
          ...(dependencies.localCodexTools
            ? { localCodexTools: dependencies.localCodexTools }
            : {}),
          ...(dependencies.monitoring ? { onRunEvent: dependencies.monitoring.run } : {}),
          ...(dependencies.monitoring?.selection
            ? { onRuntimeSelection: dependencies.monitoring.selection }
            : {}),
          ...(dependencies.onRuntimeError ? { onRuntimeError: dependencies.onRuntimeError } : {}),
          ...(dependencies.onQuery
            ? {
                async onQuery(context, query) {
                  const details = query.eventSourceId
                    ? await queryEventDetails(processing?.events, context, query.eventSourceId)
                    : {};
                  await dependencies.onQuery!(context, { ...query, ...details });
                },
              }
            : {}),
          ...(dependencies.messageExtension
            ? { messageExtension: dependencies.messageExtension }
            : {}),
          createFollowups: (ports) =>
            createRuntimeFollowups({
              ...ports,
              scheduler: () => processing?.scheduler,
              extensionEnabled,
              ...(dependencies.legacyFollowupSource && {
                legacy: dependencies.legacyFollowupSource,
              }),
            }),
          models: config.models,
          modelSettings,
          modelUsage,
          canStartBackground,
          ...(dependencies.reviewModelPriority
            ? { reviewModelPriority: dependencies.reviewModelPriority }
            : {}),
          ...(dependencies.onOutputGate && { onOutputGate: dependencies.onOutputGate }),
          ...(dependencies.prepareProfileMigration
            ? { prepareProfileMigration: dependencies.prepareProfileMigration }
            : {}),
          ...(dependencies.conversationModelUpgrade
            ? { conversationModelUpgrade: dependencies.conversationModelUpgrade }
            : {}),
          ...(dependencies.defaultAccountModel
            ? { defaultAccountModel: dependencies.defaultAccountModel }
            : {}),
          tools: () => [
            memoryTools,
            memoryModifyTools,
            ...(processing ? [processing.tools] : []),
            ...(sourceTools ? [sourceTools] : []),
            skillTools,
            workspaceTools,
            configTool,
          ],
          ...(browser && { sidechatBrowserTool: browser.toolName }),
          ...(browserConnection && { taskReceiptKey: browserConnection.taskReceiptKey }),
          registry,
          authorizeDispatch: dependencies.authorizeDispatch ?? authorizeLocal,
        },
      );
      startupPhase(dependencies, 'runtime_assembly');
      execution = nativeRuntime.execution;
    } catch (error) {
      await plugins.close();
      await storage.close();
      if (error instanceof Error && error.message === 'invalid_runtime_configuration') throw error;
      log.error('runtime_initialization_failed', {
        errorType: error instanceof Error ? error.name : 'Unknown',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw new Error('Runtime initialization failed');
    }
  }
  conversations =
    nativeRuntime?.queue ??
    createConversationService({
      canStartBackground,
      storage: hookedStorage,
      runtimeProfileId: usesDebugExecution ? 'debug-echo' : 'default',
      ...(execution ? { execution } : {}),
      ...(compiler ? { context: compiler } : {}),
      authorizeDispatch: dependencies.authorizeDispatch ?? authorizeLocal,
      async goalState(context, goalId) {
        const goal = await storage.goals.get(context.scope, goalId);
        if (!goal || goal.ownerPrincipalId !== context.principalId)
          throw new ApplicationError('not_found', 'Goal not found');
        return goal.state;
      },
      onError: (error) =>
        log.error('conversation.error', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        }),
    });
  const goalWorkspace =
    nativeRuntime?.goalWorkspace ??
    createGoalWorkspace(storage, {
      root: join(storage.databasePath, '..', '..', 'goals'),
      onError: (error, goalId) =>
        log.warn('goal.workspace_failed', {
          goalId,
          errorType: error instanceof Error ? error.name : 'Unknown',
        }),
    });
  async function scopedGoal(context: RequestContext, goalId: string) {
    const goal = await goalTasks.getGoal(context, goalId);
    if (!goal) throw new ApplicationError('not_found', 'Goal not found');
    return goal;
  }
  const desktopGoals =
    registry.policy('hh-goals')?.enabled === false
      ? {}
      : {
          async goalDraft(context: RequestContext, goalId: string) {
            const { title, description } = await scopedGoal(context, goalId);
            const draft = await prompts.render({
              id: 'goal.draft-edit',
              version: '1.0.0',
              variables: { title, description, goalId },
            });
            return { text: draft.text.trim() };
          },
          async goalAttentionDraft(
            context: RequestContext,
            goalId: string,
            input: {
              note: string;
              eventReference: import('@hh/contracts').MessageEventReference;
            },
          ) {
            const goal = await scopedGoal(context, goalId);
            const { eventId, decisionBatchId } = input.eventReference;
            if (
              !decisionBatchId ||
              !(await processing?.events.getRequest(context, eventId, decisionBatchId))
            )
              throw new ApplicationError('not_found', 'Decision request not found');
            const note = input.note.trim();
            const draft = await prompts.render({
              id: 'goal.draft-attention',
              version: '1.2.0',
              variables: { title: goal.title, note: note ? '我的补充：' + note + '\n\n' : '' },
            });
            const displayText = draft.text.trim();
            return {
              displayText,
              text: JSON.stringify({ goalId, eventId }) + '\n\n' + displayText,
            };
          },
          desktopGoals:
            nativeRuntime?.desktopGoals ??
            createDesktopGoals(storage, conversations, goalWorkspace, goalHooks, goalTasks),
        };
  const nativeGrants = new Map<string, { token: string; context: RequestContext }>();
  const nativeWrites = new Map<string, Promise<void>>();
  const desktopConnectionWrites = new Map<string, Promise<void>>();
  const preparedBridges = new Set<string>();
  const nativeKey = (context: RequestContext) =>
    JSON.stringify([dataScopeKey(context.scope), context.principalId]);
  const nativeDirectory = (key: string) =>
    join(config.storage.dataRoot, 'native', createHash('sha256').update(key).digest('hex'));
  function serializeDesktopConnectionWrite(key: string, work: () => Promise<void>): Promise<void> {
    const previous = desktopConnectionWrites.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    desktopConnectionWrites.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }
  async function writeDesktopConnectionFiles(
    key: string,
    context: RequestContext,
    account: LocalAccount | undefined,
  ) {
    if (!gateway || !account) return;
    const desktop = formatDesktopConnection(gateway.url, account, context);
    await serializeDesktopConnectionWrite(key, async () => {
      await writePrivateTextFile(join(nativeDirectory(key), 'desktop-connection.json'), desktop);
      if (config.accounts.length === 1 && context.scope.agentId === 'default') {
        await writePrivateTextFile(
          join(config.storage.dataRoot, 'desktop-connection.json'),
          desktop,
        );
      }
    });
  }
  async function publishDesktopConnection(context: RequestContext) {
    if (!gateway) return;
    const key = nativeKey(context);
    const account = (await activeLocalAccounts()).find(
      (a) =>
        a.tenantId === context.scope.tenantId &&
        a.accountId === context.scope.accountId &&
        a.accountId === context.principalId,
    );
    await writeDesktopConnectionFiles(key, context, account);
  }
  async function publishNative(context: RequestContext, prepareBridge = false) {
    if (!gateway) return;
    const key = nativeKey(context);
    let existing = nativeWrites.get(key);
    while (existing) {
      await existing;
      if (!prepareBridge || preparedBridges.has(key)) return;
      const latest = nativeWrites.get(key);
      if (latest === existing) break;
      existing = latest;
    }
    const pending = (async () => {
      const directory = nativeDirectory(key);
      const account = (await activeLocalAccounts()).find(
        (a) =>
          a.tenantId === context.scope.tenantId &&
          a.accountId === context.scope.accountId &&
          a.accountId === context.principalId,
      );
      await writeDesktopConnectionFiles(key, context, account);
      // Desktop channel authorization works before a Harness is configured.
      if (!nativeRuntime) return;
      const grant = nativeGrants.get(key) ?? {
        token: randomBytes(32).toString('base64url'),
        context: structuredClone(context),
      };
      const openClawBridge = await nativeRuntime.runtimes.nativeBridge(context, prepareBridge);
      const connection = JSON.stringify({
        url: gateway!.nativeUrl,
        token: grant.token,
        agentId: context.scope.agentId,
        definition: await nativeRuntime.runtimes.definition(context),
        registeredTools: (await nativeRuntime.runtimes.definition(context, undefined, 'registered'))
          .tools,
        ...(openClawBridge ? { openClawBridge, openCodeBridge: openClawBridge } : {}),
        bindingsDirectory: join(directory, 'bindings'),
      });
      await writePrivateTextFile(join(directory, 'runtime-goals.json'), connection);
      if (account && config.accounts.length === 1 && context.scope.agentId === 'default')
        await writePrivateTextFile(join(config.storage.dataRoot, 'runtime-goals.json'), connection);
      nativeGrants.set(key, grant);
      if (openClawBridge) preparedBridges.add(key);
    })();
    nativeWrites.set(key, pending);
    try {
      await pending;
    } catch (error) {
      nativeWrites.delete(key);
      throw error;
    }
  }
  let localeGeneration = 0;
  interface ResumeState {
    completedGeneration?: number;
    completedLocale?: 'en' | 'zh-CN';
    inFlight?:
      | {
          promise: Promise<void>;
          generation: number;
          locale: 'en' | 'zh-CN';
          partial: boolean;
        }
      | undefined;
  }
  const resumeStates = new Map<string, ResumeState>();
  async function executeAgentResume(
    context: RequestContext,
    state: ResumeState,
    attemptGeneration: number,
    attemptLocale: 'en' | 'zh-CN',
    partial: boolean,
  ) {
    const scopeKey = dataScopeKey(context.scope);
    const agentKey = nativeKey(context);
    if (partial) {
      pendingAuthResumeContexts.set(agentKey, structuredClone(context));
      if (requiresProfileMigration || requiresModelUpgrade) {
        pendingAuthMigrationScopes.add(scopeKey);
      }
    }
    // Initialize storage interceptors before resuming work for this scope.
    await plugins.initialize(context);
    if (backgroundStop.signal.aborted) return;
    const blocked = (await plugins.list(context)).some(
      (plugin) =>
        plugin.desiredEnabled &&
        plugin.state === 'error' &&
        plugin.manifest.capabilities?.includes('storage:intercept'),
    );
    if (backgroundStop.signal.aborted) return;
    if (!blocked) {
      if (partial && localRuntimesPending) {
        const earlyReady = nativeRuntime
          ? await nativeRuntime.resumeConversationsOnly(
              context,
              () => backgroundStop.signal.aborted,
              (profileId) => pendingLocalProfiles.has(profileId),
            )
          : (await conversations.resume(context), true);
        if (earlyReady) {
          earlyUpgradedScopes.add(scopeKey);
          if (!requiresProfileMigration) {
            pendingAuthMigrationScopes.delete(scopeKey);
            if (requiresModelUpgrade) refreshMigrationHold?.();
          }
        }
      } else {
        await ingestion?.resume(context);
        if (backgroundStop.signal.aborted) return;
        if (initializeDefaultSchedules) {
          let canCreateDefaultSchedules = false;
          if (execution && compiler && !usesDebugExecution) {
            const decided = await decisionEnabled?.(context);
            if (backgroundStop.signal.aborted) return;
            if (decided) {
              const account = await readAccount(context);
              if (backgroundStop.signal.aborted) return;
              canCreateDefaultSchedules = !dependencies.managesAccountSchedules?.(
                account?.providerId,
              );
            }
          }
          await initializeDefaultSchedules(
            context,
            canCreateDefaultSchedules,
            Boolean(execution && compiler && !usesDebugExecution),
            attemptLocale,
          );
        }
        if (backgroundStop.signal.aborted) return;
        memoryProcessing?.resume(context);
        await conversations.resume(context);
        if (backgroundStop.signal.aborted) return;
        await taskNudge?.resume(context);
        if (backgroundStop.signal.aborted) return;
        await resumeTaskConfirmations?.(context);
        if (backgroundStop.signal.aborted) return;
        await goalDefaultSchedules?.resume(context);
        if (backgroundStop.signal.aborted) return;
        await processing?.resume(context);
        if (backgroundStop.signal.aborted) return;
        if (attemptGeneration === localeGeneration && attemptLocale === displayLanguage) {
          state.completedGeneration = attemptGeneration;
          state.completedLocale = attemptLocale;
        }
        const ownerKey = `${context.scope.tenantId}\n${context.scope.accountId}`;
        migrationSucceededScopes.add(scopeKey);
        pendingAuthResumeContexts.delete(agentKey);
        const clearedScope = migrationFailedScopes.delete(scopeKey);
        const clearedPendingAuth = pendingAuthMigrationScopes.delete(scopeKey);
        if (
          clearedScope ||
          clearedPendingAuth ||
          postRestoreMigrationPending ||
          migrationFailedGlobal ||
          migrationFailedOwners.has(ownerKey)
        ) {
          refreshMigrationHold?.();
        }
      }
    }
  }
  async function resumeAgent(context: RequestContext) {
    const key = nativeKey(context);
    let state = resumeStates.get(key);
    if (!state) {
      state = {};
      resumeStates.set(key, state);
    }
    while (true) {
      if (backgroundStop.signal.aborted) return;
      if (
        state.completedGeneration === localeGeneration &&
        state.completedLocale === displayLanguage
      ) {
        return;
      }
      if (state.inFlight) {
        const currentInFlight = state.inFlight;
        try {
          await currentInFlight.promise;
        } catch (error) {
          if (
            backgroundStop.signal.aborted ||
            (currentInFlight.generation === localeGeneration &&
              currentInFlight.locale === displayLanguage &&
              (!currentInFlight.partial || localRuntimesPending))
          ) {
            throw error;
          }
          continue;
        }
        if (backgroundStop.signal.aborted) return;
        if (
          state.completedGeneration === localeGeneration &&
          state.completedLocale === displayLanguage
        ) {
          return;
        }
        if (
          currentInFlight.generation === localeGeneration &&
          currentInFlight.locale === displayLanguage &&
          (!currentInFlight.partial || localRuntimesPending)
        ) {
          return;
        }
        continue;
      }
      const attemptGeneration = localeGeneration;
      const attemptLocale = displayLanguage;
      const attemptPartial = localRuntimesPending;
      let inFlightEntry: ResumeState['inFlight'];
      const run = executeAgentResume(
        context,
        state,
        attemptGeneration,
        attemptLocale,
        attemptPartial,
      ).finally(() => {
        if (state.inFlight === inFlightEntry) {
          state.inFlight = undefined;
        }
      });
      inFlightEntry = {
        promise: run,
        generation: attemptGeneration,
        locale: attemptLocale,
        partial: attemptPartial,
      };
      state.inFlight = inFlightEntry;
      await run;
      if (
        backgroundStop.signal.aborted ||
        (attemptGeneration === localeGeneration &&
          attemptLocale === displayLanguage &&
          (!attemptPartial || localRuntimesPending))
      ) {
        return;
      }
    }
  }
  const authenticateNative = async (token: string, agentId?: string) => {
    const digest = (value: string) => createHash('sha256').update(value).digest();
    for (const grant of nativeGrants.values())
      if (timingSafeEqual(digest(token), digest(grant.token))) {
        if (agentId !== undefined && agentId !== grant.context.scope.agentId) break;
        await agents.resolve(grant.context, grant.context.scope.agentId);
        return structuredClone(grant.context);
      }
    throw new ApplicationError('unauthenticated', 'Invalid native Agent credential');
  };
  try {
    const configuredDecision = config.decision?.enabled
      ? await createConfiguredDecisionProvider(
          (({ enabled: _enabled, ...settings }) => settings)(config.decision),
          config.plugins,
          dependencies.installedPlugins,
        )
      : config.decision === undefined
        ? dependencies.ingestion?.provider
        : undefined;
    async function mainDispatchProfile(context: RequestContext) {
      const main = await conversations.main(context);
      const runtimes = nativeRuntime?.runtimes;
      const profiles = runtimes?.list(context) ?? [];
      const profile = main.runtimeProfileId
        ? profiles.find((p) => p.profileId === main.runtimeProfileId)
        : profiles[0];
      return { main, runtimes, profile };
    }
    const decisionSettings = createDecisionModelSettings({
      mainUnavailable: async (context) => {
        const { main, runtimes, profile } = await mainDispatchProfile(context);
        if (!profile || !runtimes) return 'main_harness_unavailable';
        if (profile.kind === 'pi' && !main.runtimeModel) return 'model_unselected';
        return runtimes.desktopDefaultStatus?.(context, profile.profileId)?.availability ===
          'unavailable'
          ? 'main_harness_unavailable'
          : undefined;
      },
      modelUsage,
      storage,
      secrets: createRuntimeSecretStore(
        join(config.storage.dataRoot, 'auth', 'decision-models.json'),
      ),
      installed: dependencies.installedPlugins!,
      configuration: config.plugins,
      ...(config.decision ? { defaults: config.decision } : {}),
      ...(configuredDecision ? { fallback: configuredDecision } : {}),
    });
    decisionEnabled = decisionSettings.enabled;
    startupPhase(dependencies, 'decision_provider');
    const preferences = dependencies.ingestion?.snapshot;
    processing = startEventProcessing(
      hookedStorage,
      {
        maxAgeSeconds: config.eventMaxAgeSeconds,
        ...(dependencies.monitoring?.activity
          ? { onActivity: dependencies.monitoring.activity }
          : {}),
        provider: decisionSettings.resolveProvider,
        processing: decisionSettings.processing,
        dispatchEvents: async (context, input) => {
          const { main, runtimes, profile } = await mainDispatchProfile(context);
          if (!runtimes || !profile)
            throw new ApplicationError('unavailable', 'main_harness_unavailable');
          await runtimes.runEventDispatch(context, {
            ...input,
            profileId: profile.profileId,
            conversationId: main.conversationId,
            ...(main.runtimeModel && { model: main.runtimeModel }),
          });
        },
        decisionEnabled: decisionSettings.enabled,
        canStartBackground,
        mergeWindowMs: async (context) =>
          (await backgroundBudget.executionPolicy(context)).mergeWindowMs,
        ...createScheduledConversationRouting(storage, conversations),
        onDecided: (tx, record) => memoryProcessing?.enqueueEvent(tx, record),
        memoryProfile: async (context, received, sharedRoutingContext) => {
          if (received.event.client.app === 'hh.scheduler') return undefined;
          const definition = await agents.getDefinition(context);
          if (sharedRoutingContext) return readEnterpriseContext(definition);
          const [user, enterprise] = await Promise.all([
            readMemory(definition, 'user'),
            readEnterpriseContext(definition),
          ]);
          const escape = (text: string) => text.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
          return `<memory source="USER.md">${escape(user.text)}</memory>\n<enterprise>${escape(enterprise)}</enterprise>`;
        },

        snapshot: async (context) => {
          const source = dependencies.ingestion?.context;
          const sameOwner =
            source &&
            dataScopeKey(source.scope) === dataScopeKey(context.scope) &&
            source.principalId === context.principalId;
          const configured = sameOwner
            ? typeof preferences === 'function'
              ? await preferences(context)
              : preferences
            : undefined;
          const user = await readMemory(await agents.getDefinition(context), 'user');
          return liveDecisionSnapshot(
            storage,
            conversations,
            context,
            {
              subscriptions: configured?.subscriptions ?? { subscribed: [], available: [] },
              user_profile: [configured?.user_profile, user.text].filter(Boolean).join('\n\n'),
            },
            await defaultScheduleIds(hookedStorage, context),
          );
        },
        receiver:
          dependencies.ingestion?.receiver ??
          createConversationEventReceiver(storage, conversations),
      },
      async (context, origin) => {
        const conversation = await conversations.get(context, origin.conversationId);
        return {
          conversationId: conversation.conversationId,
          ...(conversation.goalId ? { goalId: conversation.goalId } : {}),
        };
      },
    );
    // Restored memory jobs can open the first Harness connection and freeze its tool catalog.
    if (dependencies.ingestion) {
      ingestion = assembleIngestion(
        hookedStorage,
        dependencies.ingestion,
        processing.events,
        registry,
      );
    } else {
      // Installations without a static ingestion file still contribute their application catalogs.
      const account = config.accounts[0];
      const scope = config.ingestionScope ?? {
        tenantId: account?.tenantId ?? 'default',
        accountId: account?.accountId ?? 'local-user',
        agentId: 'default',
      };
      for (const factory of dependencies.installedPlugins!.channels()) {
        if (
          !factory.configurationOptional ||
          registry.policy(factory.pluginId ?? factory.id)?.enabled === false
        )
          continue;
        try {
          discoveredDeployments.push(
            await factory.configure(
              {},
              {
                baseDirectory: config.agent.baseDirectory,
                dataDirectory: config.storage.dataRoot,
                request: {
                  scope,
                  principalId: scope.accountId,
                  requestId: randomUUID(),
                  traceId: randomUUID(),
                },
              },
            ),
          );
        } catch {
          log.warn('channel.installation.unavailable', {
            pluginId: factory.pluginId ?? factory.id,
          });
        }
      }
      if (discoveredDeployments.length)
        ingestion = assembleIngestion(
          hookedStorage,
          {
            dataDirectory: config.storage.dataRoot,
            deployments: discoveredDeployments,
            channels: discoveredDeployments.flatMap((d) =>
              d.registration ? [d.registration] : [],
            ),
          },
          processing.events,
          registry,
        );
    }
    sourceTools = createSourceToolService(processing.events, ingestion?.channels);
    const taskConfirmations = createTaskConfirmationService(storage, conversations, {
      async afterChange(context, taskId, goalId) {
        if (goalId) void goalWorkspace.refresh(context.scope, goalId);
        await taskNudge?.changed(context, taskId);
      },
      onPending(context, confirmationId, retry) {
        processing!.scheduler.clock.schedule(
          context,
          `task-confirmation:${confirmationId}`,
          Date.now() + 60_000,
          async () => {
            try {
              await retry();
            } catch (error) {
              log.error('task_confirmation.delivery_failed', {
                errorType: error instanceof Error ? error.name : 'Unknown',
              });
            }
          },
        );
      },
    });
    resumeTaskConfirmations = async (context) => {
      try {
        await taskConfirmations.flush(context);
      } catch (error) {
        log.error('task_confirmation.recovery_failed', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
        processing!.scheduler.clock.schedule(
          context,
          'task-confirmation:recovery',
          Date.now() + 60_000,
          () => resumeTaskConfirmations!(context),
        );
      }
    };
    taskNudge = createTaskNudge({
      storage,
      conversations,
      scheduler: processing.scheduler,
      enabled: () => registry.policy('hh-goals')?.enabled !== false,
    });
    initializeDefaultSchedules = createDefaultSchedules({
      storage: hookedStorage,
      scheduler: processing.scheduler,
      conversations,
      signal: backgroundStop.signal,
    });
    goalDefaultSchedules = createGoalDefaultSchedules({
      displayLanguage: () => displayLanguage,
      storage,
      scheduler: processing.scheduler,
      conversations,
      goalsRoot: join(storage.databasePath, '..', '..', 'goals'),
      signal: backgroundStop.signal,
    });
    // 记忆服务的落点按 Agent workspace/dataRoot 解析，生成循环与端上 CRUD 共用。
    const memoryWikiRoot = async (context: RequestContext) =>
      join(
        config.storage.dataRoot,
        'memory',
        context.scope.tenantId,
        context.scope.accountId,
        context.scope.agentId,
        'wiki',
      );
    const memoryUserFile = async (context: RequestContext) =>
      join((await agents.getDefinition(context)).workspace, 'USER.md');
    const decisionReranker = dependencies.embeddingSettings && dependencies.memoryDecisionReranker;
    const generationSettings = createMemoryGenerationSettings({
      storage,
      secrets: createRuntimeSecretStore(
        join(config.storage.dataRoot, 'auth', 'memory-generation.json'),
      ),
      ...(decisionReranker
        ? {
            async validateRecallProvider(provider: string | null) {
              if (
                provider &&
                provider !== codexRecallProvider &&
                !decisionSettings.accountModels().some((p) => p.providerId === provider)
              )
                throw new ApplicationError('invalid_request', 'memory_recall_model_unavailable');
            },
          }
        : {}),
      async validate(context, value) {
        if (value.model?.model) {
          await modelSettings.checkInference(context, { ...value.model, model: value.model.model });
        }
        if (value.profileModel) {
          const runtimes = nativeRuntime?.runtimes;
          const profile = runtimes
            ?.list(context)
            .find((item) => item.profileId === value.profileModel!.profileId);
          if (!runtimes || profile?.kind !== 'codex')
            throw new ApplicationError('invalid_request', 'memory_runtime_unavailable');
          await runtimes.checkInference(context, profile.profileId);
          const models = await runtimes.models!(context, profile.profileId);
          if (
            !models.some(
              (model) =>
                model.id === value.profileModel!.model &&
                model.provider === value.profileModel!.provider &&
                model.available !== false &&
                !model.configurationId &&
                !model.accountProviderId,
            )
          )
            throw new ApplicationError('invalid_request', 'memory_generation_config_invalid');
        }
      },
    });
    if (decisionReranker) {
      const assessMainRecall = createMainMemoryAssessor({
        selection: generationSettings.recallProvider,
        runtimes: nativeRuntime?.runtimes,
        async assessConfigured(context, input, selection) {
          const { provider, providerId, model } = await decisionSettings.resolveRecallProvider(
            context,
            selection,
          );
          const reranker =
            providerId === decisionReranker.providerId ? decisionReranker.create(model) : undefined;
          return (
            reranker?.assess?.(context, input) ?? assessRecallWithDecision(provider, context, input)
          );
        },
      });
      mainMemoryAssessor = {
        async assess(context, input, signal) {
          return modelUsage.observe(
            context,
            {
              id: 'memory-recall:' + randomUUID(),
              scenario: 'memory_generation',
              source: currentModelUsageSource(context) ?? 'background',
              sessionId: 'memory-recall',
              title: '记忆召回判断',
            },
            () => assessMainRecall(context, input, signal),
          );
        },
      };
    }
    async function resolveGenerationModel(
      context: RequestContext,
    ): Promise<MemoryGenerationModelRef> {
      const value = await generationSettings.resolve(context);
      if (value?.profileModel) return { kind: 'profile', profile: value.profileModel };
      if (value?.direct) {
        return {
          kind: 'direct',
          direct: {
            ...value.direct,
            provider: 'openai-compatible',
            timeoutMs: 600_000,
            maxOutputTokens: 8192,
          },
        };
      }
      const ref = value?.model;
      if (ref)
        return ref.model && (ref.configurationId || ref.accountProviderId)
          ? { kind: 'settings', settings: ref }
          : { kind: 'profile' };
      return resolveDefaultGenerationModel(context);
    }
    async function resolveDefaultGenerationModel(
      context: RequestContext,
    ): Promise<MemoryGenerationModelRef> {
      const conversation = await conversations.main(context);
      const runtimes = nativeRuntime?.runtimes;
      const profiles = runtimes?.list(context) ?? [];
      if (runtimes && dependencies.embeddingSettings) {
        let accountLuna: MemoryGenerationModelSelection | undefined;
        for (const profile of profiles) {
          if (profile.kind !== 'codex') continue;
          try {
            const models = (await runtimes.models!(context, profile.profileId)).filter(
              (model) => model.available !== false,
            );
            const luna = models.find(
              (model) =>
                model.source === 'native' &&
                !model.configurationId &&
                !model.accountProviderId &&
                (model.id === 'gpt-6-luna' || model.id === 'luna'),
            );
            if (luna)
              return {
                kind: 'profile',
                profile: {
                  profileId: profile.profileId,
                  model: luna.id,
                  ...(luna.provider ? { provider: luna.provider } : {}),
                },
              };
            const accountModel = models.find(
              (model) => model.id === 'openai/codex-gpt-6-luna-medium' && model.accountProviderId,
            );
            if (!accountLuna && accountModel?.accountProviderId)
              accountLuna = {
                model: accountModel.id,
                accountProviderId: accountModel.accountProviderId,
              };
          } catch {
            // Discovery is optional for the automatic preference. Keep the established fallback.
          }
        }
        if (accountLuna) return { kind: 'settings', settings: accountLuna };
      }
      const profile = conversation.runtimeProfileId
        ? profiles.find((item) => item.profileId === conversation.runtimeProfileId)
        : profiles[0];
      if (profile?.kind === 'pi') {
        const models = conversation.runtimeModel
          ? []
          : await runtimes!.models!(context, profile.profileId);
        const selected =
          conversation.runtimeModel ??
          models.find((model) => model.isDefault && model.available !== false) ??
          models.find((model) => model.available !== false);
        if (!selected || (!selected.configurationId && !selected.accountProviderId))
          throw new ApplicationError('unavailable', 'memory_generation_model_unselected');
        return {
          kind: 'settings',
          settings: {
            model: selected.id,
            ...(selected.configurationId ? { configurationId: selected.configurationId } : {}),
            ...(selected.accountProviderId
              ? { accountProviderId: selected.accountProviderId }
              : {}),
          },
        };
      }
      return { kind: 'profile' };
    }
    function completeMemoryProfile(
      context: RequestContext,
      profile: MemoryGenerationProfileModel | undefined,
      input: { prompt: string; maxOutputTokens: number; signal: AbortSignal },
      namespace: string,
    ) {
      const request = {
        ...(profile?.model ? { model: profile.model } : {}),
        ...(profile?.provider ? { provider: profile.provider } : {}),
        prompt: input.prompt,
        maxOutputTokens: input.maxOutputTokens,
        signal: input.signal,
        namespace,
      };
      const runtimes = nativeRuntime?.runtimes;
      if (runtimes) return runtimes.complete(context, profile?.profileId, request);
      if (profile) throw new ApplicationError('unavailable', 'memory_runtime_unavailable');
      return defaultInference(context, request);
    }
    function memoryModelName(ref: MemoryGenerationModelRef) {
      return ref.kind === 'settings'
        ? ref.settings.model
        : ref.kind === 'direct'
          ? ref.direct.model
          : ref.profile?.model;
    }
    async function describeGenerationConfig(
      context: RequestContext,
      saved: Awaited<ReturnType<typeof generationSettings.get>>,
    ) {
      if (!dependencies.embeddingSettings) return saved;
      const defaultModel = await resolveDefaultGenerationModel(context)
        .then(memoryModelName)
        .catch(() => undefined);
      const effectiveModel =
        saved.profileModel || saved.direct || saved.model
          ? await resolveGenerationModel(context)
              .then(memoryModelName)
              .catch(() => undefined)
          : defaultModel;
      const recallProvider = decisionReranker
        ? await generationSettings.recallProvider(context)
        : undefined;
      return {
        ...saved,
        ...(decisionReranker
          ? {
              recallModel: {
                provider: recallProvider === undefined ? codexRecallProvider : recallProvider,
                eventModel: (await decisionSettings.api.get(context)).model,
                options: [
                  { value: codexRecallProvider, label: 'Codex Luna' },
                  ...decisionSettings.accountModels().map((p) => ({
                    value: p.providerId,
                    label: p.defaultModel,
                  })),
                ],
              },
            }
          : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(effectiveModel ? { effectiveModel } : {}),
      };
    }

    const rawMemoryModel = createLlmMemoryModel({
      resolve: resolveGenerationModel,
      complete(context, input) {
        return modelSettings.complete(context, { ...input, model: input.model! });
      },
      completeProfile(context, input) {
        return completeMemoryProfile(context, input.profile, input, 'memory-compress');
      },
    });
    const memoryModel: MemoryModel = {
      ...rawMemoryModel,
      model: 'memory-generation',
      generate: (context, request, callOptions) =>
        modelUsage.observe(
          context,
          {
            id: 'memory:' + randomUUID(),
            scenario: 'memory_generation',
            source: currentModelUsageSource(context) ?? 'background',
            sessionId: 'memory-compress',
            title: '记忆生成',
          },
          () => rawMemoryModel.generate(context, request, callOptions),
        ),
    };
    const memoryStorage = {
      memory: openedStorage.memory.documents,
      recentMemory: openedStorage.memory.recent,
      recentJsonl: openedStorage.memory.recentJsonl,
    };
    const recentMemory = config.memory?.enabled
      ? createRecentMemoryService(memoryStorage.recentMemory, memoryStorage.recentJsonl)
      : undefined;
    type GraphModelStatus = Pick<MemoryServiceStatus['graph'], 'modelSource' | 'model' | 'reason'>;
    let invalidateGraphModel: ((context: RequestContext) => void) | undefined;
    let graphModelStatus: ((context: RequestContext) => Promise<GraphModelStatus>) | undefined;
    let embedding: EmbeddingProvider | undefined;
    if (config.memory?.enabled) {
      let embeddingUnavailableReason: string | undefined;
      if (config.memory.embedding) {
        try {
          embedding = await createEmbeddingProvider(
            config.memory.embedding,
            modelUsage,
            dependencies.embeddingTransport,
          );
        } catch (error) {
          if (!(error instanceof ApplicationError) || error.code !== 'unavailable') throw error;
          embeddingUnavailableReason = 'model_not_ready';
          log.info('memory.embedding_unavailable', { reason: embeddingUnavailableReason });
        }
      }
      const graphLlm = config.memory.graph.llm;
      const configuredGraphModel =
        graphLlm?.provider === 'model-settings' && graphLlm.model
          ? {
              model: graphLlm.model,
              ...(graphLlm.configurationId ? { configurationId: graphLlm.configurationId } : {}),
              ...(graphLlm.accountProviderId
                ? { accountProviderId: graphLlm.accountProviderId }
                : {}),
            }
          : undefined;
      async function resolveGraphModel(
        context: RequestContext,
        main?: Awaited<ReturnType<ConversationService['main']>>,
      ) {
        const graph = (await generationSettings.get(context)).graphModel;
        if (graph === undefined && configuredGraphModel)
          return { kind: 'settings', settings: configuredGraphModel, deployment: true } as const;
        if (graph !== undefined || dependencies.embeddingSettings) {
          const ref: MemoryGenerationModelRef = !graph
            ? await resolveGenerationModel(context)
            : 'profileModel' in graph
              ? { kind: 'profile', profile: graph.profileModel }
              : { kind: 'settings', settings: graph.model };
          return { kind: 'memory-model', ref } as const;
        }
        const conversation = main ?? (await conversations.main(context));
        const runtimes = nativeRuntime?.runtimes;
        const profiles = runtimes?.list(context) ?? [];
        const profile = conversation.runtimeProfileId
          ? profiles.find((p) => p.profileId === conversation.runtimeProfileId)
          : profiles[0];
        const available =
          !conversation.runtimeModel && runtimes && profile
            ? await runtimes.models!(context, profile.profileId)
            : [];
        const selected =
          conversation.runtimeModel ??
          available.find((m) => m.isDefault && m.available !== false) ??
          available.find((m) => m.available !== false);
        if (selected?.configurationId || selected?.accountProviderId)
          return {
            kind: 'settings',
            settings: {
              model: selected.id,
              ...(selected.configurationId ? { configurationId: selected.configurationId } : {}),
              ...(selected.accountProviderId
                ? { accountProviderId: selected.accountProviderId }
                : {}),
            },
          } as const;
        if (!selected) throw new ApplicationError('unavailable', 'graph_model_not_selected');
        if (!runtimes || !profile)
          throw new ApplicationError('unavailable', 'graph_runtime_not_available');
        if (profile.kind !== 'codex')
          throw new ApplicationError('unavailable', 'graph_native_inference_unsupported');
        return {
          kind: 'native',
          runtimes,
          profileId: profile.profileId,
          model: selected.id,
          ...(selected.provider ? { provider: selected.provider } : {}),
        } as const;
      }
      const graphChecks = new Map<
        string,
        { selection: string; expiresAt: number; result: Promise<GraphModelStatus> }
      >();
      invalidateGraphModel = (context) =>
        graphChecks.delete(JSON.stringify([dataScopeKey(context.scope), context.principalId]));
      const checkKey = (
        context: RequestContext,
        main: Awaited<ReturnType<ConversationService['main']>> | undefined,
      ) => ({
        scope: JSON.stringify([dataScopeKey(context.scope), context.principalId]),
        selection: JSON.stringify([main?.runtimeProfileId, main?.runtimeModel]),
      });
      function cacheGraphCheck(
        key: ReturnType<typeof checkKey>,
        result: Promise<GraphModelStatus>,
      ) {
        const entry = { selection: key.selection, expiresAt: Date.now() + 10_000, result };
        graphChecks.set(key.scope, entry);
        setTimeout(() => {
          if (graphChecks.get(key.scope) === entry) graphChecks.delete(key.scope);
        }, 10_000).unref();
        return result;
      }
      function graphModelRoute(
        model: Awaited<ReturnType<typeof resolveGraphModel>>,
      ): GraphModelStatus {
        if (model.kind === 'settings') {
          return {
            modelSource: 'deployment' in model ? 'deployment' : 'model-settings',
            model: model.settings.model,
          };
        }
        if (model.kind === 'memory-model') {
          const name = memoryModelName(model.ref);
          return { modelSource: 'model-settings', ...(name ? { model: name } : {}) };
        }
        return { modelSource: 'runtime', model: model.model };
      }
      async function checkGraphModel(
        context: RequestContext,
        refresh = false,
      ): Promise<GraphModelStatus> {
        try {
          const main = configuredGraphModel ? undefined : await conversations.main(context);
          const key = checkKey(context, main);
          const current = graphChecks.get(key.scope);
          if (!refresh && current?.selection === key.selection && current.expiresAt > Date.now())
            return current.result;

          let timeout: ReturnType<typeof setTimeout> | undefined;
          const result = Promise.race([
            (async () => {
              const model = await resolveGraphModel(context, main);
              const route = graphModelRoute(model);
              try {
                if (model.kind === 'settings')
                  await modelSettings.checkInference(context, model.settings);
                else if (model.kind === 'memory-model') {
                  const ref = model.ref;
                  if (ref.kind === 'settings')
                    await modelSettings.checkInference(context, {
                      ...ref.settings,
                      model: ref.settings.model!,
                    });
                  else if (ref.kind === 'profile' && ref.profile)
                    await nativeRuntime?.runtimes.checkInference(context, ref.profile.profileId);
                } else await model.runtimes.checkInference(context, model.profileId);
                return route;
              } catch (error) {
                return { ...route, reason: graphModelFailure(error).message };
              }
            })(),
            new Promise<GraphModelStatus>((resolve) => {
              timeout = setTimeout(
                () => resolve({ reason: 'graph_model_availability_timeout' }),
                5000,
              );
              timeout.unref();
            }),
          ])
            .catch((error: unknown) => ({ reason: graphModelFailure(error).message }))
            .finally(() => clearTimeout(timeout));
          return cacheGraphCheck(key, result);
        } catch (error) {
          return { reason: graphModelFailure(error).message };
        }
      }
      if (graphLlm)
        graphModelStatus =
          graphLlm.provider === 'model-settings'
            ? checkGraphModel
            : async () => ({ modelSource: 'deployment', model: graphLlm.model });
      try {
        memoryStore = await createMemoryService({
          canStartBackground,
          storage: memoryStorage.memory,
          config: config.memory,
          ...(recentMemory ? { recentMemory } : {}),
          ...(embedding ? { embedding } : {}),
          ...(embeddingUnavailableReason ? { embeddingUnavailableReason } : {}),
          ...(graphLlm
            ? {
                ...(graphLlm.provider === 'model-settings'
                  ? {
                      graphAvailability: async (context, refresh) =>
                        (await checkGraphModel(context, refresh)).reason,
                    }
                  : {}),
                graph: createGraphExtractor(graphLlm, {
                  usage: modelUsage,
                  noiseFilter: config.memory.retrieval.noiseFilter ?? true,
                  async complete(context, input) {
                    let key: ReturnType<typeof checkKey> | undefined;
                    let route: GraphModelStatus = {};
                    try {
                      const main = configuredGraphModel
                        ? undefined
                        : await conversations.main(context);
                      key = checkKey(context, main);
                      const model = await resolveGraphModel(context, main);
                      route = graphModelRoute(model);
                      if (model.kind === 'settings')
                        return await modelSettings.complete(context, {
                          ...input,
                          ...model.settings,
                        });
                      if (model.kind === 'memory-model') {
                        const ref = model.ref;
                        if (ref.kind === 'settings')
                          return await modelSettings.complete(context, {
                            ...input,
                            ...ref.settings,
                            model: ref.settings.model!,
                          });
                        if (ref.kind === 'direct')
                          return JSON.stringify(
                            await requestModelJson(
                              { ...ref.direct, maxOutputTokens: input.maxOutputTokens },
                              undefined,
                              context,
                              input.prompt,
                              input.signal,
                            ),
                          );
                        return await completeMemoryProfile(
                          context,
                          ref.profile,
                          input,
                          'graph-generate',
                        );
                      }
                      return await model.runtimes.complete(context, model.profileId, {
                        ...('model' in model
                          ? {
                              model: model.model,
                              ...(model.provider ? { provider: model.provider } : {}),
                            }
                          : {}),
                        prompt: input.prompt,
                        maxOutputTokens: input.maxOutputTokens,
                        signal: input.signal,
                        namespace: 'graph-generate',
                      });
                    } catch (error) {
                      const failure = graphModelFailure(error);
                      if (
                        key &&
                        [
                          'graph_model_access_denied',
                          'graph_model_login_required',
                          'graph_model_configuration_missing',
                          'graph_native_cli_missing',
                          'model_configuration_changed',
                          'model_credential_missing',
                          'model_protocol_unavailable',
                        ].includes(failure.message)
                      )
                        cacheGraphCheck(
                          key,
                          Promise.resolve({ ...route, reason: failure.message }),
                        );
                      throw failure;
                    }
                  },
                }),
              }
            : {}),
          ...(dependencies.memoryReranker
            ? {
                reranker: {
                  ...(dependencies.memoryReranker.model
                    ? { model: dependencies.memoryReranker.model }
                    : {}),
                  profile: dependencies.memoryReranker.profile,
                  ...(memoryAssessor?.assess ? { assess: memoryAssessor.assess } : {}),
                  close: () => dependencies.memoryReranker!.close(),
                  select: (context, input) =>
                    modelUsage.observe(
                      context,
                      {
                        id: 'memory-recall:' + randomUUID(),
                        scenario: 'memory_generation',
                        source: currentModelUsageSource(context) ?? 'background',
                        sessionId: 'memory-recall',
                        title: '记忆召回判断',
                      },
                      () => dependencies.memoryReranker!.select(context, input),
                    ),
                },
              }
            : {}),
          async authorizeGoal(context, goalId) {
            const goal = await storage.goals.get(context.scope, goalId);
            if (!goal || goal.ownerPrincipalId !== context.principalId)
              throw new ApplicationError('forbidden', 'memory_goal_forbidden');
          },
        });
      } catch (error) {
        await embedding?.close();
        throw error;
      }
    }
    const store = memoryStore;
    startupPhase(dependencies, 'memory_service');
    if (store) {
      dependencies.registerEmbeddingActivation?.(async (configuration, transport) => {
        const next = configuration
          ? await createEmbeddingProvider(configuration, modelUsage, transport)
          : undefined;
        try {
          await store.replaceEmbedding({ configuration, provider: next });
        } catch (error) {
          await next?.close().catch(() => {});
          throw error;
        }
        embedding = next;
      });
    }
    const projection = store ? createMemoryGenerationProjection(hookedStorage, store) : undefined;
    const publishedMemoryStore =
      store && projection
        ? {
            ...store,
            async status(context: RequestContext) {
              const status = await store.status(context);
              if (!status.graph.configuredEnabled || !graphModelStatus) return status;
              const { model, modelSource } = await graphModelStatus(context);
              return {
                ...status,
                graph: {
                  ...status.graph,
                  ...(model ? { model } : {}),
                  ...(modelSource ? { modelSource } : {}),
                },
              };
            },
            async recall(...args: Parameters<typeof store.recall>) {
              await projection.flush(args[0]);
              return store.recall(...args);
            },
            async list(...args: Parameters<typeof store.list>) {
              await projection.flush(args[0]);
              return store.list(...args);
            },
            async graph(...args: Parameters<typeof store.graph>) {
              await projection.flush(args[0]);
              return store.graph(...args);
            },
            async get(...args: Parameters<typeof store.get>) {
              await projection.flush(args[0]);
              return store.get(...args);
            },
            async conflicts(...args: Parameters<typeof store.conflicts>) {
              await projection.flush(args[0]);
              return store.conflicts(...args);
            },
          }
        : undefined;
    const memoryWikiService = async (context: RequestContext) =>
      createMemoryGenerationService(hookedStorage, memoryModel, {
        usage: modelUsage,
        wikiDir: await memoryWikiRoot(context),
        userFile: await memoryUserFile(context),
        ...(projection ? { recallProjection: projection } : {}),
      });
    const memoryWikiReader = createMemoryGenerationService(hookedStorage, memoryModel, {
      ...(projection ? { recallProjection: projection } : {}),
    });
    if (publishedMemoryStore && projection) {
      memoryWriter = memoryWikiService;
      localMemoryReader = { store: publishedMemoryStore, projection, generated: memoryWikiReader };
    }
    scopedPreferenceRules = memoryWikiReader.scopedPreferences;
    const ideaPlugins = config.memory?.enabled
      ? withMemoryIdeaSuggestions(plugins, {
          storage: hookedStorage,
          prompts: createPromptService(),
          async memories(context) {
            const page = await memoryWikiReader.search(context, { limit: 40 });
            return page.items
              .filter((memory) => memory.type !== 'observation' || memory.importance != null)
              .map((memory) => ({
                memoryId: memory.memoryId,
                title: memory.title,
                content: memory.content,
                changedAt: memory.updatedAt ?? memory.createdAt,
              }));
          },
          async activeGoals(context) {
            const page = await storage.goals.list(context.scope, {
              limit: 50,
              filter: { states: ['active'] },
            });
            return page.items.filter((goal) => goal.ownerPrincipalId === context.principalId);
          },
          locale: () => readAppDisplayLanguage(deviceEnvironmentFile),
          complete: (context, prompt, signal) =>
            modelUsage.observe(
              context,
              {
                id: 'idea-suggestions:' + randomUUID(),
                scenario: 'memory_generation',
                source: currentModelUsageSource(context) ?? 'background',
                sessionId: 'idea-suggestions',
                title: '推荐点子',
              },
              async () => {
                const ref = await resolveGenerationModel(context);
                if (ref.kind === 'profile')
                  return parseMemoryGenerationOutput(
                    await completeMemoryProfile(
                      context,
                      ref.profile,
                      { prompt, maxOutputTokens: 2048, signal },
                      'idea-suggestions',
                    ),
                  );
                return requestModelJson(
                  ref.kind === 'direct'
                    ? { ...ref.direct, maxOutputTokens: 2048 }
                    : {
                        provider: 'model-settings',
                        ...ref.settings,
                        timeoutMs: 120_000,
                        maxOutputTokens: 2048,
                      },
                  (inner, input) =>
                    modelSettings.complete(inner, { ...input, model: input.model! }),
                  context,
                  prompt,
                  signal,
                  'idea-suggestions',
                );
              },
            ),
        })
      : plugins;
    const profileFiles: GatewayMemory = {
      async read(context, file) {
        const agent = await agents.getDefinition(context);
        const document = await readMemory(agent, file);
        if (file !== 'agent' || !agent.soulPath) return document;
        const configuredSoul = await readLocalConfigText(agent.soulPath, { maxBytes: 65_536 });
        return configuredSoul ? { ...document, configuredSoul } : document;
      },
      write: async (context, file, text, expectedText) =>
        writeMemory(await agents.getDefinition(context), file, text, expectedText),
    };
    const memoryWikiPort: GatewayMemoryWiki = {
      get: (context, id) => memoryWikiReader.get(context, id),
      list: async (context, query) => {
        if (query.text && !projection)
          throw new ApplicationError('unavailable', 'memory_store_unavailable');
        return withModelUsageSource(context, 'user', () =>
          memoryWikiReader.search(context, {
            limit: query.limit ?? 50,
            ...(query.cursor ? { cursor: query.cursor } : {}),
            ...(query.text ? { text: query.text } : {}),
            ...(query.type ? { type: query.type } : {}),
          }),
        );
      },
      create: (context, input) =>
        withModelUsageSource(context, 'user', async () =>
          (await memoryWikiService(context)).create(context, input),
        ),
      update: async (context, memoryId, expectedRevision, patch) =>
        withModelUsageSource(context, 'user', async () =>
          (await memoryWikiService(context)).update(context, memoryId, expectedRevision, patch),
        ),
      remove: async (context, memoryId, expectedRevision) =>
        (await memoryWikiService(context)).remove(context, memoryId, expectedRevision),
      similar: async (context, text, limit, type) => {
        if (!projection) throw new ApplicationError('unavailable', 'memory_store_unavailable');
        return withModelUsageSource(context, 'user', () =>
          memoryWikiReader.similar(context, text, limit, type),
        );
      },
      async generationConfig(context) {
        const saved = await generationSettings.get(context);
        return describeGenerationConfig(context, saved);
      },
      async setGenerationConfig(context, input) {
        const saved = await generationSettings.set(context, input);
        invalidateGraphModel?.(context);
        return describeGenerationConfig(context, saved);
      },
    };
    recallLocalMemory = async (context, input) => {
      const query = Array.from(input.trigger.text.trim()).slice(0, 4096).join('');
      if (!query || !publishedMemoryStore) return undefined;
      const mode = embedding ? 'hybrid' : 'keyword';
      try {
        // A short follow-up ("发布", "把 id 给我") only makes sense next to what came just before it.
        const previous = input.messages.filter((message) => message.seq < input.trigger.seq).at(-1);
        const recent = previous ? Array.from(previous.text.trim()).slice(-300).join('') : '';
        const result = await publishedMemoryStore.recall(context, {
          query,
          // Keep verbatim evidence out of automatic recall, including the RRF fallback.
          filter: { excludeSourceKinds: ['original'] },
          ...(recent ? { context: recent } : {}),
          mode,
          // Foreground recall ranks already extracted facts without waiting on the graph model.
          ...(mode === 'hybrid' ? { includeGraph: 'stored' as const } : {}),
          topK: 5,
          rerank: false,
          maxContentChars: 4_000,
          now: memorySourceTimeInZone(input.trigger.createdAt, hostTimezone()),
          ...(input.conversation.goalId ? { goalId: input.conversation.goalId } : {}),
        });
        const items = projection
          ? await projection.filterForConversation(context, result.items, input.conversation)
          : result.items;
        const reason =
          mode === 'hybrid'
            ? Object.values(result.channels).find(
                (channel) => channel.state !== 'not_requested' && channel.reason,
              )?.reason
            : result.channels[mode].reason;
        return {
          source: 'pa',
          partial: result.partial,
          ...(reason ? { reason } : {}),
          items: items.map((item) => {
            const occurredAt = item.source.factOccurredAt ?? item.source.occurredAt;
            return {
              ...(item.title ? { title: item.title } : {}),
              content: item.content,
              ...(item.confidence === undefined ? {} : { confidence: item.confidence }),
              memoryId: item.memoryId,
              ...(occurredAt ? { occurredAt: occurredAt.slice(0, 10) } : {}),
            };
          }),
        };
      } catch (error) {
        log.error('memory_recall.failed', {
          code: error instanceof ApplicationError ? error.code : 'unavailable',
        });
        return {
          source: 'pa',
          items: [],
          partial: true,
          reason: `local_${mode}_recall_unavailable`,
        };
      }
    };
    memoryProcessing = createMemoryProcessing({
      flushProfileProjections: async (context, allowed) =>
        (await memoryWikiService(context)).flushProfileProjections(context, allowed),
      canStartBackground,
      storage: hookedStorage,
      conversations,
      model: memoryModel,
      importanceContext: async (context) => {
        const goals: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await storage.goals.list(context.scope, {
            limit: 100,
            filter: { states: ['active'] },
            ...(cursor ? { cursor } : {}),
          });
          goals.push(
            ...page.items
              .filter((goal) => goal.ownerPrincipalId === context.principalId)
              .map((goal) =>
                JSON.stringify({
                  title: goal.title,
                  description: goal.description,
                  rules: goal.rules,
                  doneWhen: goal.doneWhen,
                }),
              ),
          );
          cursor = page.nextCursor;
        } while (cursor);
        return {
          goals,
          enterpriseContext: await readEnterpriseContext(await agents.getDefinition(context)),
        };
      },
      username: async (context) => (await resolveAccount(context))?.username,
      wikiRoot: memoryWikiRoot,
      userFile: memoryUserFile,
      rawEvents: true,
      ...(projection ? { recallProjection: projection } : {}),
    });
    if (dependencies.ingestion) {
      await authorizeLocal(dependencies.ingestion.context);
      await upgradeEventStorage(hookedStorage, dependencies.ingestion.context);
      await ingestion!.resume(dependencies.ingestion.context);
      memoryProcessing.resume(dependencies.ingestion.context);
    }
    startupPhase(dependencies, 'ingestion_resume');
    registry.validateConfiguration();
    if (dependencies.diagnosticReporter)
      diagnosticReports = await createDesktopDiagnosticReports(
        join(config.storage.dataRoot, 'desktop-diagnostic-reports'),
        dependencies.diagnosticReporter,
      );
    startupPhase(dependencies, 'diagnostic_reports');
    const diagnostics = createDiagnosticService({
      storage,
      ...(ingestion ? { channels: ingestion.channels.diagnostics } : {}),
      ...dependencies.diagnostics,
      accountUsername: async (context) => (await resolveAccount(context))?.username,
      ...(config.decision?.enabled ? { decisionProvider: config.decision.provider } : {}),
    });
    // Expired messages stay excluded from reads even if physical cleanup runs later.
    recentCleanup = startLoop(
      async () => {
        await memoryStorage.recentMemory.prune(Date.now(), 1_000);
      },
      60_000,
      'after-completion',
      'recent_memory_cleanup',
    );
    startupPhase(dependencies, 'gateway_start');
    opening = dependencies.createAccountOpening?.({
      goalTasks,
      account: readAccount,
      storage,
      conversations,
      enterpriseContext: async (context) =>
        readEnterpriseContext(await agents.getDefinition(context)),
      channels: () => ingestion?.channels,
      extensionEnabled,
      goalsEnabled: () =>
        Boolean(goalDefaultSchedules) && registry.policy('hh-goals')?.enabled !== false,
      agent: async (context) => {
        const agent = (await agents.list(context)).find(
          (item) => item.agentId === context.scope.agentId,
        );
        if (!agent) throw new ApplicationError('not_found', 'Agent not found');
        return agent;
      },
      refreshGoal: async (context, id) => {
        await goalWorkspace.refresh(context.scope, id);
      },
      register: async (context, id) => {
        if (!goalDefaultSchedules)
          throw new ApplicationError('unavailable', 'Goal schedules unavailable');
        await goalWorkspace.ensure(context.scope, id);
        return goalDefaultSchedules.created(context, id);
      },
    });
    let stopping: Promise<void> | undefined;
    const makeLocalRuntimeHold =
      () =>
      (context: RequestContext, profileId: string | undefined): boolean => {
        if (!nativeRuntime) return true;
        const scopeKey = dataScopeKey(context.scope);
        const scopeFailed =
          !migrationSucceededScopes.has(scopeKey) &&
          (migrationFailedGlobal ||
            migrationFailedScopes.has(scopeKey) ||
            migrationFailedOwners.has(`${context.scope.tenantId}\n${context.scope.accountId}`));
        if (scopeFailed) return true;
        const scopeMigrationReady =
          migrationSucceededScopes.has(scopeKey) ||
          (!requiresProfileMigration &&
            (!requiresModelUpgrade || earlyUpgradedScopes.has(scopeKey)));
        if (!scopeMigrationReady) return true;
        if (!localRuntimesPending && pendingLocalProfiles.size === 0) {
          return false;
        }
        try {
          const profiles = nativeRuntime.runtimes.list(context);
          if (!profileId) {
            return !profiles.some((profile) => !pendingLocalProfiles.has(profile.profileId));
          }
          if (pendingLocalProfiles.has(profileId)) return true;
          return !profiles.some((profile) => profile.profileId === profileId);
        } catch {
          return true;
        }
      };
    refreshMigrationHold = () => {
      if (backgroundStop.signal.aborted) return;
      if (
        !localRuntimesPending &&
        !postRestoreMigrationPending &&
        pendingLocalProfiles.size === 0 &&
        pendingAuthMigrationScopes.size === 0 &&
        !migrationFailedGlobal &&
        migrationFailedScopes.size === 0 &&
        migrationFailedOwners.size === 0
      ) {
        conversations.setStartupHold?.(false);
      } else {
        conversations.setStartupHold?.(makeLocalRuntimeHold());
      }
    };
    const localRuntimes: RuntimeServiceHandle['localRuntimes'] = nativeRuntime && {
      async connection(scope: DataScope) {
        if (stopping || backgroundStop.signal.aborted) throw new Error('runtime_host_closed');
        const context = await agents.resolve(
          { scope, principalId: scope.accountId, requestId: randomUUID(), traceId: randomUUID() },
          scope.agentId,
        );
        if (stopping || backgroundStop.signal.aborted) throw new Error('runtime_host_closed');
        await publishNative(context, true);
        return join(nativeDirectory(nativeKey(context)), 'runtime-goals.json');
      },
      register(profile) {
        if (stopping || backgroundStop.signal.aborted) throw new Error('runtime_host_closed');
        nativeRuntime!.runtimes.registerHarnessProfile(profile);
      },
    };
    const installs = dependencies.harnessInstallations;
    const harnessInstallations: import('@hh/gateway').GatewayServices['harnessInstallations'] =
      installs && {
        async canManage(context, bearer) {
          if (dependencies.canManageHarnesses) return dependencies.canManageHarnesses(context);
          return (
            !dependencies.authenticate &&
            config.accounts.some(
              (account) => account.manageHarnesses === true && sameToken(account.token, bearer),
            )
          );
        },
        async codexStatus(context, selectedOnly) {
          const status = await installs.codexStatus(selectedOnly);
          const active = nativeRuntime?.runtimes.defaultEntryPath(context, 'codex');
          return active && active !== status.runningPath
            ? { ...status, pendingPath: status.runningPath, runningPath: active }
            : status;
        },
        async configureCodex(action, value) {
          const changed =
            action === 'select'
              ? await installs.selectCodex(value)
              : await installs.updateCodex(value);
          if (changed) await nativeRuntime?.runtimes.invalidateManagedEntry('codex');
        },
        async status() {
          const rows = await Promise.all(
            harnessKinds.map(async (kind) => [kind, Boolean(await installs.discover(kind, true))]),
          );
          return Object.fromEntries(rows);
        },
        async install(kind) {
          const before = kind === 'codex' ? await installs.discover(kind) : undefined;
          const { version, command } = await installs.install(kind);
          if (kind === 'codex' && before?.command !== command)
            await nativeRuntime?.runtimes.invalidateManagedEntry(kind);
          return { version };
        },
        async connect(context, kind) {
          if (context.principalId !== context.scope.accountId)
            throw new ApplicationError(
              'forbidden',
              'Only the account owner can connect its hosted Harness',
            );
          if (!localRuntimes || !dependencies.connectManagedHarness)
            throw new ApplicationError('unavailable', 'harness_unavailable');
          const profileId = await dependencies.connectManagedHarness(
            localRuntimes,
            context.scope,
            kind,
          );
          pendingLocalProfiles.delete(profileId);
          if (localRuntimesPending && !backgroundStop.signal.aborted) {
            conversations.setStartupHold?.(makeLocalRuntimeHold());
          }
          return { profileId };
        },
      };
    if (dependencies.deferBackgroundResume && localRuntimes && dependencies.startLocalRuntimes) {
      localRuntimesPending = true;
      postRestoreMigrationPending = true;
      conversations.setStartupHold?.(makeLocalRuntimeHold());
    }
    gateway = await startGateway(config.gateway, {
      ...(dependencies.storageControlToken && storageController
        ? {
            hostStorage: {
              token: dependencies.storageControlToken,
              controller: storageController,
            },
          }
        : {}),
      conversations,
      attentionReads,
      ...(nativeRuntime ? { outputs: nativeRuntime.outputs } : {}),
      // A registered read hook can change what the companion may display without a conversation change.
      ...(!registrations.some(
        (r) =>
          r.grants.includes('storage:intercept') &&
          r.storageCollections?.some((name) => name.startsWith('conversation-')),
      ) && {
        readAttention: createAttentionReader(
          conversations,
          join(config.storage.dataRoot, 'notifications'),
        ),
      }),
      pets,
      ...(dependencies.resolvePetArchive
        ? { resolvePetArchive: dependencies.resolvePetArchive }
        : {}),
      ...(dependencies.onHttpError ? { onHttpError: dependencies.onHttpError } : {}),
      ...(nativeRuntime || processing
        ? {
            services: {
              ...desktopGoals,
              ...(browserConnection && { browserPairing: browserConnection }),
              ...(harnessInstallations ? { harnessInstallations } : {}),
              debugTraces,
              memory: profileFiles,
              memoryWiki: memoryWikiPort,
              ...(dependencies.embeddingSettings
                ? { embeddingSettings: dependencies.embeddingSettings }
                : {}),
              ...(publishedMemoryStore ? { memoryStore: publishedMemoryStore } : {}),
              ...(recentMemory ? { recentMemory } : {}),
              taskConfirmations,
              diagnostics,
              ...(diagnosticReports ? { diagnosticReports } : {}),
              models: modelSettings.api,
              modelUsage,
              backgroundBudget,
              modelObservation: modelUsage,
              decisions: decisionSettings.api,
              ...(nativeRuntime
                ? {
                    conversations: {
                      ...nativeRuntime.conversations,
                      models: (context, profileId) =>
                        raceAbort(
                          nativeRuntime.conversations.models(context, profileId),
                          backgroundStop.signal,
                        ),
                    },
                    tools: nativeRuntime.tools,
                    updates: nativeRuntime.updates,
                    runtimes: nativeRuntime.runtimes.startDesktopDefault
                      ? {
                          ...nativeRuntime.runtimes,
                          startDesktopDefault: (context, profileId, retry) =>
                            raceAbort(
                              nativeRuntime.runtimes.startDesktopDefault!(
                                context,
                                profileId,
                                retry,
                              ),
                              backgroundStop.signal,
                            ),
                        }
                      : nativeRuntime.runtimes,
                    sessionReferences: createSessionReferenceService({
                      root: join(config.storage.dataRoot, 'session-references'),
                      providers: async (request) => [
                        ...nativeRuntime!.runtimes.referenceProviders(request),
                        ...((await dependencies.referenceSources?.(request, ingestion?.channels)) ??
                          []),
                      ],
                    }),
                    authenticateNative,
                    skills: {
                      list: async (context) =>
                        skillCall(async () =>
                          skillSummaries((await agents.getDefinition(context)).workspace),
                        ) as never,
                      read: async (context, name, source) =>
                        skillCall(async () =>
                          // The management page previews skills that are switched off too.
                          readSkillFile(
                            (await agents.getDefinition(context)).workspace,
                            name,
                            'SKILL.md',
                            { includeDisabled: true, ...(source ? { source } : {}) },
                          ),
                        ),
                      setEnabled: async (context, name, enabled) =>
                        skillCall(async () =>
                          setSkillEnabled(
                            (await agents.getDefinition(context)).workspace,
                            name,
                            enabled,
                          ),
                        ),
                      install: async (context, files) =>
                        skillCall(async () => {
                          const workspace = (await agents.getDefinition(context)).workspace;
                          const skill = await installSkill(workspace, files);
                          return (await skillSummaries(workspace)).find(
                            (item) => item.name === skill.name && item.source === 'workspace',
                          ) as never;
                        }),
                      delete: async (context, name, source) =>
                        skillCall(async () =>
                          deleteSkill(
                            (await agents.getDefinition(context)).workspace,
                            name,
                            source,
                          ),
                        ),
                      ...(dependencies.skillSync
                        ? {
                            syncedSource: {
                              id: dependencies.skillSync.id,
                              sync: async (context: RequestContext) =>
                                dependencies.skillSync!.run(
                                  context,
                                  (await agents.getDefinition(context)).workspace,
                                ),
                            },
                          }
                        : {}),
                    },
                  }
                : {}),
              events: processing.events,
              scheduler: processing.scheduler,
              ...(ingestion
                ? { channels: ingestion.channels, authorization: ingestion.authorization }
                : {}),
            },
          }
        : {
            services: {
              ...desktopGoals,
              ...(browserConnection && { browserPairing: browserConnection }),
              ...(harnessInstallations ? { harnessInstallations } : {}),
              debugTraces,
              models: modelSettings.api,
              modelUsage,
              backgroundBudget,
              modelObservation: modelUsage,
              decisions: decisionSettings.api,
              diagnostics,
              ...(diagnosticReports ? { diagnosticReports } : {}),
              memory: profileFiles,
              memoryWiki: memoryWikiPort,
              ...(dependencies.embeddingSettings
                ? { embeddingSettings: dependencies.embeddingSettings }
                : {}),
              ...(publishedMemoryStore ? { memoryStore: publishedMemoryStore } : {}),
              ...(recentMemory ? { recentMemory } : {}),
            },
          }),
      authenticate,
      agents,
      ...(nativeRuntime || opening
        ? {
            onAccountSession(context) {
              const task = new Promise<void>((resolve) => {
                setImmediate(() => {
                  if (backgroundStop.signal.aborted) {
                    resolve();
                    return;
                  }
                  const initWork = (async () => {
                    const locale = await readAppDisplayLanguage(deviceEnvironmentFile);
                    if (backgroundStop.signal.aborted) return;
                    if (displayLanguage !== locale) {
                      displayLanguage = locale;
                      localeGeneration++;
                      await resumeAgent(context);
                    }
                    if (backgroundStop.signal.aborted) return;
                    await opening?.initialize(context, locale);
                  })().catch((error: unknown) => {
                    log.warn('first_run.message_goal_initialization_failed', {
                      errorType: error instanceof Error ? error.name : 'Unknown',
                    });
                  });
                  const prewarmWork =
                    nativeRuntime && !backgroundStop.signal.aborted
                      ? agents
                          .getDefinition(context)
                          .then(({ workspace }) =>
                            backgroundStop.signal.aborted
                              ? undefined
                              : prewarmSkillCatalog(workspace),
                          )
                          .catch((error: unknown) => {
                            log.warn('skill_catalog_prewarm_failed', {
                              errorType: error instanceof Error ? error.name : 'Unknown',
                            });
                          })
                      : Promise.resolve();
                  void Promise.allSettled([initWork, prewarmWork]).then(() => resolve());
                });
              });
              activeAccountSessions.add(task);
              void task.finally(() => activeAccountSessions.delete(task));
            },
          }
        : {}),
      ...(externalLogin ? { externalLogin } : {}),
      ...(!dependencies.authenticate
        ? {
            async localGuestForToken(token) {
              if (!configuredGuest || !sameToken(token, configuredGuest.token)) return;
              return {
                tenantId: configuredGuest.tenantId,
                accountId: await storage.accounts.currentGuestId(configuredGuest.tenantId),
              };
            },
            accounts: {
              ...accounts,
              async account(context) {
                const account = await resolveAccount(context);
                if (!account?.providerId || account.avatarDataUrl) return account;
                const provider = dependencies.accountLoginProviders?.find(
                  (item) => item.id === account.providerId,
                );
                try {
                  const avatarDataUrl = await provider?.defaultAvatarDataUrl?.(context);
                  return avatarDataUrl ? { ...account, avatarDataUrl } : account;
                } catch (error) {
                  log.warn('account_default_avatar_unavailable', {
                    errorType: error instanceof Error ? error.name : 'Unknown',
                  });
                  return account;
                }
              },
            },
          }
        : {}),
      plugins: ideaPlugins,
      async verifyAccountSession(context, providerId) {
        const provider = dependencies.accountLoginProviders?.find((item) => item.id === providerId);
        return (await provider?.verifySession?.(context)) ?? 'unavailable';
      },
      ...(defaultSkillSync && !dependencies.authenticate
        ? {
            async onAccountReopen(context, providerId) {
              if (providerId !== defaultSkillSync.providerId) return;
              const definition = await agents.getDefinition(context);
              scheduleDefaultSkills(context, definition.workspace, providerId, true);
            },
          }
        : {}),
      authorizePluginManagement: dependencies.authorizePluginManagement ?? authorizeLocal,
      debug: config.debugExecution,
      status: {
        protocolVersion: 1,
        persistence: 'sqlite',
        execution: usesDebugExecution
          ? 'debug_echo'
          : execution && compiler
            ? 'external'
            : 'unconfigured',
      },
    });
    void browserConnection?.restore().catch((error) =>
      log.warn('browser_companion_restore_failed', {
        errorType: error instanceof Error ? error.name : 'Unknown',
      }),
    );
    startupPhase(dependencies, 'gateway_listening');
    async function runPostListenBootstrap(signal: AbortSignal): Promise<void> {
      try {
        if (signal.aborted) return;
        if (localRuntimes && dependencies.startLocalRuntimes) {
          const restoreControl: NonNullable<RuntimeServiceHandle['localRuntimes']> = {
            connection: localRuntimes.connection,
            register(profile) {
              pendingLocalProfiles.add(profile.profileId);
              localRuntimes.register(profile);
            },
          };
          const localRestore = (async () => {
            try {
              await dependencies.startLocalRuntimes!(restoreControl, signal);
            } catch (error) {
              if (!dependencies.deferBackgroundResume) throw error;
              if (!signal.aborted) {
                log.warn('local_runtimes_start_failed', {
                  errorType: error instanceof Error ? error.name : 'Unknown',
                });
              }
            } finally {
              pendingLocalProfiles.clear();
              localRuntimesPending = false;
              if (!signal.aborted && dependencies.deferBackgroundResume) {
                refreshMigrationHold?.();
              }
            }
          })();
          // Load persisted conversation queues right away in deferred mode so already-configured
          // profiles (e.g. Codex) can resume and dispatch without waiting for slow managed harnesses.
          if (
            dependencies.deferBackgroundResume &&
            !dependencies.authenticate &&
            !requiresProfileMigration
          ) {
            earlyResume = (async () => {
              try {
                const localOwners = (await activeLocalAccounts()).map(accountContext);
                if (signal.aborted || !localRuntimesPending) return;
                const registeredOwners = await accounts.list();
                if (signal.aborted || !localRuntimesPending) return;
                await Promise.allSettled(
                  [...localOwners, ...registeredOwners].map(async (owner) => {
                    if (signal.aborted || !localRuntimesPending) return;
                    let agentList: Awaited<ReturnType<typeof agents.list>>;
                    try {
                      agentList = await agents.list(owner);
                    } catch {
                      return;
                    }
                    if (signal.aborted || !localRuntimesPending) return;
                    await Promise.allSettled(
                      agentList.map(async (agent) => {
                        try {
                          const context = await agents.resolve(owner, agent.agentId);
                          if (signal.aborted || !localRuntimesPending) return;
                          await plugins.initialize(context);
                          if (signal.aborted || !localRuntimesPending) return;
                          const blocked = (await plugins.list(context)).some(
                            (plugin) =>
                              plugin.desiredEnabled &&
                              plugin.state === 'error' &&
                              plugin.manifest.capabilities?.includes('storage:intercept'),
                          );
                          if (!blocked && !signal.aborted && localRuntimesPending) {
                            await publishNative(context);
                            if (signal.aborted || !localRuntimesPending) return;
                            const earlyReady = nativeRuntime
                              ? await nativeRuntime.resumeConversationsOnly(
                                  context,
                                  () => signal.aborted || !localRuntimesPending,
                                  (profileId) => pendingLocalProfiles.has(profileId),
                                )
                              : (await conversations.resume(context), true);
                            if (earlyReady && !signal.aborted) {
                              earlyUpgradedScopes.add(dataScopeKey(context.scope));
                              if (requiresModelUpgrade) refreshMigrationHold?.();
                            }
                          }
                        } catch {
                          // Full per-agent resume runs again below once local runtimes finish.
                        }
                      }),
                    );
                  }),
                );
              } catch {
                // Full resume runs again below once local runtimes finish.
              }
            })();
          }
          await localRestore;
        }
        if (signal.aborted) return;
        const drainPendingAuth = Promise.all(
          [...pendingAuthResumeContexts.values()].map(async (context) => {
            if (signal.aborted) return;
            const scopeKey = dataScopeKey(context.scope);
            try {
              await resumeAgent(context);
              migrationFailedScopes.delete(scopeKey);
            } catch (error) {
              if (!dependencies.deferBackgroundResume) throw error;
              migrationFailedScopes.add(scopeKey);
              log.warn('agent_resume_failed', {
                errorType: error instanceof Error ? error.name : 'Unknown',
              });
            }
          }),
        );
        const drainDefaultAccounts = !dependencies.authenticate
          ? (async () => {
              enterpriseContextRefresh = startLoop(
                async () => {
                  if (signal.aborted) return;
                  const localOwners = (await activeLocalAccounts()).map(accountContext);
                  if (signal.aborted) return;
                  const registeredOwners = await accounts.list();
                  for (const owner of [...localOwners, ...registeredOwners]) {
                    if (signal.aborted) return;
                    const agentList = await agents.list(owner);
                    if (signal.aborted) return;
                    for (const agent of agentList) {
                      if (signal.aborted) return;
                      try {
                        const context = await agents.resolve(owner, agent.agentId);
                        if (signal.aborted) return;
                        const definition = await agents.getDefinition(context);
                        if (signal.aborted) return;
                        await initializeEnterpriseContext(
                          context,
                          definition,
                          dependencies.enterpriseContext,
                        );
                      } catch (error) {
                        log.warn('enterprise_context_initialization_failed', {
                          errorType: error instanceof Error ? error.name : 'Unknown',
                        });
                      }
                    }
                  }
                },
                24 * 60 * 60 * 1000,
                'after-completion',
                'enterprise_context_refresh',
              );
              if (signal.aborted) return;
              const localOwners = (await activeLocalAccounts()).map(accountContext);
              if (signal.aborted) return;
              const registeredOwners = await accounts.list();
              const runOwnerResume = async (owner: AccountRequestContext) => {
                if (signal.aborted) return;
                const ownerKey = `${owner.scope.tenantId}\n${owner.scope.accountId}`;
                let agentList: Awaited<ReturnType<typeof agents.list>>;
                try {
                  agentList = await agents.list(owner);
                  migrationFailedOwners.delete(ownerKey);
                } catch (error) {
                  if (!dependencies.deferBackgroundResume) throw error;
                  migrationFailedOwners.add(ownerKey);
                  log.warn('agent_resume_failed', {
                    errorType: error instanceof Error ? error.name : 'Unknown',
                  });
                  return;
                }
                if (signal.aborted) return;
                const runAgentResume = async (agent: (typeof agentList)[number]) => {
                  if (signal.aborted) return;
                  let scopeKey: string | undefined;
                  try {
                    const context = await agents.resolve(owner, agent.agentId);
                    scopeKey = dataScopeKey(context.scope);
                    if (signal.aborted) return;
                    await publishNative(context);
                    if (signal.aborted) return;
                    await resumeAgent(context);
                    migrationFailedScopes.delete(scopeKey);
                  } catch (error) {
                    if (!dependencies.deferBackgroundResume) throw error;
                    if (scopeKey) migrationFailedScopes.add(scopeKey);
                    else migrationFailedOwners.add(ownerKey);
                    log.warn('agent_resume_failed', {
                      errorType: error instanceof Error ? error.name : 'Unknown',
                    });
                  }
                };
                if (dependencies.deferBackgroundResume) {
                  await Promise.all(agentList.map(runAgentResume));
                } else {
                  for (const agent of agentList) await runAgentResume(agent);
                }
              };
              const owners = [...localOwners, ...registeredOwners];
              if (dependencies.deferBackgroundResume) {
                await Promise.all(owners.map(runOwnerResume));
              } else {
                for (const owner of owners) await runOwnerResume(owner);
              }
            })()
          : Promise.resolve();
        await Promise.all([drainPendingAuth, drainDefaultAccounts]);
        if (signal.aborted) return;
        startupPhase(dependencies, 'post_listen_ready');
      } catch (error) {
        if (!dependencies.deferBackgroundResume) throw error;
        migrationFailedGlobal = true;
        log.warn('post_listen_bootstrap_failed', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      } finally {
        pendingLocalProfiles.clear();
        localRuntimesPending = false;
        postRestoreMigrationPending = false;
        if (!signal.aborted && dependencies.deferBackgroundResume) {
          refreshMigrationHold?.();
        }
      }
    }
    const publishReadyFiles = async () => {
      if (!dependencies.authenticate && config.accounts.length === 1) {
        const [localAccount] = await activeLocalAccounts();
        if (localAccount) {
          const context = await agents.resolve(accountContext(localAccount), 'default');
          await publishDesktopConnection(context);
        }
      }
      if (nativeRuntime || dependencies.ingestion)
        await writeRuntimeState(config.storage.dataRoot, gateway!.url);
    };
    if (dependencies.deferBackgroundResume) {
      await publishReadyFiles();
      // In deferred mode, hh.ready signals that the HTTP gateway, desktop-connection.json,
      // and runtime-state.json are ready; local runtime restore, enterprise context refresh,
      // native bridge publication, and channel/schedule/conversation resumption run in background.
      backgroundResume = new Promise<void>((resolve) => {
        setImmediate(() => {
          void runPostListenBootstrap(backgroundStop.signal).then(resolve, resolve);
        });
      });
    } else {
      backgroundResume = runPostListenBootstrap(backgroundStop.signal);
      await backgroundResume;
      await publishReadyFiles();
    }
    return {
      url: gateway.url,
      ...(localRuntimes ? { localRuntimes } : {}),
      ...(nativeRuntime ? { tryPauseForRestart: nativeRuntime.tryPauseForRestart } : {}),
      beginStorageRestart() {
        backgroundStop.abort();
        defaultSkillSyncStop.abort();
      },
      storage: {
        databasePath: storage.databasePath,
        schemaVersion: storage.schemaVersion,
        startup: storage.startup,
      },
      stop() {
        stopping ??= (async () => {
          backgroundStop.abort();
          defaultSkillSyncStop.abort();
          conversations.setStartupHold?.(true);
          nativeRuntime?.beginClose();
          const failures: unknown[] = [];
          for (const [stage, close] of [
            [
              'background_resume',
              () =>
                bounded(
                  Promise.allSettled([
                    ...(backgroundResume ? [backgroundResume] : []),
                    ...(earlyResume ? [earlyResume] : []),
                  ]),
                  2_000,
                ),
            ],
            [
              'account_sessions',
              () => bounded(Promise.allSettled([...activeAccountSessions]), 2_000),
            ],
            ['external_login', () => externalLogin?.close()],
            ['browser_companion', () => browserConnection?.close() ?? Promise.resolve()],
            ['gateway', () => gateway!.close()],
            ['diagnostic_reports', () => diagnosticReports?.close()],
            ['ingestion', () => ingestion?.close()],
            ['channel_deployments', closeDiscoveredDeployments],
            ['goal_default_schedules', () => goalDefaultSchedules?.close()],
            ['processing', () => processing?.close()],
            ['task_nudge', () => taskNudge?.close()],
            ['memory_processing', () => memoryProcessing?.close()],
            ['conversations', () => conversations.close()],
            ['runtime', () => nativeRuntime?.close()],
            ['models', () => modelSettings.close()],
            ['enterprise_context_refresh', () => enterpriseContextRefresh?.stop()],
            ['recent_memory_cleanup', () => recentCleanup?.stop()],
            ['memory', () => memoryStore?.close()],
            ['plugins', () => plugins.close()],
            ['goal_workspace', () => goalWorkspace.drain()],
            ['storage', () => storage.close()],
          ] as const) {
            const startedAt = performance.now();
            log.info('runtime_service.stopping', { stage });
            try {
              await close();
            } catch (error) {
              failures.push(error);
              log.error('runtime_service.stage_stop_failed', {
                stage,
                errorType: error instanceof Error ? error.name : 'Unknown',
                elapsedMs: performance.now() - startedAt,
              });
              continue;
            }
            log.info('runtime_service.stopped', {
              stage,
              elapsedMs: performance.now() - startedAt,
            });
          }
          if (failures.length) throw new AggregateError(failures, 'runtime_service_stop_failed');
        })();
        return stopping;
      },
    };
  } catch (error) {
    backgroundStop.abort();
    defaultSkillSyncStop.abort();
    conversations.setStartupHold?.(true);
    nativeRuntime?.beginClose();
    try {
      await bounded(
        Promise.allSettled([
          ...(backgroundResume ? [backgroundResume] : []),
          ...(earlyResume ? [earlyResume] : []),
        ]),
        2_000,
      );
      await bounded(Promise.allSettled([...activeAccountSessions]), 2_000);
    } catch (cleanupError) {
      log.error('runtime_service.cleanup_failed', {
        errorType: cleanupError instanceof Error ? cleanupError.name : 'Unknown',
      });
    }
    externalLogin?.close();
    for (const close of [
      () => browserConnection?.close() ?? Promise.resolve(),
      () => gateway?.close(),
      () => diagnosticReports?.close(),
      () => ingestion?.close(),
      closeDiscoveredDeployments,
      () => goalDefaultSchedules?.close(),
      () => processing?.close(),
      () => taskNudge?.close(),
      () => memoryProcessing?.close(),
      () => conversations.close(),
      () => nativeRuntime?.close(),
      () => modelSettings.close(),
      () => enterpriseContextRefresh?.stop(),
      () => recentCleanup?.stop(),
      () => memoryStore?.close(),
      () => plugins.close(),
      () => goalWorkspace.drain(),
      () => storage.close(),
    ]) {
      try {
        await close();
      } catch (cleanupError) {
        log.error('runtime_service.cleanup_failed', {
          errorType: cleanupError instanceof Error ? cleanupError.name : 'Unknown',
        });
      }
    }
    throw error;
  }
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(new ApplicationError('unavailable', 'Runtime service is shutting down'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void work.catch(() => {});
      reject(new ApplicationError('unavailable', 'Runtime service is shutting down'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function bounded(work: Promise<unknown> | undefined, timeoutMs: number): Promise<void> {
  if (!work) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function graphModelFailure(error: unknown): ApplicationError {
  if (error instanceof ApplicationError) {
    if (/^(?:graph|model)_[a-z0-9_]+$/.test(error.message)) return error;
    switch (error.code) {
      case 'unauthenticated':
        return new ApplicationError('unavailable', 'graph_model_login_required');
      case 'forbidden':
        return new ApplicationError('unavailable', 'graph_model_access_denied');
      case 'not_found':
        return new ApplicationError('unavailable', 'graph_model_configuration_missing');
      case 'rate_limited':
        return new ApplicationError('unavailable', 'graph_model_rate_limited');
    }
  }
  return new ApplicationError('unavailable', 'graph_model_request_failed');
}

/** Map skill validation failures onto gateway error codes. */
async function skillCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof SkillError)) throw error;
    throw new ApplicationError(
      error.code === 'skill_not_found' || error.code === 'file_not_found'
        ? 'not_found'
        : 'invalid_request',
      error.code,
    );
  }
}
