import { genId, isModelNotFound, estimateTokens } from "./utils";
import { MAX_BODY_BYTES } from "./constants";
import { openaiError } from "./errors";
import { buildAIOptions, estimateToolTokens } from "./ai";
import { accumulateToolCalls, validToolCalls, collectFullText, streamAIAsSSE } from "./stream";
import type { AccumulatedToolCall } from "./stream";
import { convertOpenAIMessages, estimatePromptTokens } from "./messages";
import type { Env } from "./env";

// OpenAI 兼容接口 /v1/chat/completions：校验参数、转成 Workers AI 调用，
// 再把 Workers AI 的 SSE 输出按 stream 重新封装为 OpenAI 格式。
export async function handleChatCompletions(request: Request, env: Env): Promise<Response> {
  let body: any;
  const bodyText = await request.text();
  // chunked 无 content-length 时前面的 content-length 拦截会漏过，这里补一道：
  // 文本已读入内存，但能省掉后续 JSON.parse 与 AI.run 的 CPU。length 是 UTF-16 码元数，
  // 对中文会低估 3 倍，但对超大 body 拦截仍有效（主防线是 content-length）。
  if (bodyText.length > MAX_BODY_BYTES) {
    return openaiError(413, "invalid_request_error", "payload too large");
  }
  try {
    body = JSON.parse(bodyText);
  } catch {
    // 坏 JSON 是客户端问题，应 400 而非 500
    return openaiError(400, "invalid_request_error", "Invalid JSON");
  }
  // request.json() 对 "null" 返回 null 不抛错，解构 null 会抛 TypeError → 500，应 400
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return openaiError(400, "invalid_request_error", "request body must be a JSON object");
  }
  try {
    const { model, messages, stream = false, stream_options } = body;

    // 简单的请求参数校验：model 必须是非空字符串（对象/数组是 truthy 会漏过 !model）
    if (typeof model !== "string" || !model || !messages || !Array.isArray(messages)) {
      return openaiError(400, "invalid_request_error", "model and messages are required, messages must be an array");
    }

    // 检查是否需要返回 usage
    const includeUsage = stream_options?.include_usage === true;

    // 转成 Workers AI 的 {role, content} 形态，同时过滤脏消息
    const aiMessages = convertOpenAIMessages(messages);
    const promptTokens = estimatePromptTokens(aiMessages);

    // 过滤后消息为空（messages: [] 或全为非法元素）时，下游 Workers AI 会报 500，应 400
    if (!aiMessages.length) {
      return openaiError(400, "invalid_request_error", "messages must not be empty");
    }

    // 透传采样参数与 tools（buildAIOptions 内部有值才带）；
    // OpenAI tools 格式正是 Workers AI / vLLM 期望的格式，直接透传
    const aiOptions = buildAIOptions(body, aiMessages, {
      tools: Array.isArray(body.tools) && body.tools.length ? body.tools : undefined,
      // OpenAI 的 tool_choice 语义与 Workers AI / vLLM 一致（auto / none / required / 具名），直接透传
      tool_choice: body.tool_choice,
    });

    // 执行 Workers AI 推理（始终开启流式接收，前端按需处理）
    // @ts-ignore
    const aiResponse = await env.AI.run(model, aiOptions);

    if (stream) {
      // ===== 流式响应分支 =====
      // 同一次 completion 的所有 chunk 共享同一个 id（OpenAI 规范）
      const completionId = genId("chatcmpl");
      const created = Math.floor(Date.now() / 1000);

      // OpenAI chunk 构造：统一 id/created/model，只有 delta 与 finish_reason 变化
      const chunk = (delta: Record<string, unknown>, finishReason: string | null, usage?: any) =>
        `data: ${JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: usage
            ? []
            : [{ index: 0, delta, finish_reason: finishReason }],
          ...(usage ? { usage } : {}),
        })}\n\n`;

      let completionTokens = 0;
      // 累积原始文本，收尾一次性估算 token：逐段 ceil 会系统性高估
      let rawText = "";
      // 工具调用按流式增量累积，收尾时整段以 finish_reason:"tool_calls" 输出
      const toolCallStore: AccumulatedToolCall[] = [];

      return streamAIAsSSE(aiResponse as unknown as AsyncIterable<string | Uint8Array>, {
        // OpenAI 心跳用 SSE 注释行，客户端自动忽略
        heartbeat: (send) => send(`: heartbeat\n\n`),
        onStart: (send) => send(chunk({ role: "assistant", content: "" }, null)),
        onText: (text, send) => {
          rawText += text;
          send(chunk({ content: text }, null));
        },
        onToolCalls: (toolCalls, send) => {
          // 转成 OpenAI 增量格式直接下发，槽位序号兜底补上（客户端 SDK 靠它累积多个调用）
          const slots = accumulateToolCalls(toolCallStore, toolCalls);
          send(chunk({
            tool_calls: toolCalls.map((tc: any, i: number) => {
              const slot = slots[i] ?? i;
              const fn = tc?.function;
              return {
                index: slot,
                // vLLM 形态的增量可能不带 id，从累积槽位取回补的稳定 id，
                // 客户端 SDK 靠 id 归并同一调用的多个增量，undefined 会导致归并错误/丢失
                id: toolCallStore[slot]?.id ?? tc?.id ?? genId("call"),
                type: "function",
                // 增量形态后续片段只带 arguments、不带 name，从槽位兜底，避免后续块缺 name
                function: { name: fn?.name ?? toolCallStore[slot]?.name, arguments: fn?.arguments },
              };
            }),
          }, null));
        },
        onDone: (send) => {
          const tools = validToolCalls(toolCallStore);
          // 工具调用 token 只按最终累积结果计一次，增量重发形态下逐段累加会重复计数；
          // 文本 token 也按完整文本一次性估算，避免逐段 ceil 高估
          completionTokens = estimateTokens(rawText) + estimateToolTokens(tools);
          // 无论是否请求 usage，都先发一个明确的收尾块（工具调用则以 tool_calls 结束）
          send(chunk({}, tools.length ? "tool_calls" : "stop"));
          // 根据客户端是否请求 include_usage，发送 usage 收尾块
          if (includeUsage) {
            send(
              chunk({}, tools.length ? "tool_calls" : "stop", {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: promptTokens + completionTokens,
              })
            );
          }
          // 发送结束标记
          send(`data: [DONE]\n\n`);
        },
        onError: (e, send) => {
          // 与非流式 errorResponse 对齐：error 应为对象，部分 SDK 按 error.message 取，字符串会让其报错
          send(`data: ${JSON.stringify({ error: { message: String(e?.message ?? e), type: "api_error" } })}\n\n`);
        },
      });
    } else {
      // ===== 非流式响应分支 =====
      const { text: fullText, toolCalls: tools } = await collectFullText(
        aiResponse as unknown as AsyncIterable<string | Uint8Array>
      );

      const completionTokens = estimateTokens(fullText) + estimateToolTokens(tools);

      const responseData = {
        id: genId("chatcmpl"),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              // 无工具调用时 content 按规范应为字符串（可空串）；仅工具调用时允许 null
              content: fullText || (tools.length ? null : ""),
              // 有工具调用时按规范补 tool_calls 数组，content 允许为 null
              ...(tools.length
                ? {
                    tool_calls: tools.map((t, i) => ({
                      id: t.id || genId("call"),
                      type: "function",
                      index: i,
                      function: { name: t.name, arguments: t.arguments || "{}" },
                    })),
                  }
                : {}),
              },
            finish_reason: tools.length ? "tool_calls" : "stop",
          },
        ],
      };

      return new Response(JSON.stringify(responseData), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    } catch (e: any) {
      // 模型不存在 → 404（客户端报错更友好），其余兜底 500
      if (isModelNotFound(e)) {
        return openaiError(404, "invalid_request_error", `Model '${body?.model}' not found`);
      }
      return openaiError(500, "api_error", String(e?.message ?? e));
    }
}
