import { listPrefixes, findProviderByModel, PROVIDER_INDEX, CLASSIFIER_CONFIG, type Provider, type RequestFormat } from "./providers";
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
import type { Env } from "./env";

// 模型 ID 切分：<prefix>/<upstreamModel>，无 / 返回 null
export function splitModel(model: string): { prefix: string; upstreamModel: string } | null {
  const idx = model.indexOf("/");
  if (idx < 0) return null;
  const prefix = model.slice(0, idx);
  const upstreamModel = model.slice(idx + 1);
  if (!prefix || !upstreamModel) return null;
  return { prefix, upstreamModel };
}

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

// 分类器请求判定：anthropic-beta 含 dangerous-tool-use-2026-09-03、body 含 safeguards、
// 或 system prompt 含安全监控特征（本机分类器 fallback 信号）——任一即触发兜底改写。
// 官方协议要求 beta 头与 safeguards 成对转发给上游 Anthropic API；客户端版本差异或
// 本机分类器 fallback 可能只发其一或都不发。网关层判定改写目标 provider，不修改请求
// 内容，body 原样透传，不破坏成对语义。
const CLASSIFIER_BETA = "dangerous-tool-use-2026-09-03";
const CLASSIFIER_PROMPT = "You are a security monitor for autonomous AI coding agents";

export function isClassifierRequest(request: Request, body: any): boolean {
  const beta = request.headers.get("anthropic-beta") ?? "";
  if (beta.split(",").map((s) => s.trim()).includes(CLASSIFIER_BETA)) return true;
  if (Array.isArray(body?.safeguards)) return true;
  // 本机分类器 fallback：system prompt 含安全监控特征（顶层 system 或 messages 内 system 消息，
  // content 兼容 string 与 blocks 数组）。
  // 已知取舍：用户自定义 system 恰好含该句会被误判为分类器请求并改写——改用「要求信号同时
  // 出现」会废掉本机分类器检测（其请求只带 prompt 信号），故保留单信号判定。
  const sysTextOf = (c: any): string => {
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
      return c
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("");
    }
    return "";
  };
  if (typeof body?.system === "string" || Array.isArray(body?.system)) {
    if (sysTextOf(body.system).includes(CLASSIFIER_PROMPT)) return true;
  }
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const msg of messages) {
    if (msg?.role !== "system") continue;
    if (sysTextOf(msg.content).includes(CLASSIFIER_PROMPT)) return true;
  }
  return false;
}

// Provider 分流入口：命中 provider 则透传或转换，未命中返回 null（由调用方走原有分支）。
// onWorkersAI：workers-ai 类型 provider 的 Anthropic 入口转换回调（anthropic.ts 注入，避免循环依赖）。
export async function routeToProvider(
  request: Request,
  env: Env,
  entryFormat: RequestFormat,
  body: any,
  err: (status: number, type: string, message: string) => Response,
  onWorkersAI?: (env: Env, body: any) => Promise<Response>
): Promise<Response | null> {
  let apiKeyOverride: string | undefined;
  const model = typeof body.model === "string" ? body.model : "";
  if (!model) return null; // model 缺失交给调用方原有校验

  let resolved = findProviderByModel(model);
  if (!resolved) {
    // 带斜杠但解析失败：区分「前缀未配置」与「模型名为空」两种 400，避免排障误导
    if (model.includes("/")) {
      const slashIdx = model.indexOf("/");
      const prefix = model.slice(0, slashIdx);
      const upstreamModel = model.slice(slashIdx + 1);
      if (PROVIDER_INDEX.get(prefix) && !upstreamModel) {
        return err(400, "invalid_request_error", `Model must not be empty after prefix '${prefix}/'`);
      }
      return err(400, "invalid_request_error", `Unknown provider prefix '${prefix}'. Available: ${listPrefixes().join(", ")}`);
    }
    return null; // 无斜杠且未命中 model_match → null 交调用方
  }

  // 分类器请求且目标 provider 不支持、兜底已配置 → 改写 model 按兜底 provider 重新解析。
  // 单次 if 块（无循环），改写至多发生一次——不依赖兜底 provider 的 supports_classifier
  // 默认值：即便兜底 provider 也配 false，请求也不会二次改写（改写后直接进入转发）。
  // 改写前提：兜底 provider 显式配了 envVar 且能服务本次入口格式（baseUrl 可解析）——
  // 否则改写后必 400，保持原 provider 转发；凭证解析排除客户端请求头回退——
  // 前端凭证与原 provider 绑定，发给兜底 provider 语义已失效。
  if (
    isClassifierRequest(request, body) &&
    resolved.provider.supports_classifier === false &&
    CLASSIFIER_CONFIG.fallback
  ) {
    const fb = CLASSIFIER_CONFIG.fallback;
    const fbProvider = PROVIDER_INDEX.get(fb.provider);
    const fbAuthHeader = fbProvider ? upstreamAuthHeader(fbProvider, entryFormat) : null;
    const fbBaseUrl = fbAuthHeader === "openai" ? fbProvider?.openaiBaseUrl : fbProvider?.anthropicBaseUrl;
    if (fbProvider?.envVar && fbBaseUrl) {
      const fbKey = env[fbProvider.envVar] ?? env[fbProvider.prefix.toUpperCase() + "_API_KEY"];
      if (fbKey) {
        apiKeyOverride = fbKey;
        resolved = { provider: fbProvider, upstreamModel: fb.model };
      } else {
        console.warn(
          `[classifier] fallback provider '${fb.provider}' envVar '${fbProvider.envVar}' 未解析到凭证，分类器请求原样透传`
        );
      }
    } else if (fbProvider) {
      console.warn(
        `[classifier] fallback provider '${fb.provider}' 无法服务入口格式 '${entryFormat}'（缺 baseUrl），分类器请求原样透传`
      );
    }
  }
  const provider = resolved.provider;
  const upstreamModel = resolved.upstreamModel;

  // Workers AI 转换分支：workers-ai 类型 provider 不经代理 fetch，由调用方注入的
  // onWorkersAI 回调处理（anthropic.ts 注入 Anthropic 转换，openai.ts 注入 OpenAI 转换——
  // 各入口只会被自己入口的回调调用，无需按 entryFormat 判断）
  if (provider.type === "workers-ai" && onWorkersAI) {
    if (!Array.isArray(body.messages)) {
      return err(400, "invalid_request_error", "messages must be an array");
    }
    return onWorkersAI(env, body);
  }

  const apiKey = apiKeyOverride ?? resolveApiKey(provider, request, entryFormat, env);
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
      `Provider '${provider.prefix}' does not support the '${entryFormat}' format (supported: ${provider.supported_formats.join(", ")})`
    );
  }
  const upstreamUrl = baseUrl + (authHeader === "openai" ? "/v1/chat/completions" : "/v1/messages");
  const converters = buildConverters(entryFormat, provider);

  // 上游只认裸模型名：改写为 resolved.upstreamModel（前端看到的 model 保持原样）
  const upstreamBody = { ...body, model: upstreamModel };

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

  const clientModel = model; // 前端看到的 model 保持原样
  const includeUsage = entryFormat === "openai-chat" && body.stream_options?.include_usage === true;
  if (body.stream === true) {
    // 透传上游 SSE 流（resp.body 已就绪），按前端格式重封装
    const streamResp = converters.stream(resp.body as unknown as AsyncIterable<string | Uint8Array>, clientModel, includeUsage);
    // 保留上游状态码与透传头
    const headers = new Headers();
    for (const [k, v] of resp.headers.entries()) {
      if (k === "content-type" || k === "retry-after" || k === "request-id") headers.set(k, v);
    }
    return new Response(streamResp.body, { status: resp.status, headers });
  }
  // 非流式：聚合上游 SSE 后按前端格式单发
  return converters.nonStream(resp.body as unknown as AsyncIterable<string | Uint8Array>, clientModel);
}
