import { describe, it, expect, vi } from "vitest";
import { withUpstreamTimeout } from "../src/upstream/timeout";
import { UPSTREAM_MAX_RETRIES } from "../src/common/constants";

describe("withUpstreamTimeout", () => {
  it("首次成功 → 直接返回，不重试", async () => {
    const attempt = vi.fn(async () => "ok");
    const out = await withUpstreamTimeout(attempt);
    expect(out).toEqual({ ok: true, response: "ok" });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("超时后按阈值刻度表重试：第 n 次阈值取序列第 n 项", async () => {
    const attempt = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      throw new Error("slow");
    });
    const out = await withUpstreamTimeout(attempt, { scheduleMs: [5, 10, 15], maxRetries: 2 });
    expect(attempt).toHaveBeenCalledTimes(3); // 首次 + 2 次重试
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.attempts).toBe(3);
      expect(out.elapsedMs).toBeGreaterThanOrEqual(30);
    }
  });

  it("序列耗尽后按末次差值继续累加：默认序列重试 15 次", async () => {
    const attempt = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5));
      throw new Error("slow");
    });
    const out = await withUpstreamTimeout(attempt, { maxRetries: 15 });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.attempts).toBe(16);
  });

  it("全部超时 → 返回最后一次错误，报告尝试次数与累计耗时", async () => {
    const attempt = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      throw new Error("timeout");
    });
    const out = await withUpstreamTimeout(attempt, { scheduleMs: [10, 20], maxRetries: 1 });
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
    const out = await withUpstreamTimeout(attempt, { scheduleMs: [10, 10, 10], maxRetries: 5 });
    expect(out).toEqual({ ok: true, response: "recovered" });
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("默认最大重试次数为 10（共 11 次尝试）", () => {
    expect(UPSTREAM_MAX_RETRIES).toBe(10);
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
    const out = await withUpstreamTimeout(attempt, { scheduleMs: [10, 10], maxRetries: 5, clientSignal: controller.signal });
    expect(out.ok).toBe(false);
    expect(attempt).toHaveBeenCalledTimes(1); // 断开后不再重试
    if (!out.ok) expect(out.attempts).toBe(1); // 进行中的第 1 次尝试也计为 1（1 基）
  });
});
