import { anthropicError } from "../common/errors";
import { parseJsonBody } from "../common/body";
import { routeToProvider } from "../routing/router";
import { estimateTokens, extractText } from "../common/utils";
import type { Env } from "../common/env";

// ===== Anthropic Messages 兼容接口：按模型 ID 分流 =====
// 均保留 anthropic-beta / safeguards 字段，使 Claude Code auto mode 的
// server-side classifier 检查可生效（不再产生额外计费）。
export async function handleMessages(request: Request, env: Env): Promise<Response> {
  // 转换分支需解析出 model 做分流。
  const parsed = await parseJsonBody(request, anthropicError);
  if (parsed.error) return parsed.error;
  const { body } = parsed;

  const model = typeof body.model === "string" ? body.model : "";
  // 透传前先校验 model：缺失或非字符串时直接 400，省一次注定失败的上游往返
  if (!model) {
    return anthropicError(400, "invalid_request_error", "model is required");
  }
  // Provider 分流：其余走透传/转换
  const routed = await routeToProvider(request, env, "anthropic-messages", body, anthropicError);
  if (routed) return routed;
  return anthropicError(400, "invalid_request_error", `model '${model}' does not match any provider`);
}

// ===== Token 计数接口 =====
// Claude Code 用于精确 token 计数（/context、上下文窗口管理）。官方文档将其列为可选端点，
// 缺失时客户端降级为字符估算、推理功能不受影响；实现它消除 404 噪音。
// 纯计数请求不上游调用（避免触发模型调用与凭证缺失导致 401）：按网关自身口径估算
// （中日韩字符约 1 token，其他字符 0.25 token），与 Workers AI 分支 usage 估算一致。
export async function handleCountTokens(request: Request, env: Env): Promise<Response> {
  const parsed = await parseJsonBody(request, anthropicError);
  if (parsed.error) return parsed.error;
  const { body } = parsed;

  const systemText = extractText(body.system);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const messagesText = messages.map((m: any) => extractText(m?.content)).join("\n");
  const inputTokens = estimateTokens(systemText + "\n" + messagesText);

  return new Response(JSON.stringify({ input_tokens: inputTokens }), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
