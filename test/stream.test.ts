import { describe, it, expect, vi, afterEach } from "vitest";
import { collectFullText, streamAIAsSSE } from "../src/upstream/stream";
import { accumulateToolCalls, validToolCalls, type AccumulatedToolCall } from "../src/upstream/workers-ai";
import { sse } from "./helpers";

afterEach(() => {
  vi.useRealTimers();
});

describe("accumulateToolCalls", () => {
  it("按 id 归并增量片段", () => {
    const store: AccumulatedToolCall[] = [];
    accumulateToolCalls(store, [
      { id: "call_1", function: { name: "search", arguments: '{"q":' } },
    ]);
    const slots = accumulateToolCalls(store, [
      { id: "call_1", function: { arguments: '"x"}' } },
    ]);
    expect(slots).toEqual([0]);
    expect(store[0].name).toBe("search");
    expect(store[0].arguments).toBe('{"q":"x"}');
  });

  it("整段重发（前缀相同）替换而非追加", () => {
    const store: AccumulatedToolCall[] = [];
    accumulateToolCalls(store, [{ id: "c1", function: { name: "f", arguments: "abc" } }]);
    accumulateToolCalls(store, [{ id: "c1", function: { arguments: "abcdef" } }]);
    expect(store[0].arguments).toBe("abcdef");
  });

  it("无 id 的 vLLM 形态按名字从后往前匹配", () => {
    const store: AccumulatedToolCall[] = [];
    accumulateToolCalls(store, [{ function: { name: "f", arguments: "a" } }]);
    accumulateToolCalls(store, [{ function: { name: "g", arguments: "b" } }]);
    const slots = accumulateToolCalls(store, [{ function: { name: "f", arguments: "a2" } }]);
    expect(slots).toEqual([0]);
    expect(store[0].arguments).toBe("a2");
  });

  it("无 id 无名字时续写最后一个槽位", () => {
    const store: AccumulatedToolCall[] = [];
    accumulateToolCalls(store, [{ function: { name: "f", arguments: "a" } }]);
    accumulateToolCalls(store, [{ function: { arguments: "b" } }]);
    expect(store.length).toBe(1);
    expect(store[0].arguments).toBe("ab");
  });

  it("为无 id 的调用补稳定 id", () => {
    const store: AccumulatedToolCall[] = [];
    accumulateToolCalls(store, [{ function: { name: "f", arguments: "a" } }]);
    expect(store[0].id).toBeTruthy();
  });
});

describe("validToolCalls", () => {
  it("只保留有名字的调用", () => {
    const store: AccumulatedToolCall[] = [
      { id: "1", name: "f", arguments: "{}" },
      { id: "2", name: "", arguments: "{}" },
    ];
    expect(validToolCalls(store).length).toBe(1);
  });
});

describe("collectFullText", () => {
  it("聚合文本与工具调用", async () => {
    const result = await collectFullText(
      sse([
        'data: {"response":"a"}',
        'data: {"response":{"tool_calls":[{"id":"c1","function":{"name":"f","arguments":"{}"}}]}}',
      ]),
      50
    );
    expect(result.text).toBe("a");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("f");
  });

  it("空闲超过 idleMs 抛错", async () => {
    vi.useFakeTimers();
    async function* neverEnds(): AsyncIterable<string> {
      yield 'data: {"response":"a"}\n';
      await new Promise<void>(() => {}); // 永不 resolve，模拟上游挂死
    }
    const p = collectFullText(neverEnds(), 100);
    // 先挂上 handler 再推进 timer，避免 p 在无 handler 时 reject 形成 unhandled rejection
    const assertion = expect(p).rejects.toThrow(/idle/);
    await vi.advanceTimersByTimeAsync(2000); // tick 间隔 1s，推进 2s 确保触发
    await assertion;
  });
});

describe("streamAIAsSSE 心跳与挂死兜底", () => {
  it("静默超时补发心跳，最终触发 stall error", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    async function* neverEnds(): AsyncIterable<string> {
      yield ""; // 让 parseSSEChunks 进入消费循环后挂起
      await new Promise<void>(() => {});
    }
    const resp = streamAIAsSSE(neverEnds(), {
      heartbeat: () => events.push("heartbeat"),
      onText: () => {},
      onDone: () => events.push("done"),
      onError: (e) => events.push(`error:${/stalled/.test(String(e?.message ?? e))}`),
    });
    const reader = resp.body!.getReader();
    reader.read(); // 触发 ReadableStream start()
    await vi.advanceTimersByTimeAsync(20_000); // 超过 HEARTBEAT_MS=15s
    expect(events).toContain("heartbeat");
    expect(events).not.toContain("done");
    await vi.advanceTimersByTimeAsync(300_000); // 累计超过 STALL_TIMEOUT_MS=300s
    expect(events.some((e) => e === "error:true")).toBe(true);
    await reader.cancel();
  });
});
