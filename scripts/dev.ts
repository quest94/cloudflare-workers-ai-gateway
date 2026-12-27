// 轻量本地启动：绕过 wrangler，直接用 Node HTTP server 跑 Worker 的 fetch handler。
// 用法：npx tsx scripts/dev.ts
// 被测代码只用了 Request/Response/fetch/ReadableStream（Node 18+ 原生支持）。
import { handleRequest } from "../src/index";
import type { Env } from "../src/env";
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = process.env.PORT ? Number(process.env.PORT) : 8787;

// 读 .dev.vars（同步，server 启动前完成）
const env: Env = {
  AI: { run: async () => { throw new Error("AI binding not available in dev.ts"); } },
  ACCESS_API_KEY: undefined,
  ANTHROPIC_API_KEY: undefined,
};
try {
  const varsPath = join(process.cwd(), ".dev.vars");
  if (existsSync(varsPath)) {
    for (const line of readFileSync(varsPath, "utf-8").split("\n")) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) (env as any)[m[1]] = m[2];
    }
  }
} catch {}

const handler = async (req: any, res: any) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  // Node http 的 req.body 是流，需手动读完再构造 Request
  const bodyText = req.method !== "GET" && req.method !== "HEAD"
    ? await new Promise<string>((resolve) => {
        let data = "";
        req.on("data", (c: Buffer) => (data += c.toString()));
        req.on("end", () => resolve(data));
      })
    : undefined;
  const request = new Request(url, {
    method: req.method,
    headers: req.headers,
    body: bodyText,
  });
  const response = await handleRequest(request, env);
  // 网关层错误（4xx/5xx，含 Missing API key / 未知前缀等）也打印请求与响应
  if (response.status >= 400) {
    try {
      const bodyObj = bodyText ? JSON.parse(bodyText) : {};
      const authHeaders = {
        authorization: req.headers.authorization ? "Bearer ***" : undefined,
        "x-api-key": req.headers["x-api-key"] ? "***" : undefined,
      };
      const respBody = await response.clone().text().catch(() => "(unreadable)");
      console.log(`\n[网关错误] ${response.status}`);
      console.log(`  入口: ${req.method} ${url.pathname}`);
      console.log(`  model: ${bodyObj.model ?? "(missing)"}`);
      console.log(`  凭证头: ${JSON.stringify(authHeaders)}`);
      console.log(`  响应体: ${respBody}`);
    } catch {}
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  const body = response.body;
  if (body) {
    const reader = body.getReader();
    const pump = async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    };
    pump();
  } else {
    res.end();
  }
};

// 上游请求失败时打印请求与响应（仅本地调试，不进生产代码）
// 日志块整体 try/catch：读流/clone 失败只丢日志，绝不影响转发
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: any, init?: any) => {
  // body 必须在真实 fetch 消费前抓取：之后 clone 会抛 undici 的 TypeError: unusable
  let reqBodyText = "(none)";
  if (input instanceof Request) {
    reqBodyText = (await input.clone().text().catch(() => "(unreadable)")) as string;
  } else if (typeof init?.body === "string") {
    reqBodyText = init.body;
  }
  const resp = await realFetch(input, init);
  // !resp.ok 之外，200 但 body 是 {"error":...} 的上游也要打印（部分 provider 以 200 返回错误）
  const looksLikeError = resp.ok && /^\s*["']?error["']?\s*:/.test(await resp.clone().text().catch(() => ""));
  if (!resp.ok || looksLikeError) {
    try {
      const reqUrl = input instanceof Request ? input.url : String(input);
      const reqHeaders = input instanceof Request ? Object.fromEntries(input.headers) : init?.headers ?? {};
      const respBody = await resp.clone().text().catch(() => "(unreadable)");
      console.log(`\n[上游失败] ${resp.status} ${resp.statusText}`);
      console.log(`  请求: ${reqUrl}`);
      console.log(`  请求头: ${JSON.stringify(reqHeaders)}`);
      console.log(`  请求体: ${reqBodyText}`);
      console.log(`  响应体: ${respBody}`);
    } catch (e) {
      console.log(`[上游失败] ${resp.status} ${resp.statusText}（日志读取失败: ${String(e)}）`);
    }
  }
  return resp;
};

const s = createServer(handler);
s.listen(PORT, () => {
  console.log(`dev.ts listening on http://localhost:${PORT}`);
  console.log(`  ACCESS_API_KEY: ${env.ACCESS_API_KEY ? "set" : "not set"}`);
});
