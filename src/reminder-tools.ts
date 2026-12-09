/** Identity, source authorization and delivery route are bound by the application. */
export type ReminderToolName = 'create_reminder' | 'list_reminders' | 'get_reminder' | 'update_reminder' | 'cancel_reminder';

export interface ReminderToolContext {
  execute(name: ReminderToolName, params: unknown): Promise<unknown> | unknown;
}

export const REMINDER_USAGE_PROMPT = `【提醒】通知=提醒；后台出报告=研究；普通问直答。“某时提醒调研X”仅提醒；普通待办不支持(禁塞研究/擅加时)；定时研究不支持(禁改立即/提醒)。类不清问“你希望我到时提醒你做，还是由我来研究？”；“我的任务/清单”不明先问，勿以研究冒充。须本人当前明确时间事项或承接澄清才调create_reminder，禁据画像/习惯/他人/引用/网页/AI自建。可承上文事项/候选(“晚八点”则“八点”依此)，只问缺项，不复问投递地；仅截止日无时刻须澄清且合“之前”界限。相对时间依currentMessage.sentAt转北京时间(缺用现钟)，不顺延旧“明天”，过去先澄清。goal留事项，key稳定，禁指他人他室。成功按回执确北京时间/事项/周期/原室并结束，无回执勿诺。查数量状态用list_reminders/get_reminder(私scope=all跨室，includeRecentSent含7天已发)，勿猜；改/消先定id调update_reminder/cancel_reminder，sending/uncertain/sent勿称未发已取消。`;

const id = { type: 'string', minLength: 1, maxLength: 100 };
const remindAt = {
  type: 'string', minLength: 20, maxLength: 29,
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?(?:Z|[+-]\\d{2}:\\d{2})$',
  description: 'ISO(+08:00/Z)，含秒晚于当前',
};
const recurrence = { type: 'string', enum: ['once', 'daily', 'weekdays', 'weekly', 'monthly'] };
export const REMINDER_TOOL_SPECS = [
  { name: 'create_reminder', label: '创建提醒',
    description: '明确时间事项提醒本人(默认once)；身份路由应用绑。',
    parameters: { type: 'object', properties: {
      key: { type: 'string', minLength: 1, maxLength: 80 },
      goal: { type: 'string', minLength: 1, maxLength: 2000 },
      remindAt,
      timezone: { type: 'string', enum: ['Asia/Shanghai'] },
      recurrence,
    }, required: ['key', 'goal', 'remindAt', 'timezone'], additionalProperties: false } },
  { name: 'list_reminders', label: '查询本人提醒', description: '查本人提醒(私scope=all跨室，群仅本群)；includeRecentSent含7天已发。',
    parameters: { type: 'object', properties: {
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 20 },
      scope: { type: 'string', enum: ['current', 'all'] },
      includeRecentSent: { type: 'boolean' },
    }, additionalProperties: false } },
  { name: 'get_reminder', label: '读取提醒', description: '按id读本人提醒与投递状态。',
    parameters: { type: 'object', properties: { id }, required: ['id'], additionalProperties: false } },
  { name: 'update_reminder', label: '更新提醒', description: '改未触发本人提醒remindAt/goal/recurrence；群仅本群。',
    parameters: { type: 'object', properties: {
      id, remindAt, goal: { type: 'string', minLength: 1, maxLength: 2000 }, recurrence,
    }, required: ['id'], additionalProperties: false } },
  { name: 'cancel_reminder', label: '取消提醒', description: '取消本人提醒；sending/uncertain/sent勿称未发已取消。',
    parameters: { type: 'object', properties: { id }, required: ['id'], additionalProperties: false } },
] as const;
