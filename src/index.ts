

export interface Env {
  AI: Ai;
  // 两者均为 secret，未设置时运行时是 undefined，故声明为可选
  API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
}

// 心跳间隔：静默超过该时长补发心跳防客户端超时
const HEARTBEAT_MS = 15_000;
// 流式兜底：静默超过该时长视为上游挂死，发 error 事件并终止流
const STALL_TIMEOUT_MS = 300_000;

// 启发式 token 估算（中日韩字符约 1 token，其他字符 0.25 token）
function estimateTokens(text: string): number {
  if (!text) return 0;
  // 一次扫描统计 CJK 字符数（U+4E00–U+9FFF 汉字、U+3040–U+30FF 假名、U+AC00–U+D7AF 谚文），
  // 其余按 0.25 token/UTF-16 码元估算。大 prompt 下逐字符正则会成为 CPU 热点，故整体扫描；
  // 用 replace 剔除 CJK 后按长度差计数，避免 match 为每个命中字符分配数组元素。
  const nonCjk = text.replace(/[一-鿿぀-ヿ가-힯]/g, "").length;
  const cjk = text.length - nonCjk;
  return Math.ceil(cjk + nonCjk * 0.25);
}

// 恒时比较 API key，避免逐字符短路比较的时序侧信道。
// 长度不同直接返回 false（仅泄露长度，不泄露内容）。
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function parseSSEChunks(
  rawChunks: AsyncIterable<string | Uint8Array>,
  onText: (text: string) => boolean | void
) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of rawChunks) {
    // stream: true —— 跨 chunk 的多字节 UTF-8 字符（如中文 3 字节）由 decoder 内部缓存续接，
    // 否则字符恰好被拆在 chunk 边界会解码成 U+FFFD 乱码
    const raw = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    buffer += raw;
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(":")) continue;
      if (trimmed === "data: [DONE]") continue;
      const data = trimmed.replace(/^data:\s*/, "");
      if (!data) continue;
      try {
        const parsed = JSON.parse(data) as { response?: string; response_text?: string };
        const text = parsed.response ?? parsed.response_text ?? "";
        // onText 返回 false 表示停止消费（客户端已断开），提前结束上游迭代
        if (text && onText(text) === false) return;
      } catch {
        // 忽略非 JSON 行
      }
    }
  }
  // flush decoder 内部缓存的多字节残尾（正常流不会有多余字节，防御性收尾）
  const tail = decoder.decode();
  if (tail) buffer += tail;
  // 上游结束时 buffer 里可能还留最后一行（流末尾无换行符时），补处理避免丢最后一段输出
  if (buffer) {
    const trimmed = buffer.trim();
    if (trimmed && !trimmed.startsWith(":") && trimmed !== "data: [DONE]") {
      const data = trimmed.replace(/^data:\s*/, "");
      if (data) {
        try {
          const parsed = JSON.parse(data) as { response?: string; response_text?: string };
          const text = parsed.response ?? parsed.response_text ?? "";
          if (text && onText(text) === false) return;
        } catch {
          // 忽略非 JSON 行
        }
      }
    }
  }
}

// ===== 流式输出通用骨架 =====
// OpenAI / Anthropic 两套流式分支共用：心跳防超时、逐行容错解析 Workers AI SSE、
// 异常兜底与流清理。协议差异通过回调注入：
//   heartbeat —— 心跳载荷（OpenAI 用注释行，Anthropic 用 ping 事件）
//   onStart   —— 流开始前的事件（首块 / message_start）
//   onText    —— 每收到一段文本（同时用于 token 计数）
//   onDone    —— 正常收尾（finish 块 / message_stop）
//   onError   —— 异常转协议内错误事件
function streamAIAsSSE(
  aiResponse: AsyncIterable<string | Uint8Array>,
  hooks: {
    heartbeat: (send: (data: string) => void) => void;
    onStart?: (send: (data: string) => void) => void;
    onText: (text: string, send: (data: string) => void) => void;
    onDone: (send: (data: string) => void) => void;
    onError: (err: any, send: (data: string) => void) => void;
  }
): Response {
  const enc = new TextEncoder();
  let cancelled = false; // 客户端断开后置位，提前结束对上游流的消费
  const responseStream = new ReadableStream({
    async start(controller) {
      const send = (data: string) => {
        if (!cancelled) controller.enqueue(enc.encode(data));
      };
      let lastActivity = Date.now();
      // 心跳 timer 只建一次：静默超过 15 秒才补发心跳，避免逐 chunk 重建 timer
      const heartbeat = setInterval(() => {
        if (Date.now() - lastActivity >= HEARTBEAT_MS) hooks.heartbeat(send);
      }, HEARTBEAT_MS);
      const stopHeartbeat = () => clearInterval(heartbeat);

      // 兜底：静默超过 STALL_TIMEOUT_MS 视为上游挂死（心跳只会让连接一直空转），
      // 发协议内 error 事件并终止流，客户端可以据此重试
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const armStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          if (cancelled) return;
          hooks.onError(new Error(`Workers AI stream stalled for over ${STALL_TIMEOUT_MS}ms`), send);
          // 置位 cancelled：阻止后续 onDone / onText 再写入已关闭的流
          cancelled = true;
          stopHeartbeat();
          (aiResponse as any)?.return?.();
          // close 抛 TypeError 说明流已被客户端取消，静默吞掉
          try { controller.close(); } catch { /* 流已被客户端取消 */ }
        }, STALL_TIMEOUT_MS);
      };
      armStall();

      try {
        hooks.onStart?.(send);
        await parseSSEChunks(aiResponse, (text) => {
          if (cancelled) return false; // 客户端已断开，停止消费剩余输出
          lastActivity = Date.now();
          armStall(); // 收到输出说明上游活着，重置挂死兜底计时
          hooks.onText(text, send);
        });
        if (!cancelled) hooks.onDone(send);
      } catch (e: any) {
        hooks.onError(e, send);
      } finally {
        stopHeartbeat();
        clearTimeout(stallTimer);
        // cancel() 之后 close 会抛 TypeError，静默吞掉即可
        try { controller.close(); } catch { /* 流已被客户端取消 */ }
      }
    },
    // 客户端断开连接时触发：置位标记并终止上游迭代器，
    // 停止消费 Workers AI 输出（Workers 按 CPU 时间计费，不白烧钱）
    cancel() {
      cancelled = true;
      (aiResponse as any)?.return?.();
    },
  });

  return new Response(responseStream, {
    headers: {
      // CORS 头由入口 fetch 统一补，此处不再重复设置
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}

// 非流式聚合：消费 Workers AI SSE 流，拼出完整文本。
// 超时兜底：空闲超过 idleMs（自上次收到文本起算）才判挂起，长生成不会被误杀；
// 触发时抛错并终止上游迭代器（Workers AI 按 CPU 时间计费）。
async function collectFullText(
  aiResponse: AsyncIterable<string | Uint8Array>,
  idleMs = 60_000
): Promise<string> {
  let fullText = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onIdle: () => void = () => {};
  const armIdleTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(onIdle, idleMs);
  };
  const timedOut = new Promise<never>((_, reject) => {
    onIdle = () => reject(new Error(`Workers AI stream idle for over ${idleMs}ms`));
  });
  const consume = parseSSEChunks(aiResponse, (text) => {
    fullText += text;
    // 每收到一段文本重置计时：真正的"挂起"才超时，正常慢速生成不中断
    armIdleTimer();
  });
  armIdleTimer();
  try {
    await Promise.race([consume, timedOut]);
  } catch (e) {
    (aiResponse as any)?.return?.();
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return fullText;
}

// 构造 Workers AI 调用参数：采样参数有值才带，避免 undefined 覆盖默认行为。
// tools 仅 Anthropic 分支透传（OpenAI 分支的 tools 结构不同，暂不支持）；
// 不支持工具调用的模型会自然报错，比静默丢弃好——客户端至少能看到失败原因。
// OpenAI / Anthropic 两个转换分支共用。
function buildAIOptions(
  body: any,
  messages: { role: string; content: string }[],
  extra?: { tools?: unknown }
) {
  const options: {
    messages: typeof messages;
    stream: boolean;
    max_tokens?: number;
    temperature?: number;
    tools?: unknown;
  } = {
    messages,
    stream: true, // 始终流式接收 Workers AI，再按客户端需求转换
  };
  if (typeof body.max_tokens === "number") options.max_tokens = body.max_tokens;
  if (typeof body.temperature === "number") options.temperature = body.temperature;
  if (extra?.tools !== undefined) options.tools = extra.tools;
  return options;
}

// 判断是否为"模型不存在"类错误：Workers AI 对无效 model 抛错时 message 带相关字样。
// 这类错误应映射为 404 而非 500，客户端（OpenAI SDK / Claude Code）的重试与报错展示更友好。
function isModelNotFound(e: any): boolean {
  const msg = String(e?.message ?? e).toLowerCase();
  return /model.*(not found|not exist|invalid|no such)|no such model|unknown model/.test(msg);
}

// 统一错误响应：OpenAI 分支用 {error:{message}}，Anthropic 分支用 {type:"error"}
function errorResponse(
  status: number,
  body: { error: { message: string } } | { type: "error"; error: { type: string; message: string } }
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// ===== Anthropic Messages 兼容接口：按模型 ID 分流 =====
// @cf/* 模型走 Workers AI 转换；其余（claude-* 等）透传到 api.anthropic.com。
// 透传分支保留 anthropic-beta / safeguards / safeguard_results，使 Claude Code
// auto mode 的 server-side classifier 检查可生效（不再产生额外计费）。
async function handleMessages(request: Request, env: Env): Promise<Response> {
  // 读取原始 body 文本：透传分支需原样转发（保留 safeguards 等所有字段），
  // 转换分支需解析出 model 做分流。
  const bodyText = await request.text();
  let body: any;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return errorResponse(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "Invalid JSON" },
    });
  }

  const model: string = body.model ?? "";
  if (model.startsWith("@cf/")) {
    return handleMessagesViaWorkersAI(env, body);
  }
  return proxyToAnthropic(request, env, bodyText);
}

// 透传到 api.anthropic.com：请求原样转发，流式响应逐块透传，不缓冲、不改写。
async function proxyToAnthropic(
  request: Request,
  env: Env,
  bodyText: string
): Promise<Response> {
  if (!env.ANTHROPIC_API_KEY) {
    return errorResponse(503, {
      type: "error",
      error: { type: "configuration_error", message: "ANTHROPIC_API_KEY not set" },
    });
  }

  const url = new URL(request.url);
  const targetUrl = `https://api.anthropic.com/v1/messages${url.search}`;

  const headers = new Headers();
  // 必须原样透传 anthropic-beta（与 body 中的 safeguards 字段成对，缺失则 classifier 失效）
  const beta = request.headers.get("anthropic-beta");
  if (beta) headers.set("anthropic-beta", beta);
  headers.set("anthropic-version", request.headers.get("anthropic-version") ?? "2023-06-01");
  // 网关统一凭证：覆盖客户端凭证
  headers.set("x-api-key", env.ANTHROPIC_API_KEY);
  headers.set("Authorization", `Bearer ${env.ANTHROPIC_API_KEY}`);
  headers.set("Content-Type", "application/json");
  // Claude Platform on AWS 需要
  const wsId = request.headers.get("anthropic-workspace-id");
  if (wsId) headers.set("anthropic-workspace-id", wsId);

  const proxyReq = new Request(targetUrl, {
    method: "POST",
    headers,
    body: bodyText,
  });

  const resp = await fetch(proxyReq, { signal: request.signal });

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
  responseHeaders.set("Access-Control-Allow-Origin", "*");
  // 让浏览器 JS 能读到这些排障 / 限流头，否则 CORS 下对 JS 不可见
  responseHeaders.set("Access-Control-Expose-Headers",
    "request-id, retry-after, x-should-retry, anthropic-ratelimit-unified-*");

  return new Response(resp.body, {
    status: resp.status,
    headers: responseHeaders,
  });
}

// Workers AI 转换分支：把 Anthropic Messages 请求转成 Workers AI 调用，
// 再把 Workers AI 的 SSE 输出转回 Anthropic Messages 格式（流式 / 非流式）。
async function handleMessagesViaWorkersAI(env: Env, body: any): Promise<Response> {
  const model = body.model as string;
  const stream = body.stream === true;

  // Anthropic system 可能是 string 或 [{type:"text",text}]
  const aiMessages: { role: string; content: string }[] = [];
  if (body.system) {
    const sysText =
      typeof body.system === "string"
        ? body.system
        : Array.isArray(body.system)
          ? body.system.filter((s: any) => s.type === "text").map((s: any) => s.text).join("\n")
          : "";
    if (sysText) aiMessages.push({ role: "system", content: sysText });
  }

  // Anthropic content 可能是 string 或 [{type:"text"},{type:"tool_use"},{type:"tool_result"}]
  for (const m of body.messages ?? []) {
    let content: string;
    if (typeof m.content === "string") {
      content = m.content;
    } else if (Array.isArray(m.content)) {
      content = m.content
        .map((c: any) => {
          if (c.type === "text") return c.text ?? "";
          // 保留工具名：裸 JSON 无头无尾，模型无从知道这是什么调用
          if (c.type === "tool_use") return `Tool call: ${c.name ?? "unknown"}(${JSON.stringify(c.input ?? {})})`;
          if (c.type === "tool_result") {
            // tool_result.content 可能是 string 或 [{type:"text",text}]（Claude Code 常用数组形式）
            if (typeof c.content === "string") return c.content;
            if (Array.isArray(c.content))
              return c.content.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n");
            return "";
          }
          return "";
        })
        .join("\n");
    } else {
      content = "";
    }
    aiMessages.push({ role: m.role, content });
  }

  const promptTokens = aiMessages.reduce(
    (sum: number, m: { content: string }) => sum + estimateTokens(m.content),
    0
  );

  const aiOptions = buildAIOptions(body, aiMessages, { tools: body.tools });

  // 始终流式接收 Workers AI，再按客户端需求转换
  // @ts-ignore
  const aiResponse = await env.AI.run(model, aiOptions);

  const messageId = `msg_${Date.now().toString(36)}`;

  if (stream) {
    let outputTokens = 0;
    return streamAIAsSSE(aiResponse as unknown as AsyncIterable<string | Uint8Array>, {
      heartbeat: (send) => send(`event: ping\ndata: {"type":"ping"}\n\n`),
      onStart: (send) => {
        const sse = (event: string, data: any) => send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        sse("message_start", {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            content: [],
            model,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: promptTokens, output_tokens: 0 },
          },
        });
        sse("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
      },
      onText: (text, send) => {
        outputTokens += estimateTokens(text);
        send(`event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        })}\n\n`);
      },
      onDone: (send) => {
        const sse = (event: string, data: any) => send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        sse("content_block_stop", { type: "content_block_stop", index: 0 });
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: outputTokens },
        });
        sse("message_stop", { type: "message_stop" });
      },
      onError: (e, send) => {
        send(`event: error\ndata: ${JSON.stringify({
          type: "error",
          error: { type: "internal_error", message: String(e?.message ?? e) },
        })}\n\n`);
      },
    });
  } else {
    const fullText = await collectFullText(aiResponse as unknown as AsyncIterable<string | Uint8Array>);
    const outputTokens = estimateTokens(fullText);

    const responseData = {
      id: messageId,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: fullText }],
      model,
      stop_reason: "end_turn",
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // 统一给所有响应补 CORS 头：预检之外的实际响应若缺此头，
    // 浏览器端会因同源策略读不到 body（即便请求本身是 200）
    const response = await handleRequest(request, env);
    response.headers.set("Access-Control-Allow-Origin", "*");
    return response;
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

    // 健康检查：置于鉴权之前，外部拨测（uptime monitor）无需携带凭证即可探活
    if (url.pathname === "/health") {
      return new Response("OK", { status: 200 });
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

    // 基础认证检查（如果设置了 API_KEY）。
    // 同时接受 Authorization: Bearer（OpenAI 习惯）与 x-api-key（Anthropic 习惯，Claude Code 用后者）。
    if (env.API_KEY) {
      const apiKey =
        request.headers.get("Authorization")?.replace(/^Bearer\s+/, "") ??
        request.headers.get("x-api-key");
      if (!apiKey || !safeEqual(apiKey, env.API_KEY)) {
        // 错误格式按接口区分：/v1/messages 的客户端期待 Anthropic 错误结构
        if (url.pathname === "/v1/messages") {
          return errorResponse(401, {
            type: "error",
            error: { type: "authentication_error", message: "Incorrect API key" },
          });
        }
        return errorResponse(401, { error: { message: "Incorrect API key" } });
      }
    }

    // 1. 模型列表接口 (OpenAI 兼容)
    if (url.pathname === "/v1/models" && request.method === "GET") {
      const models = {
        object: "list",
        data: [
          {
            id: "@cf/qwen/qwen3-30b-a3b-fp8",
            object: "model",
            created: 1677610602,
            owned_by: "qwen",
            // 极致省：MoE仅3B激活，免费额度撑最久
          },
          {
            id: "@cf/zai-org/glm-4.7-flash",
            object: "model",
            created: 1677610602,
            owned_by: "zai-org",
            // 首选：原生多轮工具调用，对Claude Code最友好
          },
          {
            id: "@cf/qwen/qwen2.5-coder-32b-instruct",
            object: "model",
            created: 1677610602,
            owned_by: "qwen",
            // 编程专用：写代码场景
          },
          {
            id: "@cf/google/gemma-4-26b-a4b-it",
            object: "model",
            created: 1677610602,
            owned_by: "google",
            // 便宜且质量在线
          },
          {
            id: "@cf/openai/gpt-oss-20b",
            object: "model",
            created: 1677610602,
            owned_by: "openai",
            // 推理/agent能力强的开源权重
          },
          {
            id: "@cf/mistralai/mistral-small-3.1-24b-instruct",
            object: "model",
            created: 1677610602,
            owned_by: "mistralai",
            // 多模态，稍贵
          },
          {
            id: "@cf/meta/llama-3.1-8b-instruct-awq",
            object: "model",
            created: 1677610602,
            owned_by: "meta",
            // 纯学习够，工具调用较弱
          },
        ],
      };
      return new Response(JSON.stringify(models), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    // 2. 文本生成接口
    if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
      let body: any;
      try {
        body = await request.json() as any;
      } catch {
        // 坏 JSON 是客户端问题，应 400 而非 500
        return errorResponse(400, { error: { message: "Invalid JSON" } });
      }
      try {
        const { model, messages, stream = false, stream_options } = body;

        // 简单的请求参数校验
        if (!model || !messages || !Array.isArray(messages)) {
          return errorResponse(400, { error: { message: "model and messages are required, messages must be an array" } });
        }

        // 检查是否需要返回 usage
        const includeUsage = stream_options?.include_usage === true;

        let promptTokens = 0;
        for (const msg of messages) {
          if (typeof msg.content === "string") {
            promptTokens += estimateTokens(msg.content);
          } else if (Array.isArray(msg.content)) {
            for (const contentPart of msg.content) {
              if (contentPart.type === "text") {
                promptTokens += estimateTokens(contentPart.text || "");
              }
            }
          }
        }

        // 透传采样参数（buildAIOptions 内部有值才带）
        const aiOptions = buildAIOptions(body, messages.map((m: any) => ({
          role: m.role,
          content: typeof m.content === "string" ? m.content :
                   (Array.isArray(m.content)
                     ? m.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n")
                     : ""),
        })));

        // 执行 Workers AI 推理（始终开启流式接收，前端按需处理）
        // @ts-ignore
        const aiResponse = await env.AI.run(model, aiOptions);

        if (stream) {
          // ===== 流式响应分支 =====
          // 同一次 completion 的所有 chunk 共享同一个 id（OpenAI 规范）
          const completionId = `chatcmpl-${Date.now().toString(36)}`;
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

          return streamAIAsSSE(aiResponse as unknown as AsyncIterable<string | Uint8Array>, {
            // OpenAI 心跳用 SSE 注释行，客户端自动忽略
            heartbeat: (send) => send(`: heartbeat\n\n`),
            onStart: (send) => send(chunk({ role: "assistant", content: "" }, null)),
            onText: (text, send) => {
              completionTokens += estimateTokens(text);
              send(chunk({ content: text }, null));
            },
            onDone: (send) => {
              // 无论是否请求 usage，都先发一个明确的 stop 收尾块
              send(chunk({}, "stop"));
              // 根据客户端是否请求 include_usage，发送 usage 收尾块
              if (includeUsage) {
                send(
                  chunk({}, "stop", {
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
              send(`data: ${JSON.stringify({ error: String(e?.message ?? e) })}\n\n`);
            },
          });
        } else {
          // ===== 非流式响应分支 =====
          const fullText = await collectFullText(aiResponse as unknown as AsyncIterable<string | Uint8Array>);

          const completionTokens = estimateTokens(fullText);

          const responseData = {
            id: `chatcmpl-${Date.now()}`,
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
                  content: fullText,
                },
                finish_reason: "stop",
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
          return errorResponse(404, { error: { message: `Model '${body?.model}' not found` } });
        }
        return errorResponse(500, { error: { message: String(e?.message ?? e) } });
      }
    }

    // 3. Anthropic Messages 兼容接口（按模型分流：@cf/* → Workers AI，其余 → Anthropic 透传）
    if (url.pathname === "/v1/messages" && request.method === "POST") {
      try {
        return await handleMessages(request, env);
      } catch (e: any) {
        // 模型不存在 → Anthropic 语义的 not_found_error / 404，
        // Claude Code 会显示 "model not found" 而非笼统的 "api_error"
        if (isModelNotFound(e)) {
          return errorResponse(404, {
            type: "error",
            error: { type: "not_found_error", message: `model: ${e?.message ?? e}` },
          });
        }
        // 兜底：模型不存在 / Workers AI 内部错误等，返回 Anthropic 格式错误而非裸 500
        return errorResponse(500, {
          type: "error",
          error: { type: "api_error", message: String(e.message ?? e) },
        });
      }
    }

    // 健康检查已在 handleRequest 开头（鉴权之前）处理
    return errorResponse(404, {
      error: { message: `Not Found: ${url.pathname}` },
    });
}
