import { migrateDefaultTimezone } from './default-schedule-timezone.js';
import {
  defaultScheduleText,
  localizeDefaultSchedule,
  type DisplayLanguage,
} from './default-schedule-text.js';
import { randomUUID } from 'node:crypto';
import { ApplicationError, hostTimezone, dataScopeKey, type RequestContext } from '@hh/contracts';
import type { ConversationService } from '@hh/conversations';
import type { CreateScheduleInput, SchedulerService } from '@hh/scheduler';
import type { StorageService } from '@hh/storage';

type Kind = 'welcome' | 'dataQuality' | 'communicationReview';
interface DefaultSchedule {
  localTimezone?: true;
  input: CreateScheduleInput;
  scheduleId?: string;
}
const collection = 'default-schedules';
const recordId = (context: RequestContext, kind: Kind | 'selfCheck') =>
  JSON.stringify([context.principalId, kind]);

/** Host-owned identities let Decision distinguish default timers from source text. */
export async function defaultScheduleIds(storage: StorageService, context: RequestContext) {
  return storage.transaction(context, async (tx) => ({
    welcome: (await tx.get<DefaultSchedule>(collection, recordId(context, 'welcome')))?.value
      .scheduleId,
  }));
}

export async function needsLegacyReviewExcerpts(
  storage: Pick<StorageService, 'transaction'>,
  context: RequestContext,
  scheduleId: string,
  instruction: string,
  conversationId: string,
) {
  const record = await storage.transaction(context, (tx) =>
    tx.get<DefaultSchedule>(collection, recordId(context, 'communicationReview')),
  );
  if (record?.value.scheduleId !== scheduleId) return false;
  // Older customized plans can still depend on the host-provided excerpts.
  for (const locale of ['en', 'zh-CN'] as const)
    if (
      instruction.includes(await defaultScheduleText('communicationReview', locale, conversationId))
    )
      return false;
  return true;
}

/** Startup policy owns two ordinary schedules; Scheduler remains unaware of their purpose. */
export function createDefaultSchedules(deps: {
  storage: StorageService;
  scheduler: SchedulerService;
  conversations: Pick<ConversationService, 'main'>;
  signal?: AbortSignal;
}) {
  const initialized = new Map<string, { locale: DisplayLanguage; work: Promise<void> }>();
  async function ensure(
    context: RequestContext,
    kind: Kind,
    conversationId: string,
    canCreate: boolean,
    locale: DisplayLanguage,
  ) {
    if (deps.signal?.aborted) return;
    const id = recordId(context, kind);
    const daily = kind === 'dataQuality' || kind === 'communicationReview';
    const instruction = await defaultScheduleText(kind, locale, conversationId);
    if (deps.signal?.aborted) return;
    let record = await deps.storage.transaction(context, async (tx) => {
      const previous = await tx.get<DefaultSchedule>(collection, id);
      if (previous) return previous.value;
      if (!canCreate) return undefined;
      const value: DefaultSchedule = {
        localTimezone: true,
        input: {
          operationId: randomUUID(),
          source: { conversationId },
          rule:
            kind === 'welcome'
              ? { kind: 'once', at: new Date(Date.now() + 1000).toISOString() }
              : { kind: 'cron', expression: kind === 'dataQuality' ? '10 18 * * *' : '0 21 * * *' },
          timezone: hostTimezone(),
          ...(daily
            ? {
                target: { type: 'main_session' as const, id: conversationId },
                sessionPolicy: 'fresh' as const,
                startWindowSeconds: 7200,
              }
            : {}),
          instruction,
          missedFirePolicy: 'once',
        },
      };
      await tx.put(collection, { id, expectedRevision: null, value });
      return value;
    });
    if (!record || deps.signal?.aborted) return;
    if (!record.scheduleId && !canCreate) return;
    const save = async () => {
      if (deps.signal?.aborted) return;
      await deps.storage.transaction(context, async (tx) => {
        const current = (await tx.get<DefaultSchedule>(collection, id))!;
        await tx.put(collection, { id, expectedRevision: current.revision, value: record! });
      });
    };
    if (!record.scheduleId) {
      let schedule;
      try {
        schedule = await deps.scheduler.create(context, {
          ...record.input,
          target: record.input.target ?? { type: 'decision' },
        });
      } catch (error) {
        // A crash can leave an uncreated one-second timer. First let create recover any
        // already committed schedule; only an expired, uncreated intent needs a new time.
        if (
          !(error instanceof ApplicationError) ||
          error.code !== 'invalid_request' ||
          record.input.rule.kind !== 'once' ||
          Date.parse(record.input.rule.at) > Date.now()
        )
          throw error;
        record.input.rule = { kind: 'once', at: new Date(Date.now() + 1000).toISOString() };
        await save();
        if (deps.signal?.aborted) return;
        schedule = await deps.scheduler.create(context, {
          ...record.input,
          target: { type: 'decision' },
        });
      }
      if (deps.signal?.aborted) return;
      record.scheduleId = schedule.scheduleId;
      await save();
    }
    if (deps.signal?.aborted) return;
    if (kind === 'dataQuality' && !record.localTimezone) {
      const migrated = await migrateDefaultTimezone(
        deps.scheduler,
        context,
        record.scheduleId,
        kind,
        undefined,
        deps.signal,
      );
      if (migrated === false || deps.signal?.aborted) return;
      record.localTimezone = true;
      await save();
    }
    if (deps.signal?.aborted) return;
    await localizeDefaultSchedule(
      deps.scheduler,
      context,
      record.scheduleId,
      kind,
      locale,
      undefined,
      record.input.instruction,
      deps.signal,
    );
  }
  async function retireSelfCheck(context: RequestContext) {
    if (deps.signal?.aborted) return;
    const id = recordId(context, 'selfCheck');
    const row = await deps.storage.transaction(context, (tx) =>
      tx.get<DefaultSchedule>(collection, id),
    );
    if (!row || deps.signal?.aborted) return;
    try {
      const schedule = row.value.scheduleId
        ? await deps.scheduler.get(context, row.value.scheduleId)
        : await deps.scheduler.findByOperationId(context, row.value.input.operationId);
      if (deps.signal?.aborted) return;
      if (schedule?.state === 'active' || schedule?.state === 'paused')
        await deps.scheduler.cancel(context, schedule.scheduleId, schedule.version);
    } catch (error) {
      if (!(error instanceof ApplicationError) || error.code !== 'not_found') throw error;
    }
    if (deps.signal?.aborted) return;
    await deps.storage.transaction(context, (tx) => tx.delete(collection, id));
  }
  return async (
    context: RequestContext,
    canCreate: boolean,
    canMaintain = false,
    locale: DisplayLanguage = 'en',
  ) => {
    if (deps.signal?.aborted) return;
    const key = JSON.stringify([dataScopeKey(context.scope), context.principalId]);
    const existing = initialized.get(key);
    if (existing?.locale === locale) return existing.work;
    const work = (async () => {
      await existing?.work;
      if (deps.signal?.aborted) return;
      await retireSelfCheck(context);
      if (deps.signal?.aborted) return;
      const main = await deps.conversations.main(context);
      if (deps.signal?.aborted) return;
      await ensure(context, 'dataQuality', main.conversationId, canMaintain, locale);
      if (deps.signal?.aborted) return;
      await ensure(context, 'communicationReview', main.conversationId, canMaintain, locale);
      if (deps.signal?.aborted) return;
      await ensure(context, 'welcome', main.conversationId, canCreate, locale);
    })();
    initialized.set(key, { locale, work });
    try {
      await work;
    } catch (error) {
      if (initialized.get(key)?.work === work) initialized.delete(key);
      throw error;
    }
  };
}
