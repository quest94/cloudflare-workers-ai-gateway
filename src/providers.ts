// Provider 配置：模型 ID 前缀路由到上游大模型提供商。
// 新增 provider 只改此文件（prefix / openaiBaseUrl / anthropicBaseUrl / supported_formats），不改代码。
import providers from "./providers.json";

export type RequestFormat = "openai-chat" | "anthropic-messages";

export interface Provider {
  prefix: string;
  // 上游 base URL（不含接口路径），按请求格式绑定：openai-chat 配 openaiBaseUrl，anthropic-messages 配 anthropicBaseUrl。
  // baseUrl 可含路径前缀（如 fj-189 的 /ai、volcengine 的 /api/coding/v3），router 按格式在其后追加接口路径，
  // 配置时需确认前缀与上游真实接口路径一致，否则请求会 404。
  openaiBaseUrl?: string;
  anthropicBaseUrl?: string;
  supported_formats: RequestFormat[];
  // "proxy"（默认，代理转发）| "workers-ai"（Anthropic ↔ Workers AI 双向转换，非代理）
  type?: "proxy" | "workers-ai";
  // 裸模型名（无斜杠）按此 glob 归属（* 通配，锚定整串）；仅 anthropic provider 用 claude-*
  model_match?: string;
  // 是否支持 Claude Code 分类器检查请求；默认 true，仅不支持的 provider 显式 false
  supports_classifier?: boolean;
  // 凭证环境变量名；缺省按前缀推导大写名，再缺省回退客户端请求头
  envVar?: string;
}

// 分类器兜底目标配置（classifier.fallback）
export interface ClassifierFallback {
  provider: string;
  model: string;
}

export interface ClassifierConfig {
  fallback?: ClassifierFallback;
}

export const PROVIDERS: Provider[] = providers.providers as Provider[];

// 前缀 → provider 索引：配置为静态导入，构建一次后按前缀 O(1) 查找，
// 避免请求路径上每次线性扫描（provider 增多后线性扫描会随配置规模增长）
export const PROVIDER_INDEX = new Map<string, Provider>(PROVIDERS.map((p) => [p.prefix, p]));

export const CLASSIFIER_CONFIG = providers.classifier ?? {} as ClassifierConfig;

// 按模型 ID 前缀精确匹配 provider；空 prefix 或未配置返回 undefined
export function findProvider(prefix: string): Provider | undefined {
  if (!prefix) return undefined;
  return PROVIDER_INDEX.get(prefix);
}

// 可用前缀列表，错误提示用（保持配置顺序）
export function listPrefixes(): string[] {
  return PROVIDERS.map((p) => p.prefix);
}

// glob 转锚定整串正则：claude-* → /^claude-.*$/
// glob 匹配：仅支持 * 通配（转 .*），锚定全串匹配。
// 不支持 ? 等其余 glob 语义——? 会被当正则字符原样匹配；当前配置只用 claude-*，
// 若未来需要 ? 语义需扩展转义表。
function matchGlob(pattern: string): (s: string) => boolean {
  const re = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
  return (s) => re.test(s);
}

// 模型解析：带斜杠的模型只按前缀路由（前缀未配置 → null，交调用方 400 列出可用前缀）；
// 无斜杠的模型按各 provider 的 model_match glob 匹配（保持配置顺序遍历）。
// 命中返回 provider 与去前缀后的模型名；未命中返回 null。
export function findProviderByModel(model: string): { provider: Provider; upstreamModel: string } | null {
  const idx = model.indexOf("/");
  if (idx >= 0) {
    const prefix = model.slice(0, idx);
    const upstreamModel = model.slice(idx + 1);
    if (prefix && upstreamModel) {
      const provider = PROVIDER_INDEX.get(prefix);
      if (provider) return { provider, upstreamModel };
    }
    return null; // 带斜杠但前缀未配置：不再走 model_match（glob 锚定不会误命中，语义上也是死路径）
  }
  for (const p of PROVIDERS) {
    if (p.model_match && matchGlob(p.model_match)(model)) {
      return { provider: p, upstreamModel: model };
    }
  }
  return null;
}
