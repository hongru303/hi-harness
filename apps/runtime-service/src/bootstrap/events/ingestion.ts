import { createDecisionModelSettings } from '../decisions/decision-settings.js';
import { installedPlugins } from '../../installed-plugins.js';
import { createSourceToolService, type ToolService } from '@hh/tools';
import { createDiagnosticService } from '@hh/diagnostics';
import { ApplicationError, dataScopeKey, type RequestContext } from '@hh/contracts';
import { assembleRuntime } from '../runtime.js';
import {
  createGoalDefaultSchedules,
  type GoalDefaultSchedules,
} from '../goals/goal-default-schedules.js';
import { writePrivateTextFile } from '@hh/fs';
import { join, resolve } from 'node:path';
import { createRuntimeModelSettings } from '@hh/runtime';
import { createRuntimeSecretStore, createScopedSecretStore } from '@hh/credentials';
import { randomBytes } from 'node:crypto';
import { closeRuntimeStorage, openRuntimeStorage } from '../storage.js';
import { upgradeEventStorage, type EventService } from '@hh/events';
import {
  createScheduledConversationRouting,
  startEventProcessing,
  startLoop,
} from './event-processing.js';
import { createChannelHost } from '@hh/channel-host';
import { startGateway, type GatewayHandle } from '@hh/gateway';
import type { IngestionServiceOptions } from '../../api.js';
import {
  createConversationEventReceiver,
  liveDecisionSnapshot,
  withEventContext,
} from './event-routing.js';
import { withGoalContext } from '../goals/goal-context.js';
import { compileConversationContext } from '@hh/context';

export async function startIngestionService(options: IngestionServiceOptions) {
  const installed = options.installedPlugins ?? (await installedPlugins());
  const runtimeStorage = await openRuntimeStorage({
    dataRoot: options.dataDirectory,
    exclusive: Boolean(options.runtimeConfigPath),
    installedPlugins: installed,
  });
  const storage = runtimeStorage.storage.toStorageHandle({
    databasePath: runtimeStorage.databasePath,
    schemaVersion: runtimeStorage.schemaVersion,
    startup: runtimeStorage.startup,
    close: () => closeRuntimeStorage(runtimeStorage),
  });
  let ingestion: Awaited<ReturnType<typeof assembleIngestion>> | undefined;
  let processing: ReturnType<typeof startEventProcessing> | undefined;
  let sourceTools: ToolService | undefined;
  let cleanupGateway: GatewayHandle | undefined;
  let runtime: Awaited<ReturnType<typeof assembleRuntime>> | undefined;
  let goalDefaultSchedules: GoalDefaultSchedules | undefined;
  const modelSettings = createRuntimeModelSettings({
    storage,
    secrets: createRuntimeSecretStore(resolve(options.dataDirectory, 'auth/runtime-models.json')),
    providers: options.accountModelProviders ?? [],
    async assertUnused(context, id) {
      if (!runtime) return;
      const state = await runtime.queue.snapshot(context);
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
  try {
    if (options.runtimeConfigPath)
      runtime = await assembleRuntime(storage, options.context, options.runtimeConfigPath, {
        storage,
        scheduler: () => processing?.scheduler,
        ...(options.shellEnvironment ? { shellEnvironment: options.shellEnvironment } : {}),
        async onGoalCreated(context, goalId) {
          if (!goalDefaultSchedules)
            throw new ApplicationError('unavailable', 'Goal schedule registration unavailable');
          return goalDefaultSchedules.created(context, goalId);
        },
        async onGoalChanged(context, goalId) {
          await goalDefaultSchedules?.changed(context, goalId);
          const goal = await storage.goals.get(context.scope, goalId);
          if (goal)
            await processing?.scheduler.resume(context, {
              type: 'goal_session',
              id: goal.goalSessionId,
            });
        },
        modelSettings,
        tools: () => [
          ...(processing ? [processing.tools] : []),
          ...(sourceTools ? [sourceTools] : []),
        ],
        context: withGoalContext(
          storage,
          withEventContext(() => processing?.events, { compile: compileConversationContext }),
        ),
      });
    const decisionSettings = createDecisionModelSettings({
      storage,
      secrets: createRuntimeSecretStore(
        resolve(options.dataDirectory, 'auth/decision-models.json'),
      ),
      installed: options.installedPlugins ?? (await installedPlugins()),
      ...(options.pluginConfiguration ? { configuration: options.pluginConfiguration } : {}),
      ...(options.decisionDefaults ? { defaults: options.decisionDefaults } : {}),
      ...(options.provider ? { fallback: options.provider } : {}),
    });
    const queue = runtime?.queue;
    const preferences = options.snapshot;
    const snapshot = queue
      ? async (context: import('@hh/contracts').RequestContext) =>
          liveDecisionSnapshot(
            storage,
            queue,
            context,
            typeof preferences === 'function' ? await preferences(context) : preferences,
          )
      : typeof preferences === 'function'
        ? preferences
        : preferences
          ? async () => preferences
          : undefined;
    processing = startEventProcessing(
      storage,
      {
        ...(queue ? createScheduledConversationRouting(storage, queue) : {}),
        ...(options.eventMaxAgeSeconds !== undefined
          ? { maxAgeSeconds: options.eventMaxAgeSeconds }
          : {}),
        ...(snapshot
          ? {
              provider: decisionSettings.resolveProvider,
              decisionEnabled: decisionSettings.enabled,
            }
          : {}),
        ...(snapshot ? { snapshot } : {}),
        ...(options.receiver
          ? { receiver: options.receiver }
          : queue
            ? { receiver: createConversationEventReceiver(storage, queue) }
            : {}),
      },
      async (context, origin) => {
        if (!queue)
          throw new ApplicationError('unavailable', 'Conversation service is unavailable');
        const conversation = await queue.get(context, origin.conversationId);
        return {
          conversationId: conversation.conversationId,
          ...(conversation.goalId ? { goalId: conversation.goalId } : {}),
        };
      },
    );
    if (queue) {
      goalDefaultSchedules = createGoalDefaultSchedules({
        storage,
        scheduler: processing.scheduler,
        conversations: queue,
        goalsRoot: join(storage.databasePath, '..', '..', 'goals'),
      });
      await goalDefaultSchedules.resume(options.context);
    }
    await upgradeEventStorage(storage, options.context);
    ingestion = assembleIngestion(storage, options, processing.events);
    sourceTools = createSourceToolService(processing.events, ingestion.channels);
    await ingestion.resume(options.context);
    await processing.resume(options.context);
    const { events } = processing;
    const { channels } = ingestion;
    const gateway = await startGateway(options.gateway, {
      diagnostics: createDiagnosticService({ storage, channels: ingestion.channels.diagnostics }),
      ...runtime,
      models: modelSettings.api,
      decisions: decisionSettings.api,
      token: options.token,
      context: options.context,
      events,
      scheduler: processing.scheduler,
      channels,
      ...(options.authorization ? { authorization: options.authorization } : {}),
    });
    cleanupGateway = gateway;
    const openClawBridge = runtime ? await runtime.runtimes.nativeBridge(options.context) : null;
    if (runtime)
      await writePrivateTextFile(
        join(options.dataDirectory, 'runtime-goals.json'),
        JSON.stringify({
          url: gateway.url,
          token: options.token,
          definition: await runtime!.runtimes.definition(options.context),
          registeredTools: (
            await runtime!.runtimes.definition(options.context, undefined, 'registered')
          ).tools,
          ...(openClawBridge ? { openClawBridge, openCodeBridge: openClawBridge } : {}),
          bindingsDirectory: join(options.dataDirectory, 'native-goal-bindings'),
        }),
      );
    let stopping: Promise<void> | undefined;
    return {
      url: gateway.url,
      storage,
      stop() {
        stopping ??= (async () => {
          const results = await Promise.allSettled([gateway.close(), ingestion!.close()]);
          await goalDefaultSchedules?.close();
          await processing?.close();
          await runtime?.close();
          await modelSettings.close();
          await storage.close();
          if (results.some((result) => result.status === 'rejected'))
            throw new Error('ingestion_stop_failed');
        })();
        return stopping;
      },
    };
  } catch (error) {
    await Promise.allSettled([cleanupGateway?.close(), ingestion?.close()]);
    await goalDefaultSchedules?.close();
    await processing?.close();
    await runtime?.close();
    await modelSettings.close();
    await storage.close();
    throw error;
  }
}

export function assembleIngestion(
  storage: import('@hh/storage').StorageService,
  options: Pick<
    IngestionServiceOptions,
    'channels' | 'deployments' | 'authorization' | 'pollConnections' | 'dataDirectory'
  >,
  events: EventService,
  registry?: import('@hh/plugin-sdk').PluginRegistry,
) {
  const secrets = createRuntimeSecretStore(
    resolve(options.dataDirectory, 'auth/channel-ingress.json'),
  );
  const channels = createChannelHost({
    storage,
    async loadIngressKey(context, id) {
      const scoped = createScopedSecretStore(secrets, context, 'channel-ingress', id);
      const saved = await scoped.read('key');
      if (saved) return saved;
      const secret = randomBytes(32).toString('base64url');
      await scoped.write('key', secret);
      return secret;
    },
    channels: options.channels,
    ...(options.deployments ? { deployments: options.deployments } : {}),
    ...(typeof registry !== 'undefined' ? { registry } : {}),
    ingest: events.ingest,
    ingestBatch: events.ingestBatch,
    searchEvents: events.search,
  });

  const polling: { connectionId: string; groupId?: string; intervalMs: number }[] =
    options.channels.flatMap(
      (registration) =>
        registration.pollingGroups?.map((group) => ({
          connectionId: registration.connectionId,
          groupId: group.id,
          intervalMs: group.intervalMs,
        })) ?? [],
    );
  for (const { connectionId, intervalMs } of options.pollConnections ?? []) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0)
      throw new Error('invalid_channel_poll_interval');
    if (
      options.channels.some(
        (item) =>
          item.connectionId === connectionId &&
          (item.syncGroups !== undefined || item.pollingGroups?.length),
      )
    )
      continue;
    polling.push({ connectionId, intervalMs });
  }
  let closed = false;
  const owners = new Map<string, { ready: Promise<void>; loops: ReturnType<typeof startLoop>[] }>();
  async function resume(context: RequestContext) {
    if (closed) return;
    const key = JSON.stringify([dataScopeKey(context.scope), context.principalId]);
    let owner = owners.get(key);
    if (!owner) {
      const loops: ReturnType<typeof startLoop>[] = [];
      const ready = channels.restore(context).then(() => {
        if (closed) return;
        for (const { connectionId, groupId, intervalMs } of polling) {
          loops.push(
            startLoop(
              async () => {
                const connections = await channels.list(context);
                if (
                  !connections.some(
                    (item) => item.connectionId === connectionId && item.state === 'connected',
                  )
                )
                  return;
                await channels.sync(context, connectionId, groupId);
              },
              intervalMs,
              groupId === undefined ? 'after-completion' : 'from-start',
            ),
          );
        }
      });
      owner = { ready, loops };
      owners.set(key, owner);
      try {
        await ready;
      } catch (error) {
        owners.delete(key);
        throw error;
      }
    }
    await owner.ready;
  }
  return {
    channels,
    resume,
    ...(options.authorization ? { authorization: options.authorization } : {}),
    async close() {
      closed = true;
      const results = await Promise.allSettled([
        ...[...owners.values()].map(async ({ ready, loops }) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              ready,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 2_000);
                timer.unref();
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          await Promise.all(loops.map((loop) => loop.stop()));
        }),
        channels.close(),
      ]);
      if (results.some((result) => result.status === 'rejected'))
        throw new Error('ingestion_stop_failed');
    },
  };
}
