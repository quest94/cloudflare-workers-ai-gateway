// node-server 项目启动入口：绕过 wrangler，直接用 Node HTTP server 跑 Worker 的 fetch handler。
// 用法：npx tsx server.ts
// 被测代码只用了 Request/Response/fetch/ReadableStream（Node 18+ 原生支持）。
// handler 导出供 test/server.test.ts 直接 import 验证断开 abort 等行为；
// 顶层启动逻辑（日志包装、连接池配置、监听）包在 main 模块守卫内，import 时不执行。
import { handleRequest } from "./src/entry/index";
import type { Env } from "./src/common/env";
import { credentialHeadersOnly, logToFile, redactCredentialHeaders, resolveLogFile, toLogLine } from "./lib/log";
import { getForwardInfo } from "./src/common/utils";
import { createServer } from "node:http";
import { realpathSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Agent, setGlobalDispatcher } from "undici";

const PORT = process.env.PORT ? Number(process.env.PORT) : 8787;
if (!Number.isFinite(PORT)) {
  console.error(`无效 PORT: ${process.env.PORT}`);
  process.exit(1);
}

// .dev.vars 路径锚定脚本位置（仓库根），不依赖 cwd；
// 回退分支覆盖从其他目录启动的场景
const scriptDir = dirname(fileURLToPath(import.meta.url));
const candidates = [join(scriptDir, ".dev.vars"), join(process.cwd(), ".dev.vars")];

// 读 .dev.vars（同步，server 启动前完成）
const env: Env = {
  AI: { run: async () => { throw new Error("AI binding not available in server.ts"); } },
  WORKERS_AI_API_KEY: undefined,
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

export const handler = async (req: any, res: any) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  // 客户端断开 → abort 上游 fetch：res（ServerResponse）的 close 在底层连接断开时
  // 触发，请求体读完的正常流程不会触发；writableEnded 已置位表示响应已正常写完。
  // 用 AbortController 把断开信号透传给 Request，proxyToProvider 据此中断上游响应体消费。
  const abortController = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abortController.abort();
  });
  // Node http 的 req.body 是流，需手动读完再构造 Request
  let bodyText: string | undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      bodyText = await new Promise<string>((resolve, reject) => {
        let data = "";
        req.on("data", (c: Buffer) => (data += c.toString()));
        req.on("end", () => resolve(data));
        req.on("error", reject);
      });
    } catch {
      // 请求体流读取错误（客户端中途断开等）：handleRequest 层未拿到 Request，
      // 无法走入口错误格式，server.ts 层兜底 400（按入口路径分流 Anthropic / OpenAI 格式）
      const isAnthropicPath = url.pathname === "/v1/messages" || url.pathname === "/v1/messages/count_tokens";
      const errBody = isAnthropicPath
        ? JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Invalid request body" } })
        : JSON.stringify({ error: { message: "Invalid request body", type: "invalid_request_error" } });
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(errBody);
      return;
    }
  }
  const request = new Request(url, {
    method: req.method,
    // 日志关联 ID 随请求注入上游，响应回传后 handler 据此判定「[上游失败] 已打印」
    // → 跳过 [网关错误]，避免同一请求双份日志；上游不透传该头，无副作用
    headers: { ...req.headers, "x-gateway-log-trace": crypto.randomUUID() },
    body: bodyText,
    signal: abortController.signal,
  });
  const response = await handleRequest(request, env);
  // 网关层错误（4xx/5xx，含 Missing API key / 未知前缀等）也打印请求与响应；
  // 上游失败已由 fetchWithUpstreamLog 打印 [上游失败]（响应头带关联 ID）时跳过，避免重复
  if (response.status >= 400 && !response.headers.get("x-gateway-log-trace")) {
    try {
      const bodyObj = bodyText ? JSON.parse(bodyText) : {};
      const authHeaders = credentialHeadersOnly(req.headers);
      const respBody = await response.clone().text().catch(() => "(unreadable)");
      // 实际转发目标（router 注入的分类器兜底改写后真实 provider/model），回退客户端 model
      const forwardInfo = getForwardInfo(request) ?? bodyObj.model ?? "(missing)";
      console.log(`\n[网关错误] ${response.status}`);
      console.log(`  入口: ${req.method} ${url.pathname}`);
      console.log(`  model: ${forwardInfo}`);
      console.log(`  凭证头: ${JSON.stringify(authHeaders)}`);
      console.log(`  响应体: ${respBody}`);
    } catch {}
  }
  // 关联头仅内部判定用，不泄漏给客户端
  response.headers.delete("x-gateway-log-trace");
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
// realFetch 由调用方注入：main() 装配时绑真实 fetch，单测直接传桩驱动本函数
export async function fetchWithUpstreamLog(realFetchImpl: typeof fetch, input: any, init?: any): Promise<Response> {
  // body 必须在真实 fetch 消费前抓取：之后 clone 会抛 undici 的 TypeError: unusable
  let reqBodyText = "(none)";
  if (input instanceof Request) {
    reqBodyText = (await input.clone().text().catch(() => "(unreadable)")) as string;
  } else if (typeof init?.body === "string") {
    reqBodyText = init.body;
  }
  const resp = await realFetchImpl(input, init);
  // 流式响应（text/event-stream）不嗅探错误体：clone().text() 会缓冲整条流，破坏流式转发
  const isStream = resp.headers.get("content-type")?.includes("text/event-stream") ?? false;
  // !resp.ok 之外，200 但 body 是 {"error":...} 的上游也要打印（部分 provider 以 200 返回错误）
  // 允许 { 前缀：标准 JSON body 以 { 开头，否则本分支永不命中；
  // 收紧口径：{ 出现时必须紧跟引号或空白+引号（{"error": / { "error":），
  // {error: / { error: 等无引号形态不命中，避免纯文本错误页误判
  const looksLikeError = !isStream && resp.ok && /^\s*(\{\s*["']error["']?\s*:|["']?error["']?\s*:)/.test(await resp.clone().text().catch(() => ""));
  if (!resp.ok || looksLikeError) {
    try {
      const reqUrl = input instanceof Request ? input.url : String(input);
      // 归一化（Headers 实例 / string[][] / 普通对象）由 redactCredentialHeaders 内部处理
      const reqHeaders = redactCredentialHeaders(
        input instanceof Request ? input.headers : init?.headers ?? {}
      );
      const respBody = await resp.clone().text().catch(() => "(unreadable)");
      // 实际转发目标（router 经旁路映射注入的分类器兜底改写后真实 provider/model）
      const forwardInfo = input instanceof Request ? (getForwardInfo(input) ?? "(unknown)") : "(unknown)";
      console.log(`\n[上游失败] ${resp.status} ${resp.statusText}`);
      console.log(`  转发: ${forwardInfo}`);
      console.log(`  请求: ${reqUrl}`);
      console.log(`  请求头: ${JSON.stringify(reqHeaders)}`);
      console.log(`  请求体: ${reqBodyText}`);
      console.log(`  响应体: ${respBody}`);
    } catch (e) {
      console.log(`[上游失败] ${resp.status} ${resp.statusText}（日志读取失败: ${String(e)}）`);
    }
  }
  return resp;
}

// 顶层启动逻辑包在 main 模块守卫内：test/server.test.ts import handler 时
// 不执行监听与日志包装，仅直接跑 handler
async function main() {
  // undici 连接池：Node Server 运行时上游 fetch 的连接复用参数显式化。
  // 同一 origin 最多 64 条连接（默认 10），keep-alive 空闲 30s（默认 4s）后归还连接池，
  // 高并发请求同一 provider 时减少新建 TCP/TLS 连接开销。
  setGlobalDispatcher(new Agent({
    connections: 64,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 600_000,
    pipelining: 1,
  }));

  // 日志镜像写文件（超 10MB 轮转，保留 5 份；LOG_FILE 可覆盖路径）
  const realLog = console.log;
  const realError = console.error;
  console.log = (...args: unknown[]) => {
    const line = toLogLine(args);
    realLog(line);
    logToFile(line);
  };
  console.error = (...args: unknown[]) => {
    const line = toLogLine(args);
    realError(line);
    logToFile(line);
  };

  // 上游失败日志包装：仅在 server 直跑时装配 globalThis.fetch；
  // 单测 import handler 不进 main()，fetch 保持原样，上游由 vi.stubGlobal 打桩
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input: any, init?: any) => fetchWithUpstreamLog(realFetch, input, init);

  const s = createServer(handler);
  s.listen(PORT, () => {
    console.log(`llm-gateway 启动成功, 监听 http://localhost:${PORT}`);
    // 显式格式化（不依赖 ICU locale 数据，精简构建 Node 下 toLocaleString 会降级）
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    console.log(`  启动时间: ${stamp}`);
    console.log(`  日志文件: ${resolveLogFile()} (超 10MB 轮转, 保留 5 份)`);
    // 列出网关关心的凭证键（仅键名，不打印值）——兜底改写链路依赖这些键，缺失即静默降级
    try {
      const providers = JSON.parse(readFileSync(join(scriptDir, "src", "routing", "providers.json"), "utf-8"));
      // providers.json 中 providers 为数组；按数组遍历取 envVar
      const wanted = new Set(["WORKERS_AI_API_KEY", "ANTHROPIC_API_KEY"]);
      for (const p of (Array.isArray(providers.providers) ? providers.providers : [])) {
        if (typeof p === "object" && p && typeof (p as any).envVar === "string") wanted.add((p as any).envVar);
      }
      const configured = [...wanted].filter((k) => (env as any)[k]);
      console.log(`  已配凭证: ${configured.length ? configured.join(", ") : "(none)"}`);
    } catch (e) {
      console.log(`  已配凭证: (providers.json 读取失败: ${String(e)})`);
    }
  });
}

// 直接跑判定：argv[1] realpath 归一后与当前模块路径一致（兼容任意 cwd / 相对路径启动如
// `npx tsx ../code/server.ts`）；import 场景 argv[1] 指向测试运行器或不存在，匹配失败
function isDirectRun(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main();
}
