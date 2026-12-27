import { genId, isModelNotFound } from "./utils";
import { openaiError } from "./errors";
import { parseJsonBody } from "./body";
import { buildAIOptions, estimateOutputTokens } from "./ai";
import { accumulateToolCalls, validToolCalls, collectFullText, streamAIAsSSE } from "./stream";
import { convertOpenAIMessages, estimatePromptTokens } from "./messages";
import { routeToProvider } from "./router";
import type { AccumulatedToolCall } from "./types";
import type { Env } from "./env";

// Workers AI 转换分支（OpenAI 入口）：@cf/* 等经路由分到 workers-ai provider 时走此分支。
// 与 handleChatCompletions 共用 Workers AI 调用与 OpenAI 封装（runWorkersAIAsOpenAI）。
export async function handleViaWorkersAI(env: Env, body: any): Promise<Response> {
  const model = body.model as string;
  const stream = body.stream === true;
  const includeUsage = body.stream_options?.include_usage === true;
  const aiMessages = convertOpenAIMessages(body.messages);
  if (!aiMessages.length) {
    return openaiError(400, "invalid_request_error", "messages must not be empty");
  }
  const aiOptions = buildAIOptions(body, aiMessages, {
    tools: Array.isArray(body.tools) && body.tools.length ? body.tools : undefined,
    tool_choice: body.tool_choice,
  });
  return runWorkersAIAsOpenAI(env, model, aiOptions, stream, includeUsage);
}

// Workers AI 调用 → OpenAI chat.completion(.chunk) 封装（handleChatCompletions 与
// handleViaWorkersAI 共用：调用 Workers AI 后按 stream 分支封装输出）
async function runWorkersAIAsOpenAI(
  env: Env,
  model: string,
  aiOptions: any,
  stream: boolean,
  includeUsage: boolean
): Promise<Response> {
  try {
    // @ts-ignore
    const aiResponse = await env.AI.run(model, aiOptions);
    if (stream) {
      const completionId = genId("chatcmpl");
      const created = Math.floor(Date.now() / 1000);
      const chunk = (delta: Record<string, unknown>, finishReason: string | null, usage?: any) => ({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(usage ? { usage } : {}),
      });
      let completionTokens = 0;
      let rawText = "";
      const toolCallStore: AccumulatedToolCall[] = [];
      return new Response(streamAIAsSSE(aiResponse as unknown as AsyncIterable<string | Uint8Array>, {
        heartbeat: (send) => send(`: heartbeat\n\n`),
        onStart: (send) => send(`data: ${JSON.stringify(chunk({ role: "assistant", content: "" }, null))}\n\n`),
        onText: (text, send) => {
          rawText += text;
          send(`data: ${JSON.stringify(chunk({ content: text }, null))}\n\n`);
        },
        onToolCalls: (toolCalls) => accumulateToolCalls(toolCallStore, toolCalls),
        onDone: (send) => {
          const tools = validToolCalls(toolCallStore);
          completionTokens = estimateOutputTokens(rawText, tools);
          send(`data: ${JSON.stringify(chunk({}, tools.length ? "tool_calls" : "stop"))}\n\n`);
          if (includeUsage) {
            send(`data: ${JSON.stringify(chunk({}, tools.length ? "tool_calls" : "stop", {
              prompt_tokens: 0,
              completion_tokens: completionTokens,
              total_tokens: completionTokens,
            }))}\n\n`);
          }
          send("data: [DONE]\n\n");
        },
        onError: (e, send) =>
          send(`data: ${JSON.stringify({ error: { message: String(e?.message ?? e), type: "api_error" } })}\n\n`),
      }).body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    const { text: fullText, toolCalls: tools } = await collectFullText(aiResponse as unknown as AsyncIterable<string | Uint8Array>);
    const completionTokens = estimateOutputTokens(fullText, tools);
    const responseData = {
      id: genId("chatcmpl"),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      // prompt_tokens 硬编码 0：workers-ai 分支不经 estimatePromptTokens（与 handleChatCompletions
      // 的 promptTokens 估算不一致），Workers AI 响应体不返回输入 token 数，暂无可用来源
      usage: { prompt_tokens: 0, completion_tokens: completionTokens, total_tokens: completionTokens },
      choices: [{
        index: 0,
        message: { role: "assistant", content: fullText || (tools.length ? null : "") },
        ...(tools.length ? { tool_calls: tools.map((t, i) => ({ id: t.id || genId("call"), type: "function", index: i, function: { name: t.name, arguments: t.arguments || "{}" } })) } : {}),
        finish_reason: tools.length ? "tool_calls" : "stop",
      }],
    };
    return new Response(JSON.stringify(responseData), { headers: { "Content-Type": "application/json; charset=utf-8" } });
  } catch (e: any) {
    if (isModelNotFound(e)) return openaiError(404, "invalid_request_error", `Model '${model}' not found`);
    return openaiError(500, "api_error", String(e?.message ?? e));
  }
}

// OpenAI 兼容接口 /v1/chat/completions：校验参数、转成 Workers AI 调用，
// 再把 Workers AI 的 SSE 输出按 stream 重新封装为 OpenAI 格式。
export async function handleChatCompletions(request: Request, env: Env): Promise<Response> {
  const parsed = await parseJsonBody(request, openaiError);
  if (parsed.error) return parsed.error;
  const { body } = parsed;
  try {
    const { model, messages, stream = false, stream_options } = body;

    // 简单的请求参数校验：model 必须是非空字符串（对象/数组是 truthy 会漏过 !model）
    if (typeof model !== "string" || !model || !messages || !Array.isArray(messages)) {
      return openaiError(400, "invalid_request_error", "model and messages are required, messages must be an array");
    }

    // Provider 分流：命中 provider 前缀走透传/转换；workers-ai provider 的 OpenAI 入口
    // 走 Workers AI 转换（@cf/* 兼容），未命中（裸模型名等）走 Workers AI
    const routed = await routeToProvider(request, env, "openai-chat", body, openaiError, handleViaWorkersAI);
    if (routed) return routed;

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
          completionTokens = estimateOutputTokens(rawText, tools);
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

      const completionTokens = estimateOutputTokens(fullText, tools);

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
