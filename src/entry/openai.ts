import { isModelNotFound } from "../common/utils";
import { openaiError } from "../common/errors";
import { parseJsonBody } from "../common/body";
import { routeToProvider } from "../routing/router";
import { listPrefixes } from "../routing/providers";
import type { Env } from "../common/env";

// OpenAI 兼容接口 /v1/chat/completions: 校验参数、统一按前缀分流。
// model 必须形如 <prefix>/<model>, 未命中前缀(含裸模型名) → 400 列出可用前缀.
export async function handleChatCompletions(request: Request, env: Env): Promise<Response> {
  const parsed = await parseJsonBody(request, openaiError);
  if (parsed.error) return parsed.error;
  const { body } = parsed;
  try {
    const { model, messages } = body;

    // 简单的请求参数校验：model 必须是非空字符串（对象/数组是 truthy 会漏过 !model）
    if (typeof model !== "string" || !model || !messages || !Array.isArray(messages)) {
      return openaiError(400, "invalid_request_error", "model and messages are required, messages must be an array");
    }

    const routed = await routeToProvider(request, env, "openai-chat", body, openaiError);
    if (routed) return routed;

    // 无斜杠的裸模型名：只按前缀路由，裸名不在路由表内 → 400
    return openaiError(400, "invalid_request_error", `Unknown model '${model}'. Available prefixes: ${listPrefixes().join(", ")}`);
  } catch (e: any) {
    // 模型不存在 → 404（客户端报错更友好），其余兜底 500
    if (isModelNotFound(e)) {
      return openaiError(404, "invalid_request_error", `Model '${body?.model}' not found`);
    }
    return openaiError(500, "api_error", String(e?.message ?? e));
  }
}
