import { CONNECT_TIMEOUT_MS } from "../common/constants";
import { anthropicError, openaiError } from "../common/errors";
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

// 通用上游转发：POST opts.url，连接超时兜底，响应头按风格透传。
// body 原样转发不缓冲，流式响应逐块回传。
export async function proxyToProvider(
  request: Request,
  provider: Provider,
  bodyText: string,
  opts: ProxyOptions
): Promise<Response> {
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

  const proxyReq = new Request(opts.url, {
    method: "POST",
    headers,
    body: bodyText,
  });

  // 连接阶段超时：上游正常数秒内返回响应头，超时说明上游挂死，避免 Worker 无限等待。
  // body 流式阶段不设整体超时——长生成/工具调用循环可能持续数分钟，上游自带 stall 检测，
  // 这里只兜底「连不上」。客户端断开仍会中断上游（request.signal 驱动 controller.abort）。
  const controller = new AbortController();
  let connectTimedOut = false;
  const onClientAbort = () => controller.abort();
  if (request.signal.aborted) controller.abort();
  else request.signal.addEventListener("abort", onClientAbort);
  const connectTimeout = setTimeout(() => {
    connectTimedOut = true;
    controller.abort();
  }, CONNECT_TIMEOUT_MS);

  let resp: Response;
  try {
    resp = await fetch(proxyReq, { signal: controller.signal });
  } catch (e) {
    // 提前返回 / 抛错路径才移除监听；成功路径保留，见 finally 注释
    request.signal.removeEventListener("abort", onClientAbort);
    if (connectTimedOut) {
      return errorResponseFor(opts.errorFormat ?? "anthropic-messages", 504, "api_error", `Upstream connect timeout after ${CONNECT_TIMEOUT_MS}ms`);
    }
    throw e;
  } finally {
    clearTimeout(connectTimeout);
    // 成功路径不移除 onClientAbort：fetch resolve 仅代表收到响应头，body 仍在流式传输，
    // 客户端断开必须继续通过 controller.abort() 取消上游响应体。监听挂在 request.signal
    // 上，Worker 每次请求独立 isolate，请求结束即整体销毁，不构成泄漏。
  }

  if (!resp.ok && !resp.body) {
    return errorResponseFor(opts.errorFormat ?? "anthropic-messages", 502, "api_error", `Upstream returned ${resp.status}`);
  }

  // 透传响应头：body 原样转发，流式逐块不缓冲。
  const responseHeaders = new Headers();
  const forward = ["content-type", "retry-after", "x-should-retry", "request-id"];
  for (const h of forward) {
    const v = resp.headers.get(h);
    if (v) responseHeaders.set(h, v);
  }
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
