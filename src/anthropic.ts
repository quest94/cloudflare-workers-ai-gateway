import { genId } from "./utils";
import { anthropicError } from "./errors";
import { parseJsonBody } from "./body";
import { buildAIOptions, convertAnthropicTools, convertAnthropicToolChoice, estimateOutputTokens } from "./ai";
import { accumulateToolCalls, validToolCalls, collectFullText, streamAIAsSSE } from "./stream";
import { convertAnthropicMessages, estimatePromptTokens } from "./messages";
import { proxyToProvider } from "./proxy";
import { routeToProvider } from "./router";
import type { AccumulatedToolCall } from "./types";
import type { Env } from "./env";

// ===== Anthropic Messages 兼容接口：按模型 ID 分流 =====
// @cf/* 模型走 Workers AI 转换；其余（claude-* 等）透传到 api.anthropic.com。
// 透传分支保留 anthropic-beta / safeguards / safeguard_results，使 Claude Code
// auto mode 的 server-side classifier 检查可生效（不再产生额外计费）。
export async function handleMessages(request: Request, env: Env): Promise<Response> {
  // 透传分支需原样转发 body 文本（保留 safeguards 等所有字段），转换分支需解析出 model 做分流。
  const parsed = await parseJsonBody(request, anthropicError);
  if (parsed.error) return parsed.error;
  const { body, bodyText } = parsed;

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
  // Provider 分流：命中 provider 前缀走透传/转换，未命中（裸 claude-*）走 Anthropic 直转
  const routed = await routeToProvider(request, "anthropic-messages", body, anthropicError);
  if (routed) return routed;
  return proxyToAnthropic(request, env, bodyText);
}

// 透传到 api.anthropic.com：请求原样转发，流式响应逐块透传，不缓冲、不改写。
// 通用转发逻辑在 proxy.ts，本函数保留为薄封装（现有测试与语义入口）。
export async function proxyToAnthropic(
  request: Request,
  env: Env,
  bodyText: string
): Promise<Response> {
  const apiKey = env.ANTHROPIC_API_KEY ?? request.headers.get("x-api-key") ?? "";
  if (!apiKey) {
    return anthropicError(503, "configuration_error", "ANTHROPIC_API_KEY not set");
  }
  const url = `https://api.anthropic.com/v1/messages${new URL(request.url).search}`;
  // 仅 anthropicBaseUrl 生效（authHeader=anthropic），openaiBaseUrl 留空避免误导
  return proxyToProvider(request, {
    prefix: "anthropic",
    anthropicBaseUrl: url,
    supported_formats: ["anthropic-messages"],
  }, bodyText, {
    apiKey,
    authHeader: "anthropic",
    url,
    anthropicStyle: true,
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
        outputTokens = estimateOutputTokens(rawText, tools);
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
    const outputTokens = estimateOutputTokens(fullText, tools);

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
