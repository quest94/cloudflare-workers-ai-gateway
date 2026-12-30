import { UPSTREAM_MAX_RETRIES, UPSTREAM_TIMEOUT_MS, UPSTREAM_TIMEOUT_STEP_MS } from "../common/constants";

// 上游整体超时包装：每次尝试独立计时，第 n 次超时阈值 = 初始值 + n × 步长。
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
  // 首次超时阈值（默认 30s），每次重试累加 10s
  initialMs?: number;
  // 每次重试累加的步长（默认 10s）
  stepMs?: number;
  // 最大重试次数（默认 5，即共 6 次尝试）
  maxRetries?: number;
}

// 总超时上限 = 所有尝试的超时窗口之和：Σ (initial + i × step), i = 0..maxRetries
// （首次 initial，重试阈值递增；默认 30+40+50+60+70+80 = 330s）
export function upstreamTotalTimeoutMs(opts?: UpstreamTimeoutOptions): number {
  const initial = opts?.initialMs ?? UPSTREAM_TIMEOUT_MS;
  const step = opts?.stepMs ?? UPSTREAM_TIMEOUT_STEP_MS;
  const retries = opts?.maxRetries ?? UPSTREAM_MAX_RETRIES;
  const attempts = retries + 1;
  return attempts * initial + (step * retries * (retries + 1)) / 2;
}

export async function withUpstreamTimeout<T>(
  attempt: (signal: AbortSignal) => Promise<T>,
  opts?: UpstreamTimeoutOptions
): Promise<UpstreamTimeoutOutcome<T>> {
  const initial = opts?.initialMs ?? UPSTREAM_TIMEOUT_MS;
  const step = opts?.stepMs ?? UPSTREAM_TIMEOUT_STEP_MS;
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

    const timeoutMs = initial + attemptIndex * step;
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
