import { describe, it, expect, vi, afterEach } from "vitest";
import { handleRequest } from "../src/entry/index";
import worker from "../src/entry/index";
import { makeEnv, jsonRequest } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ===== 集成：路由 / 鉴权 =====

describe("handleRequest 路由与鉴权", () => {
  it("GET /health 无需鉴权返回 OK", async () => {
    const env = makeEnv([]);
    const resp = await handleRequest(new Request("https://x/health"), env);
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe("OK");
  });

  it("OPTIONS 预检返回 CORS 头且置于鉴权之前", async () => {
    const env = makeEnv([]);
    env.WORKERS_AI_API_KEY = "secret";
    const resp = await handleRequest(
      new Request("https://x/v1/chat/completions", { method: "OPTIONS" }),
      env
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("未配置 WORKERS_AI_API_KEY 时 @cf/* 路由返回 401（not configured）", async () => {
    const env = makeEnv([]);
    env.WORKERS_AI_API_KEY = undefined as unknown as string;
    const resp = await handleRequest(
      new Request("https://x/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "@cf/qwen/qwen3-30b-a3b-fp8", messages: [{ role: "user", content: "hi" }] }),
      }),
      env
    );
    expect(resp.status).toBe(401);
    const body = await resp.json();
    expect(body.error.message).toBe("Workers AI authentication not configured");
  });

  it("凭证错误时 @cf/* 路由返回 401（Incorrect API key）", async () => {
    const env = makeEnv([]);
    env.WORKERS_AI_API_KEY = "secret";
    const resp = await handleRequest(
      new Request("https://x/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
        body: JSON.stringify({ model: "@cf/qwen/qwen3-30b-a3b-fp8", messages: [{ role: "user", content: "hi" }] }),
      }),
      env
    );
    expect(resp.status).toBe(401);
    const body = await resp.json();
    expect(body.error.message).toBe("Incorrect API key");
  });

  it("x-api-key 与 Bearer 均通过 @cf/* 路由鉴权", async () => {
    const env = makeEnv([]);
    env.WORKERS_AI_API_KEY = "secret";
    const viaX = await handleRequest(
      jsonRequest(
        "/v1/chat/completions",
        { model: "@cf/qwen/qwen3-30b-a3b-fp8", messages: [{ role: "user", content: "hi" }] },
        { headers: { "x-api-key": "secret" } }
      ),
      env
    );
    const viaBearer = await handleRequest(
      jsonRequest(
        "/v1/chat/completions",
        { model: "@cf/qwen/qwen3-30b-a3b-fp8", messages: [{ role: "user", content: "hi" }] },
        { headers: { Authorization: "Bearer secret" } }
      ),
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
    expect(Array.isArray(body.data)).toBe(true);
  });

  it("未知路径返回 404", async () => {
    const resp = await handleRequest(new Request("https://x/nope"), makeEnv([]));
    expect(resp.status).toBe(404);
  });

  it("HEAD /api/hello 返回 200（Claude Code 启动探测，静默消除日志噪音）", async () => {
    const resp = await handleRequest(
      new Request("https://x/api/hello", { method: "HEAD" }),
      makeEnv([])
    );
    expect(resp.status).toBe(200);
  });

  it("POST /v1/messages/count_tokens 返回 input_tokens（本地估算，不调用上游）", async () => {
    const env = makeEnv([]);
    const resp = await handleRequest(
      jsonRequest("/v1/messages/count_tokens", {
        model: "fj-189/xing4.1-preview",
        messages: [{ role: "user", content: "你好 hello" }],
      }),
      env
    );
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.input_tokens).toBe(4); // 2 个 CJK + 5 个拉丁字符 = 2 + 1.25 = 3.25 → ceil 4
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it("count_tokens：system 为 blocks 数组时按 text 片段计入", async () => {
    const env = makeEnv([]);
    const resp = await handleRequest(
      jsonRequest("/v1/messages/count_tokens", {
        model: "fj-189/xing4.1-preview",
        system: [{ type: "text", text: "你好" }, { type: "text", text: "hello" }],
        messages: [{ role: "user", content: "world" }],
      }),
      env
    );
    expect(resp.status).toBe(200);
    const body = await resp.json();
    // 你好(2) + hello(5*0.25=1.25) + world(5*0.25=1.25) = 4.5 → ceil 5
    expect(body.input_tokens).toBe(5);
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it("count_tokens：非对象 body 返回 400", async () => {
    const env = makeEnv([]);
    const resp = await handleRequest(
      jsonRequest("/v1/messages/count_tokens", [1, 2]),
      env
    );
    expect(resp.status).toBe(400);
    expect(env.AI.run).not.toHaveBeenCalled();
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

  it("anthropic/claude-* 透传到 api.anthropic.com（原样转发 body 与头）", async () => {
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
          model: "anthropic/claude-sonnet-5-5",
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

  it("anthropic/claude-* 缺凭证（env 与请求头均无）→ 401", async () => {
    const env = makeEnv([]);
    const resp = await handleRequest(
      jsonRequest("/v1/messages", { model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] }),
      env
    );
    expect(resp.status).toBe(401);
  });

  it("裸模型名（无前缀）→ 400 列出可用前缀", async () => {
    const resp = await handleRequest(
      jsonRequest("/v1/messages", { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] }),
      makeEnv([])
    );
    expect(resp.status).toBe(400);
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
