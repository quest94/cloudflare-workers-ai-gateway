

export interface Env {
  AI: Ai;
  API_KEY: string;
  ANTHROPIC_API_KEY: string;
}

// 启发式 token 估算（中日韩字符约 1 token，其他字符 0.25 token）
function estimateTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  // CJK 统一表意文字 U+4E00–U+9FFF、日文假名 U+3040–U+30FF、韩文谚文 U+AC00–U+D7AF
  const cjkRegex = /[一-鿿぀-ヿ가-힯]/;
  for (const char of text) {
    tokens += cjkRegex.test(char) ? 1 : 0.25;
  }
  return Math.ceil(tokens);
}

async function parseSSEChunks(
  rawChunks: AsyncIterable<string | Uint8Array>,
  onText: (text: string) => void
) {
  let buffer = "";
  for await (const chunk of rawChunks) {
    const raw = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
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
        if (text) onText(text);
      } catch {
        // 忽略非 JSON 行
      }
    }
  }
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
    return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Invalid JSON" } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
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
    return new Response(
      JSON.stringify({ type: "error", error: { type: "configuration_error", message: "ANTHROPIC_API_KEY not set" } }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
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
  const forward = ["content-type", "retry-after", "x-should-retry"];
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
          if (c.type === "tool_use") return JSON.stringify(c.input ?? {});
          if (c.type === "tool_result")
            return typeof c.content === "string" ? c.content : "";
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

  // 始终流式接收 Workers AI，再按客户端需求转换
  // @ts-ignore
  const aiResponse = await env.AI.run(model, { messages: aiMessages, stream: true });

  const messageId = `msg_${Date.now().toString(36)}`;

  if (stream) {
    const responseStream = new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder();
        let outputTokens = 0;
        let heartbeat: ReturnType<typeof setInterval> | null = null;

        const startHeartbeat = () => {
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = setInterval(() => {
            // Anthropic 流式用 ping 事件防止 idle 超时
            controller.enqueue(enc.encode(`event: ping\ndata: {"type":"ping"}\n\n`));
          }, 15000);
        };
        const stopHeartbeat = () => {
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
        };

        const send = (event: string, data: any) => {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };

        try {
          send("message_start", {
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
          send("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          });

          startHeartbeat();
          await parseSSEChunks(aiResponse as unknown as AsyncIterable<string | Uint8Array>, (text) => {
            startHeartbeat();
            outputTokens += estimateTokens(text);
            send("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text },
            });
          });
          stopHeartbeat();

          send("content_block_stop", { type: "content_block_stop", index: 0 });
          send("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: outputTokens },
          });
          send("message_stop", { type: "message_stop" });
        } catch (e: any) {
          controller.enqueue(
            enc.encode(
              `event: error\ndata: ${JSON.stringify({
                type: "error",
                error: { type: "internal_error", message: String(e.message ?? e) },
              })}\n\n`
            )
          );
        } finally {
          stopHeartbeat();
          controller.close();
        }
      },
    });

    return new Response(responseStream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
        "X-Accel-Buffering": "no",
      },
    });
  } else {
    let fullText = "";
    await parseSSEChunks(aiResponse as unknown as AsyncIterable<string | Uint8Array>, (text) => {
      fullText += text;
    });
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
        "Access-Control-Allow-Origin": "*",
      },
    });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // 基础认证检查（如果设置了 API_KEY）
    if (env.API_KEY && request.headers.get("Authorization") !== `Bearer ${env.API_KEY}`) {
      return new Response("Unauthorized", { status: 401 });
    }

    // CORS 预检处理
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        },
      });
    }

    // 1. 模型列表接口 (OpenAI 兼容)
    if (url.pathname === "/v1/models") {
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
      try {
        const body = await request.json<any>();
        const { model, messages, stream = false, stream_options } = body;

        // 简单的请求参数校验
        if (!model || !messages || !Array.isArray(messages)) {
          return new Response("Bad Request", { status: 400 });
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

        // 执行 Workers AI 推理（始终开启流式接收，前端按需处理）
        // @ts-ignore
        const aiResponse = await env.AI.run(model, {
          messages: messages.map((m: any) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content :
                     (Array.isArray(m.content)
                       ? m.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n")
                       : ""),
          })),
          stream: true,
        });

        if (stream) {
          // ===== 流式响应分支 =====
          // 同一次 completion 的所有 chunk 共享同一个 id（OpenAI 规范）
          const completionId = `chatcmpl-${Date.now().toString(36)}`;
          // 每个文本 chunk 都要编码，只创建一个 encoder 复用
          const enc = new TextEncoder();
          const responseStream = new ReadableStream({
            async start(controller) {
              let completionTokens = 0;
              let heartbeat: ReturnType<typeof setInterval> | null = null;

              const startHeartbeat = () => {
                if (heartbeat) clearInterval(heartbeat);
                heartbeat = setInterval(() => {
                  controller.enqueue(enc.encode(`: heartbeat\n\n`));
                }, 15000);
              };

              const stopHeartbeat = () => {
                if (heartbeat) {
                  clearInterval(heartbeat);
                  heartbeat = null;
                }
              };

              try {
                // 发送初始块，带 role 防止客户端超时
                const initialChunk = JSON.stringify({
                  id: completionId,
                  object: "chat.completion.chunk",
                  created: Math.floor(Date.now() / 1000),
                  model: model,
                  choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
                });
                controller.enqueue(enc.encode(`data: ${initialChunk}\n\n`));

                // 启动心跳，防止首 token 冷启动超时
                startHeartbeat();

                await parseSSEChunks(aiResponse as unknown as AsyncIterable<string | Uint8Array>, (text) => {
                  startHeartbeat();
                  completionTokens += estimateTokens(text);

                  const data = JSON.stringify({
                    id: completionId,
                    object: "chat.completion.chunk",
                    created: Math.floor(Date.now() / 1000),
                    model: model,
                    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
                  });
                  controller.enqueue(enc.encode(`data: ${data}\n\n`));
                });

                // 无论是否请求 usage，都先发一个明确的 stop 收尾块
                const stopChunk = JSON.stringify({
                  id: completionId,
                  object: "chat.completion.chunk",
                  created: Math.floor(Date.now() / 1000),
                  model,
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                });
                controller.enqueue(enc.encode(`data: ${stopChunk}\n\n`));

                // 根据客户端是否请求 include_usage，发送 usage 收尾块
                if (includeUsage) {
                  const finalChunk = JSON.stringify({
                    id: completionId,
                    object: "chat.completion.chunk",
                    created: Math.floor(Date.now() / 1000),
                    model,
                    choices: [],
                    usage: {
                      prompt_tokens: promptTokens,
                      completion_tokens: completionTokens,
                      total_tokens: promptTokens + completionTokens,
                    },
                  });
                  controller.enqueue(enc.encode(`data: ${finalChunk}\n\n`));
                }

                // 发送结束标记
                controller.enqueue(enc.encode(`data: [DONE]\n\n`));
              } catch (e: any) {
                controller.enqueue(
                  enc.encode(
                    `data: ${JSON.stringify({ error: String(e.message ?? e) })}\n\n`
                  )
                );
              } finally {
                stopHeartbeat();
                controller.close();
              }
            },
          });

          return new Response(responseStream, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "Access-Control-Allow-Origin": "*",
              "X-Accel-Buffering": "no",
            },
          });
        } else {
          // ===== 非流式响应分支 =====
          let fullText = "";
          await parseSSEChunks(aiResponse as unknown as AsyncIterable<string | Uint8Array>, (text) => {
            fullText += text;
          });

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
              "Access-Control-Allow-Origin": "*",
            },
          });
        }

      } catch (e: any) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // 3. Anthropic Messages 兼容接口（按模型分流：@cf/* → Workers AI，其余 → Anthropic 透传）
    if (url.pathname === "/v1/messages" && request.method === "POST") {
      try {
        return await handleMessages(request, env);
      } catch (e: any) {
        // 兜底：模型不存在 / Workers AI 内部错误等，返回 Anthropic 格式错误而非裸 500
        return new Response(
          JSON.stringify({
            type: "error",
            error: { type: "api_error", message: String(e.message ?? e) },
          }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    // 健康检查
    if (url.pathname === "/health") {
      return new Response("OK", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  },
};
