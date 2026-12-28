// 轻量本地启动：绕过 wrangler，直接用 Node HTTP server 跑 Worker 的 fetch handler。
// 用法：npx tsx scripts/dev.ts
// 被测代码只用了 Request/Response/fetch/ReadableStream（Node 18+ 原生支持）。
import { handleRequest } from "../src/entry/index";
import type { Env } from "../src/common/env";
import { logToFile, resolveLogFile } from "./log";
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = process.env.PORT ? Number(process.env.PORT) : 8787;
if (!Number.isFinite(PORT)) {
  console.error(`无效 PORT: ${process.env.PORT}`);
  process.exit(1);
}

// .dev.vars 路径锚定脚本位置（scripts/ 的上一级），不依赖 cwd；
// 注：从仓库根运行时两个候选路径指向同一文件，回退分支不可达，仅在从其他目录启动时生效
const scriptDir = dirname(fileURLToPath(import.meta.url));
const candidates = [join(scriptDir, "..", ".dev.vars"), join(process.cwd(), ".dev.vars")];

// 读 .dev.vars（同步，server 启动前完成）
const env: Env = {
  AI: { run: async () => { throw new Error("AI binding not available in dev.ts"); } },
  ACCESS_API_KEY: undefined,
  ANTHROPIC_API_KEY: undefined,
};
// 凭证加载：.dev.vars 文件打底（锚定脚本位置，不依赖 cwd；脚本目录未命中回退 cwd），
// process.env 同名覆盖——shell 里 export VOLCENGINE_API_KEY=... 即可，不写文件。
// process.env 仅叠加全大写键（Worker 只按名取特定键，其余键惰性无害）。
for (const varsPath of candidates) {
  if (!existsSync(varsPath)) continue;
  for (const line of readFileSync(varsPath, "utf-8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) (env as any)[m[1]] = m[2];
  }
  break;
}
for (const [k, v] of Object.entries(process.env)) {
  if (v !== undefined && /^[A-Z_]+$/.test(k)) (env as any)[k] = v;
}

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
  // set-cookie 多值头在 Node http 下是数组，Object.fromEntries 会序列化成 [object Array]，展开为多行
  const respHeaders: Record<string, string | string[]> = {};
  for (const [k, v] of response.headers) {
    if (respHeaders[k]) {
      const prev = respHeaders[k];
      respHeaders[k] = Array.isArray(prev) ? [...prev, v] : [prev, v];
    } else {
      respHeaders[k] = v;
    }
  }
  res.writeHead(response.status, respHeaders);
  const body = response.body;
  if (body) {
    const reader = body.getReader();
    // pump 异常兜底：上游流中途失败时关闭连接，否则客户端挂起
    const pump = async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      } catch (e) {
        console.error(`[流中断] ${String(e)}`);
      } finally {
        res.end();
      }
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
  // 流式响应（text/event-stream）不嗅探错误体：clone().text() 会缓冲整条流，破坏流式转发
  const isStream = resp.headers.get("content-type")?.includes("text/event-stream") ?? false;
  // !resp.ok 之外，200 但 body 是 {"error":...} 的上游也要打印（部分 provider 以 200 返回错误）
  const looksLikeError = !isStream && resp.ok && /^\s*["']?error["']?\s*:/.test(await resp.clone().text().catch(() => ""));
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

// 日志镜像写文件（超 10MB 轮转，保留 5 份；LOG_FILE 可覆盖路径）
{
  const realLog = console.log;
  const realError = console.error;
  const toLine = (args: unknown[]) =>
    args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  console.log = (...args: unknown[]) => {
    const line = toLine(args);
    realLog(line);
    logToFile(line);
  };
  console.error = (...args: unknown[]) => {
    const line = toLine(args);
    realError(line);
    logToFile(line);
  };
}

const s = createServer(handler);
s.listen(PORT, () => {
  console.log(`日志同时写入 ${resolveLogFile()}（超 10MB 轮转，保留 5 份）`);
  console.log(`dev.ts listening on http://localhost:${PORT}`);
  // 列出网关关心的凭证键（仅键名，不打印值）——兜底改写链路依赖这些键，缺失即静默降级
  try {
    const providers = JSON.parse(readFileSync(join(scriptDir, "..", "src", "routing", "providers.json"), "utf-8"));
    // providers.json 中 providers 为数组；按数组遍历取 envVar
    const wanted = new Set(["ACCESS_API_KEY", "ANTHROPIC_API_KEY"]);
    for (const p of (Array.isArray(providers.providers) ? providers.providers : [])) {
      if (typeof p === "object" && p && typeof (p as any).envVar === "string") wanted.add((p as any).envVar);
    }
    const configured = [...wanted].filter((k) => (env as any)[k]);
    console.log(`  已配凭证: ${configured.length ? configured.join(", ") : "(none)"}`);
  } catch (e) {
    console.log(`  已配凭证: (providers.json 读取失败: ${String(e)})`);
  }
});
