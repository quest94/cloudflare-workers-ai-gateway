

export interface Env {
  AI: Ai;
  // 两者均为 secret，未设置时运行时是 undefined，故声明为可选
  ACCESS_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
}

// 心跳间隔：静默超过该时长补发心跳防客户端超时
const HEARTBEAT_MS = 15_000;
// 流式兜底：静默超过该时长视为上游挂死，发 error 事件并终止流
const STALL_TIMEOUT_MS = 300_000;
// 透传 Anthropic 的连接阶段超时：数秒内拿不到响应头视为连不上，避免 Worker 无限等待
const CONNECT_TIMEOUT_MS = 30_000;

// CJK 区间正则提到模块级：replace 对 global 正则会重置 lastIndex，共享安全，
// 避免流式分支每个 chunk 都重建 RegExp 对象
const CJK_RE = /[一-鿿぀-ヿ가-힯]/g;

// 请求体大小上限：防恶意大 body 白耗 Worker CPU/内存（10MB）
const MAX_BODY_BYTES = 10 * 1024 * 1024;

// /v1/models 的静态模型列表：提到模块级，避免每次请求重建 7 个对象
const MODELS = {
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
// 预序列化：/v1/models 每次请求直接返回字符串，省去重复 JSON.stringify
const MODELS_JSON = JSON.stringify(MODELS);

// 启发式 token 估算（中日韩字符约 1 token，其他字符 0.25 token）
export function estimateTokens(text: string): number {
  if (!text) return 0;
  // 一次扫描统计 CJK 字符数（U+4E00–U+9FFF 汉字、U+3040–U+30FF 假名、U+AC00–U+D7AF 谚文），
  // 其余按 0.25 token/UTF-16 码元估算。大 prompt 下逐字符正则会成为 CPU 热点，故整体扫描；
  // 用 replace 剔除 CJK 后按长度差计数，避免 match 为每个命中字符分配数组元素。
  const nonCjk = text.replace(CJK_RE, "").length;
  const cjk = text.length - nonCjk;
  return Math.ceil(cjk + nonCjk * 0.25);
}

// 从 OpenAI / Anthropic 的 content 字段抽取文本：string 直返，
// 数组形式只取 type === "text" 且 text 为 string 的片段拼接（多模态 content 中的图片等被忽略）
export function extractText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      // 非字符串 text（数字/对象）整项丢弃：否则会被 join 隐式转成 "[object Object]"
      // 或留下空段造成尾部多余换行
      .filter((c: any) => c?.type === "text" && typeof c?.text === "string")
      .map((c: any) => c.text)
      .join("\n");
  return "";
}

// 恒时比较 API key，避免逐字符短路比较的时序侧信道。
// 长度不同直接返回 false（仅泄露长度，不泄露内容）。
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 生成并发安全 ID：时间戳 + 随机后缀，同毫秒的并发请求不会碰撞
function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

// 安全终止上游迭代器：流可能已被客户端取消 / 上游已关闭，return() 会抛 TypeError，
// 静默吞掉即可（终止只是提前结束消费的优化，失败不影响正确性）
function safeReturn(aiResponse: any) {
  try {
    aiResponse?.return?.();
  } catch {
    // 上游流已关闭，无需处理
  }
}

// ===== Workers AI 工具调用累积 =====
// 流式 tool_calls 有两种可能形态：vLLM 式增量片段（每次只带 arguments 的一小段）
// 与整段重发（每次携带完整 arguments）。判断规则：新片段若以已累积内容为前缀则视为
// 整段重发直接替换，否则视为增量追加；无 index 但工具名变化时视为新的一次调用。
export interface AccumulatedToolCall {
  id: string;
  name: string;
  arguments: string;
}

// 累积流式 tool_calls，返回每个增量对应的槽位序号（供 OpenAI 输出补 index 用）。
// 匹配已有调用的优先级：id > index > 名字（从后往前）。
//  - id 是 OpenAI 形态的稳定锚点，index 乱序时也能归并到正确调用；
//  - 无 id 无 index 的 vLLM 形态用名字从后往前匹配，同名调用交替时不会误开新槽。
export function accumulateToolCalls(store: AccumulatedToolCall[], items: any[]): (number | undefined)[] {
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
      // 名字缺省或找不到同名调用：name 非空视为新调用开新槽，否则续写最后一个
      slot = name ? store.length : (store.length ? store.length - 1 : 0);
    }

    if (!store[slot]) store[slot] = { id: "", name: "", arguments: "" };
    const cur = store[slot];
    if (name) cur.name = name;
    if (id && !cur.id) cur.id = id;
    // 兜底：vLLM 形态首段可能不带 id，补一个稳定 id 让客户端 SDK 能归并增量
    if (!cur.id) cur.id = genId("call");
    cur.arguments = args.startsWith(cur.arguments) ? args : cur.arguments + args;
    slots.push(slot);
  }
  return slots;
}

// 过滤出有效调用（有工具名的），供输出转换使用
export function validToolCalls(store: AccumulatedToolCall[]): AccumulatedToolCall[] {
  return store.filter((t) => t.name);
}

// 工具调用 token 估算：无有效调用时为 0，避免 JSON.stringify([]) 把 "[]" 算成 1 token
export function estimateToolTokens(tools: AccumulatedToolCall[]): number {
  return tools.length ? estimateTokens(JSON.stringify(tools)) : 0;
}

// Anthropic tools（{name, description, input_schema}）→ Workers AI / OpenAI 格式
export function convertAnthropicTools(tools: any): unknown {
  if (!Array.isArray(tools)) return undefined;
  const converted = tools
    .filter((t: any) => typeof t?.name === "string" && t.name)
    .map((t: any) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: t.input_schema ?? { type: "object", properties: {} },
      },
    }));
  return converted.length ? converted : undefined;
}

// Anthropic tool_choice → OpenAI 语义（Workers AI 后端 vLLM 兼容）：
// auto→auto，any→required，tool→具名 function，none→none（显式禁用工具）。
// 不支持的值返回 undefined 交给模型默认。
export function convertAnthropicToolChoice(tc: any): unknown {
  if (!tc || typeof tc !== "object") return undefined;
  if (tc.type === "auto") return "auto";
  if (tc.type === "any") return "required";
  if (tc.type === "none") return "none";
  if (tc.type === "tool" && tc.name) return { type: "function", function: { name: tc.name } };
  return undefined;
}

// 从一个 Workers AI SSE 数据块中抽取文本与工具调用增量。
// 兼容三种形态：binding 常规输出（response/response_text 为字符串）、
// vLLM 式把结构化输出放在 response 对象里、OpenAI REST 兼容形态（choices[0].delta）。
// response 为对象时不能当文本透传（会被 JSON.stringify 成字符串发给客户端）。
export function extractChunk(parsed: any): { text: string; toolCalls?: any[] } {
  let text = "";
  let toolCalls: any[] | undefined;
  if (typeof parsed.response === "string") text = parsed.response;
  else if (typeof parsed.response_text === "string") text = parsed.response_text;
  else if (parsed.response && typeof parsed.response === "object") {
    if (typeof parsed.response.content === "string") text = parsed.response.content;
    if (Array.isArray(parsed.response.tool_calls)) toolCalls = parsed.response.tool_calls;
  }
  if (Array.isArray(parsed.tool_calls)) toolCalls = parsed.tool_calls;
  const delta = parsed.choices?.[0]?.delta;
  if (delta) {
    if (typeof delta.content === "string" && delta.content) text += delta.content;
    if (Array.isArray(delta.tool_calls)) toolCalls = delta.tool_calls;
  }
  return { text, toolCalls };
}

export async function parseSSEChunks(
  rawChunks: AsyncIterable<string | Uint8Array>,
  onText: (text: string) => boolean | void,
  onToolCalls?: (toolCalls: any[]) => boolean | void
) {
  const decoder = new TextDecoder();
  let buffer = "";
  // 单行数据的统一处理：解析 JSON、抽取文本与工具调用增量。
  // 返回 false 表示上游应停止消费（客户端已断开）。循环内与结尾 flush 共用，
  // 避免两处解析逻辑漂移。
  const processData = (data: string): boolean => {
    try {
      const { text, toolCalls } = extractChunk(JSON.parse(data));
      // onText 返回 false 表示停止消费（客户端已断开），提前结束上游迭代
      if (text && onText(text) === false) return false;
      // 工具调用增量（vLLM 式流式 tool_calls），交给上层按协议转换
      if (onToolCalls && toolCalls?.length && onToolCalls(toolCalls) === false) return false;
    } catch {
      // 忽略非 JSON 行
    }
    return true;
  };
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
      if (!processData(data)) return;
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
      if (data) processData(data);
    }
  }
}

// ===== 流式输出通用骨架 =====
// OpenAI / Anthropic 两套流式分支共用：心跳防超时、逐行容错解析 Workers AI SSE、
// 异常兜底与流清理。协议差异通过回调注入：
//   heartbeat —— 心跳载荷（OpenAI 用注释行，Anthropic 用 ping 事件）
//   onStart   —— 流开始前的事件（首块 / message_start）
//   onText    —— 每收到一段文本（同时用于 token 计数）
//   onToolCalls —— 每收到一段工具调用增量（同时用于累积）
//   onDone    —— 正常收尾（finish 块 / message_stop）
//   onError   —— 异常转协议内错误事件
export function streamAIAsSSE(
  aiResponse: AsyncIterable<string | Uint8Array>,
  hooks: {
    heartbeat: (send: (data: string) => void) => void;
    onStart?: (send: (data: string) => void) => void;
    onText: (text: string, send: (data: string) => void) => void;
    onToolCalls?: (toolCalls: any[], send: (data: string) => void) => void;
    onDone: (send: (data: string) => void) => void;
    onError: (err: any, send: (data: string) => void) => void;
  }
): Response {
  const enc = new TextEncoder();
  let cancelled = false; // 客户端断开后置位，提前结束对上游流的消费
  const responseStream = new ReadableStream({
    async start(controller) {
      const send = (data: string) => {
        // enqueue 在流已关闭/客户端断开竞态下会抛 TypeError，吞掉避免二次 enqueue 形成 unhandled rejection
        if (cancelled) return;
        try {
          controller.enqueue(enc.encode(data));
        } catch {
          cancelled = true;
        }
      };
      let lastActivity = Date.now();
      let lastHeartbeat = Date.now();
      // 心跳与挂死兜底合并到同一个 1s tick：静默超过 HEARTBEAT_MS 补发心跳，
      // 超过 STALL_TIMEOUT_MS 发协议内 error 并终止。相比「每次 chunk 重建 stall timer」
      // 少一个变量、免高频 chunk 下的 clearTimeout/setTimeout，1s 采样抖动对 300s 阈值可忽略。
      // lastHeartbeat 单独记录上次心跳时刻：否则静默超过 15s 后每秒都会进心跳分支，
      // 形成心跳洪泛，Anthropic 的 ping 会持续喂活客户端 stall 检测，掩盖真实挂起。
      let tick: ReturnType<typeof setInterval> | undefined;
      const stopTick = () => clearInterval(tick);
      tick = setInterval(() => {
        if (cancelled) return;
        const now = Date.now();
        const idle = now - lastActivity;
        if (idle >= STALL_TIMEOUT_MS) {
          hooks.onError(new Error(`Workers AI stream stalled for over ${STALL_TIMEOUT_MS}ms`), send);
          // 置位 cancelled：阻止后续 onDone / onText 再写入已关闭的流
          cancelled = true;
          stopTick();
          safeReturn(aiResponse);
          // close 抛 TypeError 说明流已被客户端取消，静默吞掉
          try { controller.close(); } catch { /* 流已被客户端取消 */ }
        } else if (idle >= HEARTBEAT_MS && now - lastHeartbeat >= HEARTBEAT_MS) {
          lastHeartbeat = now;
          hooks.heartbeat(send);
        }
      }, 1_000);

      try {
        hooks.onStart?.(send);
        await parseSSEChunks(
          aiResponse,
          (text) => {
            if (cancelled) return false; // 客户端已断开，停止消费剩余输出
            lastActivity = Date.now();
            hooks.onText(text, send);
          },
          (toolCalls) => {
            if (cancelled) return false;
            lastActivity = Date.now();
            return hooks.onToolCalls?.(toolCalls, send);
          }
        );
        if (!cancelled) hooks.onDone(send);
      } catch (e: any) {
        hooks.onError(e, send);
      } finally {
        stopTick();
        // cancel() 之后 close 会抛 TypeError，静默吞掉即可
        try { controller.close(); } catch { /* 流已被客户端取消 */ }
      }
    },
    // 客户端断开连接时触发：置位标记并终止上游迭代器，
    // 停止消费 Workers AI 输出（Workers 按 CPU 时间计费，不白烧钱）
    cancel() {
      cancelled = true;
      safeReturn(aiResponse);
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

// 非流式聚合：消费 Workers AI SSE 流，拼出完整文本与累积后的工具调用。
// 超时兜底：空闲超过 idleMs（自上次收到文本起算）才判挂起，长生成不会被误杀；
// 触发时抛错并终止上游迭代器（Workers AI 按 CPU 时间计费）。
export async function collectFullText(
  aiResponse: AsyncIterable<string | Uint8Array>,
  // 非流式聚合的挂死兜底与流式 STALL_TIMEOUT_MS 对齐，慢速长生成不会被误杀
  idleMs = STALL_TIMEOUT_MS
): Promise<{ text: string; toolCalls: AccumulatedToolCall[] }> {
  let fullText = "";
  const toolCallStore: AccumulatedToolCall[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onIdle: () => void = () => {};
  const armIdleTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(onIdle, idleMs);
  };
  const timedOut = new Promise<never>((_, reject) => {
    onIdle = () => reject(new Error(`Workers AI stream idle for over ${idleMs}ms`));
  });
  const consume = parseSSEChunks(
    aiResponse,
    (text) => {
      fullText += text;
      // 每收到一段文本重置计时：真正的"挂起"才超时，正常慢速生成不中断
      armIdleTimer();
    },
    (toolCalls) => {
      accumulateToolCalls(toolCallStore, toolCalls);
      armIdleTimer();
    }
  );
  // 提前挂空 catch：超时分支下 consume 若后续再 reject 会成为 unhandled rejection
  consume.catch(() => {});
  armIdleTimer();
  try {
    await Promise.race([consume, timedOut]);
  } catch (e) {
    safeReturn(aiResponse);
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return { text: fullText, toolCalls: validToolCalls(toolCallStore) };
}

// 构造 Workers AI 调用参数：采样参数有值才带，避免 undefined 覆盖默认行为。
// tools / tool_choice 由调用方按协议转换后传入（OpenAI 分支直接透传，
// Anthropic 分支经 convertAnthropicTools / convertAnthropicToolChoice 转换）；
// 不支持工具调用的模型会自然报错，比静默丢弃好——客户端至少能看到失败原因。
// OpenAI / Anthropic 两个转换分支共用。
export function buildAIOptions(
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
  // 新版 OpenAI SDK 对 reasoning 模型默认发 max_completion_tokens（已弃用 max_tokens），
  // 透传之，避免静默回退到 Workers AI 默认值
  else if (typeof body.max_completion_tokens === "number") options.max_tokens = body.max_completion_tokens;
  if (typeof body.temperature === "number") options.temperature = body.temperature;
  if (typeof body.top_p === "number") options.top_p = body.top_p;
  // OpenAI 的 stop 是 string | string[]；Anthropic 的 stop_sequences 是 string[]，
  // 统一收敛成非空 string[]（Workers AI / vLLM 只认数组形态）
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

// 判断是否为"模型不存在"类错误：Workers AI 对无效 model 抛错时 message 带相关字样。
// 这类错误应映射为 404 而非 500，客户端（OpenAI SDK / Claude Code）的重试与报错展示更友好。
export function isModelNotFound(e: any): boolean {
  const msg = String(e?.message ?? e).toLowerCase();
  return /model.*(not found|not exist|invalid|no such)|no such model|unknown model/.test(msg);
}

// 统一错误响应：OpenAI 分支用 {error:{message}}，Anthropic 分支用 {type:"error"}
export function errorResponse(
  status: number,
  body: { error: { message: string; type?: string } } | { type: "error"; error: { type: string; message: string } }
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
export async function handleMessages(request: Request, env: Env): Promise<Response> {
  // 读取原始 body 文本：透传分支需原样转发（保留 safeguards 等所有字段），
  // 转换分支需解析出 model 做分流。
  const bodyText = await request.text();
  // chunked 无 content-length 时前面的 content-length 拦截会漏过，这里补一道防御性检查
  if (bodyText.length > MAX_BODY_BYTES) {
    return errorResponse(413, {
      type: "error",
      error: { type: "invalid_request_error", message: "payload too large" },
    });
  }
  let body: any;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return errorResponse(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "Invalid JSON" },
    });
  }
  // JSON.parse("null") 会返回 null 不抛错，需显式拦截非对象 body，避免下面访问属性抛 TypeError
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return errorResponse(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "request body must be a JSON object" },
    });
  }

  const model = typeof body.model === "string" ? body.model : "";
  // 透传前先校验 model：缺失或非字符串时直接 400，省一次注定失败的上游往返
  if (!model) {
    return errorResponse(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "model is required" },
    });
  }
  if (model.startsWith("@cf/")) {
    // 转换分支需要遍历 body.messages；非数组会在 for...of 抛 TypeError → 500，应 400
    if (!Array.isArray(body.messages)) {
      return errorResponse(400, {
        type: "error",
        error: { type: "invalid_request_error", message: "messages must be an array" },
      });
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
      return errorResponse(504, {
        type: "error",
        error: { type: "api_error", message: `Anthropic upstream connect timeout after ${CONNECT_TIMEOUT_MS}ms` },
      });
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
    return errorResponse(502, {
      type: "error",
      error: { type: "api_error", message: `Anthropic upstream returned ${resp.status}` },
    });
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
  responseHeaders.set("Access-Control-Allow-Origin", "*");
  // 让浏览器 JS 能读到这些排障 / 限流头，否则 CORS 下对 JS 不可见。
  // Expose-Headers 不支持前缀通配符，anthropic-ratelimit-unified-* 必须显式列出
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

  // Anthropic system 可能是 string 或 [{type:"text",text}]
  const aiMessages: { role: string; content: string }[] = [];
  if (body.system) {
    const sysText =
      typeof body.system === "string"
        ? body.system
        : Array.isArray(body.system)
          ? body.system
              .filter((s: any) => s && s.type === "text")
              .map((s: any) => (typeof s.text === "string" ? s.text : ""))
              .join("\n")
          : "";
    if (sysText) aiMessages.push({ role: "system", content: sysText });
  }

  // Anthropic content 可能是 string 或 [{type:"text"},{type:"tool_use"},{type:"tool_result"}]
  for (const m of body.messages ?? []) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue; // 数组含 null/原始值/嵌套数组时跳过，避免访问属性抛 TypeError
    let content: string;
    if (typeof m.content === "string") {
      content = m.content;
    } else if (Array.isArray(m.content)) {
      content = m.content
        .map((c: any) => {
          if (!c || typeof c !== "object") return ""; // 数组含 null/原始值，跳过
          if (c.type === "text") return typeof c.text === "string" ? c.text : "";
          // 保留工具名：裸 JSON 无头无尾，模型无从知道这是什么调用
          if (c.type === "tool_use")
            return `Tool call: ${typeof c.name === "string" && c.name ? c.name : "unknown"}(${JSON.stringify(c.input ?? {})})`;
          if (c.type === "tool_result") {
            // tool_result.content 可能是 string 或 [{type:"text",text}]（Claude Code 常用数组形式）
            const text = extractText(c.content);
            // is_error 标记工具执行失败，丢弃会导致模型误判调用成功、基于错误结果继续推理
            return c.is_error === true ? `Tool error: ${text}` : text;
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

  // 过滤后消息为空（messages: [] 或无 system）时，下游 Workers AI 会报 500，应 400
  if (!aiMessages.length) {
    return errorResponse(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "messages must not be empty" },
    });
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
        return errorResponse(401, {
          type: "error",
          error: { type: "authentication_error", message: "Incorrect API key" },
        });
      }
      return errorResponse(401, { error: { message: "Incorrect API key", type: "invalid_request_error" } });
    }
  }

  // 请求体大小上限：防恶意大 body 白耗 Worker CPU/内存。仅在声明 content-length 时拦截，
  // 缺失（chunked 无长度）时无法提前拦，属防御性兜底。
  if (request.method === "POST") {
    const len = Number(request.headers.get("content-length"));
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
      if (url.pathname === "/v1/messages") {
        return errorResponse(413, {
          type: "error",
          error: { type: "invalid_request_error", message: "payload too large" },
        });
      }
      return errorResponse(413, { error: { message: "payload too large", type: "invalid_request_error" } });
    }
  }

  // 1. 模型列表接口 (OpenAI 兼容)
  if (url.pathname === "/v1/models" && request.method === "GET") {
    return new Response(MODELS_JSON, {
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  // 2. 文本生成接口
  if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
    let body: any;
    const bodyText = await request.text();
    // chunked 无 content-length 时前面的 content-length 拦截会漏过，这里补一道：
    // 文本已读入内存，但能省掉后续 JSON.parse 与 AI.run 的 CPU。length 是 UTF-16 码元数，
    // 对中文会低估 3 倍，但对超大 body 拦截仍有效（主防线是 content-length）。
    if (bodyText.length > MAX_BODY_BYTES) {
      return errorResponse(413, { error: { message: "payload too large", type: "invalid_request_error" } });
    }
    try {
      body = JSON.parse(bodyText);
    } catch {
      // 坏 JSON 是客户端问题，应 400 而非 500
      return errorResponse(400, { error: { message: "Invalid JSON", type: "invalid_request_error" } });
    }
    // request.json() 对 "null" 返回 null 不抛错，解构 null 会抛 TypeError → 500，应 400
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse(400, { error: { message: "request body must be a JSON object", type: "invalid_request_error" } });
    }
    try {
      const { model, messages, stream = false, stream_options } = body;

      // 简单的请求参数校验：model 必须是非空字符串（对象/数组是 truthy 会漏过 !model）
      if (typeof model !== "string" || !model || !messages || !Array.isArray(messages)) {
        return errorResponse(400, { error: { message: "model and messages are required, messages must be an array", type: "invalid_request_error" } });
      }

      // 检查是否需要返回 usage
      const includeUsage = stream_options?.include_usage === true;

      // messages 数组本身已校验为数组，但元素可能为 null/原始值/嵌套数组，
      // 过滤掉避免访问属性抛 TypeError → 500；嵌套数组会生成 role:undefined 的脏消息
      const validMessages = messages.filter(
        (m: any) => m && typeof m === "object" && !Array.isArray(m)
      );

      // 一次 extractText 复用给 token 计数与 AI 调用，避免每个消息抽取两遍文本
      const aiMessages = validMessages.map((m: any) => {
        let content = extractText(m.content);
        // assistant 的工具调用历史在 message.tool_calls 字段（此时 content 为 null），
        // 不补进文本会导致多轮工具调用上下文断裂——模型看不到自己上一轮调用了什么
        if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
          const calls = m.tool_calls
            .map((tc: any) => `Tool call: ${tc?.function?.name ?? "unknown"}(${tc?.function?.arguments ?? ""})`)
            .join("\n");
          content = content ? `${content}\n${calls}` : calls;
        }
        return { role: m.role, content };
      });

      let promptTokens = 0;
      for (const m of aiMessages) {
        promptTokens += estimateTokens(m.content);
      }

      // 过滤后消息为空（messages: [] 或全为非法元素）时，下游 Workers AI 会报 500，应 400
      if (!aiMessages.length) {
        return errorResponse(400, { error: { message: "messages must not be empty", type: "invalid_request_error" } });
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
          return errorResponse(404, { error: { message: `Model '${body?.model}' not found`, type: "invalid_request_error" } });
        }
        return errorResponse(500, { error: { message: String(e?.message ?? e), type: "api_error" } });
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
    // Anthropic 路径的错误用 Anthropic 格式（如 /v1/messages 的 GET 探测），
    // 其余路径沿用 OpenAI 格式
    if (url.pathname.startsWith("/v1/messages")) {
      return errorResponse(404, {
        type: "error",
        error: { type: "not_found_error", message: `Not Found: ${url.pathname}` },
      });
    }
    return errorResponse(404, {
      error: { message: `Not Found: ${url.pathname}`, type: "invalid_request_error" },
    });
}
