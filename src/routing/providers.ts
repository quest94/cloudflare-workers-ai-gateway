// Provider 配置：模型 ID 前缀路由到上游大模型提供商。
// 新增 provider 只改此文件（prefix / openaiBaseUrl / anthropicBaseUrl / supported_formats），不改代码。
import providers from "./providers.json";

export type RequestFormat = "openai-chat" | "anthropic-messages" | "cloudflare-workers-ai";

export interface Provider {
  prefix: string;
  // 上游 base URL（不含接口路径），按请求格式绑定：openai-chat 配 openaiBaseUrl，anthropic-messages 配 anthropicBaseUrl。
  // baseUrl 可含路径前缀（如 fj-189 的 /ai、volcengine 的 /api/coding/v3），router 按格式在其后追加接口路径，
  // 配置时需确认前缀与上游真实接口路径一致，否则请求会 404。
  openaiBaseUrl?: string;
  anthropicBaseUrl?: string;
  // 上游支持的格式：cloudflare-workers-ai 为 binding 原生格式（不经 HTTP 代理）；
  // openai-chat / anthropic-messages 走 proxyToProvider 转发
  supported_formats: RequestFormat[];
  // 是否禁止 Claude Code 分类器检查请求（上游拦截分类器请求）；默认 false，仅显式 true 的 provider 禁止
  bans_classifier?: boolean;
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

// 可用前缀列表, 错误提示用(保持配置顺序)
export function listPrefixes(): string[] {
  return PROVIDERS.map((p) => p.prefix);
}

// 上游消息格式：入口格式受支持则直转（透传），否则转另一种受支持的格式。
// binding 原生格式（cloudflare-workers-ai）只可能作为唯一格式出现。
export function upstreamFormat(provider: Provider, entryFormat: RequestFormat): RequestFormat {
  if (provider.supported_formats.includes(entryFormat)) return entryFormat;
  return provider.supported_formats.find((f) => f !== entryFormat) ?? entryFormat;
}

// 模型 ID 切分：<prefix>/<upstreamModel>，无 / 返回 null
export function splitModel(model: string): { prefix: string; upstreamModel: string } | null {
  const idx = model.indexOf("/");
  if (idx < 0) return null;
  const prefix = model.slice(0, idx);
  if (!prefix) return null;
  // upstreamModel 允许为空（「前缀已配置但模型名为空」的 400 由调用方区分），
  // 仅无斜杠与前缀为空两种情况返回 null
  return { prefix, upstreamModel: model.slice(idx + 1) };
}

// 模型解析：只按前缀路由（`<prefix>/<model>`）。带斜杠但前缀未配置 → null，
// 交调用方 400 列出可用前缀；无斜杠的裸模型名同样未命中 → null → 400；
// 模型名为空（`anthropic/`）→ 同样未命中，调用方给出专门 400。
// 命中返回 provider 与去前缀后的模型名。
export function findProviderByModel(model: string): { provider: Provider; upstreamModel: string } | null {
  const split = splitModel(model);
  if (!split || !split.upstreamModel) return null;
  const provider = PROVIDER_INDEX.get(split.prefix);
  if (!provider) return null;
  return { provider, upstreamModel: split.upstreamModel };
}
