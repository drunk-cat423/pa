import type { PaConfig } from './config.js';

type ModelConfig = Pick<PaConfig, 'provider' | 'model'>;

const BAILIAN_DEEPSEEK_MODEL = /^deepseek-v4(?:\.\d+)?-(?:flash|pro)(?:-\d{4})?$/;

export function isBailianDeepSeek(config: ModelConfig): boolean {
  return config.provider === 'bailian' && BAILIAN_DEEPSEEK_MODEL.test(config.model);
}

export function supportsImageInput(config: ModelConfig): boolean {
  return (config.provider === 'deepseek' && config.model === 'deepseek-flash') || isBailianDeepSeek(config);
}

/** Keep provider controls identical in admission estimates and final wire payloads. */
export function applyModelPayload(config: ModelConfig, payload: Record<string, unknown>,
  options: { thinking: boolean; maxTokens: number; reasoningEffort?: 'low' | 'medium' | 'high' }): Record<string, unknown> {
  if (!isBailianDeepSeek(config)) return payload;
  const controlled: Record<string, unknown> = { ...payload, enable_thinking: options.thinking, max_tokens: options.maxTokens };
  delete controlled.thinking;
  delete controlled.max_completion_tokens;
  if (options.thinking) controlled.reasoning_effort = options.reasoningEffort ?? 'high';
  else delete controlled.reasoning_effort;
  return controlled;
}
