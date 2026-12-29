import { describe, it, expect } from "vitest";
import {
  openaiChatToAnthropic,
  anthropicToOpenAIChat,
  openAIToolsToAnthropic,
  anthropicToolsToOpenAI,
  openAIToolChoiceToAnthropic,
  anthropicToolChoiceToOpenAI,
} from "../src/upstream/convert";

describe("convert: openaiChatToAnthropic", () => {
  it("system 消息抽取到顶层 system", () => {
    const out = openaiChatToAnthropic({
      messages: [
        { role: "user", content: "hi" },
        { role: "system", content: "be brief" },
      ],
    });
    expect(out.system).toBe("be brief");
    expect(out.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("assistant tool_calls → tool_use blocks", () => {
    const out = openaiChatToAnthropic({
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", function: { name: "get_weather", arguments: '{"city":"SF"}' } }] },
      ],
    });
    expect(out.messages[0].content).toEqual([
      { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "SF" } },
    ]);
  });

  it("tool 消息 → tool_result block 挂到前一条 user", () => {
    const out = openaiChatToAnthropic({
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "user", content: "please check" },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
      ],
    });
    expect(out.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "please check" },
        { type: "tool_result", tool_use_id: "call_1", content: "sunny" },
      ],
    });
  });

  it("采样参数与 stream 直传", () => {
    const out = openaiChatToAnthropic({
      max_tokens: 100,
      temperature: 0.5,
      top_p: 0.9,
      stop: ["END"],
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out).toMatchObject({ max_tokens: 100, temperature: 0.5, top_p: 0.9, stop_sequences: ["END"], stream: true });
  });
});

describe("convert: anthropicToOpenAIChat", () => {
  it("system 抽成 system 消息置顶", () => {
    const out = anthropicToOpenAIChat({
      system: "be brief",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out.messages[0]).toEqual({ role: "system", content: "be brief" });
    expect(out.messages[1]).toEqual({ role: "user", content: "hi" });
  });

  it("tool_use → assistant tool_calls，tool_result → tool 消息", () => {
    const out = anthropicToOpenAIChat({
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "SF" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny" }] },
      ],
    });
    expect(out.messages[0]).toMatchObject({ role: "assistant", tool_calls: [{ id: "toolu_1", function: { name: "get_weather" } }] });
    expect(out.messages[1]).toEqual({ role: "tool", tool_call_id: "toolu_1", content: "sunny" });
  });

  it("user 轮混合 text + tool_result：text 保留为 user 消息，tool_result 拆成 tool 消息", () => {
    const out = anthropicToOpenAIChat({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "please check" },
            { type: "tool_result", tool_use_id: "toolu_1", content: "sunny" },
          ],
        },
      ],
    });
    expect(out.messages).toEqual([
      { role: "user", content: "please check" },
      { role: "tool", tool_call_id: "toolu_1", content: "sunny" },
    ]);
  });

  it("stop_sequences → stop", () => {
    const out = anthropicToOpenAIChat({ stop_sequences: ["END"], messages: [{ role: "user", content: "hi" }] });
    expect(out.stop).toEqual(["END"]);
  });
});

describe("convert: 往返对称性", () => {
  it("assistant tool_calls + tool 结果 + 后续 user 文本：往返后消息顺序一致", () => {
    const openaiBody = {
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", function: { name: "get_weather", arguments: '{"city":"SF"}' } }] },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
        { role: "user", content: "thanks" },
      ],
    };
    const anthropicBody = openaiChatToAnthropic(openaiBody);
    const back = anthropicToOpenAIChat(anthropicBody);
    expect(back.messages).toEqual([
      { role: "user", content: "weather?" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"SF"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "sunny" },
      { role: "user", content: "thanks" },
    ]);
  });
});

describe("convert: tools / tool_choice 双向映射", () => {
  it("tools 双向转换", () => {
    const anthropicTools = [{ name: "get_weather", description: "d", input_schema: { type: "object" } }];
    const openaiTools = [{ type: "function", function: { name: "get_weather", description: "d", parameters: { type: "object" } } }];
    expect(anthropicToolsToOpenAI(anthropicTools)).toEqual(openaiTools);
    expect(openAIToolsToAnthropic(openaiTools)).toEqual(anthropicTools);
  });

  it("tool_choice: required→any，any→required", () => {
    expect(openAIToolChoiceToAnthropic("required")).toEqual({ type: "any" });
    expect(anthropicToolChoiceToOpenAI({ type: "any" })).toBe("required");
  });

  it("tool_choice: 具名 function ↔ tool", () => {
    expect(openAIToolChoiceToAnthropic({ type: "function", function: { name: "f" } })).toEqual({ type: "tool", name: "f" });
    expect(anthropicToolChoiceToOpenAI({ type: "tool", name: "f" })).toEqual({ type: "function", function: { name: "f" } });
  });
});
