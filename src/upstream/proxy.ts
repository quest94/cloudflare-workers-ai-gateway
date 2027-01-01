import { CONNECT_TIMEOUT_MS } from "../common/constants";
import { anthropicError, openaiError } from "../common/errors";
import { withUpstreamTimeout } from "./timeout";
import { getForwardInfo, setForwardInfo } from "../common/utils";
import type { Provider, RequestFormat } from "../routing/providers";

export interface ProxyOptions {
  // key 值由调用方从客户端请求取出后传入（网关不持有上游凭证）
  apiKey: string;
  // 上游凭证头格式：openai-chat → Authorization: Bearer，anthropic-messages → x-api-key
  authHeader: RequestFormat;
  // 上游 URL，按请求格式绑定（router 决定），anthropic-messages 格式优先用 provider.anthropicBaseUrl
  url: string;
  // Anthropic 风格上游：透传 anthropic-beta / anthropic-version / workspace-id 请求头，
  // 响应侧保留 anthropic-* 前缀头与 Expose-Headers（Claude Code 依赖）
  anthropicStyle?: boolean;
  // 网关侧错误体按前端入口格式返回（默认 anthropic-messages 形态，兼容 /v1/messages 入口）
  errorFormat?: RequestFormat;
}

function errorResponseFor(
  format: RequestFormat,
  status: number,
  type: string,
  message: string
): Response {
  return format === "openai-chat" ? openaiError(status, type, message) : anthropicError(status, type, message);
}

// 构造上游请求（每次尝试重建：Request 的 signal 由当次超时 controller 驱动，不复用）
function buildProxyRequest(
  request: Request,
  opts: ProxyOptions,
  bodyText: string,
  signal?: AbortSignal
): Request {
  const headers = new Headers();
  if (opts.authHeader === "openai-chat") {
    headers.set("Authorization", `Bearer ${opts.apiKey}`);
  } else {
    headers.set("x-api-key", opts.apiKey);
  }
  headers.set("Content-Type", "application/json");

  if (opts.anthropicStyle) {
    // 必须原样透传 anthropic-beta（与 body 中的 safeguards 字段成对，缺失则 classifier 失效）
    const beta = request.headers.get("anthropic-beta");
    if (beta) headers.set("anthropic-beta", beta);
    headers.set("anthropic-version", request.headers.get("anthropic-version") ?? "2023-06-01");
    const wsId = request.headers.get("anthropic-workspace-id");
    if (wsId) headers.set("anthropic-workspace-id", wsId);
  }
  // 日志关联头：server 直跑时由 handler 注入，随上游响应回传，供 handler 判定
  // 「[上游失败] 已打印」后跳过 [网关错误]；Worker 部署下无包装注入，上游回传该头即透传
  const traceId = request.headers.get("x-gateway-log-trace");
  if (traceId) headers.set("x-gateway-log-trace", traceId);
  // 实际转发目标（router 经旁路映射注入的真实 provider/model）：写入上游请求的旁路
  // 映射供 server.ts [上游失败] 日志读取；请求头与客户端原请求均不动
  const forwardInfo = getForwardInfo(request);
  const proxyReq = new Request(opts.url, {
    method: "POST",
    headers,
    body: bodyText,
    signal,
  });
  if (forwardInfo) setForwardInfo(proxyReq, forwardInfo);
  return proxyReq;
}

// 单次尝试：连接超时兜底 + 客户端断开透传。
// body 流式阶段不设整体超时——长生成/工具调用循环可能持续数分钟，上游自带 stall 检测，
// 这里只兜底「连不上」。客户端断开仍会中断上游（request.signal 驱动 controller.abort）。
async function fetchOnce(
  request: Request,
  proxyReq: Request,
  opts: ProxyOptions
): Promise<Response> {
  const controller = new AbortController();
  const onClientAbort = () => controller.abort();
  if (request.signal.aborted) controller.abort();
  else request.signal.addEventListener("abort", onClientAbort);
  const connectTimeout = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);

  try {
    return await fetch(proxyReq, { signal: controller.signal });
  } finally {
    clearTimeout(connectTimeout);
    // 成功路径不移除 onClientAbort：fetch resolve 仅代表收到响应头，body 仍在流式传输，
    // 客户端断开必须继续通过 controller.abort() 取消上游响应体。监听挂在 request.signal
    // 上，Worker 每次请求独立 isolate，请求结束即整体销毁，不构成泄漏。
  }
}

// 调试 / 测试钩子：请求头 x-gateway-timeout-opts 携带 JSON
// （{"scheduleMs":[5000,5000],"maxRetries":1}）覆盖超时重试参数，仅调重试节奏，
// 不影响转发内容；生产客户端不会发送，未携带时取默认值。
// 值钳制：仅滤除非法值与负数，maxRetries 设上限（默认序列序列耗尽后按差值累加、无需逐值封顶）。
const TIMEOUT_OPTS_LIMITS = { maxRetries: 120 } as const;
function parseTimeoutOpts(request: Request): { scheduleMs?: readonly number[]; maxRetries?: number } {
  const raw = request.headers.get("x-gateway-timeout-opts");
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { scheduleMs?: unknown; maxRetries?: unknown };
    const opts: { scheduleMs?: readonly number[]; maxRetries?: number } = {};
    if (Array.isArray(parsed.scheduleMs) && parsed.scheduleMs.length > 0) {
      opts.scheduleMs = parsed.scheduleMs
        .filter((v: unknown): v is number => typeof v === "number" && Number.isFinite(v))
        .map((v: number) => Math.max(v, 0));
    }
    if (typeof parsed.maxRetries === "number") opts.maxRetries = Math.min(Math.max(parsed.maxRetries, 0), TIMEOUT_OPTS_LIMITS.maxRetries);
    return opts;
  } catch {
    return {};
  }
}

// 通用上游转发：POST opts.url，超时重试（默认阈值序列 10、10、20、20、此后每次 +10s，最多重试 10 次，
// 各次窗口之和 480s），响应头按风格透传。body 原样转发不缓冲，流式响应逐块回传。
export async function proxyToProvider(
  request: Request,
  provider: Provider,
  bodyText: string,
  opts: ProxyOptions
): Promise<Response> {
  const timeoutOpts = parseTimeoutOpts(request);
  const outcome = await withUpstreamTimeout(
    (signal) => fetchOnce(request, buildProxyRequest(request, opts, bodyText, signal), opts),
    { clientSignal: request.signal, ...timeoutOpts }
  );

  if (outcome.ok) {
    return finalizeResponse(outcome.response, opts, request.headers.get("x-gateway-log-trace") ?? undefined);
  }

  // attempt 只 return Response 或抛错：失败路径必为异常（超时 abort / fetch 网络错误），
  // 故措辞用「call failed」而非「timeout」；消息用实际累计耗时（elapsedMs）而非名义总窗口；
  // 客户端断开不重试，单独点明避免误导
  const clientAborted = request.signal.aborted;
  const elapsedS = Math.round(outcome.elapsedMs / 1000);
  // 不足 1 秒的累计耗时显示 <1s，避免「after 0s」这种含糊文案
  const elapsed = elapsedS > 0 ? `${elapsedS}s` : "<1s";
  const message = clientAborted
    ? `Client disconnected during upstream call (${outcome.attempts} attempt${outcome.attempts === 1 ? "" : "s"}, aborted, no retry)`
    : `Upstream call failed after ${elapsed}, retried ${outcome.attempts - 1} times`;
  return errorResponseFor(
    opts.errorFormat ?? "anthropic-messages",
    504,
    "api_error",
    message
  );
}

// 透传响应头：body 原样转发，流式逐块不缓冲
// logTraceId 由请求头携带：上游失败已打印 [上游失败]，随响应回传供 handler 跳过 [网关错误]
function finalizeResponse(resp: Response, opts: ProxyOptions, logTraceId?: string): Response {
  if (!resp.ok && !resp.body) {
    return errorResponseFor(opts.errorFormat ?? "anthropic-messages", 502, "api_error", `Upstream returned ${resp.status}`);
  }

  const responseHeaders = new Headers();
  const forward = ["content-type", "retry-after", "x-should-retry", "request-id"];
  for (const h of forward) {
    const v = resp.headers.get(h);
    if (v) responseHeaders.set(h, v);
  }
  if (logTraceId) responseHeaders.set("x-gateway-log-trace", logTraceId);
  if (opts.anthropicStyle) {
    // 兜底转发所有 anthropic-* 响应头（含 anthropic-ratelimit-unified-*）
    for (const [k, v] of resp.headers.entries()) {
      if (k.startsWith("anthropic-") && !responseHeaders.has(k)) {
        responseHeaders.set(k, v);
      }
    }
    // 让浏览器 JS 能读到这些排障 / 限流头，否则 CORS 下对 JS 不可见。
    // Expose-Headers 不支持前缀通配符，anthropic-ratelimit-unified-* 必须显式列出
    // （Access-Control-Allow-Origin 由入口 fetch 统一补，此处不重复设置）
    responseHeaders.set(
      "Access-Control-Expose-Headers",
      "request-id, retry-after, x-should-retry, " +
        "anthropic-ratelimit-unified-requests-limit, anthropic-ratelimit-unified-requests-remaining, " +
        "anthropic-ratelimit-unified-requests-reset, anthropic-ratelimit-unified-tokens-limit, " +
        "anthropic-ratelimit-unified-tokens-remaining, anthropic-ratelimit-unified-tokens-reset"
    );
  }

  return new Response(resp.body, {
    status: resp.status,
    headers: responseHeaders,
  });
}
