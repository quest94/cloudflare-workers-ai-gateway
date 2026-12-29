import { safeReturn } from "../common/utils";
import { STALL_TIMEOUT_MS, HEARTBEAT_MS } from "../common/constants";
import { parseSSEChunks } from "./sse";

// ===== 流式输出通用骨架 =====
// 各上游格式共用：心跳防超时、逐行容错解析上游 SSE、异常兜底与流清理。
// 协议差异通过回调注入：
//   heartbeat —— 心跳载荷（OpenAI 用注释行，Anthropic 用 ping 事件）
//   onStart   —— 流开始前的事件（首块 / message_start）
//   onText    —— 每收到一段文本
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
          hooks.onError(new Error(`Upstream stream stalled for over ${STALL_TIMEOUT_MS}ms`), send);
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
    // 客户端断开连接时触发：置位标记并终止上游迭代器，停止消费上游输出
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

// ===== 非流式聚合 =====
// 消费上游 SSE 流，拼出完整文本与累积后的工具调用。
// 超时兜底：空闲超过 idleMs（自上次收到文本起算）才判挂起，长生成不会被误杀；
// 触发时抛错并终止上游迭代器。
export async function collectFullText(
  aiResponse: AsyncIterable<string | Uint8Array>,
  // 非流式聚合的挂死兜底与流式 STALL_TIMEOUT_MS 对齐，慢速长生成不会被误杀
  idleMs = STALL_TIMEOUT_MS
): Promise<{ text: string; toolCalls: any[] }> {
  let fullText = "";
  const toolCallStore: any[] = [];
  let lastActivity = Date.now();
  // 与流式分支对齐：1s tick 采样 lastActivity 判挂起，取代「每 chunk 重建 setTimeout」，
  // 免高频 chunk 下的 clearTimeout/setTimeout；1s 采样抖动对 300s 阈值可忽略
  let onIdle: () => void = () => {};
  const timedOut = new Promise<never>((_, reject) => {
    onIdle = () => reject(new Error(`Upstream stream idle for over ${idleMs}ms`));
  });
  const tick = setInterval(() => {
    if (Date.now() - lastActivity >= idleMs) onIdle();
  }, 1_000);
  const consume = parseSSEChunks(
    aiResponse,
    (text) => {
      fullText += text;
      // 每收到一段文本刷新活动时间：真正的"挂起"才超时，正常慢速生成不中断
      lastActivity = Date.now();
    },
    (toolCalls) => {
      for (const tc of toolCalls) {
        const slot = typeof tc?.index === "number" ? tc.index : toolCallStore.length;
        if (!toolCallStore[slot]) toolCallStore[slot] = { id: tc?.id ?? "", name: tc?.function?.name ?? "", arguments: "" };
        else if (tc?.function?.name) toolCallStore[slot].name = tc.function.name;
        if (tc?.function?.arguments) toolCallStore[slot].arguments += tc.function.arguments;
      }
      lastActivity = Date.now();
    }
  );
  // 提前挂空 catch：超时分支下 consume 若后续再 reject 会成为 unhandled rejection
  consume.catch(() => {});
  try {
    await Promise.race([consume, timedOut]);
  } catch (e) {
    safeReturn(aiResponse);
    throw e;
  } finally {
    clearInterval(tick);
  }
  return { text: fullText, toolCalls: toolCallStore.filter((t: any) => t.name) };
}
