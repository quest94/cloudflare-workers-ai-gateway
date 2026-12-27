import { describe, it, expect, vi } from "vitest";
import { handleRequest } from "../src/index";
import type { Env } from "../src/env";
import { makeEnv } from "./helpers";

// ===== Provider 分流集成测试 =====
// 用 vi.stubGlobal("fetch") 模拟上游，断言路由、凭证头、body 转换与响应格式。

function mockUpstream(status: number, body: string, headers: Record<string, string> = {}): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(body, {
        status,
        headers: { "content-type": "application/json", ...headers },
      })
    )
  );
}

function makeGatewayEnv(): Env {
  return { AI: { run: vi.fn() } as unknown as Env["AI"] } as Env;
}

describe("provider 分流: /v1/chat/completions（OpenAI 入口）", () => {
  const env = makeGatewayEnv();

  it("openai/gpt-4o 直转上游：Authorization 透传 + body 原样", async () => {
    mockUpstream(200, '{"choices":[{"message":{"content":"hi"}}]}');
    const req = new Request("https://g.example.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-openai" },
      body: JSON.stringify({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(200);
    const fetchCalls = (globalThis.fetch as any).mock.calls;
    expect(fetchCalls[0][0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(fetchCalls[0][0].headers.get("Authorization")).toBe("Bearer sk-openai");
    const upstreamBody = JSON.parse(await (fetchCalls[0][0] as Request).text());
    expect(upstreamBody).toMatchObject({ messages: [{ role: "user", content: "hi" }] });
  });

  it("上游返回非 200 → 直转分支透传上游状态码与错误体", async () => {
    mockUpstream(502, '{"error":{"message":"upstream boom"}}');
    const req = new Request("https://g.example.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-openai" },
      body: JSON.stringify({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(502);
    const data = await resp.json();
    expect(data.error.message).toBe("upstream boom");
  });

  it("anthropic/claude-x 经 OpenAI 入口：请求转 Anthropic 格式，响应转回 OpenAI chunk SSE", async () => {
    // 上游返回 Anthropic 形态 SSE
    const upstreamSSE = [
      "event: message_start",
      'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hel"}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}',
      "",
      "event: message_delta",
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");
    mockUpstream(200, upstreamSSE, { "content-type": "text/event-stream" });
    const req = new Request("https://g.example.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-ant" },
      body: JSON.stringify({
        model: "anthropic/claude-x",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(200);
    // 上游收到的是转换后的 Anthropic 格式
    const fetchCalls = (globalThis.fetch as any).mock.calls;
    const upstreamBody = JSON.parse(await (fetchCalls[0][0] as Request).text());
    expect(upstreamBody).toMatchObject({ messages: [{ role: "user", content: "hi" }] });
    // 响应是 OpenAI chunk SSE，含 usage 收尾块（include_usage）
    const text = await resp.text();
    expect(text).toContain('"object":"chat.completion.chunk"');
    expect(text).toContain('"content":"hel"');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain("data: [DONE]");
    expect(text).toContain('"usage":{');
  });

  it("未配置前缀 → 400 列出可用前缀", async () => {
    const req = new Request("https://g.example.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "unknown/model-x", messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(400);
    const data = await resp.json();
    expect(data.error.message).toContain("Unknown provider prefix 'unknown'");
    expect(data.error.message).toContain("openai");
  });

  it("@cf/* 走原有 Workers AI 分支（回归）", async () => {
    const cfEnv = makeEnv(['data: {"response":"hi"}']);
    const req = new Request("https://g.example.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-x" },
      body: JSON.stringify({ model: "@cf/zai-org/glm-4.7-flash", messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, cfEnv);
    expect(resp.status).toBe(200);
    expect((globalThis.fetch as any).mock.calls.length).toBe(0);
  });
});

describe("provider 分流: /v1/messages（Anthropic 入口）", () => {
  const env = makeGatewayEnv();

  it("anthropic/claude-x 直转上游：x-api-key 透传 + anthropic-beta 保留", async () => {
    mockUpstream(200, '{"content":[{"type":"text","text":"hi"}]}');
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": "sk-ant",
        "anthropic-beta": "interleaved-thinking-2025-05-14",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-4-5",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(200);
    const fetchCalls = (globalThis.fetch as any).mock.calls;
    expect(fetchCalls[0][0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(fetchCalls[0][0].headers.get("x-api-key")).toBe("sk-ant");
    expect(fetchCalls[0][0].headers.get("anthropic-beta")).toBe("interleaved-thinking-2025-05-14");
  });

  it("deepseek（双格式 provider）经 Anthropic 入口：入口格式受支持，直转透传不转换", async () => {
    mockUpstream(200, '{"content":[{"type":"text","text":"hi"}]}');
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "sk-ds" },
      body: JSON.stringify({
        model: "deepseek/deepseek-chat",
        max_tokens: 100,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(200);
    // 直转：上游收到的是 Anthropic 形态 body（未转换）
    const fetchCalls = (globalThis.fetch as any).mock.calls;
    const upstreamBody = JSON.parse(await (fetchCalls[0][0] as Request).text());
    expect(upstreamBody).toMatchObject({
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 100,
    });
    expect(upstreamBody.system).toBeUndefined();
  });

  it("fj-189（单格式 provider，仅 openai-chat）经 Anthropic 入口：请求转 OpenAI 格式，响应转回 Anthropic SSE", async () => {
    // 上游返回 OpenAI 形态 SSE
    const upstreamSSE = [
      'data: {"choices":[{"delta":{"role":"assistant","content":""}}],"object":"chat.completion.chunk"}',
      'data: {"choices":[{"delta":{"content":"hel"}}],"object":"chat.completion.chunk"}',
      'data: {"choices":[{"delta":{"content":"lo"}}],"object":"chat.completion.chunk"}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"object":"chat.completion.chunk"}',
      "data: [DONE]",
    ].join("\n");
    mockUpstream(200, upstreamSSE, { "content-type": "text/event-stream" });
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "sk-fj" },
      body: JSON.stringify({
        model: "fj-189/fj-chat",
        max_tokens: 100,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(200);
    // 上游收到的是转换后的 OpenAI 格式
    const fetchCalls = (globalThis.fetch as any).mock.calls;
    const upstreamBody = JSON.parse(await (fetchCalls[0][0] as Request).text());
    expect(upstreamBody).toMatchObject({ messages: [{ role: "user", content: "hi" }] });
    // 响应是 Anthropic 事件序列
    const text = await resp.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("event: content_block_delta");
    expect(text).toContain('"text":"hel"');
    expect(text).toContain("event: message_stop");
  });

  it("上游返回非 200 → 错误体按 Anthropic 入口格式", async () => {
    mockUpstream(502, '{"type":"error","error":{"type":"api_error","message":"upstream boom"}}');
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "sk-ant" },
      body: JSON.stringify({ model: "anthropic/claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(502);
    const data = await resp.json();
    expect(data).toMatchObject({ type: "error", error: { type: "api_error" } });
  });

  it("fj-189（单格式 provider）非流式经 Anthropic 入口：聚合上游 SSE 后单发 Anthropic JSON", async () => {
    const upstreamSSE = [
      'data: {"choices":[{"delta":{"role":"assistant","content":""}}],"object":"chat.completion.chunk"}',
      'data: {"choices":[{"delta":{"content":"hel"}}],"object":"chat.completion.chunk"}',
      'data: {"choices":[{"delta":{"content":"lo"}}],"object":"chat.completion.chunk"}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"object":"chat.completion.chunk"}',
      "data: [DONE]",
    ].join("\n");
    mockUpstream(200, upstreamSSE, { "content-type": "text/event-stream" });
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "sk-fj" },
      body: JSON.stringify({
        model: "fj-189/fj-chat",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(data.content).toEqual([{ type: "text", text: "hello" }]);
    expect(data.stop_reason).toBe("end_turn");
  });

  it("裸 claude-*（无 provider 前缀）走原有 Anthropic 透传（回归）", async () => {
    mockUpstream(200, '{"content":[{"type":"text","text":"hi"}]}');
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "sk-ant" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(200);
    const fetchCalls = (globalThis.fetch as any).mock.calls;
    expect(fetchCalls[0][0].url).toBe("https://api.anthropic.com/v1/messages");
  });

  it("env 无 ANTHROPIC_API_KEY、客户端带 x-api-key → 透传客户端 key 上游", async () => {
    mockUpstream(200, '{"content":[{"type":"text","text":"hi"}]}');
    const noKeyEnv = { AI: { run: vi.fn() } as unknown as Env["AI"] } as Env;
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "sk-client-key" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, noKeyEnv);
    expect(resp.status).toBe(200);
    const fetchCalls = (globalThis.fetch as any).mock.calls;
    expect(fetchCalls[0][0].headers.get("x-api-key")).toBe("sk-client-key");
  });

  it("anthropic 入口用 Authorization: Bearer 也能取到凭证", async () => {
    mockUpstream(200, '{"content":[{"type":"text","text":"hi"}]}');
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-ant" },
      body: JSON.stringify({ model: "anthropic/claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(200);
    const fetchCalls = (globalThis.fetch as any).mock.calls;
    expect(fetchCalls[0][0].headers.get("x-api-key")).toBe("sk-ant");
  });

  it("缺凭证 → 401", async () => {
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
    });
    const resp = await handleRequest(req, env);
    expect(resp.status).toBe(401);
  });
});

describe("回归: 原有行为不变", () => {
  it("@cf/* 经 Anthropic 入口走 Workers AI 转换", async () => {
    const cfEnv = makeEnv(['data: {"response":"hi"}']);
    const req = new Request("https://g.example.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "k" },
      body: JSON.stringify({
        model: "@cf/zai-org/glm-4.7-flash",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const resp = await handleRequest(req, cfEnv);
    expect(resp.status).toBe(200);
    expect((globalThis.fetch as any).mock.calls.length).toBe(0);
  });
});
