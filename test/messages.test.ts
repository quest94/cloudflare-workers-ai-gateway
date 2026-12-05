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

  it("system 消息无论位置均收敛到数组开头", () => {
    const out = convertOpenAIMessages([
      { role: "user", content: "hi" },
      { role: "system", content: "sys" },
      { role: "user", content: "again" },
    ]);
    expect(out).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "user", content: "again" },
    ]);
  });

  it("多条 system 合并为单条置顶，空 system 被丢弃", () => {
    const out = convertOpenAIMessages([
      { role: "user", content: "hi" },
      { role: "system", content: "a" },
      { role: "system", content: "" },
      { role: "system", content: "b" },
    ]);
    expect(out).toEqual([
      { role: "system", content: "a\n\nb" },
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

  it("body.system 为 string 时提取为置顶 system", () => {
    const out = convertAnthropicMessages({
      system: "you are helpful",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out).toEqual([
      { role: "system", content: "you are helpful" },
      { role: "user", content: "hi" },
    ]);
  });

  it("role:system 混在 messages 里也收敛到数组开头", () => {
    const out = convertAnthropicMessages({
      messages: [
        { role: "user", content: "hi" },
        { role: "system", content: "sys" },
        { role: "user", content: "again" },
      ],
    });
    expect(out).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "user", content: "again" },
    ]);
  });
});

describe("estimatePromptTokens", () => {
  it("对每条消息累加", () => {
    expect(estimatePromptTokens([{ content: "你好" }, { content: "" }])).toBe(2);
    expect(estimatePromptTokens([])).toBe(0);
  });
});
