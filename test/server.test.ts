import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer, request as httpRequest } from "node:http";
import { EventEmitter } from "node:events";
import { handler, fetchWithUpstreamLog } from "../server";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// handler 是 Node http handler：直接写 res、不返回 Response，断言落在 res.writeHead /
// res.end 与上游 fetch 的调用上。断开场景用真实 http server + node:http 客户端 abort 验证。
// 客户端用 node:http 直接发（绕过 globalThis.fetch），server.ts 内部的上游 fetch 走 stub。

const BODY = JSON.stringify({
  model: "fj-189/xing4.1-preview",
  messages: [{ role: "user", content: "hi" }],
});

async function startServer() {
  const s = createServer(handler);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as any).port as number;
  const close = () => new Promise<void>((r) => s.close(() => r()));
  return { port, close };
}

// 客户端用 node:http 发请求（不走 globalThis.fetch），返回 { status, body, headers }。
// waitClose=true 时在 res 的 close（服务端 res.end 完成、连接收尾）后 resolve，
// 供「正常写完不 abort」用例确认 close 确实触发过再断言。
function httpPost(
  port: number,
  path: string,
  body: string,
  headers: Record<string, string> = {},
  waitClose = false
) {
  return new Promise<{ status: number; body: string; headers: any }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } },
      (res) => {
        let data = "";
        res.on("data", (c: Buffer) => (data += c.toString()));
        const done = () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers });
        if (waitClose) res.on("close", done);
        else res.on("end", done);
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function stubUpstreamOK() {
  const calls: Array<{ url: string; signal?: AbortSignal }> = [];
  const upstreamFetch = vi.fn(async (input: any, init?: any) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), signal: init?.signal as AbortSignal | undefined });
    return new Response('{"id":"x"}', {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", upstreamFetch);
  return calls;
}

describe("server.ts handler", () => {
  it("POST：转发上游并回传响应（上游 fetch 收到带 signal 的 Request）", async () => {
    const calls = stubUpstreamOK();
    const { port, close } = await startServer();
    const resp = await httpPost(port, "/v1/chat/completions", BODY, { authorization: "Bearer test-key" });
    expect(resp.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api-ai.fj.189.cn:9443/ai/v1/chat/completions");
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
    await close();
  });

  it("客户端断开（流式响应中途）→ 上游 fetch 的 signal 被 abort", async () => {
    const calls: Array<{ signal?: AbortSignal }> = [];
    const upstreamFetch = vi.fn(async (input: any, init?: any) => {
      calls.push({ signal: init?.signal as AbortSignal | undefined });
      // 永不结束的 SSE 流：上游挂起，等客户端断开才 cancel
      const stream = new ReadableStream<string>({
        start(c) {
          c.enqueue("data: {\"response\":\"partial\"}\n\n");
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    vi.stubGlobal("fetch", upstreamFetch);

    const { port, close } = await startServer();
    // 客户端用 node:http 发请求，中途 abort 连接
    const clientReq = httpRequest(
      { host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-key" } },
      () => {}
    );
    clientReq.write(BODY);
    clientReq.end();
    // 轮询等上游 fetch 被调用（避免固定 sleep 在慢机器上误判）
    for (let i = 0; i < 50 && calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].signal?.aborted).toBe(false);

    clientReq.destroy(); // 客户端断开
    // 轮询等待 signal abort（res close → abort → signal 传播需要时间）
    for (let i = 0; i < 50 && !calls[0].signal?.aborted; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(calls[0].signal?.aborted).toBe(true);

    await close();
  });

  it("响应正常写完 → 上游 signal 不被 abort", async () => {
    const calls = stubUpstreamOK();
    const { port, close } = await startServer();
    // waitClose=true：res 的 close 事件触发后才 resolve，确认正常写完流程走完
    const resp = await httpPost(port, "/v1/chat/completions", BODY, { authorization: "Bearer test-key" }, true);
    expect(resp.status).toBe(200);
    expect(calls[0].signal?.aborted).toBe(false);
    await close();
  });

  it("请求体流读取错误 → 400 兜底，不产生 unhandled rejection", async () => {
    // 用 EventEmitter 替身直接触发 req 的 error 事件（真实 socket 错误场景）
    const req = new EventEmitter() as any;
    req.method = "POST";
    req.url = "/v1/messages";
    req.headers = { authorization: "Bearer test-key" };
    const res = new EventEmitter() as any;
    res.writableEnded = false;
    res.writeHead = vi.fn();
    res.end = vi.fn((chunk?: unknown) => {
      (res as any).endBody = chunk;
    });
    const p = handler(req, res);
    req.emit("data", Buffer.from('{"model":'));
    req.emit("error", new Error("stream reset"));
    const result = await p; // handler 不返回 Response
    expect(result).toBeUndefined();
    expect((res as any).writeHead).toHaveBeenCalledWith(400, expect.anything());
    // /v1/messages 入口按 Anthropic 错误格式兜底
    const endBody = JSON.parse(String((res as any).endBody));
    expect(endBody.type).toBe("error");
    expect(endBody.error.type).toBe("invalid_request_error");
  });

  it("请求体流读取错误（OpenAI 入口）→ 400 按 OpenAI 错误格式兜底", async () => {
    const req = new EventEmitter() as any;
    req.method = "POST";
    req.url = "/v1/chat/completions";
    req.headers = { authorization: "Bearer test-key" };
    const res = new EventEmitter() as any;
    res.writableEnded = false;
    res.writeHead = vi.fn();
    res.end = vi.fn((chunk?: unknown) => {
      (res as any).endBody = chunk;
    });
    const p = handler(req, res);
    req.emit("data", Buffer.from('{"model":'));
    req.emit("error", new Error("stream reset"));
    await p;
    expect((res as any).writeHead).toHaveBeenCalledWith(400, expect.anything());
    const endBody = JSON.parse(String((res as any).endBody));
    expect(endBody.error.type).toBe("invalid_request_error");
    expect(endBody.error.message).toBe("Invalid request body");
  });
});

describe("server.ts 网关错误日志脱敏", () => {
  it("≥400 响应的日志中凭证头只展示存在性，值不落日志", async () => {
    const upstreamFetch = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", upstreamFetch);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { port, close } = await startServer();
    try {
      await httpPost(port, "/v1/chat/completions", JSON.stringify({ model: "openai/gpt-4o" }), {
        authorization: "Bearer sk-secret-value",
        "x-api-key": "sk-another-secret",
      });
    } finally {
      await close();
    }
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).toContain("[网关错误]");
    expect(lines).toContain('"authorization":"***"');
    expect(lines).toContain('"x-api-key":"***"');
    // 凭证值不出现在任何日志行
    expect(lines).not.toContain("sk-secret-value");
    expect(lines).not.toContain("sk-another-secret");
  });
});

describe("server.ts 上游失败日志脱敏（fetchWithUpstreamLog）", () => {
  // [上游失败] 分支在 server 直跑时由 main() 装配 globalThis.fetch 包装；
  // 单测 import handler 不进 main()，故直接驱动 fetchWithUpstreamLog（realFetch 传桩）
  // （mock 恢复由文件顶层 afterEach 的 vi.restoreAllMocks 统一处理）

  it("上游非 2xx → 打印 [上游失败]，请求头凭证值替换为 ***", async () => {
    const realFetch = vi.fn(async () => new Response('{"error":{"message":"upstream boom"}}', { status: 500 }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-upstream-secret", "content-type": "application/json" },
      body: '{"model":"x"}',
    });
    const resp = await fetchWithUpstreamLog(realFetch, req);
    expect(resp.status).toBe(500);
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).toContain("[上游失败] 500");
    expect(lines).toContain('"authorization":"***"');
    expect(lines).not.toContain("sk-upstream-secret");
  });

  it("上游 200 但 body 是 error JSON → 同样打印（部分 provider 以 200 返回错误）", async () => {
    const realFetch = vi.fn(async () => new Response('{"error":{"message":"bad"}}', { status: 200 }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { "x-api-key": "sk-another-secret" },
      body: "{}",
    });
    const resp = await fetchWithUpstreamLog(realFetch, req);
    expect(resp.status).toBe(200);
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).toContain("[上游失败] 200");
    expect(lines).toContain('"x-api-key":"***"');
    expect(lines).not.toContain("sk-another-secret");
  });

  it("上游 200 且 body 非 error → 不打印日志", async () => {
    const realFetch = vi.fn(async () => new Response('{"id":"x"}', { status: 200 }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-ok" },
      body: "{}",
    });
    await fetchWithUpstreamLog(realFetch, req);
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).not.toContain("[上游失败]");
  });

  it("上游 200 且 body 为 {error: 无引号文本（非 JSON 形态）→ 不打印日志", async () => {
    const realFetch = vi.fn(async () => new Response("{error: boom}", { status: 200 }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-ok" },
      body: "{}",
    });
    await fetchWithUpstreamLog(realFetch, req);
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).not.toContain("[上游失败]");
  });

  it("上游 200 且 body 为 {\"error\": \"boom\"}（引号形态）→ 打印 [上游失败]", async () => {
    const realFetch = vi.fn(async () => new Response('{"error": "boom"}', { status: 200 }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-ok" },
      body: "{}",
    });
    await fetchWithUpstreamLog(realFetch, req);
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).toContain("[上游失败]");
  });

  it("上游 200 且 body 为 { \"error\": \"boom\"}（带空格引号形态）→ 打印 [上游失败]", async () => {
    const realFetch = vi.fn(async () => new Response('{ "error": "boom" }', { status: 200 }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-ok" },
      body: "{}",
    });
    await fetchWithUpstreamLog(realFetch, req);
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).toContain("[上游失败]");
  });

  it("流式响应不嗅探错误体（content-type 为 text/event-stream 时不打印）", async () => {
    const realFetch = vi.fn(async () =>
      new Response(new ReadableStream({ start(c) { c.enqueue("data: {}\n\n"); c.close(); } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    );
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-stream" },
      body: "{}",
    });
    await fetchWithUpstreamLog(realFetch, req);
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).not.toContain("[上游失败]");
  });

  it("上游失败已打印 [上游失败] 时，响应带回关联头，handler 据此跳过 [网关错误]", async () => {
    // handler 链路（fetch 被 stub，不经过 fetchWithUpstreamLog）：响应带关联头 → 跳过 [网关错误]
    const upstreamFetch = vi.fn(async () => new Response('{"error":"boom"}', { status: 500, headers: { "x-gateway-log-trace": "trace-e2e" } }));
    vi.stubGlobal("fetch", upstreamFetch);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { port, close } = await startServer();
    try {
      await httpPost(port, "/v1/chat/completions", BODY, { authorization: "Bearer test-key" });
    } finally {
      await close();
    }
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).not.toContain("[网关错误]"); // 响应带关联头 → 抑制
  });

  it("无 [上游失败] 关联的 ≥400（网关自身错误）→ 仍打印 [网关错误]", async () => {
    // 网关自身错误（凭证缺失等）不经过上游 fetch，响应无关联头 → 照常打印
    const upstreamFetch = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", upstreamFetch);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { port, close } = await startServer();
    try {
      await httpPost(port, "/v1/chat/completions", JSON.stringify({ model: "openai/gpt-4o" }), {
        authorization: "Bearer sk-secret-value",
      });
    } finally {
      await close();
    }
    const lines = logSpy.mock.calls.flatMap((c) => c.map(String)).join("\n");
    expect(lines).toContain("[网关错误]");
  });
});
