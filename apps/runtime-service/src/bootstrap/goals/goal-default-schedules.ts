import {
  legacyDaytimeCheckinCron,
  migrateDefaultTimezone,
} from '../schedules/default-schedule-timezone.js';
import {
  defaultScheduleText,
  isLegacyGoalCheckinInstruction,
  localizeDefaultSchedule,
  type DisplayLanguage,
} from '../schedules/default-schedule-text.js';
import type { GoalToolServiceOptions } from '@hh/tools';
import { ApplicationError, dataScopeKey, hostTimezone, type RequestContext } from '@hh/contracts';
import type { ConversationService } from '@hh/conversations';
import { goalWorkspaceDirectory } from '@hh/goals';
import { createLogger } from '@hh/observability';
import type { CreateScheduleInput, SchedulerService } from '@hh/scheduler';
import type { SqliteStorageHandle } from '@hh/storage';

const collection = 'default-schedules';
const twiceDailyCheckinCron = '30 11,19 * * *';
const quality = {
  kind: 'dataQuality',
  expression: '30 18 * * *',
  seconds: 7200,
  policy: 'fresh',
} as const;
const legacyPlans = [
  { kind: 'midday', expression: '0 12 * * *', seconds: 7200, policy: 'reuse' },
  { kind: 'evening', expression: '0 18 * * *', seconds: 3600, policy: 'reuse' },
  { kind: 'dailyReview', expression: '0 21 * * *', seconds: 7200, policy: 'reuse' },
  quality,
] as const;
const plans = [
  { kind: 'checkin', expression: twiceDailyCheckinCron, seconds: 3600, policy: 'reuse' },
  { kind: 'dailyReview', expression: '0 20 * * *', seconds: 10800, policy: 'reuse' },
  quality,
] as const;
type Kind = (typeof plans | typeof legacyPlans)[number]['kind'];
type Installation = {
  kind: 'goal-maintenance';
  cadence?: 'daytime' | 'twice-daily';
  principalId: string;
  goalId: string;
  plans: Partial<
    Record<
      Kind,
      { input?: CreateScheduleInput; scheduleId?: string; removed?: true; localTimezone?: true }
    >
  >;
};
const recordId = (context: RequestContext, goalId: string) =>
  JSON.stringify([context.principalId, 'goal-maintenance', goalId]);
const scopeKey = (context: RequestContext) =>
  JSON.stringify([dataScopeKey(context.scope), context.principalId]);

export interface GoalDefaultSchedules {
  created: NonNullable<GoalToolServiceOptions['onGoalCreated']>;
  changed(context: RequestContext, goalId: string): Promise<void>;
  resume(context: RequestContext): Promise<void>;
  close(): Promise<void>;
}

/** Only created() enrolls a Goal. Recovery never discovers Goals by listing them. */
export function createGoalDefaultSchedules(deps: {
  storage: Pick<SqliteStorageHandle, 'goals' | 'transaction'>;
  scheduler: SchedulerService;
  conversations: Pick<ConversationService, 'goal'>;
  goalsRoot: string;
  now?: () => number;
  displayLanguage?: () => DisplayLanguage;
  signal?: AbortSignal;
}): GoalDefaultSchedules {
  const now = deps.now ?? Date.now;
  const displayLanguage = deps.displayLanguage ?? (() => 'en' as const);
  const log = createLogger('goal-default-schedules');
  const initialized = new Map<string, { locale: DisplayLanguage; work: Promise<void> }>();
  const running = new Map<string, Promise<void>>();
  const retries = new Map<string, { context: RequestContext; key: string; enroll: boolean }>();
  const closeController = new AbortController();
  const effectiveSignal = deps.signal
    ? AbortSignal.any([closeController.signal, deps.signal])
    : closeController.signal;
  let closed = false;
  const isClosing = () => closed || effectiveSignal.aborted;

  function serial(context: RequestContext, goalId: string, work: () => Promise<void>) {
    const key = JSON.stringify([scopeKey(context), goalId]);
    const previous = running.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(work);
    running.set(key, pending);
    void pending
      .finally(() => {
        if (running.get(key) === pending) running.delete(key);
      })
      .catch(() => {});
    return pending;
  }

  async function attempt(
    context: RequestContext,
    key: string,
    work: (enroll: boolean) => Promise<void>,
    propagate = false,
    enroll = false,
    signal?: AbortSignal,
  ) {
    const isCancelled = () => closed || Boolean(signal?.aborted);
    if (isCancelled()) return;
    return serial(context, key, async () => {
      if (isCancelled()) return;
      const id = JSON.stringify([scopeKey(context), key]);
      // Merge inside the queue: a later edit must never downgrade known creation work.
      const shouldEnroll = enroll || retries.get(id)?.enroll === true;
      deps.scheduler.clock.cancel(context, key);
      retries.delete(id);
      try {
        await work(shouldEnroll);
      } catch (error) {
        log.error('trigger.registration_failed', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
        if (!isCancelled()) {
          retries.set(id, { context, key, enroll: shouldEnroll });
          deps.scheduler.clock.schedule(context, key, now() + 60_000, () =>
            attempt(context, key, work, false, shouldEnroll, signal),
          );
        }
        if (propagate) throw error;
      }
    });
  }

  async function upgradeDaytimeCheckin(
    context: RequestContext,
    goal: { goalId: string; workspace: string },
    signal?: AbortSignal,
  ) {
    const isCancelled = () => closed || Boolean(signal?.aborted);
    if (isCancelled()) return;
    const schedule = await deps.scheduler.findByOperationId(
      context,
      `goal-maintenance:${goal.goalId}:checkin`,
    );
    if (isCancelled() || !schedule || (schedule.state !== 'active' && schedule.state !== 'paused'))
      return;
    const useNewTimes =
      schedule.rule.kind === 'cron' && schedule.rule.expression === legacyDaytimeCheckinCron;
    const conversationId = schedule.source.conversationId;
    const useNewText = await isLegacyGoalCheckinInstruction(
      schedule.instruction,
      conversationId,
      goal,
    );
    if (isCancelled()) return;
    if (useNewTimes || useNewText) {
      const instruction = useNewText
        ? await defaultScheduleText(
            'checkin',
            displayLanguage(),
            conversationId,
            goal,
            schedule.timezone,
          )
        : undefined;
      if (isCancelled()) return;
      await deps.scheduler.update(context, schedule.scheduleId, schedule.version, {
        ...(useNewTimes && { rule: { kind: 'cron', expression: twiceDailyCheckinCron } }),
        ...(instruction !== undefined && { instruction }),
      });
    }
  }

  async function reconcile(
    context: RequestContext,
    goalId: string,
    enroll: boolean,
    refreshText = false,
    signal?: AbortSignal,
  ) {
    const isCancelled = () => closed || Boolean(signal?.aborted);
    const activeSignal = signal ?? closeController.signal;
    if (isCancelled()) return;
    const id = recordId(context, goalId);
    let record = await deps.storage.transaction(
      context,
      async (tx) => (await tx.get<Installation>(collection, id))?.value,
    );
    if (isCancelled() && !enroll) return;
    const goal = await deps.storage.goals.get(context.scope, goalId);
    if (isCancelled() && !enroll) return;
    const owned = goal?.ownerPrincipalId === context.principalId;
    if (!record) {
      if (!enroll || !goal || !owned) return;
      record = {
        kind: 'goal-maintenance',
        principalId: context.principalId,
        goalId,
        cadence: 'twice-daily',
        plans: {},
      };
      // This first durable intent is deliberately before conversation/template work.
      await deps.storage.transaction(context, (tx) =>
        tx.put(collection, { id, expectedRevision: null, value: record! }),
      );
      if (isCancelled()) return;
    }
    const save = async () => {
      if (isCancelled()) return;
      await deps.storage.transaction(context, async (tx) => {
        const current = (await tx.get<Installation>(collection, id))!;
        await tx.put(collection, { id, expectedRevision: current.revision, value: record! });
      });
    };
    if (owned && goal && (goal.state === 'active' || goal.state === 'paused')) {
      let conversationId: string | undefined;
      for (const plan of record.cadence ? plans : legacyPlans) {
        if (isCancelled()) return;
        const textKind =
          plan.kind === 'midday' || plan.kind === 'evening' ? 'legacyCheckin' : plan.kind;
        const scope = { goalId, workspace: goalWorkspaceDirectory(deps.goalsRoot, goalId) };
        let entry = record.plans[plan.kind];
        if (!entry) {
          conversationId ??= (
            await deps.conversations.goal(context, {
              goalId,
              title: goal.title,
            })
          ).conversationId;
          if (isCancelled()) return;
          const timezone = hostTimezone();
          const instruction = await defaultScheduleText(
            textKind,
            displayLanguage(),
            conversationId,
            scope,
            timezone,
          );
          if (isCancelled()) return;
          entry = {
            localTimezone: true,
            input: {
              operationId: `goal-maintenance:${goalId}:${plan.kind}`,
              source: { goalId, conversationId },
              target: { type: 'goal_session', id: goal.goalSessionId },
              rule: { kind: 'cron', expression: plan.expression },
              timezone,
              instruction,
              missedFirePolicy: 'once',
              sessionPolicy: plan.policy,
              startWindowSeconds: plan.seconds,
            },
          };
          record.plans[plan.kind] = entry;
          // Freeze the exact create call: retry must not overwrite an edited instruction.
          await save();
          if (isCancelled()) return;
        }
        if (!entry.scheduleId && !entry.removed) {
          try {
            entry.scheduleId = (await deps.scheduler.create(context, entry.input!)).scheduleId;
          } catch (error) {
            // With this frozen input, a reused create identity can conflict only after
            // deletion. A user tombstone is not permission to allocate another identity.
            if (!(error instanceof ApplicationError) || error.code !== 'conflict') throw error;
            entry.removed = true;
          }
          // Only an unacknowledged create needs a frozen body; installed plans keep just IDs.
          delete entry.input;
          if (isCancelled()) return;
          await save();
          if (isCancelled()) return;
        }
        if (
          entry.scheduleId &&
          !entry.localTimezone &&
          (plan.kind === 'checkin' || plan.kind === 'dataQuality')
        ) {
          const migrated = await migrateDefaultTimezone(
            deps.scheduler,
            context,
            entry.scheduleId,
            plan.kind,
            {
              goalId,
              goalSessionId: goal.goalSessionId,
              workspace: goalWorkspaceDirectory(deps.goalsRoot, goalId),
            },
            activeSignal,
          );
          if (migrated === false || isCancelled()) continue;
          entry.localTimezone = true;
          await save();
          if (isCancelled()) return;
        }
        if (plan.kind === 'checkin' && record.cadence === 'daytime') {
          if (entry.scheduleId) await upgradeDaytimeCheckin(context, scope, activeSignal);
          if (isCancelled()) return;
          record.cadence = 'twice-daily';
          await save();
        } else if (entry.scheduleId && refreshText)
          await localizeDefaultSchedule(
            deps.scheduler,
            context,
            entry.scheduleId,
            textKind,
            displayLanguage(),
            scope,
            undefined,
            activeSignal,
          );
      }
    }
    if (isCancelled()) return;
    if (!owned || !goal || goal.state === 'achieved' || goal.state === 'cancelled') {
      for (const entry of Object.values(record.plans)) {
        if (isCancelled()) return;
        try {
          const schedule = entry.scheduleId
            ? await deps.scheduler.get(context, entry.scheduleId)
            : entry.input
              ? await deps.scheduler.findByOperationId(context, entry.input.operationId)
              : undefined;
          if (isCancelled()) return;
          if (schedule && (schedule.state === 'active' || schedule.state === 'paused'))
            await deps.scheduler.cancel(context, schedule.scheduleId, schedule.version);
        } catch (error) {
          if (!(error instanceof ApplicationError) || error.code !== 'not_found') throw error;
        }
      }
      if (isCancelled()) return;
      await deps.storage.transaction(context, (tx) => tx.delete(collection, id));
    }
    // Goal pause is Scheduler's deferred/parked target, not a user-visible state edit.
    // Consequently user-paused, cancelled or deleted plans are never auto-reactivated.
  }

  function changed(context: RequestContext, goalId: string, enroll = false, signal?: AbortSignal) {
    return attempt(
      context,
      `goal-default-schedules:${goalId}`,
      (shouldEnroll) => reconcile(context, goalId, shouldEnroll, false, signal),
      true,
      enroll,
      signal,
    );
  }

  return {
    async created(context, goalId) {
      await changed(context, goalId, true);
      const summary = [];
      const enrollment = await deps.storage.transaction(context, (tx) =>
        tx.get<Installation>(collection, recordId(context, goalId)),
      );
      if (!enrollment) return [];
      for (const { kind } of enrollment.value.cadence ? plans : legacyPlans) {
        const schedule = await deps.scheduler.findByOperationId(
          context,
          `goal-maintenance:${goalId}:${kind}`,
        );
        if (schedule) {
          const { scheduleId, rule, timezone, nextFireAt, state } = schedule;
          summary.push({ kind, scheduleId, rule, timezone, nextFireAt, state });
        }
      }
      return summary;
    },
    changed: (context: RequestContext, goalId: string) => changed(context, goalId),
    resume(context: RequestContext): Promise<void> {
      const key = scopeKey(context);
      const previous = initialized.get(key);
      const locale = displayLanguage();
      if (previous?.locale === locale) return previous.work;
      const work = attempt(
        context,
        'goal-default-schedules:recovery',
        async () => {
          let cursor: string | undefined;
          do {
            const page = await deps.storage.transaction(context, (tx) =>
              tx.list<Installation>(collection, { limit: 100, ...(cursor ? { cursor } : {}) }),
            );
            for (const row of page.items) {
              if (isClosing()) return;
              if (
                row.value.kind !== 'goal-maintenance' ||
                row.value.principalId !== context.principalId
              )
                continue;
              await attempt(
                context,
                `goal-default-schedules:${row.value.goalId}`,
                (enroll) => reconcile(context, row.value.goalId, enroll, true, effectiveSignal),
                false,
                false,
                effectiveSignal,
              );
            }
            if (isClosing()) return;
            cursor = page.nextCursor;
          } while (cursor);
          if (isClosing()) return;
          const marker = JSON.stringify([context.principalId, 'goal-maintenance-backfill-v1']);
          if (await deps.storage.transaction(context, (tx) => tx.get(collection, marker))) return;
          if (isClosing()) return;
          do {
            const page = await deps.storage.goals.list(context.scope, {
              limit: 100,
              filter: { states: ['active', 'paused'] },
              ...(cursor ? { cursor } : {}),
            });
            for (const goal of page.items) {
              if (isClosing()) return;
              if (goal.ownerPrincipalId !== context.principalId) continue;
              await changed(context, goal.goalId, true, effectiveSignal);
            }
            if (isClosing()) return;
            cursor = page.nextCursor;
          } while (cursor);
          if (isClosing()) return;
          await deps.storage.transaction(context, async (tx) => {
            if (!(await tx.get(collection, marker)))
              await tx.put(collection, {
                id: marker,
                expectedRevision: null,
                value: { kind: 'backfilled' },
              });
          });
        },
        false,
        false,
        effectiveSignal,
      );
      initialized.set(key, { locale, work });
      return work;
    },
    async close() {
      closed = true;
      closeController.abort();
      for (const { context, key } of retries.values()) deps.scheduler.clock.cancel(context, key);
      retries.clear();
      await Promise.allSettled([
        ...Array.from(initialized.values(), (entry) => entry.work),
        ...running.values(),
      ]);
    },
  };
}
