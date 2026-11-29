import { describe, it, expect } from "vitest";
import {
  estimateToolTokens,
  estimateOutputTokens,
  convertAnthropicTools,
  convertAnthropicToolChoice,
  buildAIOptions,
} from "../src/ai";

describe("estimateToolTokens / estimateOutputTokens", () => {
  it("空调用列表 token 为 0，非空（已过滤）调用按 JSON 估算", () => {
    expect(estimateToolTokens([])).toBe(0);
    expect(estimateToolTokens([{ id: "1", name: "f", arguments: "{}" }])).toBeGreaterThan(0);
  });

  it("estimateOutputTokens = 文本 token + 工具调用 token", () => {
    expect(estimateOutputTokens("", [])).toBe(0);
    expect(estimateOutputTokens("你好", [])).toBe(2);
    const withTool = estimateOutputTokens("你好", [{ id: "1", name: "f", arguments: "{}" }]);
    expect(withTool).toBeGreaterThan(2);
  });
});

describe("convertAnthropicTools", () => {
  it("转换 Anthropic tools 为 OpenAI function 格式", () => {
    const out = convertAnthropicTools([
      { name: "search", description: "d", input_schema: { type: "object" } },
    ]) as any[];
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe("function");
    expect(out[0].function.name).toBe("search");
    expect(out[0].function.parameters).toEqual({ type: "object" });
  });

  it("非数组或无有效工具返回 undefined", () => {
    expect(convertAnthropicTools("x")).toBeUndefined();
    expect(convertAnthropicTools([{ description: "no name" }])).toBeUndefined();
  });
});

describe("convertAnthropicToolChoice", () => {
  it("映射四种语义", () => {
    expect(convertAnthropicToolChoice({ type: "auto" })).toBe("auto");
    expect(convertAnthropicToolChoice({ type: "any" })).toBe("required");
    expect(convertAnthropicToolChoice({ type: "none" })).toBe("none");
    expect(convertAnthropicToolChoice({ type: "tool", name: "f" })).toEqual({
      type: "function",
      function: { name: "f" },
    });
  });

  it("不支持的值返回 undefined", () => {
    expect(convertAnthropicToolChoice(null)).toBeUndefined();
    expect(convertAnthropicToolChoice("auto")).toBeUndefined();
    expect(convertAnthropicToolChoice({ type: "unknown" })).toBeUndefined();
  });
});

describe("buildAIOptions", () => {
  const msgs = [{ role: "user", content: "hi" }];

  it("始终开启 stream: true", () => {
    expect(buildAIOptions({}, msgs).stream).toBe(true);
  });

  it("有值才带采样参数，max_completion_tokens 回退", () => {
    const o1 = buildAIOptions({ max_tokens: 10, temperature: 0.5 }, msgs);
    expect(o1.max_tokens).toBe(10);
    expect(o1.temperature).toBe(0.5);
    expect(o1.top_p).toBeUndefined();

    const o2 = buildAIOptions({ max_completion_tokens: 20 }, msgs);
    expect(o2.max_tokens).toBe(20);
  });

  it("stop / stop_sequences 收敛为非空 string[]", () => {
    expect(buildAIOptions({ stop: "END" }, msgs).stop).toEqual(["END"]);
    expect(buildAIOptions({ stop: ["a", "", "b"] }, msgs).stop).toEqual(["a", "b"]);
    expect(buildAIOptions({ stop_sequences: ["x"] }, msgs).stop).toEqual(["x"]);
  });
});
