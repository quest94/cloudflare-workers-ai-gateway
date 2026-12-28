import { describe, it, expect } from "vitest";
import {
  streamAnthropicAsOpenAIChunks,
  streamOpenAIAsAnthropicEvents,
  upstreamOpenAIAsAnthropic,
  upstreamAnthropicAsOpenAI,
} from "../src/upstream/response";
import { collectUpstream } from "../src/upstream/response";

async function* sseLines(lines: string[]): AsyncIterable<string> {
  for (const line of lines) yield line + "\n";
}

async function readBody(resp: Response): Promise<string> {
  const reader = resp.body!.getReader();
  const dec = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value);
  }
  return out;
}

describe("response: Anthropic 上游 SSE → OpenAI chunk", () => {
  it("文本 delta 转 chunk，收尾 finish_reason 与 [DONE]", async () => {
    const resp = streamAnthropicAsOpenAIChunks(
      sseLines([
        'event: message_start\ndata: {"type":"message_start"}',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hel"}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ]),
      { model: "openai/gpt-4o" }
    );
    const body = await readBody(resp);
    expect(body).toContain('"role":"assistant"');
    expect(body).toContain('"content":"hel"');
    expect(body).toContain('"content":"lo"');
    expect(body).toContain('"finish_reason":"stop"');
    expect(body.trim().endsWith("data: [DONE]")).toBe(true);
  });

  it("tool_use 转 tool_calls 增量", async () => {
    const resp = streamAnthropicAsOpenAIChunks(
      sseLines([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather"}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"SF\\"}"}}',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ]),
      { model: "openai/gpt-4o" }
    );
    const body = await readBody(resp);
    expect(body).toContain('"name":"get_weather"');
    expect(body).toContain('"arguments":"{\\"city\\":\\"SF\\"}"');
    expect(body).toContain('"finish_reason":"tool_calls"');
  });
});

describe("response: OpenAI 上游 SSE → Anthropic 事件", () => {
  it("delta content 转 text_delta 事件序列", async () => {
    const resp = streamOpenAIAsAnthropicEvents(
      sseLines([
        'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}',
        'data: {"choices":[{"delta":{"content":"hel"}}]}',
        'data: {"choices":[{"delta":{"content":"lo"}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":35,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":5}}}',
        "data: [DONE]",
      ]),
      { model: "deepseek/deepseek-chat" }
    );
    const body = await readBody(resp);
    expect(body).toContain("event: message_start");
    expect(body).toContain("event: content_block_start");
    expect(body).toContain('"type":"text_delta"');
    expect(body).toContain('"text":"hel"');
    expect(body).toContain('"text":"lo"');
    expect(body).toContain("event: message_stop");
    expect(body).toContain('"stop_reason":"end_turn"');
    // OpenAI usage 在末块才到：message_delta 带最终 usage——
    // input_tokens 是未缓存部分（35 - 5 cached = 30），cache_read 单列
    expect(body).toContain('"input_tokens":30');
    expect(body).toContain('"output_tokens":7');
    expect(body).toContain('"cache_read_input_tokens":5');
  });

  it("tool_calls 增量累积为 tool_use block", async () => {
    const resp = streamOpenAIAsAnthropicEvents(
      sseLines([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":""}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":\\"SF\\"}"}}]}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
        "data: [DONE]",
      ]),
      { model: "deepseek/deepseek-chat" }
    );
    const body = await readBody(resp);
    expect(body).toContain('"type":"tool_use"');
    expect(body).toContain('"name":"get_weather"');
    expect(body).toContain('"partial_json":"{\\"city\\":\\"SF\\"}"');
    expect(body).toContain('"stop_reason":"tool_use"');
  });
});

describe("response: 非流式聚合转换", () => {
  it("OpenAI 上游聚合 → Anthropic JSON", async () => {
    const collected = await collectUpstream(
      sseLines([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ])
    );
    const resp = upstreamOpenAIAsAnthropic(collected, { model: "openai/gpt-4o" });
    const data = JSON.parse(await resp.text());
    expect(data.content).toEqual([{ type: "text", text: "hello" }]);
    expect(data.stop_reason).toBe("end_turn");
  });

  it("Anthropic 上游聚合 → OpenAI JSON", async () => {
    const collected = await collectUpstream(
      sseLines([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":42}}}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ])
    );
    const resp = upstreamAnthropicAsOpenAI(collected, { model: "openai/gpt-4o" });
    const data = JSON.parse(await resp.text());
    expect(data.choices[0].message.content).toBe("hi");
    expect(data.choices[0].finish_reason).toBe("stop");
    expect(data.usage).toEqual({
      prompt_tokens: 42,
      completion_tokens: 7,
      total_tokens: 49,
      prompt_tokens_details: { cached_tokens: 0 },
    });
  });

  it("Anthropic 上游缓存命中 → OpenAI prompt_tokens 含总量 + cached_tokens 单列", async () => {
    const collected = await collectUpstream(
      sseLines([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":30,"cache_read_input_tokens":12,"cache_creation_input_tokens":0}}}',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}',
      ])
    );
    const resp = upstreamAnthropicAsOpenAI(collected, { model: "openai/gpt-4o" });
    const data = JSON.parse(await resp.text());
    // OpenAI prompt_tokens = 未缓存 + 缓存命中 + 缓存写入（Anthropic 分列语义折算）
    expect(data.usage.prompt_tokens).toBe(42);
    expect(data.usage.prompt_tokens_details.cached_tokens).toBe(12);
    expect(data.usage.total_tokens).toBe(47);
  });

  it("OpenAI 上游只发 cached_tokens 缺 prompt_tokens → input_tokens 兜底为 0 不为负", async () => {
    const collected = await collectUpstream(
      sseLines([
        'data: {"choices":[{"delta":{"content":"hi"}}],"object":"chat.completion.chunk"}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"object":"chat.completion.chunk"}',
        'data: {"usage":{"prompt_tokens_details":{"cached_tokens":12},"completion_tokens":5}}',
        "data: [DONE]",
      ])
    );
    const resp = upstreamOpenAIAsAnthropic(collected, { model: "openai/gpt-4o" });
    const data = JSON.parse(await resp.text());
    expect(data.usage.input_tokens).toBe(0);
    expect(data.usage.cache_read_input_tokens).toBe(12);
  });
});
