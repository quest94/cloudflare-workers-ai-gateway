// 从一个上游 SSE 数据块中抽取文本与工具调用增量。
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

// 上游 SSE 原始块（字符串或 Uint8Array）→ 逐行文本的共享迭代器。
// 跨 chunk 缓冲 + 逐行切分 + 多字节残尾 flush 统一在此实现，
// parseSSEChunks（回调式）与 parseDataLines（generator）两条消费链路共用，
// 避免两处缓冲逻辑漂移。流末尾无换行符的最后一行也 yield（不断尾丢行）。
export async function* sseDataLines(
  rawChunks: AsyncIterable<string | Uint8Array>
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of rawChunks) {
    // stream: true —— 跨 chunk 的多字节 UTF-8 字符（如中文 3 字节）由 decoder 内部缓存续接，
    // 否则字符恰好被拆在 chunk 边界会解码成 U+FFFD 乱码
    const raw = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    buffer += raw;
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) yield line;
  }
  // flush decoder 内部缓存的多字节残尾（正常流不会有多余字节，防御性收尾）
  const tail = decoder.decode();
  if (tail) buffer += tail;
  // 上游结束时 buffer 里可能还留最后一行（流末尾无换行符时），补 yield 避免丢最后一段输出
  if (buffer) yield buffer;
}

export async function parseSSEChunks(
  rawChunks: AsyncIterable<string | Uint8Array>,
  onText: (text: string) => boolean | void,
  onToolCalls?: (toolCalls: any[]) => boolean | void
) {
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
  for await (const line of sseDataLines(rawChunks)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(":")) continue;
    if (trimmed === "data: [DONE]") continue;
    const data = trimmed.replace(/^data:\s*/, "");
    if (!data) continue;
    if (!processData(data)) return;
  }
}
