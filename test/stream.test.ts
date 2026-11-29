import { describe, it, expect } from "vitest";
import { accumulateToolCalls, validToolCalls, collectFullText, type AccumulatedToolCall } from "../src/stream";
import { sse } from "./helpers";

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
});
