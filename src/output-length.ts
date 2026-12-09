/** Stable for a configured model; no per-turn values enter the cached prefix. */
export function outputLengthGuidance(maxTokens: number): string {
  const target = Math.max(1, Math.floor(maxTokens * 0.6));
  return `硬上限${maxTokens} tokens，目标<=${target} tokens收尾。先结论后重点，省重复；有未尽细节末可邀追问，勿机械加或显预算。`;
}
