import { proxyToProvider } from "./proxy";
import { openaiChatToAnthropic, anthropicToOpenAIChat } from "./convert";
import {
  streamAnthropicAsOpenAIChunks,
  streamOpenAIAsAnthropicEvents,
  collectUpstream,
  upstreamOpenAIAsAnthropic,
  upstreamAnthropicAsOpenAI,
} from "./response";
import type { Provider, RequestFormat } from "../routing/providers";
import type { Env } from "../common/env";

// ===== HTTP 上游格式（openai-chat / anthropic-messages）的处理逻辑 =====

// 凭证链：provider.envVar → 前缀推导大写名 → 客户端请求头（按入口格式取）。
// 网关不持有上游 key，envVar 是运维显式声明的例外通道（如 ANTHROPIC_API_KEY）。
export function resolveApiKey(
  provider: Provider,
  request: Request,
  entryFormat: RequestFormat,
  env: Env
): string | undefined {
  const envKey = provider.envVar ? env[provider.envVar] : undefined;
  if (envKey) return envKey;
  const derived = env[provider.prefix.toUpperCase() + "_API_KEY"];
  if (derived) return derived;
  const bearer = request.headers.get("Authorization")?.replace(/^Bearer\s+/, "");
  const xKey = request.headers.get("x-api-key");
  const key = entryFormat === "openai-chat" ? bearer ?? xKey : xKey ?? bearer;
  return key || undefined;
}

// 入口格式 + 上游格式 → 上游 body 转换器 + 响应转换器（同格式返回 null，走透传）
function buildConverters(entryFormat: RequestFormat, targetFormat: RequestFormat) {
  if (entryFormat === "openai-chat" && targetFormat === "anthropic-messages") {
    return {
      convertBody: openaiChatToAnthropic,
      stream: (upstream: AsyncIterable<string | Uint8Array>, model: string, includeUsage?: boolean) =>
        streamAnthropicAsOpenAIChunks(upstream, { model, includeUsage }),
      nonStream: async (upstream: AsyncIterable<string | Uint8Array>, model: string) => {
        const collected = await collectUpstream(upstream);
        return upstreamAnthropicAsOpenAI(collected, { model });
      },
    };
  }
  if (entryFormat === "anthropic-messages" && targetFormat === "openai-chat") {
    return {
      convertBody: anthropicToOpenAIChat,
      stream: (upstream: AsyncIterable<string | Uint8Array>, model: string) =>
        streamOpenAIAsAnthropicEvents(upstream, { model }),
      nonStream: async (upstream: AsyncIterable<string | Uint8Array>, model: string) => {
        const collected = await collectUpstream(upstream);
        return upstreamOpenAIAsAnthropic(collected, { model });
      },
    };
  }
  return null; // 同格式，走透传
}

// HTTP 上游处理：凭证解析 → URL 绑定 → 直转（透传）或转换后转发 → 响应按前端格式转换。
export async function handleHttpUpstream(
  request: Request,
  env: Env,
  provider: Provider,
  upstreamModel: string,
  entryFormat: RequestFormat,
  format: RequestFormat,
  body: any,
  err: (status: number, type: string, message: string) => Response,
  apiKeyOverride?: string
): Promise<Response> {
  const apiKey = apiKeyOverride ?? resolveApiKey(provider, request, entryFormat, env);
  if (!apiKey) {
    return err(401, "authentication_error", "Missing API key");
  }

  // 上游 URL 按消息格式绑定：openai-chat 配 openaiBaseUrl，anthropic-messages 配 anthropicBaseUrl
  const baseUrl = format === "openai-chat" ? provider.openaiBaseUrl : provider.anthropicBaseUrl;
  if (!baseUrl) {
    // 错误信息列出 provider 实际支持的格式与本次请求入口格式，便于客户端排查
    return err(
      400,
      "invalid_request_error",
      `Provider '${provider.prefix}' does not support the '${entryFormat}' format (supported: ${provider.supported_formats.join(", ")})`
    );
  }
  const upstreamUrl = baseUrl + (format === "openai-chat" ? "/v1/chat/completions" : "/v1/messages");
  const converters = buildConverters(entryFormat, format);
  // 日志关联头：[上游失败] 已打印时随响应回传，handler 据此跳过 [网关错误]
  const logTraceId = request.headers.get("x-gateway-log-trace") ?? undefined;

  // 上游只认裸模型名：改写为 upstreamModel（前端看到的 model 保持原样）
  const upstreamBody = { ...body, model: upstreamModel };

  if (!converters) {
    // 同格式直转：body 转发（model 已去前缀）
    return proxyToProvider(request, provider, JSON.stringify(upstreamBody), {
      apiKey,
      authHeader: format,
      url: upstreamUrl,
      anthropicStyle: format === "anthropic-messages",
      errorFormat: entryFormat,
    });
  }

  // 转换分支：转换 body 后转发，响应按前端格式转换
  // 强制上游 stream:true：上游对 stream:false 返回单行 JSON，SSE 聚合路径
  // （collectUpstream/parseDataLines）对其无事件命中会输出空内容；统一以流式取
  // 上游再按客户端 stream 聚合/透传，JSON 响应形态不再进入本路径
  const convertedBody = converters.convertBody(upstreamBody);
  convertedBody.stream = true;
  const convertedText = JSON.stringify(convertedBody);
  const resp = await proxyToProvider(request, provider, convertedText, {
    apiKey,
    authHeader: format,
    url: upstreamUrl,
    anthropicStyle: format === "anthropic-messages",
    errorFormat: entryFormat,
  });

  if (!resp.ok || !resp.body) {
    // 上游错误按前端入口格式返回；优先保留上游原始 error type（如 invalid_request_error），
    // 压平为 api_error 会丢失客户端排障信息
    const text = await resp.text().catch(() => "");
    let upstreamType = "api_error";
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error?.type) upstreamType = parsed.error.type;
      else if (parsed?.type) upstreamType = parsed.type;
    } catch {}
    const errResp = err(resp.status, upstreamType, text || `Upstream returned ${resp.status}`);
    if (logTraceId) errResp.headers.set("x-gateway-log-trace", logTraceId);
    return errResp;
  }

  const clientModel = body.model; // 前端看到的 model 保持原样
  const includeUsage = entryFormat === "openai-chat" && body.stream_options?.include_usage === true;
  if (body.stream === true) {
    // 透传上游 SSE 流（resp.body 已就绪），按前端格式重封装
    const streamResp = converters.stream(resp.body as unknown as AsyncIterable<string | Uint8Array>, clientModel, includeUsage);
    // 保留上游状态码与透传头
    const headers = new Headers();
    for (const [k, v] of resp.headers.entries()) {
      if (k === "content-type" || k === "retry-after" || k === "request-id") headers.set(k, v);
    }
    if (logTraceId) headers.set("x-gateway-log-trace", logTraceId);
    return new Response(streamResp.body, { status: resp.status, headers });
  }
  // 非流式：聚合上游 SSE 后按前端格式单发
  const nonStreamResp = await converters.nonStream(resp.body as unknown as AsyncIterable<string | Uint8Array>, clientModel);
  if (logTraceId) nonStreamResp.headers.set("x-gateway-log-trace", logTraceId);
  return nonStreamResp;
}
