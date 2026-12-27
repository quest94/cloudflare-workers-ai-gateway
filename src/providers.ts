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
}

export const PROVIDERS: Provider[] = providers.providers as Provider[];

// 前缀 → provider 索引：配置为静态导入，构建一次后按前缀 O(1) 查找，
// 避免请求路径上每次线性扫描（provider 增多后线性扫描会随配置规模增长）
const PROVIDER_INDEX = new Map<string, Provider>(PROVIDERS.map((p) => [p.prefix, p]));

// 按模型 ID 前缀精确匹配 provider；空 prefix 或未配置返回 undefined
export function findProvider(prefix: string): Provider | undefined {
  if (!prefix) return undefined;
  return PROVIDER_INDEX.get(prefix);
}

// 可用前缀列表，错误提示用（保持配置顺序）
export function listPrefixes(): string[] {
  return PROVIDERS.map((p) => p.prefix);
}
