import { describe, it, expect, vi } from "vitest";
import { withUpstreamTimeout, upstreamTotalTimeoutMs } from "../src/upstream/timeout";
import { UPSTREAM_MAX_RETRIES, UPSTREAM_TIMEOUT_MS, UPSTREAM_TIMEOUT_STEP_MS } from "../src/common/constants";

describe("upstreamTotalTimeoutMs", () => {
  it("默认 30s 起步、重试 5 次每次 +10s → 累加所有尝试窗口 30+40+50+60+70+80 = 330s", () => {
    expect(upstreamTotalTimeoutMs()).toBe(30_000 + 40_000 + 50_000 + 60_000 + 70_000 + 80_000);
    expect(upstreamTotalTimeoutMs()).toBe(330_000);
  });
  it("自定义参数按累加公式计算", () => {
    // 4 次尝试：1000 + 1500 + 2000 + 2500 = 7000
    expect(upstreamTotalTimeoutMs({ initialMs: 1000, stepMs: 500, maxRetries: 3 })).toBe(7000);
  });
});

describe("withUpstreamTimeout", () => {
  it("首次成功 → 直接返回，不重试", async () => {
    const attempt = vi.fn(async () => "ok");
    const out = await withUpstreamTimeout(attempt);
    expect(out).toEqual({ ok: true, response: "ok" });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("超时后按阈值重试：第 n 次阈值 = initial + (n-1) × step", async () => {
    const attempt = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      throw new Error("slow");
    });
    const out = await withUpstreamTimeout(attempt, { initialMs: 10, stepMs: 5, maxRetries: 2 });
    expect(attempt).toHaveBeenCalledTimes(3); // 首次 + 2 次重试
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.attempts).toBe(3);
      expect(out.elapsedMs).toBeGreaterThanOrEqual(30);
    }
  });

  it("全部超时 → 返回最后一次错误，报告尝试次数与累计耗时", async () => {
    const attempt = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      throw new Error("timeout");
    });
    const out = await withUpstreamTimeout(attempt, { initialMs: 10, stepMs: 5, maxRetries: 1 });
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(String(out.response)).toBe("Error: timeout");
      expect(out.attempts).toBe(2); // 已发起尝试次数（1 基）
      expect(out.elapsedMs).toBeGreaterThanOrEqual(20);
    }
  });

  it("重试后成功 → 返回成功结果", async () => {
    let calls = 0;
    const attempt = vi.fn(async () => {
      calls++;
      if (calls < 3) {
        await new Promise((r) => setTimeout(r, 30));
        throw new Error("timeout");
      }
      return "recovered";
    });
    const out = await withUpstreamTimeout(attempt, { initialMs: 10, stepMs: 5, maxRetries: 5 });
    expect(out).toEqual({ ok: true, response: "recovered" });
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("客户端已断开 → 不发起任何尝试", async () => {
    const controller = new AbortController();
    controller.abort();
    const attempt = vi.fn(async () => "ok");
    const out = await withUpstreamTimeout(attempt, { clientSignal: controller.signal });
    expect(attempt).toHaveBeenCalledTimes(0);
    expect(out.ok).toBe(false);
  });

  it("尝试中客户端断开 → 放弃重试", async () => {
    const controller = new AbortController();
    const attempt = vi.fn(async () => {
      // 模拟上游挂起期间客户端断开：断开瞬间 signal 触发 abort，attempt 收到 aborted signal
      if (!controller.signal.aborted) {
        controller.abort(); // 上游挂起期间客户端断开
      }
      await new Promise((r) => setTimeout(r, 30));
      throw new Error("aborted mid-flight");
    });
    const out = await withUpstreamTimeout(attempt, { initialMs: 10, stepMs: 5, maxRetries: 5, clientSignal: controller.signal });
    expect(out.ok).toBe(false);
    expect(attempt).toHaveBeenCalledTimes(1); // 断开后不再重试
    if (!out.ok) expect(out.attempts).toBe(1); // 进行中的第 1 次尝试也计为 1（1 基）
  });
});
