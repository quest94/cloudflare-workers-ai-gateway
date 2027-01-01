import { listPrefixes, findProviderByModel, splitModel, upstreamFormat, type Provider, type RequestFormat } from "./providers";
import { applyClassifierFallback } from "./classifier";
import { handleViaWorkersAI, handleMessagesViaWorkersAI, checkAccessAuth } from "../upstream/workers-ai";
import { handleHttpUpstream } from "../upstream/http-upstream";
import { setForwardInfo } from "../common/utils";
import type { Env } from "../common/env";

// Provider 分流入口：先定上游消息格式，再按格式分发处理逻辑。
export async function routeToProvider(
  request: Request,
  env: Env,
  entryFormat: RequestFormat,
  body: any,
  err: (status: number, type: string, message: string) => Response
): Promise<Response | null> {
  const model = typeof body.model === "string" ? body.model : "";
  if (!model) return null; // model 缺失交给调用方原有校验

  let resolved = findProviderByModel(model);
  if (!resolved) {
    // 带斜杠但解析失败：区分「前缀未配置」与「模型名为空」两种 400，避免排障误导
    const split = splitModel(model);
    if (split) {
      if (listPrefixes().includes(split.prefix) && !split.upstreamModel) {
        return err(400, "invalid_request_error", `Model must not be empty after prefix '${split.prefix}/'`);
      }
      return err(400, "invalid_request_error", `Unknown provider prefix '${split.prefix}'. Available: ${listPrefixes().join(", ")}`);
    }
    return null; // 无斜杠：不在路由表内，交调用方 400
  }

  // 分类器兜底改写：分类器请求命中不支持分类器的 provider 且兜底已配置时改写为兜底目标
  const fallback = applyClassifierFallback(request, env, body, resolved, entryFormat);
  const provider = (fallback ?? resolved).provider;
  const upstreamModel = (fallback ?? resolved).upstreamModel;
  const apiKeyOverride = fallback?.apiKey;

  // 日志钩子：实际转发的 provider/model 经旁路映射传给 server.ts 日志（兜底改写后客户端
  // model 与实际不符）；不写请求头，透传给上游的请求头由 proxy 构造时写入
  setForwardInfo(request, `${provider.prefix}/${upstreamModel}`);

  // 先确定上游消息格式，再按格式分发处理逻辑
  const format = upstreamFormat(provider, entryFormat);
  if (format === "cloudflare-workers-ai") {
    if (!Array.isArray(body.messages)) {
      return err(400, "invalid_request_error", "messages must be an array");
    }
    // Workers AI 分支鉴权：只收凭证字符串，不收整个 request
    const clientKey =
      request.headers.get("Authorization")?.replace(/^Bearer\s+/, "") ??
      request.headers.get("x-api-key");
    const authError = checkAccessAuth(clientKey, env, err);
    if (authError) return authError;
    return entryFormat === "openai-chat"
      ? handleViaWorkersAI(env, body)
      : handleMessagesViaWorkersAI(env, body);
  }

  // HTTP 上游（openai-chat / anthropic-messages）：委托 http-upstream.ts
  return handleHttpUpstream(request, env, provider, upstreamModel, entryFormat, format, body, err, apiKeyOverride);
}
