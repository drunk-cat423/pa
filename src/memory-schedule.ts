export const MEMORY_IDLE_MS = 600_000;
export const MEMORY_MAX_WAIT_MS = 1_800_000;
export const MEMORY_LOW_CONTENT_MAX_WAIT_MS = 14_400_000;
export const MEMORY_MIN_MESSAGES = 4;
export const MEMORY_MIN_CHARS = 200;

export interface MemoryScheduleWindow {
  firstContentAt: number;
  lastContentAt: number;
}

export interface MemorySchedulePolicy {
  idleMs?: number;
  maxWaitMs?: number;
  lowContentMaxWaitMs?: number;
  minMessages?: number;
  minChars?: number;
}

export interface MemoryScheduleActivity {
  hasPending: boolean;
  messageCount: number;
  charCount: number;
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validWindow(window: MemoryScheduleWindow): boolean {
  return window !== null && typeof window === 'object' &&
    validTimestamp(window.firstContentAt) && validTimestamp(window.lastContentAt) &&
    window.lastContentAt >= window.firstContentAt;
}

export function materialThresholdMet(
  activity?: MemoryScheduleActivity,
  policy?: MemorySchedulePolicy,
): boolean {
  if (!activity) return true;
  const minMessages = policy?.minMessages ?? MEMORY_MIN_MESSAGES;
  const minChars = policy?.minChars ?? MEMORY_MIN_CHARS;
  return activity.hasPending || activity.messageCount >= minMessages || activity.charCount >= minChars;
}

export function memoryScheduleNextAt(
  window: MemoryScheduleWindow,
  activity?: MemoryScheduleActivity,
  policy?: MemorySchedulePolicy,
): number {
  const idleMs = policy?.idleMs ?? MEMORY_IDLE_MS;
  const maxWaitMs = policy?.maxWaitMs ?? MEMORY_MAX_WAIT_MS;
  const lowContentMaxWaitMs = policy?.lowContentMaxWaitMs ?? MEMORY_LOW_CONTENT_MAX_WAIT_MS;
  if (!materialThresholdMet(activity, policy)) {
    return window.firstContentAt + Math.max(maxWaitMs, lowContentMaxWaitMs);
  }
  return Math.min(window.lastContentAt + idleMs, window.firstContentAt + maxWaitMs);
}

export function noteMemoryContent(
  window: MemoryScheduleWindow | undefined,
  now: number,
): MemoryScheduleWindow {
  if (!validTimestamp(now)) throw new RangeError('now must be a non-negative safe integer');

  if (!window || !validWindow(window)) {
    return { firstContentAt: now, lastContentAt: now };
  }

  // A backwards clock observation is not new elapsed time and must not move either marker.
  if (now < window.lastContentAt || now < window.firstContentAt) return window;
  return { firstContentAt: window.firstContentAt, lastContentAt: now };
}

export function memoryScheduleDue(
  window: MemoryScheduleWindow | undefined,
  now: number,
  activity?: MemoryScheduleActivity,
  policy?: MemorySchedulePolicy,
): 'idle' | 'interval' | undefined {
  if (!window || !validWindow(window) || !validTimestamp(now) || now < window.firstContentAt || now < window.lastContentAt) {
    return undefined;
  }

  const idleMs = policy?.idleMs ?? MEMORY_IDLE_MS;
  const maxWaitMs = policy?.maxWaitMs ?? MEMORY_MAX_WAIT_MS;
  if (!materialThresholdMet(activity, policy)) {
    const lowContentMaxWaitMs = Math.max(maxWaitMs, policy?.lowContentMaxWaitMs ?? MEMORY_LOW_CONTENT_MAX_WAIT_MS);
    return now - window.firstContentAt >= lowContentMaxWaitMs ? 'interval' : undefined;
  }

  const idleElapsed = now - window.lastContentAt;
  const intervalElapsed = now - window.firstContentAt;
  const idleDue = idleElapsed >= idleMs;
  const intervalDue = intervalElapsed >= maxWaitMs;
  if (idleDue && intervalDue) {
    return window.lastContentAt - window.firstContentAt <= maxWaitMs - idleMs
      ? 'idle'
      : 'interval';
  }
  if (intervalDue) return 'interval';
  if (idleDue) return 'idle';
  return undefined;
}

export function resetMemorySchedule(): undefined {
  return undefined;
}
