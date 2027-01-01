import { UPSTREAM_MAX_RETRIES, UPSTREAM_TIMEOUT_SCHEDULE_MS } from "../common/constants";

// 上游整体超时包装：每次尝试独立计时，阈值按刻度表取用，序列耗尽后按末次差值继续累加（不封顶）。
// 超时 / 异常都视为可重试；客户端断开（signal 已 abort）立即放弃不重试。
// 成功返回 { ok: true, response }；全部失败返回最后一次的超时 / 错误响应 + 累计耗时。
export interface UpstreamTimeoutResult<T> {
  ok: true;
  response: T;
}
export interface UpstreamTimeoutFailure<T> {
  ok: false;
  response: T;
  attempts: number;
  elapsedMs: number;
}

export type UpstreamTimeoutOutcome<T> = UpstreamTimeoutResult<T> | UpstreamTimeoutFailure<T>;

export interface UpstreamTimeoutOptions {
  // 客户端断开信号：已 abort 则不发起任何尝试
  clientSignal?: AbortSignal;
  // 阈值刻度表（默认 defaults 的序列表），按尝试顺序取用
  scheduleMs?: readonly number[];
  // 最大重试次数（默认 10，即共 11 次尝试）
  maxRetries?: number;
}

// 序列表为唯一默认参数来源；opts 携带刻度表时替换 defaults，便于对照取值。
function resolveSchedule(opts?: UpstreamTimeoutOptions): readonly number[] {
  const schedule = opts?.scheduleMs ?? UPSTREAM_TIMEOUT_SCHEDULE_MS;
  return schedule.length ? schedule : [10_000];
}

// 尝试 i 的阈值：序列内逐项取用；耗尽后按末次差值继续累加（末两项相等或序列过短时差值 0，即恒定阈值）。
function thresholdAt(schedule: readonly number[], i: number): number {
  if (i < schedule.length) return schedule[i];
  const step = schedule.length >= 2 ? Math.max(schedule[schedule.length - 1] - schedule[schedule.length - 2], 0) : 0;
  return schedule[schedule.length - 1] + (i - schedule.length + 1) * step;
}

// 总超时上限 = 各次尝试的超时窗口之和（阈值按刻度表取值，序列耗尽后继续累加）。
export function upstreamTotalTimeoutMs(opts?: UpstreamTimeoutOptions): number {
  const schedule = resolveSchedule(opts);
  const attempts = (opts?.maxRetries ?? UPSTREAM_MAX_RETRIES) + 1;
  let total = 0;
  for (let i = 0; i < attempts; i++) total += thresholdAt(schedule, i);
  return total;
}

export async function withUpstreamTimeout<T>(
  attempt: (signal: AbortSignal) => Promise<T>,
  opts?: UpstreamTimeoutOptions
): Promise<UpstreamTimeoutOutcome<T>> {
  const schedule = resolveSchedule(opts);
  const maxRetries = opts?.maxRetries ?? UPSTREAM_MAX_RETRIES;
  const clientSignal = opts?.clientSignal;

  let attemptIndex = 0;
  let totalElapsed = 0;
  let lastError: unknown;

  while (attemptIndex <= maxRetries) {
    // attempts 为已发起尝试次数（1 基）：attemptIndex 是 0 基索引，进行中的第 1 次为 0
    const attempts = attemptIndex + 1;
    if (clientSignal?.aborted) {
      // 客户端已断开：不再发起新尝试（成功路径已即时返回，此处仅剩失败结果）
      const e = lastError ?? new Error("client aborted");
      return { ok: false, response: e as T, attempts, elapsedMs: totalElapsed };
    }

    const timeoutMs = thresholdAt(schedule, attemptIndex);
    const controller = new AbortController();
    const onClientAbort = () => controller.abort();
    if (clientSignal) {
      if (clientSignal.aborted) continue;
      clientSignal.addEventListener("abort", onClientAbort);
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    try {
      const response = await attempt(controller.signal);
      totalElapsed += Date.now() - startedAt;
      return { ok: true, response };
    } catch (e) {
      totalElapsed += Date.now() - startedAt;
      lastError = e;
      // 客户端断开导致的 abort：立即放弃，不再重试
      if (clientSignal?.aborted) {
        return { ok: false, response: e as T, attempts, elapsedMs: totalElapsed };
      }
    } finally {
      clearTimeout(timer);
      if (clientSignal) clientSignal.removeEventListener("abort", onClientAbort);
    }
    attemptIndex++;
  }

  // 全部尝试失败：返回最后一次的超时 / 错误，报告累计耗时
  const e = lastError ?? new Error("upstream timeout");
  return { ok: false, response: e as T, attempts: maxRetries + 1, elapsedMs: totalElapsed };
}
