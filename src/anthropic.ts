import { genId, estimateTokens } from "./utils";
import { MAX_BODY_BYTES, CONNECT_TIMEOUT_MS } from "./constants";
import { anthropicError } from "./errors";
import { buildAIOptions, convertAnthropicTools, convertAnthropicToolChoice, estimateToolTokens } from "./ai";
import { accumulateToolCalls, validToolCalls, collectFullText, streamAIAsSSE } from "./stream";
import { convertAnthropicMessages, estimatePromptTokens } from "./messages";
import type { AccumulatedToolCall } from "./stream";
import type { Env } from "./env";

// ===== Anthropic Messages 兼容接口：按模型 ID 分流 =====
// @cf/* 模型走 Workers AI 转换；其余（claude-* 等）透传到 api.anthropic.com。
// 透传分支保留 anthropic-beta / safeguards / safeguard_results，使 Claude Code
// auto mode 的 server-side classifier 检查可生效（不再产生额外计费）。
export async function handleMessages(request: Request, env: Env): Promise<Response> {
  // 读取原始 body 文本：透传分支需原样转发（保留 safeguards 等所有字段），
  // 转换分支需解析出 model 做分流。
  const bodyText = await request.text();
  // chunked 无 content-length 时前面的 content-length 拦截会漏过，这里补一道防御性检查
  if (bodyText.length > MAX_BODY_BYTES) {
    return anthropicError(413, "invalid_request_error", "payload too large");
  }
  let body: any;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return anthropicError(400, "invalid_request_error", "Invalid JSON");
  }
  // JSON.parse("null") 会返回 null 不抛错，需显式拦截非对象 body，避免下面访问属性抛 TypeError
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return anthropicError(400, "invalid_request_error", "request body must be a JSON object");
  }

  const model = typeof body.model === "string" ? body.model : "";
  // 透传前先校验 model：缺失或非字符串时直接 400，省一次注定失败的上游往返
  if (!model) {
    return anthropicError(400, "invalid_request_error", "model is required");
  }
  if (model.startsWith("@cf/")) {
    // 转换分支需要遍历 body.messages；非数组会在 for...of 抛 TypeError → 500，应 400
    if (!Array.isArray(body.messages)) {
      return anthropicError(400, "invalid_request_error", "messages must be an array");
    }
    return handleMessagesViaWorkersAI(env, body);
  }
  return proxyToAnthropic(request, env, bodyText);
}

// 透传到 api.anthropic.com：请求原样转发，流式响应逐块透传，不缓冲、不改写。
export async function proxyToAnthropic(
  request: Request,
  env: Env,
  bodyText: string
): Promise<Response> {
  if (!env.ANTHROPIC_API_KEY) {
    return anthropicError(503, "configuration_error", "ANTHROPIC_API_KEY not set");
  }

  const url = new URL(request.url);
  const targetUrl = `https://api.anthropic.com/v1/messages${url.search}`;

  const headers = new Headers();
  // 必须原样透传 anthropic-beta（与 body 中的 safeguards 字段成对，缺失则 classifier 失效）
  const beta = request.headers.get("anthropic-beta");
  if (beta) headers.set("anthropic-beta", beta);
  headers.set("anthropic-version", request.headers.get("anthropic-version") ?? "2023-06-01");
  // 网关统一凭证：覆盖客户端凭证（Anthropic 认 x-api-key 即可）
  headers.set("x-api-key", env.ANTHROPIC_API_KEY);
  headers.set("Content-Type", "application/json");
  // Claude Platform on AWS 需要
  const wsId = request.headers.get("anthropic-workspace-id");
  if (wsId) headers.set("anthropic-workspace-id", wsId);

  const proxyReq = new Request(targetUrl, {
    method: "POST",
    headers,
    body: bodyText,
  });

  // 连接阶段超时：Anthropic 正常数秒内返回响应头，超时说明上游挂死，避免 Worker 无限等待。
  // body 流式阶段不设整体超时——长生成/工具调用循环可能持续数分钟，上游自带 stall 检测，
  // 这里只兜底「连不上」。客户端断开仍会中断上游（request.signal 驱动 controller.abort）。
  const controller = new AbortController();
  let connectTimedOut = false;
  const onClientAbort = () => controller.abort();
  if (request.signal.aborted) controller.abort();
  else request.signal.addEventListener("abort", onClientAbort);
  const connectTimeout = setTimeout(() => {
    connectTimedOut = true;
    controller.abort();
  }, CONNECT_TIMEOUT_MS);

  let resp: Response;
  try {
    resp = await fetch(proxyReq, { signal: controller.signal });
  } catch (e) {
    // 提前返回 / 抛错路径才移除监听；成功路径保留，见 finally 注释
    request.signal.removeEventListener("abort", onClientAbort);
    if (connectTimedOut) {
      return anthropicError(504, "api_error", `Anthropic upstream connect timeout after ${CONNECT_TIMEOUT_MS}ms`);
    }
    throw e;
  } finally {
    clearTimeout(connectTimeout);
    // 成功路径不移除 onClientAbort：fetch resolve 仅代表收到响应头，body 仍在流式传输，
    // 客户端断开必须继续通过 controller.abort() 取消上游响应体。监听挂在 request.signal
    // 上，Worker 每次请求独立 isolate，请求结束即整体销毁，不构成泄漏。
  }

  if (!resp.ok && !resp.body) {
    // 拿不到响应体时避免空 200 兜底（正常不会发生，防御性）
    return anthropicError(502, "api_error", `Anthropic upstream returned ${resp.status}`);
  }

  // 透传响应：body（含 safeguard_results）原样转发，流式逐块不缓冲；
  // 保留 Claude Code 依赖的响应头（stall 检测 / 重试 / 用量展示）。
  const responseHeaders = new Headers();
  // request-id 供客户端排障查日志用，与重试/限流头一并透传
  const forward = ["content-type", "retry-after", "x-should-retry", "request-id"];
  for (const h of forward) {
    const v = resp.headers.get(h);
    if (v) responseHeaders.set(h, v);
  }
  // 兜底转发所有 anthropic-* 响应头（含 anthropic-ratelimit-unified-*）
  for (const [k, v] of resp.headers.entries()) {
    if (k.startsWith("anthropic-") && !responseHeaders.has(k)) {
      responseHeaders.set(k, v);
    }
  }
  // 让浏览器 JS 能读到这些排障 / 限流头，否则 CORS 下对 JS 不可见。
  // Expose-Headers 不支持前缀通配符，anthropic-ratelimit-unified-* 必须显式列出
  // （Access-Control-Allow-Origin 由入口 fetch 统一补，此处不重复设置）
  responseHeaders.set("Access-Control-Expose-Headers",
    "request-id, retry-after, x-should-retry, " +
    "anthropic-ratelimit-unified-requests-limit, anthropic-ratelimit-unified-requests-remaining, " +
    "anthropic-ratelimit-unified-requests-reset, anthropic-ratelimit-unified-tokens-limit, " +
    "anthropic-ratelimit-unified-tokens-remaining, anthropic-ratelimit-unified-tokens-reset");

  return new Response(resp.body, {
    status: resp.status,
    headers: responseHeaders,
  });
}

// Workers AI 转换分支：把 Anthropic Messages 请求转成 Workers AI 调用，
// 再把 Workers AI 的 SSE 输出转回 Anthropic Messages 格式（流式 / 非流式）。
export async function handleMessagesViaWorkersAI(env: Env, body: any): Promise<Response> {
  const model = body.model as string;
  const stream = body.stream === true;

  // Anthropic 格式 → Workers AI 的 {role, content} 形态（含 system）
  const aiMessages = convertAnthropicMessages(body);
  const promptTokens = estimatePromptTokens(aiMessages);

  // 过滤后消息为空（messages: [] 或无 system）时，下游 Workers AI 会报 500，应 400
  if (!aiMessages.length) {
    return anthropicError(400, "invalid_request_error", "messages must not be empty");
  }

  const aiOptions = buildAIOptions(
    body,
    aiMessages,
    // tools/tool_choice 从 Anthropic 格式转成 Workers AI 兼容格式；无有效工具时传 undefined
    {
      tools: convertAnthropicTools(body.tools),
      tool_choice: convertAnthropicToolChoice(body.tool_choice),
    }
  );

  // 始终流式接收 Workers AI，再按客户端需求转换
  // @ts-ignore
  const aiResponse = await env.AI.run(model, aiOptions);

  const messageId = genId("msg");

  if (stream) {
    let outputTokens = 0;
    // 累积原始文本，收尾一次性估算 token：逐段 ceil 会系统性高估（每段不足 4 字符也 ceil 到 1）
    let rawText = "";
    // 工具调用按流式增量累积，收尾时整段转成 Anthropic tool_use block
    const toolCallStore: AccumulatedToolCall[] = [];
    // text block 延迟到首个文本到达才发，纯 tool_use 响应不残留空 text block
    let textBlockStarted = false;
    const sse = (send: (data: string) => void, event: string, data2: any) =>
      send(`event: ${event}\ndata: ${JSON.stringify(data2)}\n\n`);
    return streamAIAsSSE(aiResponse as unknown as AsyncIterable<string | Uint8Array>, {
      heartbeat: (send) => send(`event: ping\ndata: {"type":"ping"}\n\n`),
      onStart: (send) => {
        sse(send, "message_start", {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: promptTokens, output_tokens: 0 },
          },
        });
      },
      onText: (text, send) => {
        if (!textBlockStarted) {
          // 延迟到首个文本到达才发 text block：纯 tool_use 响应不残留空 text block
          sse(send, "content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          });
          textBlockStarted = true;
        }
        rawText += text;
        sse(send, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        });
      },
      onToolCalls: (toolCalls) => {
        // 静默累积：工具调用作为后续 content block 在 onDone 中补发
        accumulateToolCalls(toolCallStore, toolCalls);
      },
      onDone: (send) => {
        const tools = validToolCalls(toolCallStore);
        // 工具调用 token 只按最终累积结果计一次，增量重发形态下逐段累加会重复计数；
        // 文本 token 也按完整文本一次性估算，避免逐段 ceil 高估
        outputTokens = estimateTokens(rawText) + estimateToolTokens(tools);
        if (textBlockStarted) {
          sse(send, "content_block_stop", { type: "content_block_stop", index: 0 });
        } else if (!tools.length) {
          // 全程无文本也无工具调用：协议要求 content 至少一个块，补空 text block
          sse(send, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          sse(send, "content_block_stop", { type: "content_block_stop", index: 0 });
        }
        if (tools.length) {
          // 有工具调用时 stop_reason 按协议应为 tool_use；
          // 无文本时 tool_use 独占 index 0，有文本时从 index 1 续排
          const baseIndex = textBlockStarted ? 1 : 0;
          tools.forEach((t, i) => {
            sse(send, "content_block_start", {
              type: "content_block_start",
              index: baseIndex + i,
              content_block: { type: "tool_use", id: t.id || genId("toolu"), name: t.name, input: {} },
            });
            sse(send, "content_block_delta", {
              type: "content_block_delta",
              index: baseIndex + i,
              delta: { type: "input_json_delta", partial_json: t.arguments },
            });
            sse(send, "content_block_stop", { type: "content_block_stop", index: baseIndex + i });
          });
        }
        sse(send, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: tools.length ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: outputTokens },
        });
        sse(send, "message_stop", { type: "message_stop" });
      },
      onError: (e, send) => {
        send(`event: error\ndata: ${JSON.stringify({
          type: "error",
          error: { type: "internal_error", message: String(e?.message ?? e) },
        })}\n\n`);
      },
    });
  } else {
    const { text: fullText, toolCalls: tools } = await collectFullText(
      aiResponse as unknown as AsyncIterable<string | Uint8Array>
    );
    const outputTokens = estimateTokens(fullText) + estimateToolTokens(tools);

    // 文本在前，工具调用 block 在后；有工具调用时 stop_reason = "tool_use"。
    // 空文本且无工具调用时也保留空 text block——Anthropic 协议要求 content 至少一个块
    const content: any[] = [];
    if (fullText || !tools.length) content.push({ type: "text", text: fullText });
    for (const t of tools) {
      let input: unknown = {};
      try {
        input = t.arguments ? JSON.parse(t.arguments) : {};
      } catch {
        input = { _raw_arguments: t.arguments };
      }
      content.push({ type: "tool_use", id: t.id || genId("toolu"), name: t.name, input });
    }

    const responseData = {
      id: messageId,
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: tools.length ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: promptTokens, output_tokens: outputTokens },
    };
    return new Response(JSON.stringify(responseData), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  }
}
