import { CLASSIFIER_CONFIG, PROVIDER_INDEX, upstreamFormat, type RequestFormat, type Provider } from "./providers";
import type { Env } from "../common/env";

// 分类器请求判定：anthropic-beta 含 dangerous-tool-use-2026-09-03、body 含 safeguards、
// 或 system prompt 含安全监控特征（本机分类器 fallback 信号）——任一即触发兜底改写。
// 官方协议要求 beta 头与 safeguards 成对转发给上游 Anthropic API；客户端版本差异或
// 本机分类器 fallback 可能只发其一或都不发。网关层判定改写目标 provider，不修改请求
// 内容，body 原样透传，不破坏成对语义。

const CLASSIFIER_BETA = "dangerous-tool-use-2026-09-03";
const CLASSIFIER_PROMPT = "You are a security monitor for autonomous AI coding agents";
// 本机分类器判定只扫 system prompt 前几行，不做全提示词匹配（长 system prompt 中段
// 嵌入该文本会造成误判）；特征本身位于 system 首行，留少量余量。
const SYSTEM_SCAN_LINES = 3;

export function isClassifierRequest(request: Request, body: any): boolean {
  const beta = request.headers.get("anthropic-beta") ?? "";
  if (beta.split(",").map((s) => s.trim()).includes(CLASSIFIER_BETA)) return true;
  if (Array.isArray(body?.safeguards)) return true;
  // 本机分类器 fallback：system prompt 开头几行含安全监控特征（顶层 system 或 messages 内
  // system 消息，content 兼容 string 与 blocks 数组）即判定；只扫前几行，不对全提示词匹配。
  const textOfBlock = (b: any): string => (b?.type === "text" && typeof b.text === "string" ? b.text : "");
  const classifierInHead = (content: any): boolean => {
    const fullText = typeof content === "string" ? content : Array.isArray(content) ? content.map(textOfBlock).join("") : "";
    return fullText.split("\n").slice(0, SYSTEM_SCAN_LINES).join("\n").includes(CLASSIFIER_PROMPT);
  };
  if (typeof body?.system === "string" || Array.isArray(body?.system)) {
    if (classifierInHead(body.system)) return true;
  }
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const msg of messages) {
    if (msg?.role !== "system") continue;
    if (classifierInHead(msg.content)) return true;
  }
  return false;
}

// 分类器兜底改写：请求是分类器请求、目标 provider 禁止分类器（bans_classifier 为 true）、
// 兜底已配置时，把解析结果改写为兜底 provider/model；不满足条件返回 null（不改写，保持原 provider 转发）。
// 返回值携带兜底凭证（env 链解析，不含客户端请求头回退——前端凭证与原 provider 绑定，
// 发给兜底 provider 语义已失效）。改写前提：兜底 provider 显式配了 envVar 且能服务
// 本次入口格式（baseUrl 可解析）——否则改写后必 400，保持原 provider 转发。
export function applyClassifierFallback(
  request: Request,
  env: Env,
  body: any,
  resolved: { provider: Provider; upstreamModel: string },
  entryFormat: RequestFormat
): { provider: Provider; upstreamModel: string; apiKey?: string } | null {
  if (
    !isClassifierRequest(request, body) ||
    !resolved.provider.bans_classifier ||
    !CLASSIFIER_CONFIG.fallback
  ) {
    return null;
  }
  const fb = CLASSIFIER_CONFIG.fallback;
  const fbProvider = PROVIDER_INDEX.get(fb.provider);
  const fbFormat = fbProvider ? upstreamFormat(fbProvider, entryFormat) : null;
  const fbBaseUrl = fbFormat === "openai-chat" ? fbProvider?.openaiBaseUrl : fbProvider?.anthropicBaseUrl;
  // binding 原生格式（cloudflare-workers-ai）经 AI binding 调用，不需要 baseUrl，不因缺 baseUrl 误判不可服务
  const fbUsable = !!fbBaseUrl || fbFormat === "cloudflare-workers-ai";
  if (fbProvider?.envVar && fbUsable) {
    const fbKey = env[fbProvider.envVar] ?? env[fbProvider.prefix.toUpperCase() + "_API_KEY"];
    if (fbKey) {
      return { provider: fbProvider, upstreamModel: fb.model, apiKey: fbKey };
    }
    console.warn(
      `[classifier] fallback provider '${fb.provider}' envVar '${fbProvider.envVar}' 未解析到凭证，分类器请求原样透传`
    );
  } else if (fbProvider) {
    console.warn(
      `[classifier] fallback provider '${fb.provider}' 无法服务入口格式 '${entryFormat}'（缺 baseUrl），分类器请求原样透传`
    );
  }
  return null;
}
