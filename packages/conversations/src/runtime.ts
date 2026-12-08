import { recoveryMessageLimit } from './recovery-history.js';
import { createLogger, observePreparation } from '@hh/observability';
import { traceServiceObject } from './spans.js';
import { parseCardResult } from '@hh/contracts';
import { createPromptService } from '@hh/prompts';
import { createHash, randomUUID } from 'node:crypto';
import {
  ApplicationError,
  ChannelError,
  isBackgroundPauseReason,
  modelUsageSourceForTrigger,
  allowsFreshBackgroundTool,
  RuntimeRecoveringError,
  canQuoteMessage,
  MessageQuoteInputSchema,
  dataScopeKey,
  runtimeSessionConfigurationKey,
  type ChatMessage,
  type ChatSnapshot,
  type ConversationRunDetail,
  type ConversationRun,
  type ConversationSession,
  type ConversationView,
  type GoalContextSnapshot,
  type ContextPack,
  type RuntimeControlReceipt,
  type RequestContext,
  type RuntimeAdapter,
  type RuntimeSession,
  type RunTrigger,
} from '@hh/contracts';
import type { StorageTransaction } from '@hh/storage';
import { createExecutionService, executionRunId } from '@hh/execution';
import { compileConversationContext } from '@hh/context';
import type { RuntimeConversationOptions, ChatService } from './chat-api.js';
import type {
  ConversationContextPort,
  ConversationExecutionPort,
  ConversationRunRequest,
  ConversationRunUpdate,
} from './ports.js';
import {
  ContinuationUnavailable,
  ConversationPreparationError,
  createConversationService,
  unconfirmedExecution,
  backgroundExpired,
} from './service.js';
import { messageReferenceMetadata } from './message-references.js';
import { applyEvent, summarize } from './record.js';
import { initialSidechatPermission } from './runtime-selection.js';
import { getRunDetail, putRunDetail } from './run-details.js';

/** Native ledger: idempotency and binding. The Run body has one copy in `conversation-run-details`. */
interface NativeRecord {
  principalId: string;
  requestHash: string;
  binding: ConversationRunUpdate['binding'];
  /** Native text item → recorded message id, so replace/append updates one message. */
  items: Record<string, string>;
  followupDraftIds?: readonly string[];
  backgroundBudgetStage?: ContextPack['backgroundBudgetStage'];
}

/** Last known-sent input within an active Run, not proof that its work has completed. */
interface PendingContext {
  runId: string;
  goal?: GoalContextSnapshot;
  context?: ContextPack['contextSnapshot'];
  memory?: readonly string[];
  steeringNoticeSent?: boolean;
  backgroundBudgetStage?: ContextPack['backgroundBudgetStage'];
}
interface LiveSession {
  adapter: RuntimeAdapter;
  session: RuntimeSession;
  view: ConversationSession;
  principalId: string;
  releaseAfterRun: boolean;
  configuration: string;
  configurationWithoutModel: string;
  configurationWithoutSystemPrompt: string;
  hasSuccessfulRun?: true;
  promptUpdateUnconfirmed?: true;
  unconfirmedRunId?: string;
  /** Session context last sent in full to this native session. */
  continuationKey?: string;
  /** Successful input, scoped to this exact native session; lost sessions start from full state. */
  goalContextSnapshot?: GoalContextSnapshot;
  /** null means the live native session compacted and needs the current hi harness state again. */
  contextSnapshot?: ContextPack['contextSnapshot'] | null;
  memoryContext?: readonly string[];
  pendingContext?: PendingContext;
}
const records = 'conversation-runs';
const budgetFeedback = 'conversation-budget-feedback';

async function readRun(tx: StorageTransaction, context: RequestContext, runId: string) {
  const stored = await tx.get<NativeRecord>(records, runId);
  if (!stored || stored.value.principalId !== context.principalId) return null;
  const detail = await getRunDetail(tx, runId);
  // Ledger and body are created in one transaction; a gap means storage was edited.
  if (!detail) throw new ApplicationError('unavailable', 'Conversation run detail is missing');
  return { revision: stored.revision, ledger: stored.value, detail: detail.value };
}

const sessionsCollection = 'conversation-runtime-sessions';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now = () => new Date().toISOString();
// Main uses speak for automatic turns. A sidechat's child replies through its native final text.
function showFinalText(purpose: ConversationView['purpose'], trigger: RunTrigger) {
  return (
    trigger.kind === 'human' ||
    (trigger.kind === 'platform' && trigger.sourceId === 'hh.wake-continue') ||
    purpose === 'goal' ||
    (purpose === 'history' && trigger.kind === 'session')
  );
}
const finalText = (run: ConversationRun) =>
  run.status === 'succeeded'
    ? run.messages
        .filter((m) => m.role === 'assistant' && m.phase !== 'commentary')
        .flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => c.text))
        .join('\n')
    : '';

/** speak:<conversation>:<run> or goal:<goal>:<conversation>:<run>; older refs carry no link. */
const messageSource = (ref: string | undefined): Pick<ChatMessage, 'source'> => {
  const parts = ref?.split(':') ?? [];
  if (parts[0] === 'event' && parts.length === 2)
    return { source: { kind: 'event', conversationId: '', runId: '', batchId: parts[1]! } };
  if (parts[0] === 'session' && parts.length === 3)
    return { source: { kind: 'session', conversationId: parts[1]!, runId: parts[2]! } };
  if (parts[0] === 'speak' && parts.length === 3)
    return { source: { kind: 'speak', conversationId: parts[1]!, runId: parts[2]! } };
  if (parts[0] === 'goal' && parts.length === 4)
    return {
      source: { kind: 'goal', goalId: parts[1]!, conversationId: parts[2]!, runId: parts[3]! },
    };
  return {};
};

/** One queue and one execution ledger. Desktop snapshots are projections of that queue. */
export function createRuntimeConversationService(options: RuntimeConversationOptions) {
  const sourceCompiler: ConversationContextPort = options.context ?? {
    supportsIncrementalHistory: true,
    compile: compileConversationContext,
  };
  // Object identity guards against compaction/session replacement while compilation or steer awaits.
  const steeringBaselines = new WeakMap<
    ContextPack,
    { entry: LiveSession; baseline: PendingContext }
  >();
  const compiler: typeof sourceCompiler = {
    prepareRecentMainMessages: sourceCompiler.prepareRecentMainMessages === true,
    async compile(context, input) {
      const current =
        input.background?.sessionPolicy === 'fresh'
          ? undefined
          : live.get(identity(context, input.conversation.conversationId));
      const steering =
        current?.principalId === context.principalId &&
        input.trigger.steering?.runId === current.pendingContext?.runId &&
        input.trigger.steering;
      const steeringBaseline = steering ? current.pendingContext : undefined;
      const previousGoalContextSnapshot = steering
        ? current.pendingContext?.goal
        : current?.principalId === context.principalId &&
            !input.trigger.steering &&
            input.binding?.bindingId === current.view.sessionId
          ? current.goalContextSnapshot
          : undefined;
      const previousContextSnapshot = steering
        ? current.pendingContext?.context
        : current?.principalId === context.principalId &&
            !input.trigger.steering &&
            input.binding?.bindingId === current.view.sessionId
          ? current.contextSnapshot
          : undefined;
      const previousMemoryContext =
        current?.principalId === context.principalId &&
        (steering || input.binding?.bindingId === current.view.sessionId)
          ? [
              ...new Set([
                ...(current.memoryContext ?? []),
                ...(steering ? (current.pendingContext?.memory ?? []) : []),
              ]),
            ]
          : undefined;
      const previousBudgetStage =
        input.background?.sessionPolicy === 'fresh'
          ? undefined
          : await options.storage.transaction(
              context,
              async (tx) =>
                (
                  await tx.get<{ stage: NonNullable<ContextPack['backgroundBudgetStage']> }>(
                    budgetFeedback,
                    input.conversation.conversationId,
                  )
                )?.value.stage,
            );
      const pack = await sourceCompiler.compile(context, {
        ...input,
        ...(previousGoalContextSnapshot ? { previousGoalContextSnapshot } : {}),
        ...(previousContextSnapshot ? { previousContextSnapshot } : {}),
        ...(previousMemoryContext ? { previousMemoryContext } : {}),
        ...(steeringBaseline ? { steeringNoticeSent: !!steeringBaseline.steeringNoticeSent } : {}),
        ...((steeringBaseline?.backgroundBudgetStage ?? previousBudgetStage)
          ? {
              previousBackgroundBudgetStage:
                steeringBaseline?.backgroundBudgetStage ?? previousBudgetStage!,
            }
          : {}),
      });
      if (steeringBaseline && current)
        steeringBaselines.set(pack, { entry: current, baseline: steeringBaseline });
      if (input.conversation.purpose === 'history') {
        pack.instruction = pack.nativeInstruction ?? input.trigger.text;
        pack.continuation = pack.instruction;
        pack.runtime = {
          ...(pack.systemContext ? { systemPrompt: pack.systemContext } : {}),
          ...(input.conversation.runtimeModel
            ? {
                model: options.modelSelection
                  ? await observePreparation('model.resolve_configuration', () =>
                      options.modelSelection!(context, input.conversation.runtimeModel!),
                    )
                  : input.conversation.runtimeModel,
              }
            : {}),
          ...(input.conversation.runtimePermission
            ? { permission: input.conversation.runtimePermission }
            : {}),
        };
        return pack;
      }
      if (pack.systemContext)
        pack.runtime = {
          ...pack.runtime,
          systemPrompt: [pack.runtime?.systemPrompt, pack.systemContext]
            .filter(Boolean)
            .join('\n\n'),
        };
      const availableTools =
        typeof options.runtimes.definition === 'function'
          ? (
              await options.runtimes.definition(
                context,
                input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default',
              )
            ).tools
          : undefined;
      const available = availableTools?.map((tool) => tool.name);
      const configured = pack.runtime?.toolNames;
      let toolNames = configured ?? available;
      if (configured && available && configured.some((name) => !available.includes(name))) {
        const registered = (
          await options.runtimes.definition(
            context,
            input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default',
            'registered',
          )
        ).tools;
        // Leave validation of other configured tools to the selected runtime.
        toolNames = configured.filter(
          (name) => available.includes(name) || !registered.some((tool) => tool.name === name),
        );
      }
      const fresh = input.background?.sessionPolicy === 'fresh';
      const interactive = fresh
        ? new Set(availableTools?.filter((tool) => tool.interactiveOnly).map((tool) => tool.name))
        : undefined;
      if (fresh) {
        const guidance = await createPromptService().render({
          id: 'conversation.fresh-background',
          version: '1.1.0',
          variables: {},
        });
        pack.instruction = [pack.instruction, guidance.text.trim()].join('\n\n');
      }
      if (toolNames || fresh) {
        pack.runtime = {
          ...pack.runtime,
          toolNames: (toolNames ?? []).filter(
            (name) =>
              (!fresh || (allowsFreshBackgroundTool(name) && !interactive?.has(name))) &&
              (input.conversation.purpose !== 'goal' ||
                !['goals_create', 'goals_advance', 'memory_modify'].includes(name)),
          ),
        };
      }
      const runtimeModel =
        input.conversation.runtimeModel ??
        pack.runtime?.model ??
        (await options.defaultModel?.(
          context,
          input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default',
        ));

      const profileId =
        input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default';
      const selectedProfile = options.runtimes.list(context).find((p) => p.profileId === profileId);
      const userPermission =
        selectedProfile && ['codex', 'pi'].includes(selectedProfile.kind)
          ? input.conversation.runtimePermission
          : undefined;
      // 后台任务显式要求审批时，即使用户选了完全访问，也须保留该约束。
      const runtimePermission =
        pack.runtime?.permission === 'ask'
          ? 'ask'
          : (userPermission ?? pack.runtime?.permission ?? selectedProfile?.defaultPermission);
      if (runtimeModel || runtimePermission) {
        pack.runtime = {
          ...pack.runtime,
          ...(runtimeModel
            ? {
                model: options.modelSelection
                  ? await observePreparation('model.resolve_configuration', () =>
                      options.modelSelection!(context, runtimeModel),
                    )
                  : runtimeModel,
              }
            : {}),
          ...(runtimePermission ? { permission: runtimePermission } : {}),
        };
      }
      return pack;
    },
  };
  // Only explicit conversation cancellation may suppress the matching native abort receipt.
  const cancelledByCaller = new Set<string>();
  const isAbortReceipt = (output: string | undefined): boolean => {
    if (!output) return false;
    try {
      const result = JSON.parse(output);
      return (
        result !== null &&
        typeof result === 'object' &&
        Object.keys(result).every((key) => key === 'content' || key === 'details') &&
        Array.isArray(result.content) &&
        result.content.length === 1 &&
        result.content[0]?.type === 'text' &&
        result.content[0]?.text === 'This operation was aborted' &&
        result.details !== null &&
        typeof result.details === 'object' &&
        !Array.isArray(result.details) &&
        Object.keys(result.details).length === 0
      );
    } catch {
      return false;
    }
  };
  const runtimeLog = createLogger('conversation-runtime');
  const live = new Map<string, LiveSession>();
  let closed = false;
  let closingStarted = false;
  let closing: Promise<void> | undefined;
  const generations = new Map<string, number>();
  const selectionChains = new Map<string, Promise<unknown>>();
  const openings = new Map<
    string,
    {
      promise: Promise<ConversationSession | undefined>;
      background: boolean;
      generation?: number;
      cancel?: () => void;
    }
  >();
  const prewarms = new Map<string, Promise<void>>();
  const stalePrewarmAbort = new Error('stale_prewarm_abort');
  const isRevisionConflict = (error: unknown) =>
    error instanceof ApplicationError &&
    error.code === 'conflict' &&
    error.message === 'revision_conflict';
  const nextGeneration = (key: string) => {
    const next = (generations.get(key) ?? 0) + 1;
    generations.set(key, next);
    return next;
  };
  const invalidateBackgroundOpening = (targetKey: string) => {
    const next = nextGeneration(targetKey);
    const entry = openings.get(targetKey);
    if (entry?.background) {
      openings.delete(targetKey);
      entry.cancel?.();
    }
    return next;
  };
  function serializeSelection<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = selectionChains.get(key) ?? Promise.resolve();
    const current = previous.then(fn, fn);
    const tracked = current.finally(() => {
      if (selectionChains.get(key) === tracked) selectionChains.delete(key);
    });
    // Prevent unhandled rejections on the chain link itself; callers await `current`.
    void tracked.catch(() => {});
    selectionChains.set(key, tracked);
    return current;
  }
  type RuntimeSelectionRecord = {
    profileId: string;
    model?: import('@hh/contracts').RuntimeModelSelection;
    permission?: import('@hh/contracts').RuntimePermission;
  };
  type GoalModelSelectionRecord = {
    profileId: string;
    model?: import('@hh/contracts').RuntimeModelSelection;
  };
  interface ExpectedSelection {
    profileId: string;
    model?: import('@hh/contracts').RuntimeModelSelection;
    permission?: import('@hh/contracts').RuntimePermission;
  }
  interface BackgroundOpenOptions {
    expectedGeneration: number;
    expectedSelection: ExpectedSelection;
    conversation: ConversationView;
  }
  const sameModelSelection = (
    a?: import('@hh/contracts').RuntimeModelSelection,
    b?: import('@hh/contracts').RuntimeModelSelection,
  ) =>
    a?.id === b?.id &&
    a?.provider === b?.provider &&
    a?.configurationId === b?.configurationId &&
    a?.accountProviderId === b?.accountProviderId &&
    a?.reasoningEffort === b?.reasoningEffort;
  async function assertExpectedSelectionInTx(
    tx: StorageTransaction,
    conversation: ConversationView,
    id: string,
    expected: ExpectedSelection,
  ): Promise<void> {
    if (conversation.purpose === 'history') {
      const legacy = (await tx.get<RuntimeSelectionRecord>('conversation-runtime-selection', id))
        ?.value;
      const profileId =
        legacy?.profileId ??
        conversation.historySession?.profileId ??
        conversation.runtimeProfileId;
      if (
        profileId !== expected.profileId ||
        !sameModelSelection(legacy?.model, expected.model) ||
        legacy?.permission !== expected.permission
      )
        throw stalePrewarmAbort;
      return;
    }
    const shared = (await tx.get<RuntimeSelectionRecord>('agent-runtime-selection', 'default'))
      ?.value;
    let base = shared;
    if (!base) {
      const legacy = (await tx.get<RuntimeSelectionRecord>('conversation-runtime-selection', id))
        ?.value;
      if (legacy) base = legacy;
      else {
        const storedView = (await tx.get<ConversationView>('conversation-views', id))?.value;
        if (storedView?.runtimeProfileId) {
          base = {
            profileId: storedView.runtimeProfileId,
            ...(storedView.runtimeModel ? { model: storedView.runtimeModel } : {}),
            ...(storedView.runtimePermission ? { permission: storedView.runtimePermission } : {}),
          };
        }
      }
      if (!base && conversation.purpose === 'goal') {
        const mainView = (
          await tx.conversationRows<ConversationView>({ kind: 'views', main: true, limit: 1 })
        )[0]?.value;
        if (mainView) {
          const mainLegacy = (
            await tx.get<RuntimeSelectionRecord>(
              'conversation-runtime-selection',
              mainView.conversationId,
            )
          )?.value;
          if (mainLegacy) base = mainLegacy;
          else if (mainView.runtimeProfileId) {
            base = {
              profileId: mainView.runtimeProfileId,
              ...(mainView.runtimeModel ? { model: mainView.runtimeModel } : {}),
              ...(mainView.runtimePermission ? { permission: mainView.runtimePermission } : {}),
            };
          }
        }
      }
    }
    const goalSelection =
      conversation.purpose === 'goal'
        ? (await tx.get<GoalModelSelectionRecord>('goal-runtime-model', id))?.value
        : undefined;
    const profileId = base?.profileId;
    const model =
      conversation.purpose === 'goal' && goalSelection && goalSelection.profileId === profileId
        ? goalSelection.model
        : base?.model;
    const permission = base?.permission;
    if (
      profileId !== expected.profileId ||
      !sameModelSelection(model, expected.model) ||
      permission !== expected.permission
    )
      throw stalePrewarmAbort;
  }
  const identity = (context: RequestContext, id: string) =>
    JSON.stringify([dataScopeKey(context.scope), id]);
  const backgroundKey = (context: RequestContext, runId: string) =>
    identity(context, `background:${runId}`);
  const runSessionKey = (context: RequestContext, conversationId: string, runId: string) => {
    const isolated = backgroundKey(context, runId);
    return live.has(isolated) ? isolated : identity(context, conversationId);
  };
  const profile = (context: RequestContext, id: string) => {
    const found = options.runtimes.list(context).find((p) => p.profileId === id);
    if (!found) throw new ApplicationError('forbidden', 'Runtime profile is unavailable');
    return found;
  };
  async function load(context: RequestContext, id: string) {
    const found = await options.storage.transaction(context, (tx) => readRun(tx, context, id));
    if (!found) throw new ApplicationError('not_found', 'Run not found');
    return found;
  }
  async function sessionHistory(
    context: RequestContext,
    id: string,
  ): Promise<ConversationSession[]> {
    return options.storage.transaction(
      context,
      async (tx) => (await tx.get<ConversationSession[]>(sessionsCollection, id))?.value ?? [],
    );
  }
  function continuationSession(
    context: RequestContext,
    id: string,
    profileId: string,
    bindingId?: string,
  ) {
    const key = identity(context, id);
    const entry = live.get(key);
    if (
      entry &&
      entry.adapter.isCurrent?.() !== false &&
      entry.contextSnapshot !== undefined &&
      entry.continuationKey &&
      !openings.has(key) &&
      entry.view.sessionId === bindingId &&
      entry.view.profileId === profileId &&
      entry.principalId === context.principalId &&
      !entry.unconfirmedRunId &&
      !entry.promptUpdateUnconfirmed
    )
      return entry;
    return undefined;
  }
  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
  };
  function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    void promise.catch(() => {});
    return { promise, resolve, reject };
  }
  const waitForOpening = (entry: {
    promise: Promise<ConversationSession | undefined>;
    background: boolean;
  }) => (entry.background ? entry.promise.catch(() => undefined) : entry.promise);

  const buildSessionView = (
    session: RuntimeSession,
    profileId: string,
    pack: ConversationRunRequest['context'],
  ): ConversationSession => ({
    sessionId: session.runtimeSessionId,
    nativeSessionId: session.nativeSessionId,
    ...(session.nativeSessionVersion ? { nativeSessionVersion: session.nativeSessionVersion } : {}),
    kind: session.kind,
    profileId,
    ...(pack.runtime?.model ? { model: pack.runtime.model } : {}),
    ...(pack.runtime?.permission ? { permission: pack.runtime.permission } : {}),
    createdAt: now(),
  });

  const buildLiveSession = (
    adapter: RuntimeAdapter,
    session: RuntimeSession,
    view: ConversationSession,
    principalId: string,
    releaseAfterRun: boolean,
    configuration: string,
    pack: ConversationRunRequest['context'],
  ): LiveSession => ({
    adapter,
    session,
    view,
    principalId,
    releaseAfterRun,
    configuration,
    configurationWithoutModel: runtimeSessionConfigurationKey(pack.runtime, false),
    configurationWithoutSystemPrompt: runtimeSessionConfigurationKey(pack.runtime, true, false),
  });

  async function appendSessionHistoryTx(
    tx: StorageTransaction,
    id: string,
    view: ConversationSession,
  ): Promise<void> {
    const previous = await tx.get<ConversationSession[]>(sessionsCollection, id);
    const history = previous?.value ?? [];
    const last = history.at(-1);
    if (last && !last.endedAt) last.endedAt = view.createdAt;
    history.push(view);
    await tx.put(sessionsCollection, {
      id,
      expectedRevision: previous?.revision ?? null,
      value: history,
    });
  }

  async function open(
    context: RequestContext,
    id: string,
    profileId: string,
    pack: ConversationRunRequest['context'],
    freshRunId?: string,
  ): Promise<ConversationSession>;
  async function open(
    context: RequestContext,
    id: string,
    profileId: string,
    pack: ConversationRunRequest['context'],
    freshRunId: string | undefined,
    background: BackgroundOpenOptions,
  ): Promise<ConversationSession | undefined>;
  async function open(
    context: RequestContext,
    id: string,
    profileId: string,
    pack: ConversationRunRequest['context'],
    freshRunId?: string,
    background?: BackgroundOpenOptions,
  ): Promise<ConversationSession | undefined> {
    const startedAt = performance.now();
    const key = freshRunId ? backgroundKey(context, freshRunId) : identity(context, id);
    const configuration = runtimeSessionConfigurationKey(pack.runtime);
    const isReusable = (current: LiveSession | undefined): current is LiveSession =>
      Boolean(
        current &&
          current.view.profileId === profileId &&
          current.adapter.isCurrent?.() !== false &&
          !current.unconfirmedRunId &&
          !current.promptUpdateUnconfirmed &&
          current.principalId === context.principalId &&
          current.configuration === configuration,
      );

    async function acquireAndCreate(
      conversation: ConversationView,
      binding: ConversationView['historySession'] | ConversationSession | undefined,
      historyRoot: ConversationView['historySession'] | undefined,
      aborted: () => boolean,
      onAbortBeforeCreate: () => void,
    ) {
      const selectedProfile = profile(context, profileId);
      const route = await historyRoute(context, conversation, profileId, binding?.nativeSessionId);
      if (aborted()) {
        onAbortBeforeCreate();
        return undefined;
      }
      const acquireStart = performance.now();
      const adapter = await options.runtimes.acquire(context, selectedProfile, {
        conversationId: id,
        ...(route === 'native'
          ? {
              nativeSession: true,
              ...(binding ? { nativeSessionId: binding.nativeSessionId } : {}),
            }
          : {}),
        ...(pack.runtime?.model ? { model: pack.runtime.model } : {}),
      });
      const acquireMs = Math.round(performance.now() - acquireStart);
      if (aborted()) {
        onAbortBeforeCreate();
        return undefined;
      }
      const createStart = performance.now();
      const session = await adapter.createSession({
        sessionBindingId: freshRunId ?? id,
        ...(conversation.sidechatOrigin ? { sidechatOrigin: conversation.sidechatOrigin } : {}),
        purpose:
          conversation.purpose === 'goal'
            ? 'goal_run'
            : conversation.purpose === 'history'
              ? 'sidechat'
              : 'conversation',
        context: pack,
        tools: [],
        ...(historyRoot ? { nativeHistoryRootId: historyRoot.nativeSessionId } : {}),
        ...(binding
          ? {
              nativeSessionId: binding.nativeSessionId,
              ...(binding.nativeSessionVersion
                ? { nativeSessionVersion: binding.nativeSessionVersion }
                : {}),
            }
          : {}),
      });
      const createSessionMs = Math.round(performance.now() - createStart);
      return {
        selectedProfile,
        adapter,
        session,
        acquireMs,
        createSessionMs,
      };
    }

    if (background) {
      const { expectedGeneration, expectedSelection } = background;
      const isStale = () => closed || closingStarted || generations.get(key) !== expectedGeneration;
      const claim = await serializeSelection(key, () => {
        if (isStale()) return undefined;
        const existingOpening = openings.get(key);
        if (existingOpening) {
          if (!existingOpening.background || existingOpening.generation === generations.get(key)) {
            return undefined;
          }
          openings.delete(key);
          existingOpening.cancel?.();
        }
        const current = live.get(key);
        if (isReusable(current)) return { reuseView: current.view } as const;
        const deferred = createDeferred<ConversationSession | undefined>();
        let cancelled = false;
        const cancel = () => {
          if (cancelled) return;
          cancelled = true;
          deferred.resolve(undefined);
        };
        openings.set(key, {
          promise: deferred.promise,
          background: true,
          generation: expectedGeneration,
          cancel,
        });
        return { deferred } as const;
      });
      if (!claim) {
        runtimeLog.info('conversation.open', {
          background: true,
          outcome: 'skipped',
          reused: false,
          stale: true,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
        return undefined;
      }
      if ('reuseView' in claim) {
        runtimeLog.info('conversation.open', {
          background: true,
          profileKind: claim.reuseView.kind,
          outcome: 'reused',
          reused: true,
          stale: false,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
        return claim.reuseView;
      }
      const claimed = claim.deferred;
      const releaseOpening = () => {
        if (openings.get(key)?.promise === claimed.promise) openings.delete(key);
      };
      let settled = false;
      let profileKind = '';
      let acquireMs = 0;
      let createSessionMs = 0;
      let commitMs = 0;
      try {
        if (isStale()) return undefined;
        const conversation = background.conversation;
        if (isStale() || conversation.purpose === 'history') return undefined;
        const created = await acquireAndCreate(
          conversation,
          conversation.historySession,
          undefined,
          isStale,
          () => {},
        );
        if (!created) return undefined;
        const { selectedProfile, adapter, session } = created;
        profileKind = selectedProfile.kind;
        acquireMs = created.acquireMs;
        createSessionMs = created.createSessionMs;
        if (isStale()) {
          await adapter.closeSession(session).catch(() => {});
          runtimeLog.info('conversation.open', {
            background: true,
            profileKind,
            outcome: 'stale_closed',
            reused: false,
            stale: true,
            acquireMs,
            createSessionMs,
            elapsedMs: Math.round(performance.now() - startedAt),
          });
          return undefined;
        }
        const view = buildSessionView(session, profileId, pack);
        let committed = false;
        const commitStart = performance.now();
        try {
          committed = await serializeSelection(key, async () => {
            if (isStale()) return false;
            await options.storage.transaction(context, async (tx) => {
              if (isStale()) throw stalePrewarmAbort;
              await assertExpectedSelectionInTx(tx, conversation, id, expectedSelection);
              await appendSessionHistoryTx(tx, id, view);
              if (isStale()) throw stalePrewarmAbort;
            });
            if (closed || closingStarted || generations.get(key) !== expectedGeneration)
              return false;
            const previousLive = live.get(key);
            live.set(
              key,
              buildLiveSession(
                adapter,
                session,
                view,
                context.principalId,
                false,
                configuration,
                pack,
              ),
            );
            if (previousLive && !previousLive.unconfirmedRunId) {
              await previousLive.adapter.closeSession(previousLive.session).catch(() => {});
            }
            // Release opening atomically before yielding `serializeSelection` so a queued `choose`
            // sees an empty `openings` slot when its own prewarm starts.
            releaseOpening();
            settled = true;
            claimed.resolve(view);
            return true;
          });
        } catch (error) {
          commitMs = Math.round(performance.now() - commitStart);
          await adapter.closeSession(session).catch(() => {});
          if (error === stalePrewarmAbort || isRevisionConflict(error)) {
            runtimeLog.info('conversation.open', {
              background: true,
              profileKind,
              outcome: isRevisionConflict(error) ? 'revision_conflict' : 'stale_aborted',
              reused: false,
              stale: true,
              acquireMs,
              createSessionMs,
              commitMs,
              elapsedMs: Math.round(performance.now() - startedAt),
            });
            return undefined;
          }
          throw error;
        }
        commitMs = Math.round(performance.now() - commitStart);
        if (!committed) {
          await adapter.closeSession(session).catch(() => {});
          runtimeLog.info('conversation.open', {
            background: true,
            profileKind,
            outcome: 'stale_after_commit',
            reused: false,
            stale: true,
            acquireMs,
            createSessionMs,
            commitMs,
            elapsedMs: Math.round(performance.now() - startedAt),
          });
          return undefined;
        }
        runtimeLog.info('conversation.open', {
          background: true,
          profileKind,
          outcome: 'created',
          reused: false,
          stale: false,
          acquireMs,
          createSessionMs,
          commitMs,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
        return view;
      } catch (error) {
        releaseOpening();
        settled = true;
        claimed.reject(error);
        runtimeLog.warn('conversation.open', {
          background: true,
          ...(profileKind ? { profileKind } : {}),
          outcome: 'error',
          reused: false,
          stale: false,
          acquireMs,
          createSessionMs,
          commitMs,
          elapsedMs: Math.round(performance.now() - startedAt),
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
        throw error;
      } finally {
        releaseOpening();
        if (!settled) {
          settled = true;
          claimed.resolve(undefined);
        }
      }
    }

    let claimed: Deferred<ConversationSession | undefined>;
    while (true) {
      const existing = openings.get(key);
      if (existing && (!existing.background || existing.generation === generations.get(key))) {
        await waitForOpening(existing);
        continue;
      }
      const gate = await serializeSelection(key, () => {
        if (closed) throw new ApplicationError('unavailable', 'Conversation runtime closed');
        const raced = openings.get(key);
        if (raced) {
          if (!raced.background || raced.generation === generations.get(key)) {
            return { waitFor: raced } as const;
          }
          openings.delete(key);
          raced.cancel?.();
        }
        const current = live.get(key);
        if (isReusable(current)) return { reuseView: current.view } as const;
        nextGeneration(key);
        const deferred = createDeferred<ConversationSession | undefined>();
        openings.set(key, { promise: deferred.promise, background: false });
        return { claimed: deferred } as const;
      });
      if ('reuseView' in gate) {
        runtimeLog.info('conversation.open', {
          background: false,
          profileKind: gate.reuseView.kind,
          outcome: 'reused',
          reused: true,
          stale: false,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
        return gate.reuseView;
      }
      if ('waitFor' in gate) {
        await waitForOpening(gate.waitFor);
        continue;
      }
      claimed = gate.claimed;
      break;
    }

    const releaseOpening = () => {
      if (openings.get(key)?.promise === claimed.promise) openings.delete(key);
    };
    let profileKind = '';
    let acquireMs = 0;
    let createSessionMs = 0;
    let commitMs = 0;
    try {
      if (closed) throw new ApplicationError('unavailable', 'Conversation runtime closed');
      const current = live.get(key);
      const conversation = await conversations.get(context, id);
      if (
        conversation.purpose === 'history' &&
        current?.unconfirmedRunId &&
        current.principalId === context.principalId
      ) {
        const result = await execution.reconcile(
          context,
          current.unconfirmedRunId,
          current.view.profileId,
        );
        if (result.state === 'unknown_outcome') throw new Error(unconfirmedExecution);
        delete current.unconfirmedRunId;
        if (isReusable(current)) {
          releaseOpening();
          claimed.resolve(current.view);
          runtimeLog.info('conversation.open', {
            background: false,
            profileKind: current.view.kind,
            outcome: 'reconciled',
            reused: true,
            stale: false,
            elapsedMs: Math.round(performance.now() - startedAt),
          });
          return current.view;
        }
      }
      const canReuse =
        current?.view.profileId === profileId &&
        current.adapter.isCurrent?.() !== false &&
        !current.unconfirmedRunId &&
        !current.promptUpdateUnconfirmed &&
        current.principalId === context.principalId;
      if (
        canReuse &&
        current.configurationWithoutModel === runtimeSessionConfigurationKey(pack.runtime, false) &&
        current.view.model?.provider === pack.runtime?.model?.provider &&
        current.adapter.updateSessionModel
      ) {
        await current.adapter.updateSessionModel(current.session, pack);
        const view = { ...current.view };
        if (pack.runtime?.model) view.model = pack.runtime.model;
        else delete view.model;
        try {
          await options.storage.transaction(context, async (tx) => {
            const stored = await tx.get<ConversationSession[]>(sessionsCollection, id);
            if (!stored) throw new Error('conversation_session_missing');
            await tx.put(sessionsCollection, {
              id,
              expectedRevision: stored.revision,
              value: stored.value.map((item) => (item.sessionId === view.sessionId ? view : item)),
            });
          });
        } catch (error) {
          // Model selection is local next-turn configuration, so undo it if its receipt was not saved.
          const previousRuntime = { ...pack.runtime };
          if (current.view.model) previousRuntime.model = current.view.model;
          else delete previousRuntime.model;
          try {
            await current.adapter.updateSessionModel(current.session, {
              ...pack,
              runtime: previousRuntime,
            });
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'Model selection persistence and rollback failed',
            );
          }
          throw error;
        }
        current.view = view;
        current.configuration = configuration;
        current.configurationWithoutSystemPrompt = runtimeSessionConfigurationKey(
          pack.runtime,
          true,
          false,
        );
        releaseOpening();
        claimed.resolve(view);
        runtimeLog.info('conversation.open', {
          background: false,
          profileKind: view.kind,
          outcome: 'model_updated',
          reused: true,
          stale: false,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
        return view;
      }
      if (
        canReuse &&
        conversation.purpose !== 'history' &&
        current.hasSuccessfulRun &&
        current.configurationWithoutSystemPrompt ===
          runtimeSessionConfigurationKey(pack.runtime, true, false) &&
        current.adapter.updateSessionSystemPrompt
      ) {
        try {
          await current.adapter.updateSessionSystemPrompt(current.session, pack);
        } catch (error) {
          // Resume may have changed the native prompt even though it did not confirm the update.
          current.promptUpdateUnconfirmed = true;
          throw error;
        }
        current.configuration = configuration;
        current.configurationWithoutModel = runtimeSessionConfigurationKey(pack.runtime, false);
        releaseOpening();
        claimed.resolve(current.view);
        runtimeLog.info('conversation.open', {
          background: false,
          profileKind: current.view.kind,
          outcome: 'prompt_updated',
          reused: true,
          stale: false,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
        return current.view;
      }
      const selectedProfile = profile(context, profileId);
      profileKind = selectedProfile.kind;
      const historyRoot =
        selectedProfile.kind === 'codex' ? conversation.historySession : undefined;
      const lastHistoryBinding =
        !freshRunId &&
        conversation.purpose === 'history' &&
        (historyRoot || !conversation.historySession)
          ? (await sessionHistory(context, id)).at(-1)
          : undefined;
      const binding = freshRunId ? undefined : (lastHistoryBinding ?? conversation.historySession);
      const created = (await acquireAndCreate(
        conversation,
        binding,
        historyRoot,
        () => closed,
        () => {
          throw new ApplicationError('unavailable', 'Conversation runtime closed');
        },
      ))!;
      const { adapter, session } = created;
      acquireMs = created.acquireMs;
      createSessionMs = created.createSessionMs;
      if (closed) {
        await adapter.closeSession(session).catch(() => {});
        throw new ApplicationError('unavailable', 'Conversation runtime closed');
      }
      const view = buildSessionView(session, profileId, pack);
      const commitStart = performance.now();
      try {
        if (!freshRunId) {
          await options.storage.transaction(context, (tx) => appendSessionHistoryTx(tx, id, view));
        }
      } catch (error) {
        await adapter.closeSession(session).catch(() => {});
        throw error;
      }
      commitMs = Math.round(performance.now() - commitStart);
      const releaseAfterRun =
        Boolean(freshRunId) ||
        (conversation.purpose === 'history' && (session.kind === 'codex' || session.kind === 'pi'));
      const replaced = await serializeSelection(key, () => {
        if (closed) return { aborted: true } as const;
        const previousLive = live.get(key);
        live.set(
          key,
          buildLiveSession(
            adapter,
            session,
            view,
            context.principalId,
            releaseAfterRun,
            configuration,
            pack,
          ),
        );
        return { aborted: false, previousLive } as const;
      });
      if (replaced.aborted) {
        await adapter.closeSession(session).catch(() => {});
        throw new ApplicationError('unavailable', 'Conversation runtime closed');
      }
      if (replaced.previousLive && !replaced.previousLive.unconfirmedRunId)
        await replaced.previousLive.adapter.closeSession(replaced.previousLive.session);
      releaseOpening();
      claimed.resolve(view);
      runtimeLog.info('conversation.open', {
        background: false,
        profileKind,
        outcome: 'created',
        reused: false,
        stale: false,
        acquireMs,
        createSessionMs,
        commitMs,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      return view;
    } catch (error) {
      releaseOpening();
      claimed.reject(error);
      runtimeLog.warn('conversation.open', {
        background: false,
        ...(profileKind ? { profileKind } : {}),
        outcome: 'error',
        reused: false,
        stale: false,
        acquireMs,
        createSessionMs,
        commitMs,
        elapsedMs: Math.round(performance.now() - startedAt),
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      throw error;
    } finally {
      releaseOpening();
    }
  }
  function reportError(context: RequestContext, runtime: string, scene: string, error: unknown) {
    try {
      options.onRuntimeError?.(context, { runtime, scene, error });
    } catch {
      // 异常观察器失败不能改变已经处理的业务结果。
    }
  }
  const execution = createExecutionService({
    storage: options.storage,
    runtimes: options.runtimes,
    async onEvent(context, owner, runId, event) {
      const recorded = await options.storage.transaction(context, async (tx) => {
        const found = await readRun(tx, context, runId);
        if (!found) throw new Error('run_record_missing');
        const { ledger, detail } = found;
        // Real sequences are monotonic. Synthetic reconciliation events use sequence 0.
        if (event.sequence > 0 && detail.events.some((e) => e.sequence >= event.sequence)) return;
        if (
          event.sequence === 0 &&
          detail.events.some(
            (e) =>
              e.sequence === 0 &&
              ((event.type === 'text' && e.type === 'text' && e.itemId === event.itemId) ||
                (event.type === 'terminal' && e.type === 'terminal' && e.state === event.state)),
          )
        )
          return;
        let error: Error | undefined;
        if (
          event.type === 'tool_completed' &&
          event.failed &&
          !(cancelledByCaller.has(runId) && isAbortReceipt(event.output)) &&
          !detail.events.some(
            (item) => item.type === 'tool_completed' && item.failed && item.callId === event.callId,
          )
        ) {
          const started = detail.events.find(
            (item) => item.type === 'tool_started' && item.callId === event.callId,
          );
          const input = started?.type === 'tool_started' ? started.input : undefined;
          // 只关联本次调用的输入和失败输出，由上报适配器统一脱敏、截断。
          error = new Error(
            `工具调用失败：${event.name}\nconversationId=${detail.run.conversationId}; runId=${runId}; callId=${event.callId}\n实际命令/输入：${input || '执行器未提供'}`,
            event.output || event.errorCode
              ? {
                  cause: Object.assign(new Error(event.output ?? ''), {
                    ...(event.errorCode === undefined ? {} : { code: event.errorCode }),
                  }),
                }
              : undefined,
          );
        } else if (
          event.type === 'terminal' &&
          (event.state === 'failed' || event.state === 'unknown_outcome') &&
          !detail.events.some(
            (item) =>
              item.type === 'terminal' &&
              item.state === event.state &&
              item.failureReason === event.failureReason,
          )
        ) {
          let lastFailedCallId: string | undefined;
          for (const item of detail.events)
            if (item.type === 'tool_completed' && item.failed) lastFailedCallId = item.callId;
          error = Object.assign(
            new Error(
              `${event.failureReason ?? event.state}\nconversationId=${detail.run.conversationId}; runId=${runId}; nativeSessionId=${detail.session.nativeSessionId}; nativeRunId=${event.nativeRunId ?? '执行器未提供'}${lastFailedCallId ? `; lastFailedCallId=${lastFailedCallId}` : ''}`,
              event.failureDetails ? { cause: new Error(event.failureDetails) } : undefined,
            ),
            { code: event.state === 'unknown_outcome' ? event.state : event.failureReason },
          );
        }
        if (
          ledger.backgroundBudgetStage &&
          (event.type === 'started' ||
            (event.type === 'terminal' &&
              event.state === 'succeeded' &&
              !detail.events.some((e) => e.type === 'started')))
        ) {
          const previous = await tx.get(budgetFeedback, detail.run.conversationId);
          await tx.put(budgetFeedback, {
            id: detail.run.conversationId,
            expectedRevision: previous?.revision ?? null,
            value: { stage: ledger.backgroundBudgetStage },
          });
        }
        detail.events.push(event);
        if (
          event.type === 'terminal' &&
          event.state === 'succeeded' &&
          ledger.followupDraftIds?.length
        ) {
          const stored = await tx.get<ConversationSession[]>(
            sessionsCollection,
            detail.run.conversationId,
          );
          const session = stored?.value.find((item) => item.sessionId === detail.session.sessionId);
          if (!stored || !session) throw new Error('conversation_session_missing');
          session.followupDraftIds = [
            ...new Set([...(session.followupDraftIds ?? []), ...ledger.followupDraftIds]),
          ];
          await tx.put(sessionsCollection, {
            id: detail.run.conversationId,
            expectedRevision: stored.revision,
            value: stored.value,
          });
        }
        const counter = await tx.get<number>(
          'conversation-record-sequence',
          detail.run.conversationId,
        );
        let seq = counter?.value ?? 0;
        applyEvent(
          { messages: [], runs: [] } as unknown as ChatSnapshot,
          { principalId: ledger.principalId, run: detail.run, items: ledger.items },
          event,
          () => ++seq,
          now(),
        );
        await tx.put('conversation-record-sequence', {
          id: detail.run.conversationId,
          expectedRevision: counter?.revision ?? null,
          value: seq,
        });
        await putRunDetail(tx, detail);
        // Also strips the inline body from an old ledger row, atomically with the detail write.
        await tx.put(records, { id: runId, expectedRevision: found.revision, value: ledger });
        return { runtime: detail.session.kind, sessionId: detail.session.sessionId, error };
      });
      if (!recorded) return;
      if (event.type === 'terminal') cancelledByCaller.delete(runId);
      if (recorded.error)
        reportError(
          context,
          recorded.runtime,
          event.type === 'tool_completed' ? 'tool.execute' : 'runtime.execute',
          recorded.error,
        );
      try {
        options.onRunEvent?.(context, runId, event);
      } catch {
        // A monitoring sink cannot change a committed business result.
      }
      if (
        options.modelUsage &&
        owner.kind === 'conversation' &&
        (event.type === 'started' || event.type === 'token_usage' || event.type === 'terminal')
      ) {
        const found = await options.storage.transaction(context, (tx) =>
          readRun(tx, context, runId),
        );
        const conversation = await conversations.get(context, owner.conversationId);
        const detail = found!.detail;
        await options.modelUsage.record(context, {
          id: 'run:' + runId,
          source: modelUsageSourceForTrigger(detail.run.trigger),
          scenario:
            conversation.purpose === 'goal'
              ? 'goal_chat'
              : conversation.purpose === 'history'
                ? 'side_chat'
                : 'main_chat',
          sessionId: conversation.conversationId,
          title: conversation.title,
          ...(detail.session.model
            ? { model: detail.session.model.id, provider: detail.session.model.provider }
            : {}),
          occurredAt: detail.run.startedAt,
          sequence: event.sequence,
          ...(event.type === 'token_usage' ? { usage: event.usage } : {}),
        });
      }
      if (event.type === 'context_compacted' && owner.kind === 'conversation') {
        const current = live.get(runSessionKey(context, owner.conversationId, runId));
        if (
          current?.principalId === context.principalId &&
          current.pendingContext?.runId === runId
        ) {
          delete current.goalContextSnapshot;
          current.contextSnapshot = null;
          delete current.memoryContext;
          current.pendingContext = {
            runId,
            steeringNoticeSent: current.pendingContext.steeringNoticeSent ?? false,
          };
        }
      }
      if (event.type === 'terminal' && owner.kind === 'conversation') {
        const current = live.get(runSessionKey(context, owner.conversationId, runId));
        if (
          current?.principalId === context.principalId &&
          current.view.sessionId === recorded.sessionId
        ) {
          if (event.state === 'unknown_outcome') current.unconfirmedRunId = runId;
          else if (current.unconfirmedRunId === runId) delete current.unconfirmedRunId;
          // Codex cannot resume a newly allocated thread before a turn has persisted its rollout.
          if (event.state === 'succeeded') current.hasSuccessfulRun = true;
        }
        if (
          current?.principalId === context.principalId &&
          current.pendingContext?.runId === runId
        ) {
          if (event.state === 'succeeded') {
            if (current.pendingContext.goal)
              current.goalContextSnapshot = current.pendingContext.goal;
            if (current.pendingContext.context)
              current.contextSnapshot = current.pendingContext.context;
            if (current.pendingContext.memory)
              current.memoryContext = current.pendingContext.memory;
            delete current.pendingContext;
          } else if (event.state === 'failed' || event.state === 'cancelled') {
            // A partial or rejected turn must not become a delta baseline.
            delete current.goalContextSnapshot;
            delete current.contextSnapshot;
            delete current.pendingContext;
          }
          // The unconfirmed Session cannot become a baseline for a new dispatch.
        }
      }
    },
  });
  async function update(context: RequestContext, runId: string): Promise<ConversationRunUpdate> {
    const previous = await load(context, runId);
    const run = await execution.reconcile(context, runId, previous.detail.session.profileId);
    const { ledger, detail } = await load(context, runId);
    // A terminal event recorded after `reconcile` read its state is newer than that state;
    // never let the earlier reading put a finished body back to running.
    if (!detail.events.some((e) => e.type === 'terminal'))
      detail.run.status =
        run.state === 'starting' || run.state === 'queued' || run.state === 'cancelling'
          ? 'running'
          : run.state;
    const record = detail;
    const key = runSessionKey(context, detail.run.conversationId, runId);
    const current = live.get(key);
    if (
      current?.principalId === context.principalId &&
      current.view.sessionId === detail.session.sessionId
    ) {
      if (run.state === 'unknown_outcome') current.unconfirmedRunId = runId;
      else if (
        (current.releaseAfterRun || current.adapter.isCurrent?.() === false) &&
        (run.state === 'succeeded' || run.state === 'failed' || run.state === 'cancelled')
      ) {
        try {
          await current.adapter.closeSession(current.session);
          live.delete(key);
        } catch (error) {
          reportError(context, current.session.kind, 'conversation.release_native_writer', error);
        }
      }
    }
    // In the main chat, a Run the user did not start speaks only through the speak tool.
    const conversation = await conversations.get(context, record.run.conversationId);
    const output = !showFinalText(conversation.purpose, record.run.trigger)
      ? ''
      : finalText(record.run);
    return {
      scope: { ...context.scope },
      resultId: hash([run, detail]),
      runId,
      attemptId: run.attemptId!,
      owner: { kind: 'conversation', conversationId: record.run.conversationId },
      state: run.state,
      ...(record.run.failureReason ? { reason: record.run.failureReason } : {}),
      binding: ledger.binding,
      detail,
      outputs:
        run.state === 'succeeded' && output
          ? [
              {
                outputItemId: 'assistant-' + runId,
                text: output,
                ...(conversation.purpose === 'history' ? {} : { displayText: '' }),
              },
            ]
          : [],
    };
  }
  const port = traceServiceObject<ConversationExecutionPort>('conversation.execution', {
    async submit(context, request) {
      if (dataScopeKey(context.scope) !== dataScopeKey(request.context.scope))
        throw new Error('run_scope_mismatch');
      const id = executionRunId(context, request.owner, request.requestKey);
      const previous = await options.storage.transaction(context, (tx) =>
        tx.get<NativeRecord>(records, id),
      );
      if (previous) {
        if (previous.value.requestHash !== hash(request))
          throw new Error('run_idempotency_conflict');
        // Never create a second native dispatch after an uncertain crash boundary.
        if (!(await execution.get(context, id))) throw new Error('dispatch_outcome_unknown');
        return update(context, id);
      }
      if (
        request.background?.latestStartAt !== undefined &&
        Date.now() >= request.background.latestStartAt
      )
        throw new ConversationPreparationError(new Error(backgroundExpired));
      const fresh = request.background?.sessionPolicy === 'fresh';
      const retained =
        request.historyMode === 'continuation'
          ? continuationSession(
              context,
              request.owner.conversationId,
              request.runtimeProfileId,
              request.binding?.bindingId,
            )
          : undefined;
      // No prior ledger entry: a stale continuation can still be rebuilt without resubmission.
      if (
        request.historyMode === 'continuation' &&
        (!retained ||
          retained.configuration !== runtimeSessionConfigurationKey(request.context.runtime) ||
          !request.context.continuation ||
          !request.context.continuationKey ||
          retained.continuationKey !== request.context.continuationKey)
      )
        throw new ContinuationUnavailable();
      const session =
        retained?.view ??
        (await open(
          context,
          request.owner.conversationId,
          request.runtimeProfileId,
          request.context,
          fresh ? id : undefined,
        ).catch((error: unknown) => {
          throw new ConversationPreparationError(error);
        }));
      const sessionKey = fresh
        ? backgroundKey(context, id)
        : identity(context, request.owner.conversationId);
      if (
        request.background?.latestStartAt !== undefined &&
        Date.now() >= request.background.latestStartAt
      ) {
        const current = live.get(sessionKey);
        if (fresh && current) {
          await current.adapter.closeSession(current.session);
          live.delete(sessionKey);
        }
        throw new ConversationPreparationError(new Error(backgroundExpired));
      }
      const introducedDrafts =
        (request.background
          ? []
          : await sessionHistory(context, request.owner.conversationId)
        ).find((item) => item.sessionId === session.sessionId)?.followupDraftIds ?? [];
      const followupDrafts =
        (request.background ? [] : request.context.followupDrafts)?.filter(
          (draft) => !introducedDrafts.includes(draft.draftId),
        ) ?? [];
      const binding = {
        bindingId: session.sessionId,
        sessionEpoch: request.binding
          ? request.binding.sessionEpoch + (request.binding.bindingId === session.sessionId ? 0 : 1)
          : 1,
        acceptedThroughSeq: request.background
          ? (request.binding?.acceptedThroughSeq ?? 0)
          : (request.context.inputVersions['throughSeq'] ?? 0),
      };
      const ledger: NativeRecord = {
        principalId: context.principalId,
        requestHash: hash(request),
        ...(!fresh && request.context.backgroundBudgetStage
          ? { backgroundBudgetStage: request.context.backgroundBudgetStage }
          : {}),
        binding,
        items: {},
        ...(followupDrafts.length
          ? { followupDraftIds: followupDrafts.map((draft) => draft.draftId) }
          : {}),
      };
      const runTrigger = structuredClone<RunTrigger>(
        request.trigger ?? { kind: 'human', messageId: request.triggerMessageId },
      );
      const record: ConversationRunDetail = {
        session,
        events: [],
        run: {
          runId: id,
          conversationId: request.owner.conversationId,
          sessionId: session.sessionId,
          trigger: runTrigger,
          status: 'starting',
          startedAt: now(),
          messages: [
            {
              id: request.triggerMessageId,
              seq: 1,
              createdAt: now(),
              role: 'user',
              origin:
                request.trigger && request.trigger.kind !== 'human'
                  ? {
                      kind: request.trigger.kind,
                      id:
                        request.trigger.kind === 'event' || request.trigger.kind === 'platform'
                          ? request.trigger.sourceId
                          : request.trigger.conversationId,
                    }
                  : { kind: 'human', id: context.principalId },
              content: [{ type: 'text', text: request.triggerText ?? request.context.instruction }],
            },
          ],
        },
      };
      await options.storage
        .transaction(context, async (tx) => {
          const counter = await tx.get<number>(
            'conversation-record-sequence',
            record.run.conversationId,
          );
          const seq = (counter?.value ?? 0) + 1;
          record.run.messages[0]!.seq = seq;
          await tx.put('conversation-record-sequence', {
            id: record.run.conversationId,
            expectedRevision: counter?.revision ?? null,
            value: seq,
          });
          await tx.put(records, { id, expectedRevision: null, value: ledger });
          await putRunDetail(tx, record);
        })
        .catch(async (error: unknown) => {
          const current = live.get(sessionKey);
          if (fresh && current) {
            await current.adapter.closeSession(current.session);
            live.delete(sessionKey);
          }
          throw new ConversationPreparationError(error);
        });
      // A live native session already holds the session context and history.
      const {
        continuation,
        continuationKey,
        followupDrafts: _drafts,
        freshBackground: _compilerFresh,
        backgroundTask: _compilerTask,
        ...compiled
      } = request.context;
      // The queue owns the Run's provenance; a compiler cannot turn a background Run into human input.
      const pack = {
        ...compiled,
        runTrigger,
        ...(request.background
          ? {
              backgroundTask: {
                sessionPolicy: request.background.sessionPolicy,
                instruction:
                  request.background.originalInstruction ??
                  request.triggerText ??
                  request.context.instruction,
              },
            }
          : runTrigger.kind === 'event' && _compilerTask
            ? { backgroundTask: _compilerTask }
            : {}),
        ...(fresh ? { freshBackground: true as const } : {}),
      };
      const entry = retained ?? live.get(sessionKey);
      const continued =
        request.historyMode === 'continuation' ||
        (request.historyMode !== 'restore' &&
          !fresh &&
          request.binding?.bindingId === session.sessionId &&
          (Boolean(request.background) ||
            (continuationKey !== undefined && entry?.continuationKey === continuationKey)));
      if (entry && continuationKey !== undefined && !request.background)
        entry.continuationKey = continuationKey;
      const memoryContext = continued
        ? request.context.memoryContext
        : (request.context.initialMemoryContext ?? request.context.memoryContext);
      if (entry)
        entry.pendingContext = {
          runId: id,
          ...(request.context.backgroundBudgetStage
            ? { backgroundBudgetStage: request.context.backgroundBudgetStage }
            : {}),
          ...(memoryContext ? { memory: memoryContext } : {}),
          ...(request.context.goalContextSnapshot
            ? { goal: request.context.goalContextSnapshot }
            : {}),
          ...(request.context.contextSnapshot ? { context: request.context.contextSnapshot } : {}),
        };
      const instruction = [
        continued && continuation !== undefined ? continuation : pack.instruction,
        ...(request.background?.originalInstruction
          ? [request.background.originalInstruction]
          : []),
        ...followupDrafts.map((draft) => draft.text),
      ].join('\n\n');
      const submittedAt = new Date().toISOString();
      await execution.submit(context, {
        owner: request.owner,
        idempotencyKey: request.requestKey,
        runtimeProfileId: request.runtimeProfileId,
        runtimeSessionId: session.sessionId,
        context: {
          ...pack,
          instruction,
        },
      });
      const memoryPrefix =
        pack.promptMemoryPrefix?.[
          continued && continuation !== undefined ? 'continuation' : 'initial'
        ] ?? 0;
      await options.modelUsage?.capturePrompt(
        context,
        'run:' + id,
        'hh_input',
        () => ({
          ...(memoryPrefix ? { memoryRecall: instruction.slice(0, memoryPrefix) } : {}),
          instruction: instruction.slice(memoryPrefix),
          ...(pack.runtime?.systemPrompt === undefined
            ? {}
            : { configuredSystem: pack.runtime.systemPrompt }),
          ...(pack.runtime?.toolNames === undefined
            ? {}
            : { configuredToolNames: JSON.stringify(pack.runtime.toolNames) }),
        }),
        submittedAt,
      );
      return update(context, id);
    },
    reconcile: update,
    canSteerCurrent: (context, runId) => execution.canSteerCurrent(context, runId),
    async steer(context, runId, instruction, pack) {
      const sent = pack && steeringBaselines.get(pack);
      const entry = sent?.entry;
      const baseline = sent?.baseline;
      if (
        pack &&
        (!baseline ||
          baseline.runId !== runId ||
          entry?.principalId !== context.principalId ||
          entry.pendingContext !== baseline)
      )
        return { status: 'not_supported', reason: 'steering_context_changed' };
      const invalidate = () => {
        if (entry && baseline && entry.pendingContext === baseline) {
          delete entry.goalContextSnapshot;
          delete entry.contextSnapshot;
          if (baseline.memory) entry.memoryContext = baseline.memory;
          entry.pendingContext = {
            runId,
            steeringNoticeSent: baseline.steeringNoticeSent ?? false,
          };
        }
      };
      let receipt: RuntimeControlReceipt;
      const submittedAt = new Date().toISOString();
      try {
        receipt = await execution.steer(context, runId, instruction);
      } catch (error) {
        // A thrown transport call is uncertain; never advance or retain its diff baseline.
        invalidate();
        throw error;
      }
      if (receipt.status === 'accepted' && !receipt.disposition)
        await options.modelUsage?.capturePrompt(
          context,
          'run:' + runId,
          'hh_steer',
          () => ({ instruction }),
          submittedAt,
        );
      if (receipt.status === 'unknown' || (receipt.status === 'accepted' && receipt.disposition))
        invalidate();
      else if (
        receipt.status === 'accepted' &&
        pack &&
        entry &&
        baseline &&
        entry.pendingContext === baseline
      )
        entry.pendingContext = {
          runId,
          ...(pack.backgroundBudgetStage
            ? { backgroundBudgetStage: pack.backgroundBudgetStage }
            : {}),
          ...(pack.goalContextSnapshot ? { goal: pack.goalContextSnapshot } : {}),
          ...(pack.contextSnapshot ? { context: pack.contextSnapshot } : {}),
          ...((pack.memoryContext ?? baseline.memory)
            ? { memory: pack.memoryContext ?? baseline.memory }
            : {}),
          steeringNoticeSent: true,
        };
      if (
        receipt.status === 'accepted' &&
        !receipt.disposition &&
        pack?.backgroundBudgetStage &&
        pack.owner.kind === 'conversation'
      ) {
        const conversationId = pack.owner.conversationId;
        await options.storage.transaction(context, async (tx) => {
          const previous = await tx.get(budgetFeedback, conversationId);
          await tx.put(budgetFeedback, {
            id: conversationId,
            expectedRevision: previous?.revision ?? null,
            value: { stage: pack.backgroundBudgetStage },
          });
          const record = await tx.get<NativeRecord>(records, runId);
          if (record)
            await tx.put(records, {
              id: runId,
              expectedRevision: record.revision,
              value: { ...record.value, backgroundBudgetStage: pack.backgroundBudgetStage },
            });
        });
      }
      return receipt;
    },
    async cancel(context, id) {
      cancelledByCaller.add(id);
      try {
        await execution.cancel(context, id);
      } catch (error) {
        cancelledByCaller.delete(id);
        throw error;
      }
      return update(context, id);
    },
    respondUserInput: (context, id, requestId, answers) =>
      execution.respondUserInput(context, id, requestId, answers),
    respondApproval: (context, id, approvalId, decision) =>
      execution.respondApproval(context, id, approvalId, decision),
    close: () => execution.close(),
  });
  const conversations = createConversationService({
    ...(options.canStartBackground ? { canStartBackground: options.canStartBackground } : {}),
    ...(options.deliverReplyFallback ? { deliverReplyFallback: options.deliverReplyFallback } : {}),
    ...(options.previewArtifactFile ? { previewArtifactFile: options.previewArtifactFile } : {}),
    storage: options.storage,
    execution: port,
    context: compiler,
    canContinue(context, conversation, binding) {
      return (
        sourceCompiler.supportsIncrementalHistory === true &&
        !!continuationSession(
          context,
          conversation.conversationId,
          conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default',
          binding.bindingId,
        )
      );
    },
    ...(options.onQuery
      ? {
          onQuery(context, { conversation, message, trigger }) {
            const querySource = trigger
              ? trigger.kind === 'human'
                ? 'user'
                : trigger.kind
              : message.role === 'user'
                ? 'user'
                : 'unknown';
            const profileId =
              conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default';
            return options.onQuery!(context, {
              queryId: message.messageId,
              querySource,
              queryContent: Array.from(
                querySource === 'user' ? (message.displayText ?? message.text) : message.text,
              )
                .slice(0, 500)
                .join(''),
              runtime:
                options.runtimes.list(context).find((item) => item.profileId === profileId)?.kind ??
                '',
              conversationType: conversation.purpose ?? 'main',
              eventTime: Date.parse(message.createdAt),
              ...(trigger?.kind === 'event' ? { eventSourceId: trigger.sourceId } : {}),
            });
          },
        }
      : {}),
    onError(error, context, conversationId, scene, profileId) {
      const runtime = profileId
        ? options.runtimes.list(context).find((item) => item.profileId === profileId)?.kind
        : live.get(identity(context, conversationId))?.session.kind;
      reportError(context, runtime ?? '', scene, error);
    },
    runtimeProfileId: options.runtimeProfileId ?? 'default',
    ...(options.goalState ? { goalState: options.goalState } : {}),
    authorizeDispatch:
      options.authorizeDispatch ??
      (async (context) => {
        dataScopeKey(context.scope);
      }),
    ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
    ...(options.preparationTimeoutMs === undefined
      ? {}
      : { preparationTimeoutMs: options.preparationTimeoutMs }),
    onPreparationAborted: async (context, conversationId) => {
      const current = live.get(identity(context, conversationId));
      if (current?.principalId !== context.principalId) return;
      delete current.goalContextSnapshot;
      delete current.contextSnapshot;
      delete current.pendingContext;
      await options.onPreparationAborted?.(context, conversationId);
    },
  });

  async function historyRoute(
    context: RequestContext,
    conversation: ConversationView,
    profileId: string,
    nativeSessionId: string | undefined,
  ) {
    if (conversation.purpose !== 'history') return undefined;
    if (conversation.historySession) return 'native';
    return (await options.runtimes.historyRoute?.(context, profileId, nativeSessionId)) ?? 'native';
  }
  async function snapshot(
    context: RequestContext,
    id: string,
    messageWindow: number | { messageId: string } = 200,
    historyPage?: import('@hh/contracts').RuntimeHistoryPage,
    before?: { beforeSeq: number } | { beforeMessageId: string },
    nativePage?: { cursor?: string; limit?: number; localOnly?: boolean; nativeOnly?: boolean },
  ): Promise<ChatSnapshot | null> {
    const limit = typeof messageWindow === 'number' ? messageWindow : Number.MAX_SAFE_INTEGER;
    const state = await conversations.snapshot(
      context,
      id,
      typeof messageWindow === 'number'
        ? { messageLimit: limit, projectRunCards: true, ...before }
        : messageWindow,
    );
    const conversation = state.conversations.find((c) => c.conversationId === id);
    if (!conversation) return null;
    const details = (state.runtimeRuns ?? []).filter((d) => d.run.conversationId === id);
    const turns = state.turns.filter((t) => t.conversationId === id);
    const pausedTurn = turns.find(
      (turn) => turn.state === 'queued' && isBackgroundPauseReason(turn.reason),
    );
    const pauseReason = pausedTurn?.reason;
    const backgroundPause =
      pausedTurn?.backgroundPause ??
      (isBackgroundPauseReason(pauseReason) ? { reason: pauseReason } : undefined);
    const lastExecuted = turns.filter((turn) => turn.state !== 'queued').at(-1);
    const unconfirmed =
      lastExecuted?.state === 'failed' &&
      (lastExecuted.reason === unconfirmedExecution ||
        details.some(
          ({ run }) => run.runId === lastExecuted.runId && run.status === 'unknown_outcome',
        ));
    const latest =
      turns.find((t) => !['queued', 'succeeded', 'failed', 'cancelled'].includes(t.state)) ??
      (unconfirmed ? lastExecuted : undefined) ??
      turns.find((t) => t.state === 'queued') ??
      lastExecuted;
    const sessions = await sessionHistory(context, id);
    const session = sessions.at(-1);
    const profileId =
      conversation.runtimeProfileId ?? session?.profileId ?? options.runtimeProfileId ?? 'default';
    const configuredProfile = options.runtimes.list(context).find((p) => p.profileId === profileId);
    const kind = configuredProfile?.kind ?? session?.kind ?? profile(context, profileId).kind;
    const codexSidechat = conversation.purpose === 'history' && kind === 'codex';
    const permission = ['codex', 'pi'].includes(kind)
      ? (conversation.runtimePermission ??
        (codexSidechat ? undefined : configuredProfile?.defaultPermission))
      : undefined;
    const nativeSessionId =
      conversation.historySession?.nativeSessionId ?? session?.nativeSessionId ?? '';
    const fileRoots = conversation.historySession?.cwd
      ? [conversation.historySession.cwd]
      : undefined;
    const rejectedMessages = new Set<string>();
    if (codexSidechat) {
      for (const turn of turns) {
        if (turn.state === 'failed' && !turn.runId && turn.reason === 'runtime_session_busy')
          rejectedMessages.add(turn.messageId);
      }
    }
    const messages: ChatSnapshot['messages'] = state.messages
      .filter(
        (m) =>
          m.conversationId === id &&
          !rejectedMessages.has(m.messageId) &&
          (m.displayText !== '' || m.quote),
      )
      .map((m) => {
        const extension =
          m.role === 'system' && m.sourceRef ? options.messageExtension?.(m.sourceRef) : undefined;
        let text = m.displayText ?? m.text;
        const reply = m.userInputReply;
        if (reply) {
          const event = details
            .find((d) => d.run.runId === reply.runId)
            ?.events.find(
              (e) => e.type === 'user_input_required' && e.request.id === reply.requestId,
            );
          if (event?.type === 'user_input_required')
            text = event.request.questions
              .map((question) => {
                const answer = reply.answers[question.id]?.answers[0];
                const title = question.options?.some((option) => option.label === answer)
                  ? answer?.replace(/\s*[（(](?:推荐|recommended)[）)]\s*$/iu, '')
                  : answer;
                return question.question + '\n' + (title ?? '已跳过');
              })
              .join('\n\n');
        }
        return {
          id: m.messageId,
          ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}),
          role: m.role === 'user' ? 'user' : 'assistant',
          text,
          ...(m.quote ? { quote: m.quote } : {}),
          ...(m.eventReference ? { eventReference: m.eventReference } : {}),
          ...((references) => (references ? { references } : {}))(messageReferenceMetadata(m)),
          createdAt: m.createdAt,
          ...(m.originRunId ? { runId: m.originRunId } : {}),
          ...(m.origin
            ? { origin: m.origin }
            : m.role === 'system'
              ? { origin: 'platform' as const }
              : {}),
          ...(extension && { extension }),
          ...messageSource(m.sourceRef),
          ...(m.steering ? { steering: m.steering, runId: m.steering.runId } : {}),
          ...(m.userInputRequest ? { userInputRequest: m.userInputRequest } : {}),
          ...(m.userInputReply ? { userInputReply: m.userInputReply } : {}),
          ...(m.cardResponse ? { cardResponse: m.cardResponse } : {}),
        };
      });
    for (const detail of details) {
      const turn = turns.find((t) => t.runId === detail.run.runId);
      const trigger = messages.find((m) => m.id === turn?.messageId);
      if (trigger) {
        if (!trigger.origin || trigger.origin === 'platform')
          trigger.origin = detail.run.trigger.kind;
        trigger.runId = detail.run.runId;
      }
      const silent = !showFinalText(conversation.purpose, detail.run.trigger);
      // With older messages cut off, a Run whose trigger is outside the window may have its
      // reply there too; do not add it back at the end.
      if (
        !silent &&
        (!turn || turn.state === 'succeeded') &&
        (trigger || (!state.hasEarlier && !before)) &&
        !state.recordedOutputRunIds?.includes(detail.run.runId) &&
        !state.messages.some(
          (m) =>
            m.conversationId === id &&
            m.originRunId === detail.run.runId &&
            m.role === 'assistant' &&
            !m.userInputRequest,
        ) &&
        !messages.some(
          (m) =>
            m.runId === detail.run.runId &&
            m.role === 'assistant' &&
            !m.userInputRequest &&
            m.id !== turn?.messageId,
        )
      ) {
        const value = finalText(detail.run);
        if (value)
          messages.push({
            id: 'assistant-' + detail.run.runId,
            role: 'assistant',
            text: value,
            runId: detail.run.runId,
            createdAt: detail.run.endedAt!,
          });
      }
    }
    for (const detail of details) {
      for (const recorded of detail.run.messages) {
        for (const result of recorded.content) {
          if (result.type !== 'tool_result' || result.isError) continue;
          const payload = parseCardResult(result.name, result.result ?? result.content);
          if (!payload) continue;
          const response = state.cardResponses?.find(
            (r) =>
              r.cardId === payload.cardId &&
              r.runId === detail.run.runId &&
              r.callId === result.callId,
          );
          const id = `card:${detail.run.runId}:${result.callId}`;
          if (messages.some((m) => m.id === id)) continue;
          messages.push({
            id,
            role: 'assistant',
            text: '',
            runId: detail.run.runId,
            createdAt: recorded.createdAt,
            card: {
              runId: detail.run.runId,
              callId: result.callId,
              payload,
              ...(response ? { response } : {}),
            },
          });
        }
      }
    }
    messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const latestRun = details.find((detail) => detail.run.runId === latest?.runId);
    const questions = new Map<string, import('@hh/contracts').RuntimeUserInputRequest>();
    if (latestRun && ['running', 'awaiting_approval'].includes(latestRun.run.status)) {
      for (const event of latestRun.events) {
        if (event.type === 'user_input_required') questions.set(event.request.id, event.request);
        if (event.type === 'user_input_resolved') questions.delete(event.requestId);
      }
      for (const m of messages)
        if (m.userInputReply?.runId === latestRun.run.runId)
          questions.delete(m.userInputReply.requestId);
    }
    const terminal = latestRun?.events.filter((event) => event.type === 'terminal').at(-1);
    const failureReason =
      latestRun?.run.failureReason ??
      terminal?.failureReason ??
      (latest?.reason === unconfirmedExecution || latestRun?.run.status === 'unknown_outcome'
        ? 'runtime_connection_lost'
        : undefined) ??
      (latest?.state === 'failed' && !latest.runId
        ? latest.reason === 'runtime_session_busy'
          ? 'runtime_session_busy'
          : 'runtime_preparation_failed'
        : undefined);
    const status = latest?.state === 'cancelling' ? 'starting' : (latest?.state ?? 'idle');
    let remoteHasEarlier = false;
    let nativeWindow: ChatSnapshot['nativeWindow'];
    let localHistoryWindow =
      (!conversation.historySession && conversation.purpose !== 'history') || nativePage?.localOnly;
    let title = conversation.title;
    if (conversation.historySession && !nativePage?.localOnly) {
      const remote =
        historyPage ??
        (await options.runtimes.readHistorySession(
          context,
          conversation.historySession.profileId,
          conversation.historySession.nativeSessionId,
          nativePage?.cursor,
          nativePage?.limit,
        ));
      if (conversation.sidechatOrigin !== 'hh') title = remote.session.title;
      if (remote.session.nativeSessionVersion !== conversation.historySession.nativeSessionVersion)
        throw new ApplicationError('conflict', 'Native session identity changed');
      let cursor = remote.nextCursor;
      if (nativePage?.cursor && nativePage.cursor === cursor)
        throw new Error('Invalid native history pagination');
      while (!nativePage?.limit && cursor && remote.messages.length < limit) {
        const previous = await options.runtimes.readHistorySession(
          context,
          conversation.historySession.profileId,
          conversation.historySession.nativeSessionId,
          cursor,
        );
        if (
          previous.session.nativeSessionVersion !== conversation.historySession.nativeSessionVersion
        )
          throw new ApplicationError('conflict', 'Native session identity changed');
        if (previous.nextCursor === cursor) throw new Error('Invalid native history pagination');
        remote.messages.unshift(...previous.messages);
        cursor = previous.nextCursor;
      }
      remoteHasEarlier = Boolean(cursor);
      // A prepared Codex thread can have only local rows; its history cursor is
      // then a SQL sequence regardless of how many local messages precede it.
      if (nativePage?.limit && !remote.messages.length && !cursor && state.messages.length)
        localHistoryWindow = true;
      const unmatchedNative = new Map<string, number[]>();
      const localByNativeIndex = new Map<number, ChatSnapshot['messages'][number]>();
      for (const [index, message] of remote.messages.entries()) {
        if (!message.nativeRunId) continue;
        const key = JSON.stringify([message.role, message.nativeRunId]);
        const indices = unmatchedNative.get(key) ?? [];
        indices.push(index);
        unmatchedNative.set(key, indices);
      }
      const local = messages.filter((message) => {
        if (!message.runId) return true;
        const nativeRunId = details
          .find((detail) => detail.run.runId === message.runId)
          ?.events.find((event) => event.nativeRunId)?.nativeRunId;
        if (!nativeRunId) return true;
        const key = JSON.stringify([message.role, nativeRunId]);
        const index = unmatchedNative.get(key)?.shift();
        if (index === undefined) return true;
        localByNativeIndex.set(index, message);
        return false;
      });
      // A provider cursor can continue on its own once this window has accounted for
      // all durable history. Whole Codex turns keep matched run items together. For
      // unmatched local rows, a trustworthy time boundary must keep them on this page.
      const nativeFloor = remote.messages[0]?.createdAt;
      const allLocalAccountedFor =
        !state.hasEarlier &&
        (!state.messages.length ||
          !cursor ||
          (conversation.sidechatOrigin === 'hh' &&
            nativeFloor &&
            remote.messages.every((m) => m.createdAt && m.createdAt >= nativeFloor) &&
            (codexSidechat || localByNativeIndex.size === 0) &&
            local.every((m) => !m.runId && m.createdAt > nativeFloor)));
      if (nativePage?.limit && allLocalAccountedFor)
        nativeWindow = {
          ...(nativePage.cursor && { start: nativePage.cursor }),
          ...(cursor && { next: cursor }),
        };
      // Older Codex turns may lack timestamps. Anchor those turns without
      // allowing any native item to move ahead of its predecessor.
      let nativeTime = remote.messages.find((message) => message.createdAt)?.createdAt;
      const displayOverrides = new Set(
        state.messages
          .filter((m) => m.role === 'user' && m.displayText !== undefined)
          .map((m) => m.messageId),
      );
      const native = remote.messages.flatMap((message, index): ChatSnapshot['messages'] => {
        const matched = localByNativeIndex.get(index);
        if (codexSidechat && message.createdAt && (!nativeTime || message.createdAt > nativeTime))
          nativeTime = message.createdAt;
        const createdAt =
          (codexSidechat ? nativeTime : message.createdAt) ?? conversation.createdAt;
        // The native echo contains the compiled prompt. Keep the saved body and quote.
        if (
          nativePage &&
          message.role === 'user' &&
          (nativePage.nativeOnly ||
            conversation.sidechatOrigin === 'hh' ||
            state.hasEarlier ||
            displayOverrides.size)
        ) {
          // A native user echo can contain the compiled prompt. A local match is the only
          // trusted display body; a locally submitted user message without a match is in local[].
          return matched ? [{ ...matched, createdAt }] : [];
        }
        if (matched && (matched.quote || displayOverrides.has(matched.id)))
          return [{ ...matched, createdAt }];
        return [
          {
            id: 'native:' + message.id,
            role: message.role,
            text: message.text,
            ...(matched?.runId ? { runId: matched.runId } : {}),
            createdAt,
          },
        ];
      });
      messages.splice(0, messages.length, ...native, ...local);
      messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    const writerBlocked =
      conversation.purpose === 'history' &&
      Boolean(nativeSessionId) &&
      live.get(identity(context, id))?.session.nativeSessionId !== nativeSessionId &&
      (await options.runtimes.isHistoryWriteLocked?.(context, profileId, nativeSessionId)) === true;
    const runs = details.map((d) => summarize(d.run));
    const { extensions, runAttachments } =
      (await options.snapshotData?.(context, id, runs, messages)) ?? {};
    return {
      conversationId: id,
      cursor: state.cursor,
      title,
      purpose: conversation.purpose ?? 'main',
      ...(conversation.goalId ? { goalId: conversation.goalId } : {}),
      profileId,
      kind,
      ...(conversation.runtimeModel
        ? {
            model: options.modelSelection
              ? await options.modelSelection(context, conversation.runtimeModel)
              : conversation.runtimeModel,
          }
        : {}),
      ...(permission ? { permission } : {}),
      nativeSessionId,
      ...(fileRoots ? { fileRoots } : {}),
      messages,
      artifacts: await conversations.listArtifacts(context, id),
      ...(extensions && { extensions }),
      ...(runAttachments && { runAttachments }),
      status,
      ...(latest ? { turnMessageId: latest.messageId } : {}),
      ...(latest?.runId ? { runId: latest.runId } : {}),
      ...(failureReason ? { failureReason } : {}),
      userInputRequests: [...questions.values()].map((request) => ({
        ...request,
        runId: latestRun!.run.runId,
      })),
      events: details
        .flatMap((d) => d.events.map((event) => ({ runId: d.run.runId, event })))
        .slice(-100),
      ...(backgroundPause ? { backgroundPause } : {}),
      ...(backgroundPause?.reason === 'background_budget_exhausted'
        ? { backgroundPauseReason: backgroundPause.reason }
        : {}),
      canSend: !writerBlocked,
      ...(writerBlocked ? { writerBlocked: true as const } : {}),
      sessions,
      runs,
      ...(localHistoryWindow && state.messages.length
        ? {
            messageWindow: {
              firstSeq: state.messages[0]!.seq,
              lastSeq: state.messages.at(-1)!.seq,
            },
          }
        : {}),
      ...(nativeWindow ? { nativeWindow } : {}),
      ...(state.hasEarlier || remoteHasEarlier ? { hasEarlier: true } : {}),
    };
  }
  function reportRuntimeSelection(context: RequestContext, profileId?: string) {
    if (!options.onRuntimeSelection) return;
    try {
      const runtime =
        options.runtimes.list(context).find((item) => item.profileId === profileId)?.kind ?? '';
      options.onRuntimeSelection(context, runtime);
    } catch {
      // 监控通知失败不能改变已经保存的选择。
    }
  }
  async function initialHistoryModel(context: RequestContext, conversation: ConversationView) {
    const profileId = conversation.runtimeProfileId!;
    const last = (await sessionHistory(context, conversation.conversationId)).at(-1);
    let original = last?.model;
    if (conversation.historySession) {
      const { nativeSessionId, nativeSessionVersion } = last ?? conversation.historySession;
      const page = await options.runtimes.readHistorySession(context, profileId, nativeSessionId);
      if (
        page.session.nativeSessionId !== nativeSessionId ||
        (nativeSessionVersion && page.session.nativeSessionVersion !== nativeSessionVersion)
      )
        throw new ApplicationError('conflict', 'Native session identity changed');
      original = page.model ?? original;
    }
    if (original) {
      const prior = original;
      const match = (await chat.models(context, profileId)).find(
        (candidate) =>
          candidate.available !== false &&
          candidate.id === prior.id &&
          (candidate.provider === prior.provider ||
            (candidate.source === 'native' &&
              profile(context, profileId).kind === 'codex' &&
              !candidate.provider &&
              prior.provider === 'openai')) &&
          (!prior.configurationId || candidate.configurationId === prior.configurationId) &&
          (!prior.accountProviderId || candidate.accountProviderId === prior.accountProviderId),
      );
      if (match) {
        const { id, provider, accountProviderId, configurationId } = match;
        return {
          id,
          ...(provider && { provider }),
          ...(accountProviderId && { accountProviderId }),
          ...(configurationId && { configurationId }),
        };
      }
    }
    return options.defaultModel?.(context, profileId);
  }
  async function choose(
    context: RequestContext,
    id: string,
    profileId: string,
    model?: import('@hh/contracts').RuntimeModelSelection | null,
    permission?: import('@hh/contracts').RuntimePermission | null,
  ) {
    if (closed) throw new ApplicationError('unavailable', 'Conversation runtime closed');
    const startedAt = performance.now();
    const key = identity(context, id);
    const selectedProfile = profile(context, profileId);
    if (permission != null && !['codex', 'pi'].includes(selectedProfile.kind))
      throw new ApplicationError(
        'invalid_request',
        'Session permissions require a Codex or Pi profile',
      );
    if (selectedProfile.kind === 'pi' && permission === 'auto')
      throw new ApplicationError('invalid_request', 'Pi supports ask or full permission');
    const previous = await conversations.get(context, id);
    let resolvedModel = model;
    const sidechatDefault =
      previous.purpose === 'history' &&
      !previous.runtimeModel &&
      model === undefined &&
      permission === undefined
        ? await initialHistoryModel(context, previous)
        : undefined;
    if (
      previous.purpose !== 'history' &&
      model === undefined &&
      (previous.runtimeProfileId !== profileId ||
        (!previous.runtimeModel && permission === undefined))
    ) {
      try {
        resolvedModel = await options.defaultModel?.(context, profileId);
      } catch (error) {
        if (
          selectedProfile.kind !== 'pi' ||
          !(error instanceof ApplicationError || error instanceof ChannelError) ||
          error.code !== 'unavailable'
        )
          throw error;
        // Pi can be selected without a model while its catalog is temporarily unavailable.
        reportError(context, selectedProfile.kind, 'conversation.default_model', error);
      }
    }
    const effectiveModel =
      resolvedModel === undefined && previous.runtimeProfileId === profileId
        ? previous.runtimeModel
        : (resolvedModel ?? undefined);
    if (
      model &&
      !(await chat.models(context, profileId)).some(
        (m) =>
          m.id === model.id &&
          m.provider === model.provider &&
          m.configurationId === model.configurationId &&
          m.accountProviderId === model.accountProviderId &&
          (!model.reasoningEffort || m.reasoningEfforts?.includes(model.reasoningEffort)) &&
          m.available !== false,
      )
    )
      throw new ApplicationError('invalid_request', 'Model is unavailable for this Runtime');
    const validateMs = Math.round(performance.now() - startedAt);
    const selectStartedAt = performance.now();
    const selectionGen = await serializeSelection(key, async () => {
      if (closed) throw new ApplicationError('unavailable', 'Conversation runtime closed');
      await conversations.selectProfile(
        context,
        id,
        profileId,
        resolvedModel,
        ['codex', 'pi'].includes(selectedProfile.kind) ? permission : null,
        sidechatDefault,
      );
      const nextGen = invalidateBackgroundOpening(key);
      // Main conversation selection updates the shared agent profile/permission; also invalidate
      // any in-flight background prewarms for other conversations (e.g. goals) in the same scope.
      if (previous.purpose !== 'goal' && previous.purpose !== 'history') {
        const scopePrefix = '[' + JSON.stringify(dataScopeKey(context.scope)) + ',';
        const peerKeys = new Set<string>();
        for (const k of openings.keys()) {
          if (k !== key && k.startsWith(scopePrefix)) peerKeys.add(k);
        }
        for (const k of generations.keys()) {
          if (k !== key && k.startsWith(scopePrefix)) peerKeys.add(k);
        }
        for (const peerKey of peerKeys) {
          invalidateBackgroundOpening(peerKey);
        }
      }
      return nextGen;
    });
    const selectMs = Math.round(performance.now() - selectStartedAt);
    if (previous.purpose === 'history') {
      runtimeLog.info('conversation.select_runtime', {
        profileKind: selectedProfile.kind,
        purpose: 'history',
        deferred: true,
        prewarmed: false,
        sameSelection: false,
        validateMs,
        selectMs,
        totalMs: Math.round(performance.now() - startedAt),
      });
      return (await snapshot(context, id))!;
    }
    reportRuntimeSelection(context, profileId);
    if (
      (selectedProfile.kind === 'pi' && !effectiveModel) ||
      (selectedProfile.kind === 'codex' && model === null)
    ) {
      runtimeLog.info('conversation.select_runtime', {
        profileKind: selectedProfile.kind,
        purpose: previous.purpose ?? 'main',
        deferred: true,
        prewarmed: false,
        sameSelection: false,
        validateMs,
        selectMs,
        totalMs: Math.round(performance.now() - startedAt),
      });
      return (await snapshot(context, id))!;
    }
    await conversations.resume(context);
    const state = await conversations.runtimeState(context, id, {
      messageLimitIfIdle: recoveryMessageLimit,
    });
    const conversation = state.conversations[0];
    const current = live.get(key);
    const sameSelection =
      Boolean(conversation) &&
      current?.view.profileId === profileId &&
      current.adapter.isCurrent?.() !== false &&
      current.principalId === context.principalId &&
      current.view.model?.id === conversation!.runtimeModel?.id &&
      current.view.model?.provider === conversation!.runtimeModel?.provider &&
      current.view.model?.reasoningEffort === conversation!.runtimeModel?.reasoningEffort &&
      current.view.permission ===
        (conversation!.runtimePermission ?? selectedProfile.defaultPermission);
    if (sameSelection) {
      runtimeLog.info('conversation.select_runtime', {
        profileKind: selectedProfile.kind,
        purpose: previous.purpose ?? 'main',
        deferred: false,
        prewarmed: false,
        sameSelection: true,
        validateMs,
        selectMs,
        totalMs: Math.round(performance.now() - startedAt),
      });
      return (await snapshot(context, id))!;
    }
    // Preserve in-place model updates (e.g., Codex/Pi same-provider model or reasoning-effort switch)
    // instead of prewarming a brand-new native session and closing the reusable one.
    const canInPlaceModelUpdate =
      Boolean(conversation) &&
      current?.view.profileId === profileId &&
      current.adapter.isCurrent?.() !== false &&
      !current.unconfirmedRunId &&
      !current.promptUpdateUnconfirmed &&
      current.principalId === context.principalId &&
      current.view.permission ===
        (conversation!.runtimePermission ?? selectedProfile.defaultPermission) &&
      current.view.model?.provider === conversation!.runtimeModel?.provider &&
      typeof current.adapter.updateSessionModel === 'function';
    let prewarmed = false;
    if (
      conversation &&
      !canInPlaceModelUpdate &&
      !state.turns.length &&
      !closed &&
      !closingStarted &&
      generations.get(key) === selectionGen &&
      conversation.runtimeProfileId === profileId &&
      conversation.purpose !== 'history'
    ) {
      const messages = state.messages;
      const expectedSelection: ExpectedSelection = {
        profileId,
        ...(conversation.runtimeModel ? { model: structuredClone(conversation.runtimeModel) } : {}),
        ...(conversation.runtimePermission ? { permission: conversation.runtimePermission } : {}),
      };
      prewarmed = true;
      const prewarmId = `${key}#${selectionGen}`;
      const prewarmStartedAt = performance.now();
      const prewarm = (async () => {
        try {
          if (closed || closingStarted || generations.get(key) !== selectionGen) return;
          const pack = await compiler.compile(context, {
            conversation,
            messages,
            trigger: {
              messageId: randomUUID(),
              conversationId: id,
              seq: messages.at(-1)?.seq ?? 0,
              text: '',
              role: 'system',
              createdAt: now(),
            },
          });
          if (closed || closingStarted || generations.get(key) !== selectionGen) return;
          await open(context, id, profileId, pack, undefined, {
            expectedGeneration: selectionGen,
            expectedSelection,
            conversation,
          });
        } catch (error) {
          if (error === stalePrewarmAbort || isRevisionConflict(error)) return;
          reportError(context, selectedProfile.kind, 'conversation.initialize', error);
          runtimeLog.warn('conversation.select_runtime.prewarm', {
            profileKind: selectedProfile.kind,
            elapsedMs: Math.round(performance.now() - prewarmStartedAt),
            outcome: 'error',
            errorType: error instanceof Error ? error.name : 'Unknown',
          });
        }
      })();
      const trackedPrewarm = prewarm.finally(() => {
        if (prewarms.get(prewarmId) === trackedPrewarm) prewarms.delete(prewarmId);
      });
      void trackedPrewarm.catch(() => {});
      prewarms.set(prewarmId, trackedPrewarm);
    }
    runtimeLog.info('conversation.select_runtime', {
      profileKind: selectedProfile.kind,
      purpose: previous.purpose ?? 'main',
      deferred: false,
      prewarmed,
      sameSelection: false,
      validateMs,
      selectMs,
      totalMs: Math.round(performance.now() - startedAt),
    });
    return (await snapshot(context, id))!;
  }
  async function quotedInput(
    context: RequestContext,
    input: import('./chat-api.js').AppendMessageInput,
  ): Promise<import('@hh/contracts').SendMessageInput> {
    const { quote: requested, ...message } = input;
    if (requested === undefined) return message;
    const parsed = MessageQuoteInputSchema.safeParse(requested);
    if (
      !parsed.success ||
      typeof input.text !== 'string' ||
      !(input.displayText ?? input.text).trim() ||
      input.text.length > 32_000
    )
      throw new ApplicationError('invalid_request', 'Invalid message quote');
    const conversation = await conversations.get(context, input.conversationId);
    const { messageId } = parsed.data;
    // A native merge or a synthesized legacy final can supply a bubble without a stored message.
    const view = await snapshot(
      context,
      input.conversationId,
      conversation.purpose === 'history' || messageId.startsWith('assistant-')
        ? Number.MAX_SAFE_INTEGER
        : { messageId },
    );
    if (!view) throw new ApplicationError('not_found', 'Conversation not found');
    const source = view.messages.find((m) => m.id === messageId);
    if (!source || !canQuoteMessage(source, view))
      throw new ApplicationError('invalid_request', 'Message cannot be quoted');
    const quote = {
      mode: parsed.data.mode,
      messageId: source.id,
      role: source.role,
      text:
        parsed.data.mode === 'selection'
          ? parsed.data.text
          : source.text || source.quote?.text || '',
      createdAt: source.createdAt,
    };
    if (!quote.text.trim()) throw new ApplicationError('invalid_request', 'Empty quote');
    const rendered = await createPromptService().render({
      id: 'conversation.message-quote',
      version: '1.1.0',
      variables: { quote: JSON.stringify(quote), message: input.text },
    });
    return { ...message, text: rendered.text, displayText: input.displayText ?? input.text, quote };
  }
  const chat: ChatService = traceServiceObject<ChatService>('conversation.chat', {
    async sidechats(context, page) {
      const sources = await chat.historySources(context);
      const [views, folders] = await Promise.all([
        conversations.sidechatConversations(context, page && { ...page, limit: page.limit + 1 }),
        page ? [] : conversations.sidechatFolders(context),
      ]);
      const sessions: import('@hh/contracts').SidechatSummary[] = [];
      let pendingOrigins = 0;
      const nextCursor =
        page && views.length > page.limit ? views[page.limit - 1]!.conversationId : undefined;
      for (const view of page ? views.slice(0, page.limit) : views) {
        const profileId = view.historySession?.profileId ?? view.runtimeProfileId;
        const source = sources.find((item) => item.profileId === profileId);
        if (!source || !profileId || view.sidechatOrigin === 'external') continue;
        let origin: 'hh' | 'external' | undefined = view.sidechatOrigin;
        if (!origin) {
          // Older Codex chats were created before hi harness kept an origin marker. Inspect only
          // an already-bound identity once; never enumerate/import native history or projects.
          origin = 'external';
          if (source.kind === 'codex' && view.historySession) {
            try {
              const native = await (
                await options.runtimes.workspace(context, profileId)
              ).thread(view.historySession.nativeSessionId);
              origin =
                native.threadSource === 'hh-sidechat' || native.originator === 'hh-sidechat'
                  ? 'hh'
                  : 'external';
            } catch {
              // An unavailable/deleted native thread must not hide known hi harness chats or
              // permanently classify an unverified binding. The UI exposes a retry.
              pendingOrigins++;
              continue;
            }
          }
          await conversations.setSidechatOrigin(context, view.conversationId, origin);
        }
        if (origin !== 'hh') continue;
        sessions.push({
          conversationId: view.conversationId,
          title: view.title,
          profileId,
          folderId: view.sidechatFolderId ?? null,
          archived: view.sidechatArchived ?? false,
          createdAt: view.createdAt,
        });
      }
      sessions.sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) ||
          a.conversationId.localeCompare(b.conversationId),
      );
      return {
        sources: [...sources],
        folders,
        sessions,
        pendingOrigins,
        ...(nextCursor ? { nextCursor } : {}),
      };
    },
    async manageSidechats(context, command) {
      await conversations.manageSidechats(context, command);
    },
    async historySources(context) {
      return options.runtimes.historySources(context);
    },
    async sidechatPermission(context, profileId) {
      profile(context, profileId);
      const main = await conversations.main(context);
      return options.storage.transaction(context, (tx) =>
        initialSidechatPermission(tx, profileId, main),
      );
    },
    async createHistoryDraft(context, profileId, clientConversationId) {
      const source = options.runtimes
        .historySources(context)
        .find((item) => item.profileId === profileId);
      if (!source)
        throw new ApplicationError('invalid_request', 'Runtime does not support native sidechats');
      const draft = await conversations.create(context, {
        clientConversationId,
        title: '',
        historyProfileId: profileId,
      });
      if (source.kind === 'pi' && !draft.runtimeModel) {
        const main = await conversations.main(context);
        const current = main.runtimeProfileId === profileId ? main.runtimeModel : undefined;
        const available =
          current &&
          (await chat.models(context, profileId)).some(
            (model) =>
              model.id === current.id &&
              model.provider === current.provider &&
              model.configurationId === current.configurationId &&
              model.accountProviderId === current.accountProviderId &&
              model.available !== false,
          );
        const model = available ? current : await options.defaultModel?.(context, profileId);
        if (model)
          await conversations.selectProfile(
            context,
            draft.conversationId,
            profileId,
            undefined,
            undefined,
            model,
          );
      }
      return (await snapshot(context, draft.conversationId))!;
    },
    async models(context, profileId) {
      profile(context, profileId);
      if (!options.runtimes.models)
        throw new ApplicationError('invalid_request', 'Model discovery is unavailable');
      return options.runtimes.models(context, profileId);
    },
    selectRuntime: (context, id, input) =>
      choose(context, id, input.profileId, input.model, input.permission),
    async mainConversation(context) {
      const conversation = await conversations.main(context);
      reportRuntimeSelection(context, conversation.runtimeProfileId);
      return conversation;
    },
    async goalConversation(context, input) {
      const conversation = await conversations.goal(context, input);
      if (conversation.runtimeProfileId) return conversation;
      const session = (await sessionHistory(context, conversation.conversationId)).at(-1);
      return session ? { ...conversation, runtimeProfileId: session.profileId } : conversation;
    },
    async profiles(context, kind, desktopMain, profileId) {
      const profiles = options.runtimes
        .list(context)
        .filter(
          (profile) =>
            (!kind || profile.kind === kind) && (!profileId || profile.profileId === profileId),
        );
      return Promise.all(
        profiles.map(async (p) => {
          if (desktopMain && p.kind === 'codex') {
            const status = options.runtimes.desktopDefaultStatus?.(context, p.profileId);
            if (status) return status;
            if (desktopMain === 'selection') return { ...p, availability: 'unavailable' as const };
          }
          // Choosing a configured Agent must not acquire a runtime connection.
          // Execution readiness is checked when the Agent is actually used.
          if (desktopMain === 'selection') return { ...p, availability: 'ready' as const };
          try {
            return {
              ...p,
              availability: 'ready' as const,
              capabilities: await options.runtimes.capabilities(context, p.profileId),
            };
          } catch (error) {
            return {
              ...p,
              availability: 'unavailable' as const,
              ...(error instanceof ApplicationError && error.code === 'unavailable'
                ? { unavailableReason: error.message }
                : {}),
              ...(error instanceof RuntimeRecoveringError ? { recovering: true as const } : {}),
            };
          }
        }),
      );
    },
    async main(context, profileId) {
      return choose(context, (await conversations.main(context)).conversationId, profileId);
    },
    create: (context, profileId) => chat.main(context, profileId),
    async goal(context, input) {
      const conversation = await conversations.goal(context, input);
      const state = await conversations.runtimeState(context, conversation.conversationId);
      if (state.turns.length) {
        const current = (await snapshot(context, conversation.conversationId))!;
        if (
          current.profileId === input.profileId &&
          ['queued', 'starting', 'running', 'awaiting_approval', 'unknown_outcome'].includes(
            current.status,
          )
        )
          return current;
      }
      return choose(context, conversation.conversationId, input.profileId);
    },
    async get(context, id, limit, window) {
      if (!window) return snapshot(context, id, limit);
      const pageSize = limit ?? 60;
      if (window.paged && window.source === 'native')
        return snapshot(
          context,
          id,
          pageSize,
          undefined,
          { beforeSeq: 1 },
          {
            limit: pageSize,
            ...(window.nativeCursor && { cursor: window.nativeCursor }),
            nativeOnly: true,
          },
        );
      if (window.paged && window.source === 'conversation')
        return snapshot(
          context,
          id,
          pageSize,
          undefined,
          window.beforeSeq === undefined ? undefined : { beforeSeq: window.beforeSeq },
          { localOnly: true },
        );
      if (!window.beforeMessageId && window.beforeSeq === undefined) {
        // Only HH-owned threads suppress unverified native user echoes when continuing
        // without the local rows. Imported histories can have their own user messages.
        const completedLocal =
          window.paged &&
          window.nativeCursor &&
          (await conversations.get(context, id)).sidechatOrigin === 'hh';
        return snapshot(
          context,
          id,
          pageSize,
          undefined,
          // This continuation was issued only after exhausting the local rows. New
          // local writes belong on the live page, not in an older native window.
          completedLocal ? { beforeSeq: 1 } : undefined,
          window.paged
            ? { limit: pageSize, ...(window.nativeCursor && { cursor: window.nativeCursor }) }
            : undefined,
        );
      }
      const view = await conversations.get(context, id);
      const anchor = window.beforeMessageId;
      if (view.purpose === 'history' && window.beforeSeq !== undefined && window.paged)
        return snapshot(
          context,
          id,
          pageSize,
          undefined,
          { beforeSeq: window.beforeSeq },
          { localOnly: true },
        );
      if (view.purpose !== 'history') {
        const bound =
          window.beforeSeq !== undefined
            ? { beforeSeq: window.beforeSeq }
            : { beforeMessageId: anchor! };
        const result = await snapshot(context, id, pageSize, undefined, bound);
        if (!result || !anchor) return result;
        const index = result.messages.findIndex((m) => m.id === anchor);
        if (index < 0) throw new ApplicationError('conflict', 'History anchor no longer exists');
        return { ...result, messages: result.messages.slice(0, index) };
      }
      if (!anchor)
        throw new ApplicationError('invalid_request', 'Native history requires a message anchor');
      // Old browser clients only identify the earliest visible message. A local ID
      // is indexed; a native ID can be resolved within the latest bounded page.
      // Deeper native IDs need the provider cursor returned by the source browser.
      if (!anchor.startsWith('native:')) {
        const local = await snapshot(
          context,
          id,
          pageSize,
          undefined,
          { beforeMessageId: anchor },
          { localOnly: true },
        );
        if (!local) return null;
        const index = local.messages.findIndex((m) => m.id === anchor);
        if (index >= 0) return { ...local, messages: local.messages.slice(0, index) };
      } else {
        const recent = await snapshot(context, id, pageSize, undefined, undefined, {
          limit: pageSize,
        });
        if (!recent) return null;
        const index = recent.messages.findIndex((m) => m.id === anchor);
        if (index > 0) return { ...recent, messages: recent.messages.slice(0, index) };
      }
      throw new ApplicationError(
        'conflict',
        'Choose a history source to load earlier native records',
      );
    },
    async append(context, input) {
      await conversations.deliver(context, { ...(await quotedInput(context, input)), wake: 'now' });
      return (await snapshot(context, input.conversationId))!;
    },
    async submitCard(context, input) {
      await conversations.submitCard(context, input);
      return (await snapshot(context, input.conversationId))!;
    },
    async respondUserInput(context, input) {
      await conversations.respondUserInput(context, input);
      return (await snapshot(context, input.conversationId))!;
    },
    async steer(context, input) {
      await conversations.steer(context, {
        ...(await quotedInput(context, input)),
        runId: input.runId,
      });
      return (await snapshot(context, input.conversationId))!;
    },
    async dispatch(context, input) {
      await conversations.deliver(context, {
        ...input,
        wake: 'now',
        clientMessageId: 'trigger-' + hash(input.idempotencyKey),
      });
      return (await snapshot(context, input.conversationId))!;
    },
    run: (context, conversationId, runId) =>
      conversations.getRecordedRun(context, conversationId, runId),
    async interrupt(context, id) {
      const { turns } = await conversations.runtimeState(context, id);
      for (const turn of turns) await conversations.cancelTurn(context, id, turn.turnId);
    },
    async reconcile(context, id) {
      const state = await conversations.runtimeState(context, id);
      if (!state.conversations.length)
        throw new ApplicationError('not_found', 'Conversation not found');
      const turn = state.turns.find((item) => item.state === 'unknown_outcome');
      if (!turn) throw new ApplicationError('conflict', 'No unknown execution');
      await conversations.reconcileTurn(context, id, turn.turnId);
      return (await snapshot(context, id))!;
    },
    async respondApproval(context, id, approvalId, decision) {
      const { turns } = await conversations.runtimeState(context, id);
      const turn = turns.find((item) => item.state === 'awaiting_approval');
      if (!turn?.runId) throw new ApplicationError('conflict', 'No pending approval');
      await port.respondApproval!(context, turn.runId, approvalId, decision);
    },
    close: () => closeRuntime(),
  });
  function closeRuntime(options?: { onActiveTurnsDrained?: () => void }) {
    beginClose();
    return (closing ??= (async () => {
      await conversations.close();
      await execution.close();
      closed = true;
      if (prewarms.size > 0 || openings.size > 0) options?.onActiveTurnsDrained?.();
      while (prewarms.size > 0 || openings.size > 0) {
        await Promise.allSettled([
          ...prewarms.values(),
          ...[...openings.values()].map((entry) => entry.promise),
        ]);
      }
    })());
  }
  function beginClose() {
    closingStarted = true;
    for (const [k, entry] of openings) {
      if (entry.background) {
        openings.delete(k);
        entry.cancel?.();
      }
    }
  }
  return {
    conversations,
    chat,
    execution: port,
    tryPauseForRestart: (isIdle: () => boolean) =>
      conversations.tryPauseDispatch(() => execution.isIdle() && isIdle()),
    beginClose,
    close: closeRuntime,
  };
}
