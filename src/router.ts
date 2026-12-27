import { findProvider, listPrefixes, type Provider, type RequestFormat } from "./providers";
import { proxyToProvider } from "./proxy";
import {
  openaiChatToAnthropic,
  anthropicToOpenAIChat,
} from "./convert";
import {
  streamAnthropicAsOpenAIChunks,
  streamOpenAIAsAnthropicEvents,
  collectUpstream,
  upstreamOpenAIAsAnthropic,
  upstreamAnthropicAsOpenAI,
} from "./response";

// 模型 ID 切分：<prefix>/<upstreamModel>，无 / 返回 null
export function splitModel(model: string): { prefix: string; upstreamModel: string } | null {
  const idx = model.indexOf("/");
  if (idx < 0) return null;
  const prefix = model.slice(0, idx);
  const upstreamModel = model.slice(idx + 1);
  if (!prefix || !upstreamModel) return null;
  return { prefix, upstreamModel };
}

// 从客户端请求按入口格式取凭证。
// 两种入口都同时接受 Authorization: Bearer 与 x-api-key（与 index.ts 网关鉴权一致），
// Anthropic 生态客户端习惯 x-api-key，部分客户端/代理只发 Bearer。
function extractApiKey(request: Request, entryFormat: RequestFormat): string | undefined {
  const bearer = request.headers.get("Authorization")?.replace(/^Bearer\s+/, "");
  const xKey = request.headers.get("x-api-key");
  const key = entryFormat === "openai-chat" ? bearer ?? xKey : xKey ?? bearer;
  return key || undefined;
}

// 上游凭证头格式：优先按 provider 支持的格式（透传分支），
// 转换分支按 provider 支持的另一种格式（转换后 body 按该格式发）
function upstreamAuthHeader(provider: Provider, entryFormat: RequestFormat): "openai" | "anthropic" {
  if (provider.supported_formats.includes(entryFormat)) return entryFormat === "openai-chat" ? "openai" : "anthropic";
  // 转换分支：provider 支持另一种格式
  return provider.supported_formats.includes("openai-chat") ? "openai" : "anthropic";
}

// 入口格式 → 上游 body 转换器 + 响应转换器
function buildConverters(entryFormat: RequestFormat, provider: Provider) {
  // 入口格式受支持时直转（透传）；仅当入口格式不受支持时才转换到另一种格式。
  // 双格式 provider（deepseek、volcengine）不再被强制转换——此前 find(f => f !== entryFormat)
  // 总能找到另一种格式，导致「入口支持 openai 却把 body 转成 Anthropic 格式发到 OpenAI URL」
  const targetFormat: RequestFormat = provider.supported_formats.includes(entryFormat)
    ? entryFormat
    : provider.supported_formats.find((f) => f !== entryFormat) ?? entryFormat;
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

// Provider 分流入口：命中 provider 则透传或转换，未命中返回 null（由调用方走原有分支）
export async function routeToProvider(
  request: Request,
  entryFormat: RequestFormat,
  body: any,
  err: (status: number, type: string, message: string) => Response
): Promise<Response | null> {
  const model = typeof body.model === "string" ? body.model : "";
  if (!model) return null; // model 缺失交给调用方原有校验
  const split = splitModel(model);
  if (!split) return null; // 无斜杠（如 claude-*）走原有分支
  // @cf/* 走 Workers AI 转换分支，不路由到 provider
  if (split.prefix === "@cf") return null;

  const provider = findProvider(split.prefix);
  if (!provider) {
    return err(400, "invalid_request_error", `Unknown provider prefix '${split.prefix.replace(/['\\]/g, "\\$&")}'. Available: ${listPrefixes().join(", ")}`);
  }

  const apiKey = extractApiKey(request, entryFormat);
  if (!apiKey) {
    return err(401, "authentication_error", "Missing API key");
  }

  const authHeader = upstreamAuthHeader(provider, entryFormat);
  // 上游 URL 按请求格式绑定：baseUrl 上只配 base（去接口后缀），路径按格式拼接
  const baseUrl = authHeader === "openai" ? provider.openaiBaseUrl : provider.anthropicBaseUrl;
  if (!baseUrl) {
    // 错误信息列出 provider 实际支持的格式与本次请求入口格式，便于客户端排查
    return err(
      400,
      "invalid_request_error",
      `Provider '${split.prefix}' does not support the '${entryFormat}' format (supported: ${provider.supported_formats.join(", ")})`
    );
  }
  const upstreamUrl = baseUrl + (authHeader === "openai" ? "/v1/chat/completions" : "/v1/messages");
  const converters = buildConverters(entryFormat, provider);

  // 上游只认裸模型名：改写为 split.upstreamModel（前端看到的 model 保持带前缀原样）
  const upstreamBody = { ...body, model: split.upstreamModel };

  if (!converters) {
    // 同格式直转：body 转发（model 已去前缀）
    return proxyToProvider(request, provider, JSON.stringify(upstreamBody), {
      apiKey,
      authHeader,
      url: upstreamUrl,
      anthropicStyle: authHeader === "anthropic",
      errorFormat: entryFormat === "openai-chat" ? "openai" : "anthropic",
    });
  }

  // 转换分支：转换 body 后转发，响应按前端格式转换
  const convertedBody = converters.convertBody(upstreamBody);
  const convertedText = JSON.stringify(convertedBody);
  const resp = await proxyToProvider(request, provider, convertedText, {
    apiKey,
    authHeader,
    url: upstreamUrl,
    anthropicStyle: authHeader === "anthropic",
    errorFormat: entryFormat === "openai-chat" ? "openai" : "anthropic",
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
    return err(resp.status, upstreamType, text || `Upstream returned ${resp.status}`);
  }

  const upstreamModel = model; // 前端看到的 model 保持原样
  const includeUsage = entryFormat === "openai-chat" && body.stream_options?.include_usage === true;
  if (body.stream === true) {
    // 透传上游 SSE 流（resp.body 已就绪），按前端格式重封装
    const streamResp = converters.stream(resp.body as unknown as AsyncIterable<string | Uint8Array>, upstreamModel, includeUsage);
    // 保留上游状态码与透传头
    const headers = new Headers();
    for (const [k, v] of resp.headers.entries()) {
      if (k === "content-type" || k === "retry-after" || k === "request-id") headers.set(k, v);
    }
    return new Response(streamResp.body, { status: resp.status, headers });
  }
  // 非流式：聚合上游 SSE 后按前端格式单发
  return converters.nonStream(resp.body as unknown as AsyncIterable<string | Uint8Array>, upstreamModel);
}
