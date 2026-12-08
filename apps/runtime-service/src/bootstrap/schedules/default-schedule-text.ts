import { ApplicationError, type RequestContext } from '@hh/contracts';
import { createPromptService } from '@hh/prompts';
import type { SchedulerService } from '@hh/scheduler';

export type DisplayLanguage = 'en' | 'zh-CN';
type GoalScope = { goalId: string; workspace: string };
const templates = {
  welcome: ['schedule.welcome', '1.3.0'],
  communicationReview: ['schedule.communication-review', '1.1.0'],
  dataQuality: ['schedule.data-quality', '1.1.0'],
  checkin: ['schedule.goal-checkin', '1.1.0'],
  legacyCheckin: ['schedule.goal-checkin', '1.0.0'],
  dailyReview: ['schedule.goal-review', '1.1.0'],
} as const;
type Kind = keyof typeof templates;
const prompts = createPromptService();

function dataQualityScope(
  conversationId: string,
  goal: GoalScope | undefined,
  locale: DisplayLanguage,
) {
  if (locale === 'zh-CN') {
    return goal
      ? `Goal ${goal.goalId} · 会话 ${conversationId}\n工作目录：${goal.workspace}`
      : `主聊会话 ${conversationId}。检查主聊待办和重复 Goal；各 Goal 的定义和待办由所属会话巡查。`;
  }
  return goal
    ? `Goal ${goal.goalId} · Conversation ${conversationId}\nWorkspace: ${goal.workspace}`
    : `Main conversation ${conversationId}. Check Main's tasks and look for duplicate Goals. Each Goal session checks its own Goal definition and tasks.`;
}

export async function defaultScheduleText(
  kind: Kind,
  locale: DisplayLanguage,
  conversationId: string,
  goal?: GoalScope,
  timezone?: string,
) {
  const [id, version] = templates[kind];
  const { text } = await prompts.render({
    id: locale === 'zh-CN' ? id : id + '.en',
    version,
    variables: {
      conversationId,
      ...goal,
      ...(timezone && { timezone }),
      ...(kind === 'dataQuality' && { scope: dataQualityScope(conversationId, goal, locale) }),
    },
  });
  return text.trim();
}

/** The time zone in a saved instruction can predate an edit to the schedule's time zone. */
export async function isLegacyGoalCheckinInstruction(
  instruction: string,
  conversationId: string,
  goal: GoalScope,
) {
  const timezone = /^(?:按计划时区 |Use the schedule's time zone \()([\w+./:-]+)(?:，|\)\.)/m.exec(
    instruction,
  )?.[1];
  if (!timezone) return false;
  for (const locale of ['zh-CN', 'en'] as const)
    if (
      instruction ===
      (await defaultScheduleText('legacyCheckin', locale, conversationId, goal, timezone))
    )
      return true;
  return false;
}

/** Exact matches preserve edited instructions, even if they still contain a system marker. */
export async function isDefaultDataQualityInstruction(
  instruction: string,
  conversationId: string,
  goal?: GoalScope,
) {
  for (const locale of ['zh-CN', 'en'] as const)
    if (instruction === (await defaultScheduleText('dataQuality', locale, conversationId, goal)))
      return true;
  const scope = goal
    ? dataQualityScope(conversationId, goal, 'zh-CN')
    : `主聊会话 ${conversationId}。只查主聊待办，Goal 内事项由对应 Goal 巡查。`;
  for (const version of goal ? ['1.0.0'] : ['1.0.0', '1.1.0']) {
    const old = await prompts.render({
      id: 'schedule.data-quality',
      version,
      variables: { scope },
    });
    if (instruction === old.text.trim()) return true;
  }
  return false;
}

/** Only the caller's installation records identify a built-in schedule. */
export async function localizeDefaultSchedule(
  scheduler: SchedulerService,
  context: RequestContext,
  scheduleId: string,
  kind: Kind,
  locale: DisplayLanguage,
  goal?: GoalScope,
  originalInstruction?: string,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return;
  try {
    const plan = await scheduler.get(context, scheduleId);
    if (signal?.aborted) return;
    if (plan.source.goalId !== goal?.goalId || (plan.state !== 'active' && plan.state !== 'paused'))
      return;
    const render = (language: DisplayLanguage) =>
      defaultScheduleText(kind, language, plan.source.conversationId, goal, plan.timezone);
    const next = await render(locale);
    if (signal?.aborted) return;
    if (plan.instruction === next) return;
    if (
      plan.instruction !== originalInstruction &&
      plan.instruction !== (await render(locale === 'en' ? 'zh-CN' : 'en')) &&
      !(
        kind === 'dataQuality' &&
        (await isDefaultDataQualityInstruction(plan.instruction, plan.source.conversationId, goal))
      )
    )
      return;
    if (signal?.aborted) return;
    await scheduler.update(context, scheduleId, plan.version, { instruction: next });
  } catch (error) {
    if (
      !(error instanceof ApplicationError) ||
      (error.code !== 'not_found' && error.code !== 'conflict')
    )
      throw error;
  }
}
