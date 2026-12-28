import { describe, it, expect } from "vitest";
import {
  openaiChatToWorkersAI,
  anthropicToWorkersAI,
  buildWorkersAIOptions,
} from "../src/upstream/workers-ai";

describe("openaiChatToWorkersAI", () => {
  it("过滤脏消息并拼接工具调用历史", () => {
    const out = openaiChatToWorkersAI([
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
    const out = openaiChatToWorkersAI([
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
    const out = openaiChatToWorkersAI([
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

describe("anthropicToWorkersAI", () => {
  it("抽取 system 与 content 块", () => {
    const out = anthropicToWorkersAI({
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
    const out = anthropicToWorkersAI({
      system: "you are helpful",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out).toEqual([
      { role: "system", content: "you are helpful" },
      { role: "user", content: "hi" },
    ]);
  });

  it("role:system 混在 messages 里也收敛到数组开头", () => {
    const out = anthropicToWorkersAI({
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

  it("tool_use 文本化保留", () => {
    const out = anthropicToWorkersAI({
      messages: [{ role: "assistant", content: [{ type: "tool_use", name: "f", input: { a: 1 } }] }],
    });
    expect(out).toEqual([{ role: "assistant", content: "Tool call: f({\"a\":1})" }]);
  });
});

describe("buildWorkersAIOptions", () => {
  const msgs = [{ role: "user", content: "hi" }];

  it("始终开启 stream: true", () => {
    expect(buildWorkersAIOptions({}, msgs).stream).toBe(true);
  });

  it("有值才带采样参数，max_completion_tokens 回退", () => {
    const o1 = buildWorkersAIOptions({ max_tokens: 10, temperature: 0.5 }, msgs);
    expect(o1.max_tokens).toBe(10);
    expect(o1.temperature).toBe(0.5);
    expect(o1.top_p).toBeUndefined();

    const o2 = buildWorkersAIOptions({ max_completion_tokens: 20 }, msgs);
    expect(o2.max_tokens).toBe(20);
  });

  it("stop / stop_sequences 收敛为非空 string[]", () => {
    expect(buildWorkersAIOptions({ stop: "END" }, msgs).stop).toEqual(["END"]);
    expect(buildWorkersAIOptions({ stop: ["a", "", "b"] }, msgs).stop).toEqual(["a", "b"]);
    expect(buildWorkersAIOptions({ stop_sequences: ["x"] }, msgs).stop).toEqual(["x"]);
  });

  it("tools / tool_choice 经 extra 透传", () => {
    const tools = [{ type: "function", function: { name: "f" } }];
    const o = buildWorkersAIOptions({}, msgs, { tools, tool_choice: "auto" });
    expect(o.tools).toEqual(tools);
    expect(o.tool_choice).toBe("auto");
  });
});
