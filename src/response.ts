import { genId } from "./utils";
import { HEARTBEAT_MS, STALL_TIMEOUT_MS } from "./constants";
import type { AccumulatedToolCall } from "./types";

// ===== Provider SSE → 前端 SSE 响应转换 =====
// 两条新链路（上游是第三方 provider，不是 Workers AI）：
//   1. Anthropic 上游 → OpenAI 前端 chunk（openaiChatToAnthropic 方向）
//   2. OpenAI 上游 → Anthropic 前端事件（anthropicToOpenAIChat 方向）
// 上游 SSE 逐行容错解析（沿用 sse.ts 语义），响应侧复用心跳 / stall 骨架。

// 从上游原始块（字符串或 Uint8Array）逐行抽取 data: JSON 行。
// 与 parseSSEChunks 相同的容错：跨 chunk 缓冲、忽略注释行与 [DONE]。
export async function* parseDataLines(
  rawChunks: AsyncIterable<string | Uint8Array>
): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buffer = "";
  const handleData = (data: string): any | undefined => {
    const trimmed = data.trim();
    if (!trimmed || trimmed.startsWith(":")) return undefined;
    if (trimmed === "data: [DONE]") return undefined;
    const json = trimmed.replace(/^data:\s*/, "");
    if (!json) return undefined;
    try {
      return JSON.parse(json);
    } catch {
      return undefined; // 忽略坏行
    }
  };
  for await (const chunk of rawChunks) {
    const raw = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    buffer += raw;
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      const parsed = handleData(line);
      if (parsed !== undefined) yield parsed;
    }
  }
  const tail = decoder.decode();
  if (tail) {
    const parsed = handleData(tail);
    if (parsed !== undefined) yield parsed;
  }
}

// ReadableStream 骨架：心跳防冷启动超时、stall 兜底、异常清理。
// 与 stream.ts 的 streamAIAsSSE 同模式；协议差异通过 send 回调注入。
function createSSEStream(
  consume: AsyncGenerator<any>,
  hooks: {
    heartbeat: (send: (data: string) => void) => void;
    onStart?: (send: (data: string) => void) => void;
    onEvent: (evt: any, send: (data: string) => void) => void;
    onDone: (send: (data: string) => void) => void;
    onError: (err: any, send: (data: string) => void) => void;
  }
): Response {
  const enc = new TextEncoder();
  let cancelled = false;
  const responseStream = new ReadableStream({
    async start(controller) {
      const send = (data: string) => {
        if (cancelled) return;
        try {
          controller.enqueue(enc.encode(data));
        } catch {
          cancelled = true;
        }
      };
      let lastActivity = Date.now();
      let lastHeartbeat = Date.now();
      let tick: ReturnType<typeof setInterval> | undefined;
      const stopTick = () => clearInterval(tick);
      tick = setInterval(() => {
        if (cancelled) return;
        const now = Date.now();
        const idle = now - lastActivity;
        if (idle >= STALL_TIMEOUT_MS) {
          hooks.onError(new Error(`Upstream stream stalled for over ${STALL_TIMEOUT_MS}ms`), send);
          cancelled = true;
          stopTick();
          try { controller.close(); } catch { /* 流已被客户端取消 */ }
        } else if (idle >= HEARTBEAT_MS && now - lastHeartbeat >= HEARTBEAT_MS) {
          lastHeartbeat = now;
          hooks.heartbeat(send);
        }
      }, 1_000);

      try {
        hooks.onStart?.(send);
        for await (const evt of consume) {
          if (cancelled) break;
          lastActivity = Date.now();
          hooks.onEvent(evt, send);
        }
        if (!cancelled) hooks.onDone(send);
      } catch (e: any) {
        hooks.onError(e, send);
      } finally {
        stopTick();
        try { controller.close(); } catch { /* 流已被客户端取消 */ }
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  return new Response(responseStream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}

// ===== Anthropic 上游 SSE → OpenAI chat.completion.chunk =====
export function streamAnthropicAsOpenAIChunks(
  upstream: AsyncIterable<string | Uint8Array>,
  opts: { model: string; includeUsage?: boolean }
): Response {
  const consume = parseDataLines(upstream);
  const completionId = genId("chatcmpl");
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta: Record<string, unknown>, finishReason: string | null, usage?: any) =>
    `data: ${JSON.stringify({
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model: opts.model,
      choices: usage ? [] : [{ index: 0, delta, finish_reason: finishReason }],
      ...(usage ? { usage } : {}),
    })}\n\n`;

  // 工具调用累积（上游 tool_use input_json_delta → OpenAI tool_calls 增量）
  const toolCallStore: AccumulatedToolCall[] = [];
  let textBlockStarted = false;
  let stopReason: string | null = null;
  // token 用量：Anthropic message_start 带 input_tokens / cache_read / cache_creation，
  // message_delta 带 output_tokens。OpenAI prompt_tokens = 三者之和（Anthropic 语义分列）
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreateTokens = 0;
  let outputTokens = 0;

  return createSSEStream(consume, {
    heartbeat: (send) => send(`: heartbeat\n\n`),
    onStart: (send) => send(chunk({ role: "assistant", content: "" }, null)),
    onEvent: (evt, send) => {
      if (evt?.type === "content_block_start" && evt.content_block?.type === "tool_use") {
        toolCallStore.push({ id: evt.content_block.id ?? "", name: evt.content_block.name ?? "", arguments: "" });
        send(chunk({ tool_calls: [{ index: toolCallStore.length - 1, id: evt.content_block.id, type: "function", function: { name: evt.content_block.name, arguments: "" } }] }, null));
        return;
      }
      if (evt?.type === "content_block_delta" && evt.delta?.type === "text_delta") {
        // 只转发字符串型 text：畸形事件（text 为 number/null 等）跳过，避免 "undefined" 混进输出
        if (typeof evt.delta.text !== "string") return;
        textBlockStarted = true;
        send(chunk({ content: evt.delta.text }, null));
        return;
      }
      if (evt?.type === "content_block_delta" && evt.delta?.type === "input_json_delta") {
        const slot = toolCallStore.length - 1;
        const cur = toolCallStore[slot];
        if (cur) cur.arguments += evt.delta.partial_json ?? "";
        send(chunk({ tool_calls: [{ index: slot, function: { arguments: evt.delta.partial_json ?? "" } }] }, null));
        return;
      }
      if (evt?.type === "message_start" && evt.message?.usage) {
        const u = evt.message.usage;
        inputTokens = u.input_tokens ?? 0;
        cacheReadTokens = u.cache_read_input_tokens ?? 0;
        cacheCreateTokens = u.cache_creation_input_tokens ?? 0;
        return;
      }
      if (evt?.type === "message_delta" && evt.usage) {
        outputTokens = evt.usage.output_tokens ?? 0;
        stopReason = evt.delta?.stop_reason ?? stopReason;
        return;
      }
    },
    onDone: (send) => {
      const tools = toolCallStore.filter((t) => t.name);
      // Anthropic stop_reason → OpenAI finish_reason：end_turn→stop，tool_use→tool_calls
      const finish = tools.length ? "tool_calls" : stopReason === "tool_use" ? "tool_calls" : stopReason === "end_turn" ? "stop" : stopReason ?? "stop";
      send(chunk({}, finish));
      if (opts.includeUsage) {
        send(chunk({}, null, {
          prompt_tokens: inputTokens + cacheReadTokens + cacheCreateTokens,
          completion_tokens: outputTokens,
          total_tokens: inputTokens + cacheReadTokens + cacheCreateTokens + outputTokens,
          prompt_tokens_details: { cached_tokens: cacheReadTokens },
        }));
      }
      send(`data: [DONE]\n\n`);
    },
    onError: (e, send) => {
      send(`data: ${JSON.stringify({ error: { message: String(e?.message ?? e), type: "api_error" } })}\n\n`);
    },
  });
}

// ===== OpenAI 上游 SSE → Anthropic 事件序列 =====
export function streamOpenAIAsAnthropicEvents(
  upstream: AsyncIterable<string | Uint8Array>,
  opts: { model: string }
): Response {
  const consume = parseDataLines(upstream);
  const messageId = genId("msg");
  const sse = (send: (data: string) => void, event: string, data2: any) =>
    send(`event: ${event}\ndata: ${JSON.stringify(data2)}\n\n`);

  const toolCallStore: AccumulatedToolCall[] = [];
  let textBlockStarted = false;
  // token 用量：OpenAI 流式 usage 在末块才到，message_start 只能带 0；
  // input_tokens 放到 message_delta.usage（协议允许最终 usage 覆盖，客户端以后值覆盖先值）
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;

  return createSSEStream(consume, {
    heartbeat: (send) => send(`event: ping\ndata: {"type":"ping"}\n\n`),
    onStart: (send) => {
      sse(send, "message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: opts.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
    },
    onEvent: (evt, send) => {
      const delta = evt?.choices?.[0]?.delta;
      if (evt?.usage) {
        if (typeof evt.usage.prompt_tokens === "number") inputTokens = evt.usage.prompt_tokens;
        if (typeof evt.usage.completion_tokens === "number") outputTokens = evt.usage.completion_tokens;
        // OpenAI prompt_tokens_details.cached_tokens → Anthropic cache_read_input_tokens
        if (typeof evt.usage.prompt_tokens_details?.cached_tokens === "number") cacheReadTokens = evt.usage.prompt_tokens_details.cached_tokens;
      }
      if (!delta) return;
      if (typeof delta.content === "string" && delta.content) {
        if (!textBlockStarted) {
          sse(send, "content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          });
          textBlockStarted = true;
        }
        sse(send, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: delta.content },
        });
        return;
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        // OpenAI 增量 tool_calls 带 index 槽位（首段带 id/name，后续段只带 arguments）：
        // 按 index 归并到累积槽位，arguments 增量拼接
        for (const tc of delta.tool_calls) {
          const slot = typeof tc?.index === "number" ? tc.index : toolCallStore.length;
          if (!toolCallStore[slot]) {
            toolCallStore[slot] = { id: tc?.id ?? genId("call"), name: tc?.function?.name ?? "", arguments: "" };
          } else {
            if (tc?.id) toolCallStore[slot].id = tc.id;
            if (tc?.function?.name) toolCallStore[slot].name = tc.function.name;
          }
          if (tc?.function?.arguments) toolCallStore[slot].arguments += tc.function.arguments;
        }
      }
    },
    onDone: (send) => {
      const tools = toolCallStore.filter((t) => t.name);
      if (textBlockStarted) {
        sse(send, "content_block_stop", { type: "content_block_stop", index: 0 });
      } else if (!tools.length) {
        sse(send, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        sse(send, "content_block_stop", { type: "content_block_stop", index: 0 });
      }
      tools.forEach((t, i) => {
        const baseIndex = textBlockStarted ? 1 : 0;
        sse(send, "content_block_start", {
          type: "content_block_start",
          index: baseIndex + i,
          content_block: { type: "tool_use", id: t.id, name: t.name, input: {} },
        });
        sse(send, "content_block_delta", {
          type: "content_block_delta",
          index: baseIndex + i,
          delta: { type: "input_json_delta", partial_json: t.arguments },
        });
        sse(send, "content_block_stop", { type: "content_block_stop", index: baseIndex + i });
      });
      sse(send, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: tools.length ? "tool_use" : "end_turn", stop_sequence: null },
        usage: {
          // OpenAI usage 在末块才到：message_delta 带最终完整 usage（协议允许覆盖 message_start 的 0）
          input_tokens: Math.max(0, inputTokens - cacheReadTokens),
          output_tokens: outputTokens,
          cache_read_input_tokens: cacheReadTokens,
        },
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
}

// ===== 非流式聚合 =====
// 上游 SSE 聚合全文 + 工具调用，再按目标格式单发 JSON。
// 兼容两种上游形态：Anthropic 事件（content_block_delta）与 OpenAI chunk（choices[0].delta），
// 按事件 type 字段分流判定，同一事件不会同时命中两种形态（一个上游 provider 只返回一种格式）。
export interface UpstreamCollected {
  text: string;
  toolCalls: AccumulatedToolCall[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export async function collectUpstream(
  upstream: AsyncIterable<string | Uint8Array>
): Promise<UpstreamCollected> {
  let fullText = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreateTokens = 0;
  const toolCallStore: AccumulatedToolCall[] = [];
  for await (const evt of parseDataLines(upstream)) {
    // Anthropic 形态
    if (evt?.type === "content_block_delta" && evt.delta?.type === "text_delta") {
      // 只拼接字符串型 text：畸形事件（text 为 number/null 等）跳过，避免 "undefined" 拼进全文
      if (typeof evt.delta.text === "string" && evt.delta.text) fullText += evt.delta.text;
    }
    if (evt?.type === "content_block_delta" && evt.delta?.type === "input_json_delta") {
      const cur = toolCallStore[toolCallStore.length - 1];
      if (cur) cur.arguments += evt.delta.partial_json ?? "";
    }
    if (evt?.type === "content_block_start" && evt.content_block?.type === "tool_use") {
      toolCallStore.push({ id: evt.content_block.id ?? "", name: evt.content_block.name ?? "", arguments: "" });
    }
    if (evt?.type === "message_start" && evt.message?.usage) {
      const u = evt.message.usage;
      inputTokens = u.input_tokens ?? inputTokens;
      cacheReadTokens = u.cache_read_input_tokens ?? cacheReadTokens;
      cacheCreateTokens = u.cache_creation_input_tokens ?? cacheCreateTokens;
    }
    if (evt?.type === "message_delta" && evt.usage) {
      outputTokens = evt.usage.output_tokens ?? outputTokens;
    }
    // OpenAI 形态
    const delta = evt?.choices?.[0]?.delta;
    if (typeof delta?.content === "string" && delta.content) fullText += delta.content;
    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length) {
      for (const tc of delta.tool_calls) {
        const slot = typeof tc?.index === "number" ? tc.index : toolCallStore.length;
        if (!toolCallStore[slot]) {
          toolCallStore[slot] = { id: tc?.id ?? genId("call"), name: tc?.function?.name ?? "", arguments: "" };
        } else {
          if (tc?.id) toolCallStore[slot].id = tc.id;
          if (tc?.function?.name) toolCallStore[slot].name = tc.function.name;
        }
        if (tc?.function?.arguments) toolCallStore[slot].arguments += tc.function.arguments;
      }
    }
    if (evt?.usage) {
      if (typeof evt.usage.prompt_tokens === "number") inputTokens = evt.usage.prompt_tokens;
      if (typeof evt.usage.completion_tokens === "number") outputTokens = evt.usage.completion_tokens;
      // OpenAI cached_tokens → Anthropic cache_read；OpenAI 无 cache_creation 对应字段。
      // 归一化：inputTokens 统一表示「未缓存输入」——OpenAI 形态时减去 cached，
      // 使两个方向的 JSON 转换函数语义一致（Anthropic input_tokens 本就是未缓存部分）
      if (typeof evt.usage.prompt_tokens_details?.cached_tokens === "number") {
        cacheReadTokens = evt.usage.prompt_tokens_details.cached_tokens;
        // 求和兜底：上游只发 cached_tokens 而缺 prompt_tokens 时 inputTokens 为 0，
        // 直接相减会得到负数 input_tokens，兜底为 0
        inputTokens = Math.max(0, inputTokens - cacheReadTokens);
      }
    }
  }
  return { text: fullText, toolCalls: toolCallStore.filter((t) => t.name), inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens };
}

// OpenAI 上游聚合结果 → Anthropic 非流式 JSON
export function upstreamOpenAIAsAnthropic(
  collected: UpstreamCollected,
  opts: { model: string }
): Response {
  const content: any[] = [];
  if (collected.text || !collected.toolCalls.length) content.push({ type: "text", text: collected.text });
  for (const t of collected.toolCalls) {
    let input: unknown = {};
    try {
      input = t.arguments ? JSON.parse(t.arguments) : {};
    } catch {
      input = { _raw_arguments: t.arguments };
    }
    content.push({ type: "tool_use", id: t.id || genId("toolu"), name: t.name, input });
  }
  const data = {
    id: genId("msg"),
    type: "message",
    role: "assistant",
    model: opts.model,
    content,
    stop_reason: collected.toolCalls.length ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: collected.inputTokens,
      output_tokens: collected.outputTokens,
      cache_read_input_tokens: collected.cacheReadTokens,
      cache_creation_input_tokens: collected.cacheCreateTokens,
    },
  };
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// Anthropic 上游聚合结果 → OpenAI 非流式 JSON
export function upstreamAnthropicAsOpenAI(
  collected: UpstreamCollected,
  opts: { model: string }
): Response {
  const data = {
    id: genId("chatcmpl"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: opts.model,
    usage: {
      // inputTokens 已归一化为未缓存部分（OpenAI 上游减去了 cached），
      // prompt_tokens 按 Anthropic 语义还原总量 = 未缓存 + 缓存命中 + 缓存写入
      prompt_tokens: collected.inputTokens + collected.cacheReadTokens + collected.cacheCreateTokens,
      completion_tokens: collected.outputTokens,
      total_tokens: collected.inputTokens + collected.cacheReadTokens + collected.cacheCreateTokens + collected.outputTokens,
      prompt_tokens_details: { cached_tokens: collected.cacheReadTokens },
    },
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: collected.text || (collected.toolCalls.length ? null : ""),
          ...(collected.toolCalls.length
            ? {
                tool_calls: collected.toolCalls.map((t, i) => ({
                  id: t.id || genId("call"),
                  type: "function",
                  index: i,
                  function: { name: t.name, arguments: t.arguments || "{}" },
                })),
              }
            : {}),
        },
        finish_reason: collected.toolCalls.length ? "tool_calls" : "stop",
      },
    ],
  };
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
