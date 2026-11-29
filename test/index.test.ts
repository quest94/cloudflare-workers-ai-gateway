import { describe, it, expect, vi, afterEach } from "vitest";
import { estimateTokens, extractText, safeEqual, isModelNotFound } from "../src/utils";
import {
  accumulateToolCalls,
  validToolCalls,
  collectFullText,
  type AccumulatedToolCall,
} from "../src/stream";
import { estimateToolTokens, estimateOutputTokens, convertAnthropicTools, convertAnthropicToolChoice, buildAIOptions } from "../src/ai";
import { convertOpenAIMessages, convertAnthropicMessages, estimatePromptTokens } from "../src/messages";
import { extractChunk, parseSSEChunks } from "../src/sse";
import { errorResponse } from "../src/errors";
import { handleRequest } from "../src/index";
import { handleMessagesViaWorkersAI } from "../src/anthropic";
import type { Env } from "../src/env";
import worker from "../src/index";

// 构造一个模拟 Workers AI SSE 输出的异步迭代器（逐行 yield，带换行符）
async function* sse(lines: string[]): AsyncIterable<string> {
  for (const line of lines) yield line + "\n";
}

// 构造一个假的 env：AI.run 返回给定的 SSE 流
function makeEnv(lines: string[]): Env {
  const run = vi.fn(async () => sse(lines));
  return { AI: { run } as unknown as Env["AI"] };
}

function jsonRequest(path: string, body: unknown, init?: RequestInit): Request {
  return new Request(`https://gateway.example.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    body: JSON.stringify(body),
    ...init,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ===== 纯函数 =====

describe("estimateTokens", () => {
  it("空串返回 0", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("CJK 字符按 1 token 计", () => {
    expect(estimateTokens("你好世界")).toBe(4);
  });

  it("非 CJK 字符按 0.25 token 计（向上取整）", () => {
    expect(estimateTokens("abcd")).toBe(1); // 4 * 0.25 = 1
    expect(estimateTokens("abcde")).toBe(2); // 5 * 0.25 = 1.25 → 2
  });

  it("混合内容分别计数", () => {
    expect(estimateTokens("你好ab")).toBe(3); // 2 + 2*0.25 = 2.5 → 3
  });
});

describe("extractText", () => {
  it("字符串直接返回", () => {
    expect(extractText("hello")).toBe("hello");
  });

  it("数组只抽取 type=text 且 text 为字符串的片段", () => {
    expect(
      extractText([
        { type: "text", text: "a" },
        { type: "image_url", image_url: {} },
        { type: "text", text: "b" },
        { type: "text", text: 42 }, // 非字符串 text 整项丢弃
      ])
    ).toBe("a\nb");
  });

  it("纯字符串 text 数组无尾部换行", () => {
    expect(extractText([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
  });

  it("非字符串非数组返回空串", () => {
    expect(extractText(null)).toBe("");
    expect(extractText(undefined)).toBe("");
    expect(extractText(123)).toBe("");
  });
});

describe("safeEqual", () => {
  it("相同串返回 true，不同串返回 false", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
  });

  it("长度不同直接返回 false", () => {
    expect(safeEqual("abc", "ab")).toBe(false);
  });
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

describe("validToolCalls / estimateToolTokens", () => {
  it("只保留有名字的调用", () => {
    const store: AccumulatedToolCall[] = [
      { id: "1", name: "f", arguments: "{}" },
      { id: "2", name: "", arguments: "{}" },
    ];
    expect(validToolCalls(store).length).toBe(1);
  });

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

describe("消息转换", () => {
  it("convertOpenAIMessages 过滤脏消息并拼接工具调用历史", () => {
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

  it("convertAnthropicMessages 抽取 system 与 content 块", () => {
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

  it("estimatePromptTokens 对每条消息累加", () => {
    expect(estimatePromptTokens([{ content: "你好" }, { content: "" }])).toBe(2);
    expect(estimatePromptTokens([])).toBe(0);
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

describe("extractChunk", () => {
  it("支持 response / response_text 字符串", () => {
    expect(extractChunk({ response: "a" }).text).toBe("a");
    expect(extractChunk({ response_text: "b" }).text).toBe("b");
  });

  it("支持 response 对象（content + tool_calls）", () => {
    const r = extractChunk({ response: { content: "c", tool_calls: [{ id: "1" }] } });
    expect(r.text).toBe("c");
    expect(r.toolCalls).toHaveLength(1);
  });

  it("支持 OpenAI choices[0].delta 形态", () => {
    const r = extractChunk({ choices: [{ delta: { content: "d", tool_calls: [{ id: "2" }] } }] });
    expect(r.text).toBe("d");
    expect(r.toolCalls).toHaveLength(1);
  });
});

describe("parseSSEChunks", () => {
  it("逐行解析并聚合文本", async () => {
    const texts: string[] = [];
    await parseSSEChunks(
      sse(['data: {"response":"a"}', 'data: {"response":"b"}', "data: [DONE]"]),
      (t) => {
        texts.push(t);
      }
    );
    expect(texts).toEqual(["a", "b"]);
  });

  it("忽略注释行与非 JSON 行", async () => {
    const texts: string[] = [];
    await parseSSEChunks(sse([": heartbeat", "not json", 'data: {"response":"x"}']), (t) => {
      texts.push(t);
    });
    expect(texts).toEqual(["x"]);
  });

  it("跨 chunk 拆分的多字节 UTF-8 字符不产生乱码", async () => {
    const bytes = new TextEncoder().encode('data: {"response":"你好"}');
    // 手工拆成不完整的多字节边界
    const part1 = bytes.slice(0, 10);
    const part2 = bytes.slice(10);
    const texts: string[] = [];
    await parseSSEChunks(
      (async function* () {
        yield part1;
        yield part2;
      })(),
      (t) => {
        texts.push(t);
      }
    );
    expect(texts.join("")).toBe("你好");
  });

  it("流末尾无换行符时仍处理最后一行", async () => {
    const texts: string[] = [];
    await parseSSEChunks(
      (async function* () {
        yield 'data: {"response":"tail"}';
      })(),
      (t) => {
        texts.push(t);
      }
    );
    expect(texts).toEqual(["tail"]);
  });

  it("onText 返回 false 停止消费", async () => {
    const texts: string[] = [];
    let yields = 0;
    await parseSSEChunks(
      (async function* () {
        yields++;
        yield 'data: {"response":"a"}\n';
        yields++;
        yield 'data: {"response":"b"}\n';
        yields++;
        yield 'data: {"response":"c"}\n';
      })(),
      (t) => {
        texts.push(t);
        return false; // 首段即停止
      }
    );
    expect(texts).toEqual(["a"]);
    expect(yields).toBe(1); // 停止后不再消费上游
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

describe("isModelNotFound", () => {
  it("匹配模型不存在类错误", () => {
    expect(isModelNotFound(new Error("Model not found"))).toBe(true);
    expect(isModelNotFound({ message: "no such model" })).toBe(true);
    expect(isModelNotFound("unknown model foo")).toBe(true);
  });

  it("不匹配普通错误", () => {
    expect(isModelNotFound(new Error("timeout"))).toBe(false);
  });
});

describe("errorResponse", () => {
  it("返回 JSON 与指定状态码", async () => {
    const resp = errorResponse(404, { error: { message: "nope", type: "x" } });
    expect(resp.status).toBe(404);
    expect(await resp.json()).toEqual({ error: { message: "nope", type: "x" } });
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

// ===== 集成：路由 / 鉴权 =====

describe("handleRequest 路由与鉴权", () => {
  it("GET /health 无需鉴权返回 OK", async () => {
    const env = makeEnv([]);
    env.ACCESS_API_KEY = "secret";
    const resp = await handleRequest(new Request("https://x/health"), env);
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe("OK");
  });

  it("OPTIONS 预检返回 CORS 头且置于鉴权之前", async () => {
    const env = makeEnv([]);
    env.ACCESS_API_KEY = "secret";
    const resp = await handleRequest(
      new Request("https://x/v1/chat/completions", { method: "OPTIONS" }),
      env
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("无凭证时返回 401（OpenAI 错误格式）", async () => {
    const env = makeEnv([]);
    env.ACCESS_API_KEY = "secret";
    const resp = await handleRequest(new Request("https://x/v1/models"), env);
    expect(resp.status).toBe(401);
    const body = await resp.json();
    expect(body.error.message).toBe("Incorrect API key");
  });

  it("x-api-key 与 Bearer 均通过鉴权", async () => {
    const env = makeEnv([]);
    env.ACCESS_API_KEY = "secret";
    const viaX = await handleRequest(
      new Request("https://x/v1/models", { headers: { "x-api-key": "secret" } }),
      env
    );
    const viaBearer = await handleRequest(
      new Request("https://x/v1/models", { headers: { Authorization: "Bearer secret" } }),
      env
    );
    expect(viaX.status).toBe(200);
    expect(viaBearer.status).toBe(200);
  });

  it("GET /v1/models 返回模型列表", async () => {
    const env = makeEnv([]);
    const resp = await handleRequest(new Request("https://x/v1/models"), env);
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.object).toBe("list");
    expect(body.data.some((m: any) => m.id.startsWith("@cf/"))).toBe(true);
  });

  it("未知路径返回 404", async () => {
    const resp = await handleRequest(new Request("https://x/nope"), makeEnv([]));
    expect(resp.status).toBe(404);
  });
});

// ===== 集成：OpenAI 兼容接口 =====

describe("POST /v1/chat/completions", () => {
  it("非流式：聚合 SSE 输出为 chat.completion", async () => {
    const env = makeEnv(['data: {"response":"你好"}', 'data: {"response":" 世界"}']);
    const resp = await handleRequest(
      jsonRequest("/v1/chat/completions", {
        model: "@cf/qwen/qwen3-30b-a3b-fp8",
        messages: [{ role: "user", content: "hi" }],
      }),
      env
    );
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].message.content).toBe("你好 世界");
    expect(body.usage.total_tokens).toBeGreaterThan(0);
    expect(env.AI.run).toHaveBeenCalledTimes(1);
  });

  it("流式：返回 chat.completion.chunk SSE 并以 [DONE] 收尾", async () => {
    const env = makeEnv(['data: {"response":"hello"}']);
    const resp = await handleRequest(
      jsonRequest("/v1/chat/completions", {
        model: "@cf/qwen/qwen3-30b-a3b-fp8",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
      env
    );
    expect(resp.headers.get("Content-Type")).toContain("text/event-stream");
    const text = await resp.text();
    expect(text).toContain("chat.completion.chunk");
    expect(text).toContain('"content":"hello"');
    expect(text).toContain("data: [DONE]");
  });

  it("缺 role / 空 role / 非对象的消息被跳过，不生成脏消息", async () => {
    const env = makeEnv(['data: {"response":"hi"}']);
    await handleRequest(
      jsonRequest("/v1/chat/completions", {
        model: "@cf/qwen/qwen3-30b-a3b-fp8",
        messages: [
          { content: "no-role" },
          { role: "", content: "empty-role" },
          null,
          { role: "user", content: "hi" },
        ],
      }),
      env
    );
    const options = (env.AI.run as any).mock.calls[0][1];
    expect(options.messages).toHaveLength(1);
    expect(options.messages[0]).toEqual({ role: "user", content: "hi" });
  });

  it("坏 JSON 返回 400", async () => {
    const resp = await handleRequest(
      new Request("https://x/v1/chat/completions", {
        method: "POST",
        body: "not-json",
      }),
      makeEnv([])
    );
    expect(resp.status).toBe(400);
  });

  it("缺 model / messages 返回 400", async () => {
    const resp = await handleRequest(
      jsonRequest("/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] }),
      makeEnv([])
    );
    expect(resp.status).toBe(400);
  });
});

// ===== 集成：Anthropic Messages 兼容接口 =====

describe("POST /v1/messages", () => {
  it("@cf/* 模型走 Workers AI 转换（非流式）", async () => {
    const env = makeEnv(['data: {"response":"hi"}']);
    const resp = await handleRequest(
      jsonRequest("/v1/messages", {
        model: "@cf/zai-org/glm-4.7-flash",
        messages: [{ role: "user", content: "hello" }],
        max_tokens: 10,
      }),
      env
    );
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.type).toBe("message");
    expect(body.role).toBe("assistant");
    expect(body.content[0]).toEqual({ type: "text", text: "hi" });
    expect(body.stop_reason).toBe("end_turn");
    expect(env.AI.run).toHaveBeenCalledTimes(1);
  });

  it("system 数组复用 extractText：非字符串 text 整项丢弃不留空段", async () => {
    const env = makeEnv(['data: {"response":"hi"}']);
    await handleRequest(
      jsonRequest("/v1/messages", {
        model: "@cf/zai-org/glm-4.7-flash",
        system: [
          { type: "text", text: "a" },
          { type: "text", text: 123 },
          { type: "text", text: "b" },
        ],
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 10,
      }),
      env
    );
    const options = (env.AI.run as any).mock.calls[0][1];
    const sys = options.messages.find((m: any) => m.role === "system");
    expect(sys.content).toBe("a\nb");
  });

  it("content 数组中的 image/thinking 块不留下多余空行", async () => {
    const env = makeEnv(['data: {"response":"hi"}']);
    await handleRequest(
      jsonRequest("/v1/messages", {
        model: "@cf/zai-org/glm-4.7-flash",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "a" },
              { type: "image", source: {} },
              { type: "text", text: "b" },
            ],
          },
        ],
        max_tokens: 10,
      }),
      env
    );
    const options = (env.AI.run as any).mock.calls[0][1];
    expect(options.messages[0].content).toBe("a\nb");
  });

  it("缺 role / 空 role / 非对象的消息被跳过，不生成脏消息", async () => {
    const env = makeEnv(['data: {"response":"hi"}']);
    await handleRequest(
      jsonRequest("/v1/messages", {
        model: "@cf/zai-org/glm-4.7-flash",
        messages: [
          { content: "no-role" },
          { role: "", content: "empty-role" },
          null,
          { role: "user", content: "hi" },
        ],
        max_tokens: 10,
      }),
      env
    );
    const options = (env.AI.run as any).mock.calls[0][1];
    expect(options.messages).toHaveLength(1);
    expect(options.messages[0]).toEqual({ role: "user", content: "hi" });
  });

  it("@cf/* 流式返回 Anthropic 事件序列", async () => {
    const env = makeEnv(['data: {"response":"hello"}']);
    const resp = await handleRequest(
      jsonRequest("/v1/messages", {
        model: "@cf/zai-org/glm-4.7-flash",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
      env
    );
    const text = await resp.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("event: content_block_start");
    expect(text).toContain("event: content_block_delta");
    expect(text).toContain("event: content_block_stop");
    expect(text).toContain("event: message_delta");
    expect(text).toContain("event: message_stop");
  });

  it("非 @cf/* 模型透传到 api.anthropic.com（原样转发 body 与头）", async () => {
    const env = makeEnv([]);
    env.ANTHROPIC_API_KEY = "ak-secret";
    const upstreamFetch = vi.fn(async () =>
      new Response("upstream-body", {
        status: 200,
        headers: { "content-type": "application/json", "request-id": "req_1" },
      })
    );
    vi.stubGlobal("fetch", upstreamFetch);

    const resp = await handleRequest(
      new Request("https://x/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "anthropic-beta": "server-side-tools-2025-01-25",
        },
        body: JSON.stringify({
          model: "claude-sonnet-5-5",
          messages: [{ role: "user", content: "hi" }],
          safeguards: [{ type: "none" }],
        }),
      }),
      env
    );

    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe("upstream-body");
    expect(resp.headers.get("request-id")).toBe("req_1");

    const called = upstreamFetch.mock.calls[0][0] as Request;
    expect(called.url).toBe("https://api.anthropic.com/v1/messages");
    expect(called.headers.get("x-api-key")).toBe("ak-secret");
    expect(called.headers.get("anthropic-beta")).toBe("server-side-tools-2025-01-25");
    // body 原样转发（保留 safeguards）
    expect(await called.text()).toContain("safeguards");
  });

  it("透传分支缺 ANTHROPIC_API_KEY 返回 503", async () => {
    const env = makeEnv([]);
    const resp = await handleRequest(
      jsonRequest("/v1/messages", { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] }),
      env
    );
    expect(resp.status).toBe(503);
  });

  it("缺 model 返回 Anthropic 格式 400", async () => {
    const resp = await handleRequest(
      jsonRequest("/v1/messages", { messages: [{ role: "user", content: "hi" }] }),
      makeEnv([])
    );
    expect(resp.status).toBe(400);
    const body = await resp.json();
    expect(body.type).toBe("error");
  });
});

// ===== 集成：default export 补 CORS 头 =====

describe("default export fetch", () => {
  it("给所有响应补 Access-Control-Allow-Origin", async () => {
    const resp = await worker.fetch(new Request("https://x/health"), makeEnv([]));
    expect(resp.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});
