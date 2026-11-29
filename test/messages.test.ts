import { describe, it, expect } from "vitest";
import { convertOpenAIMessages, convertAnthropicMessages, estimatePromptTokens } from "../src/messages";

describe("convertOpenAIMessages", () => {
  it("过滤脏消息并拼接工具调用历史", () => {
    const out = convertOpenAIMessages([
      { content: "no-role" },
      { role: "", content: "empty-role" },
      null,
      { role: "assistant", content: null, tool_calls: [{ function: { name: "f", arguments: "{}" } }] },
      { role: "user", content: "hi" },
    ]);
    expect(out).toEqual([
      { role: "assistant", content: "Tool call: f({})" },
      { role: "user", content: "hi" },
    ]);
  });
});

describe("convertAnthropicMessages", () => {
  it("抽取 system 与 content 块", () => {
    const out = convertAnthropicMessages({
      system: [{ type: "text", text: "sys" }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "a" },
            { type: "image", source: {} },
            { type: "tool_result", is_error: true, content: "boom" },
          ],
        },
        { role: "", content: "skip" },
      ],
    });
    expect(out).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "a\nTool error: boom" },
    ]);
  });
});

describe("estimatePromptTokens", () => {
  it("对每条消息累加", () => {
    expect(estimatePromptTokens([{ content: "你好" }, { content: "" }])).toBe(2);
    expect(estimatePromptTokens([])).toBe(0);
  });
});
