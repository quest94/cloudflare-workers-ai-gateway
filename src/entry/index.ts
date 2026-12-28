import { safeEqual, isModelNotFound } from "../common/utils";
import { MAX_BODY_BYTES } from "../common/constants";
import { anthropicError, openaiError } from "../common/errors";
import { MODELS_JSON } from "../models/models";
import { handleChatCompletions } from "./openai";
import { handleMessages, handleCountTokens } from "./anthropic";
import type { Env } from "../common/env";

export type { Env };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // 统一给所有响应补 CORS 头：预检之外的实际响应若缺此头，
    // 浏览器端会因同源策略读不到 body（即便请求本身是 200）
    const response = await handleRequest(request, env);
    response.headers.set("Access-Control-Allow-Origin", "*");
    return response;
  },
};

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // 健康检查：置于鉴权之前，外部拨测（uptime monitor）无需携带凭证即可探活
  if (url.pathname === "/health") {
    return new Response("OK", { status: 200 });
  }

  // Claude Code 启动探测：HEAD /api/hello 是连接预热探测（best-effort startup traffic），
  // 官方文档明确允许网关直接拒绝而不影响功能；返回 200 静默消除日志噪音。
  // 与 /health 同置于鉴权之前——探测不带凭证，配置 ACCESS_API_KEY 时先鉴权会吃 401，
  // 消音目的落空。
  if (url.pathname === "/api/hello" && request.method === "HEAD") {
    return new Response(null, { status: 200 });
  }

  // CORS 预检处理：置于鉴权之前——浏览器预检请求不会携带凭证头，
  // 若先鉴权会把所有浏览器客户端挡在门外。
  if (request.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Authorization, anthropic-beta, anthropic-version, anthropic-workspace-id, x-api-key",
        // 允许浏览器缓存预检结果一天，免去每次请求前的额外 OPTIONS 往返
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  // 基础认证检查（如果设置了 ACCESS_API_KEY）。
  // 同时接受 Authorization: Bearer（OpenAI 习惯）与 x-api-key（Anthropic 习惯，Claude Code 用后者）。
  if (env.ACCESS_API_KEY) {
    const apiKey =
      request.headers.get("Authorization")?.replace(/^Bearer\s+/, "") ??
      request.headers.get("x-api-key");
    if (!apiKey || !safeEqual(apiKey, env.ACCESS_API_KEY)) {
      // 错误格式按接口区分：/v1/messages 的客户端期待 Anthropic 错误结构
      if (url.pathname === "/v1/messages") {
        return anthropicError(401, "authentication_error", "Incorrect API key");
      }
      return openaiError(401, "invalid_request_error", "Incorrect API key");
    }
  }

  // 请求体大小上限：防恶意大 body 白耗 Worker CPU/内存。仅在声明 content-length 时拦截，
  // 缺失（chunked 无长度）时无法提前拦，属防御性兜底。
  if (request.method === "POST") {
    const len = Number(request.headers.get("content-length"));
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
      if (url.pathname === "/v1/messages") {
        return anthropicError(413, "invalid_request_error", "payload too large");
      }
      return openaiError(413, "invalid_request_error", "payload too large");
    }
  }

  // token 计数接口：Claude Code 用于精确 token 计数（/context、上下文窗口管理）。
  // 官方文档将其列为可选端点，缺失时客户端降级为字符估算、推理功能不受影响；
  // 实现它消除 404 噪音，且 /context 显示精确计数。有上游能力时透传上游，无则本地估算兜底。
  if (url.pathname === "/v1/messages/count_tokens" && request.method === "POST") {
    return handleCountTokens(request, env);
  }

  // 1. 模型列表接口 (OpenAI 兼容)
  if (url.pathname === "/v1/models" && request.method === "GET") {
    return new Response(MODELS_JSON, {
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  // 2. 文本生成接口（OpenAI 兼容）
  if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
    return handleChatCompletions(request, env);
  }

  // 3. Anthropic Messages 兼容接口（按模型分流）
  if (url.pathname === "/v1/messages" && request.method === "POST") {
    try {
      return await handleMessages(request, env);
    } catch (e: any) {
      // 模型不存在 → Anthropic 语义的 not_found_error / 404，
      // Claude Code 会显示 "model not found" 而非笼统的 "api_error"
      if (isModelNotFound(e)) {
        return anthropicError(404, "not_found_error", `model: ${e?.message ?? e}`);
      }
      // 兜底：模型不存在 / 上游内部错误等，返回 Anthropic 格式错误而非裸 500
      return anthropicError(500, "api_error", String(e.message ?? e));
    }
  }

  // 健康检查已在 handleRequest 开头（鉴权之前）处理
  // Anthropic 路径的错误用 Anthropic 格式（如 /v1/messages 的 GET 探测），
  // 其余路径沿用 OpenAI 格式
  if (url.pathname.startsWith("/v1/messages")) {
    return anthropicError(404, "not_found_error", `Not Found: ${url.pathname}`);
  }
  return openaiError(404, "invalid_request_error", `Not Found: ${url.pathname}`);
}
