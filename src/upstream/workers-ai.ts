// Workers AI（cloudflare-workers-ai 格式）的专属处理：请求体转换、binding 调用封装、
// 流式 tool_calls 累积与入口胶水。

import { extractText, genId, isModelNotFound, estimateTokens, safeEqual } from "../common/utils";
import { openaiError, anthropicError } from "../common/errors";
import { collectFullText, streamAIAsSSE } from "./stream";
import { anthropicToolsToOpenAI as convertAnthropicTools, anthropicToolChoiceToOpenAI as convertAnthropicToolChoice } from "./convert";
import type { Env } from "../common/env";

// Workers AI 分支鉴权（必鉴权，仅保护 @cf/* 路由）：同时接受 Authorization: Bearer（OpenAI 习惯）
// 与 x-api-key（Anthropic 习惯，Claude Code 用后者）。只收凭证字符串（调用方从请求头提取），不收整个 request。
// fail-closed：未配置 WORKERS_AI_API_KEY 或凭证不匹配都报错，无「未配置放行」通道。
export function checkAccessAuth(
  clientKey: string | null,
  env: Env,
  err: (status: number, type: string, message: string) => Response
): Response | null {
  if (!env.WORKERS_AI_API_KEY) {
    return err(401, "authentication_error", "Workers AI authentication not configured");
  }
  if (!clientKey || !safeEqual(clientKey, env.WORKERS_AI_API_KEY)) {
    // 错误格式由调用方按入口格式构造（/v1/messages 用 Anthropic 结构，其余 OpenAI 结构）
    return err(401, "authentication_error", "Incorrect API key");
  }
  return null;
}

// ===== OpenAI chat completions → Workers AI 形态 =====
// system 统一提到最前（Workers AI / vLLM 要求 system 是第一条），
// assistant 的 tool_calls 历史文本化保留（否则多轮工具调用上下文断裂）。
export function openaiChatToWorkersAI(messages: any[]): { role: string; content: string }[] {
  // 过滤脏消息：null/原始值/嵌套数组/缺 role（或空 role）避免访问属性抛 TypeError
  const valid = messages.filter(
    (m: any) => m && typeof m === "object" && !Array.isArray(m) && typeof m.role === "string" && m.role
  );
  const systemParts: string[] = [];
  const rest: { role: string; content: string }[] = [];

  for (const m of valid) {
    let content = extractText(m.content);
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls
        .map((tc: any) => `Tool call: ${tc?.function?.name ?? "unknown"}(${tc?.function?.arguments ?? ""})`)
        .join("\n");
      content = content ? `${content}\n${calls}` : calls;
    }
    if (m.role === "system") {
      if (content) systemParts.push(content);
      continue;
    }
    rest.push({ role: m.role, content });
  }

  return systemParts.length
    ? [{ role: "system", content: systemParts.join("\n\n") }, ...rest]
    : rest;
}

// ===== Anthropic Messages → Workers AI 形态 =====
// system（顶层或 messages 内 role:"system"）收敛到最前；
// tool_use / tool_result 文本化保留（模型需要看到自己上一轮的调用与结果）；
// is_error 标记的工具失败必须保留，否则模型会误判调用成功。
export function anthropicToWorkersAI(body: any): { role: string; content: string }[] {
  const aiMessages: { role: string; content: string }[] = [];

  const systemParts: string[] = [];
  if (body.system) {
    const sysText = extractText(body.system);
    if (sysText) systemParts.push(sysText);
  }

  for (const m of body.messages ?? []) {
    if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.role !== "string" || !m.role) continue;
    let content: string;
    if (typeof m.content === "string") {
      content = m.content;
    } else if (Array.isArray(m.content)) {
      content = m.content
        .map((c: any) => {
          if (!c || typeof c !== "object") return "";
          if (c.type === "text") return typeof c.text === "string" ? c.text : "";
          if (c.type === "tool_use")
            return `Tool call: ${typeof c.name === "string" && c.name ? c.name : "unknown"}(${JSON.stringify(c.input ?? {})})`;
          if (c.type === "tool_result") {
            const text = extractText(c.content);
            return c.is_error === true ? `Tool error: ${text}` : text;
          }
          return "";
        })
        .filter((s: string) => s !== "")
        .join("\n");
    } else {
      content = "";
    }
    if (m.role === "system") {
      if (content) systemParts.push(content);
      continue;
    }
    aiMessages.push({ role: m.role, content });
  }

  if (systemParts.length) {
    aiMessages.unshift({ role: "system", content: systemParts.join("\n\n") });
  }

  return aiMessages;
}

// ===== Workers AI 调用参数构造 =====
// 采样参数有值才带，避免 undefined 覆盖默认行为；stop 统一收敛成非空 string[]
// （Workers AI / vLLM 只认数组形态）。tools / tool_choice 由调用方按入口协议转换后传入。
export function buildWorkersAIOptions(
  body: any,
  messages: { role: string; content: string }[],
  extra?: { tools?: unknown; tool_choice?: unknown }
) {
  const options: {
    messages: typeof messages;
    stream: boolean;
    max_tokens?: number;
    temperature?: number;
    top_p?: number;
    stop?: string[];
    tools?: unknown;
    tool_choice?: unknown;
  } = {
    messages,
    stream: true, // 始终流式接收 Workers AI，再按客户端需求转换
  };
  if (typeof body.max_tokens === "number") options.max_tokens = body.max_tokens;
  // 新版 OpenAI SDK 对 reasoning 模型默认发 max_completion_tokens（已弃用 max_tokens），透传之
  else if (typeof body.max_completion_tokens === "number") options.max_tokens = body.max_completion_tokens;
  if (typeof body.temperature === "number") options.temperature = body.temperature;
  if (typeof body.top_p === "number") options.top_p = body.top_p;
  const stop: unknown = body.stop ?? body.stop_sequences;
  if (typeof stop === "string" && stop) options.stop = [stop];
  else if (Array.isArray(stop)) {
    const stops = stop.filter((s: any): s is string => typeof s === "string" && s.length > 0);
    if (stops.length) options.stop = stops;
  }
  if (extra?.tools !== undefined) options.tools = extra.tools;
  if (extra?.tool_choice !== undefined) options.tool_choice = extra.tool_choice;
  return options;
}

// ===== 流式 tool_calls 累积（Workers AI / vLLM 增量形态）=====
// 匹配已有调用的优先级：id > index > 名字（从后往前）。增量片段若以已累积内容为
// 前缀则视为整段重发直接替换，否则视为增量追加。
export function accumulateToolCalls(store: any[], items: any[]): (number | undefined)[] {
  const slots: (number | undefined)[] = [];
  for (const item of items) {
    const fn = item?.function;
    if (!fn) {
      slots.push(undefined);
      continue;
    }
    const name = typeof fn.name === "string" && fn.name ? fn.name : undefined;
    const args = typeof fn.arguments === "string" ? fn.arguments : "";
    const id = typeof item.id === "string" && item.id ? item.id : undefined;

    let slot = -1;
    if (id) slot = store.findIndex((t) => t.id === id);
    if (slot < 0 && typeof item.index === "number") slot = item.index;
    if (slot < 0 && name) {
      for (let i = store.length - 1; i >= 0; i--) {
        if (store[i].name === name) { slot = i; break; }
      }
    }
    if (slot < 0) {
      slot = name ? store.length : (store.length ? store.length - 1 : 0);
    }

    if (!store[slot]) store[slot] = { id: "", name: "", arguments: "" };
    const cur = store[slot];
    if (name) cur.name = name;
    if (id && !cur.id) cur.id = id;
    if (!cur.id) cur.id = genId("call");
    cur.arguments = args.startsWith(cur.arguments) ? args : cur.arguments + args;
    slots.push(slot);
  }
  return slots;
}

export function validToolCalls(store: any[]): any[] {
  return store.filter((t) => t.name);
}

// binding 调用 → OpenAI chat.completion(.chunk) 封装（流式 / 非流式）。
export async function runWorkersAIAsOpenAI(
  env: Env,
  model: string,
  aiOptions: any,
  stream: boolean,
  includeUsage: boolean,
  promptTokens: number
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
      const toolCallStore: any[] = [];
      return new Response(streamAIAsSSE(aiResponse as unknown as AsyncIterable<string | Uint8Array>, {
        heartbeat: (send) => send(`: heartbeat\n\n`),
        onStart: (send) => send(`data: ${JSON.stringify(chunk({ role: "assistant", content: "" }, null))}\n\n`),
        onText: (text, send) => {
          rawText += text;
          send(`data: ${JSON.stringify(chunk({ content: text }, null))}\n\n`);
        },
        onToolCalls: (toolCalls, send) => {
          const slots = accumulateToolCalls(toolCallStore, toolCalls);
          send(`data: ${JSON.stringify(chunk({
            tool_calls: toolCalls.map((tc: any, i: number) => {
              const slot = slots[i] ?? i;
              const fn = tc?.function;
              return {
                index: slot,
                id: toolCallStore[slot]?.id ?? tc?.id ?? genId("call"),
                type: "function",
                function: { name: fn?.name ?? toolCallStore[slot]?.name, arguments: fn?.arguments },
              };
            }),
          }, null))}\n\n`);
        },
        onDone: (send) => {
          const tools = validToolCalls(toolCallStore);
          completionTokens = estimateTokens(rawText) + tools.reduce((s, t) => s + estimateTokens(JSON.stringify(t)), 0);
          send(`data: ${JSON.stringify(chunk({}, tools.length ? "tool_calls" : "stop"))}\n\n`);
          if (includeUsage) {
            send(`data: ${JSON.stringify(chunk({}, tools.length ? "tool_calls" : "stop", {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            }))}\n\n`);
          }
          send("data: [DONE]\n\n");
        },
        onError: (e, send) =>
          send(`data: ${JSON.stringify({ error: { message: String(e?.message ?? e), type: "api_error" } })}\n\n`),
      }).body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    const { text: fullText, toolCalls: tools } = await collectFullText(aiResponse as unknown as AsyncIterable<string | Uint8Array>);
    const completionTokens = estimateTokens(fullText) + tools.reduce((s, t) => s + estimateTokens(JSON.stringify(t)), 0);
    const responseData = {
      id: genId("chatcmpl"),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      // prompt_tokens 走调用方传入的估算值（Workers AI 响应体不返回输入 token 数）
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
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

// binding 调用 → Anthropic Messages 格式封装（流式 / 非流式）。
// 错误不在此捕获：由入口 handleMessages 的外层 catch 统一转 Anthropic 错误格式。
export async function runWorkersAIAsAnthropic(
  env: Env,
  model: string,
  aiOptions: any,
  stream: boolean,
  promptTokens: number
): Promise<Response> {
  // @ts-ignore
  const aiResponse = await env.AI.run(model, aiOptions);

  const messageId = genId("msg");

  if (stream) {
    let outputTokens = 0;
    let rawText = "";
    const toolCallStore: any[] = [];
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
        accumulateToolCalls(toolCallStore, toolCalls);
      },
      onDone: (send) => {
        const tools = validToolCalls(toolCallStore);
        outputTokens = estimateTokens(rawText) + tools.reduce((s, t) => s + estimateTokens(JSON.stringify(t)), 0);
        if (textBlockStarted) {
          sse(send, "content_block_stop", { type: "content_block_stop", index: 0 });
        } else if (!tools.length) {
          sse(send, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          sse(send, "content_block_stop", { type: "content_block_stop", index: 0 });
        }
        if (tools.length) {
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
    const outputTokens = estimateTokens(fullText) + tools.reduce((s, t) => s + estimateTokens(JSON.stringify(t)), 0);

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

// ===== 入口级处理：请求体转换 + 输出封装（router 按 entryFormat 分发）=====

// OpenAI 入口（/v1/chat/completions）：请求体转换后封装输出。
export async function handleViaWorkersAI(env: Env, body: any): Promise<Response> {
  const model = body.model as string;
  const stream = body.stream === true;
  const includeUsage = body.stream_options?.include_usage === true;
  const aiMessages = openaiChatToWorkersAI(body.messages);
  if (!aiMessages.length) {
    return openaiError(400, "invalid_request_error", "messages must not be empty");
  }
  const aiOptions = buildWorkersAIOptions(body, aiMessages, {
    tools: Array.isArray(body.tools) && body.tools.length ? body.tools : undefined,
    tool_choice: body.tool_choice,
  });
  return runWorkersAIAsOpenAI(env, model, aiOptions, stream, includeUsage, estimatePromptTokens(aiMessages));
}

// Anthropic 入口（/v1/messages）：请求体转换后封装输出。
export async function handleMessagesViaWorkersAI(env: Env, body: any): Promise<Response> {
  const model = body.model as string;
  const stream = body.stream === true;

  // Anthropic 格式 → Workers AI 的 {role, content} 形态（含 system）
  const aiMessages = anthropicToWorkersAI(body);

  // 过滤后消息为空（messages: [] 或无 system）时，下游 Workers AI 会报 500，应 400
  if (!aiMessages.length) {
    return anthropicError(400, "invalid_request_error", "messages must not be empty");
  }

  const aiOptions = buildWorkersAIOptions(body, aiMessages, {
    // tools/tool_choice 从 Anthropic 格式转成 Workers AI 兼容格式；无有效工具时传 undefined
    tools: convertAnthropicTools(body.tools),
    tool_choice: convertAnthropicToolChoice(body.tool_choice),
  });

  return runWorkersAIAsAnthropic(env, model, aiOptions, stream, estimatePromptTokens(aiMessages));
}

// 对已转换的消息估算 prompt token（中日韩字符约 1 token，其他字符 0.25 token）
function estimatePromptTokens(messages: { content: string }[]): number {
  return messages.reduce((sum: number, m) => sum + estimateTokens(m.content), 0);
}
