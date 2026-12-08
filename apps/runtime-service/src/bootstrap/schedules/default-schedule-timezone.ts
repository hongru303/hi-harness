import { ApplicationError, hostTimezone, type RequestContext } from '@hh/contracts';
import { createPromptService } from '@hh/prompts';
import type { SchedulerService } from '@hh/scheduler';
import { isDefaultDataQualityInstruction } from './default-schedule-text.js';

const prompts = createPromptService();
export const legacyDaytimeCheckinCron = '0 7,10,13,16,19 * * *';

/** Only callers with a legacy installation receipt enter this one-time upgrade. */
export async function migrateDefaultTimezone(
  scheduler: SchedulerService,
  context: RequestContext,
  scheduleId: string,
  kind: 'dataQuality' | 'checkin',
  goal?: { goalId: string; goalSessionId: string; workspace: string },
  signal?: AbortSignal,
) {
  if (signal?.aborted) return false;
  const timezone = hostTimezone();
  if (timezone === 'Asia/Shanghai') return true;
  try {
    const plan = await scheduler.get(context, scheduleId);
    if (signal?.aborted) return false;
    const expression =
      kind === 'checkin' ? legacyDaytimeCheckinCron : goal ? '30 18 * * *' : '10 18 * * *';
    if (
      (plan.state !== 'active' && plan.state !== 'paused') ||
      plan.source.goalId !== goal?.goalId ||
      plan.timezone !== 'Asia/Shanghai' ||
      plan.rule.kind !== 'cron' ||
      plan.rule.expression !== expression ||
      plan.startWindowSeconds !== (kind === 'checkin' ? 3600 : 7200) ||
      plan.sessionPolicy !== (kind === 'checkin' ? 'reuse' : 'fresh') ||
      plan.missedFirePolicy !== 'once' ||
      (goal
        ? plan.target?.type !== 'goal_session' || plan.target.id !== goal.goalSessionId
        : plan.target?.type !== 'main_session' || plan.target.id !== plan.source.conversationId)
    )
      return true;
    const conversationId = plan.source.conversationId;
    if (kind === 'checkin' && goal) {
      const render = (zone: string) =>
        prompts.render({
          id: 'schedule.goal-checkin',
          version: '1.0.0',
          variables: {
            goalId: goal.goalId,
            workspace: goal.workspace,
            conversationId,
            timezone: zone,
          },
        });
      if (plan.instruction !== (await render(plan.timezone)).text.trim()) return true;
      if (signal?.aborted) return false;
      const instruction = (await render(timezone)).text.trim();
      if (signal?.aborted) return false;
      await scheduler.update(context, scheduleId, plan.version, {
        timezone,
        instruction,
      });
    } else if (await isDefaultDataQualityInstruction(plan.instruction, conversationId, goal)) {
      if (signal?.aborted) return false;
      await scheduler.update(context, scheduleId, plan.version, { timezone });
    }
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    if (error.code === 'conflict') return false;
    if (error.code !== 'not_found') throw error;
  }
  return true;
}
