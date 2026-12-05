import { estimateTokens, extractText } from "./utils";

// OpenAI 分支：把原始 messages 转成 Workers AI 的 {role, content} 形态。
// 抽出的文本同时供 token 计数与 AI 调用，避免每个消息抽取两遍文本。
// assistant 的工具调用历史在 message.tool_calls 字段（此时 content 为 null），
// 不补进文本会导致多轮工具调用上下文断裂——模型看不到自己上一轮调用了什么。
export function convertOpenAIMessages(messages: any[]): { role: string; content: string }[] {
  // system 消息统一提取、合并到数组开头：Workers AI 后端（vLLM）要求 system 是第一条
  // 且通常仅一条，客户端把 system 放在 user 之后或多条 system 时会报
  // "System message must be at the beginning"，这里无论输入顺序如何都收敛成单条置顶。
  const systemParts: string[] = [];
  const rest: { role: string; content: string }[] = [];

  for (const m of messages) {
    // 元素可能为 null/原始值/嵌套数组/缺 role（或空 role），过滤掉避免访问属性
    // 抛 TypeError → 500 或生成 role:undefined / role:"" 的脏消息
    if (!(m && typeof m === "object" && !Array.isArray(m) && typeof m.role === "string" && m.role)) continue;
    let content = extractText(m.content);
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls
        .map((tc: any) => `Tool call: ${tc?.function?.name ?? "unknown"}(${tc?.function?.arguments ?? ""})`)
        .join("\n");
      content = content ? `${content}\n${calls}` : calls;
    }
    if (m.role === "system") {
      // 空 system 无意义，跳过；多条 system 用空行连接，贴近 OpenAI 自身合并语义
      if (content) systemParts.push(content);
      continue;
    }
    rest.push({ role: m.role, content });
  }

  return systemParts.length
    ? [{ role: "system", content: systemParts.join("\n\n") }, ...rest]
    : rest;
}

// Anthropic 分支：把 Anthropic Messages 请求转成 Workers AI 的 {role, content} 形态。
// 抽取 system、messages 中的文本，并保留工具调用 / 工具结果的文本化描述，
// 否则模型在多轮工具循环里看不到自己上一轮的调用与结果。
export function convertAnthropicMessages(body: any): { role: string; content: string }[] {
  const aiMessages: { role: string; content: string }[] = [];

  // system 可能来自顶层 body.system（string 或 content blocks），
  // 也可能被客户端以 role:"system" 混进 body.messages——两处都收敛到数组最前，
  // 否则 Workers AI 后端（vLLM）会报 "System message must be at the beginning"。
  const systemParts: string[] = [];
  if (body.system) {
    // system 复用 extractText：string 直返，数组只抽 type=text 且 text 为字符串的片段，
    // 非字符串 text 整项丢弃，与 OpenAI 分支的 content 抽取语义一致
    const sysText = extractText(body.system);
    if (sysText) systemParts.push(sysText);
  }

  // Anthropic content 可能是 string 或 [{type:"text"},{type:"tool_use"},{type:"tool_result"}]
  for (const m of body.messages ?? []) {
    // 数组含 null/原始值/嵌套数组/缺 role（或空 role）的元素时跳过，
    // 避免访问属性抛 TypeError 或生成 role:undefined / role:"" 脏消息
    if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.role !== "string" || !m.role) continue;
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
        // 非 text/tool_use/tool_result 块（image/thinking/document 等）映射成空串，
        // 不过滤会在 join 时留空段，造成中间多余换行
        .filter((s: string) => s !== "")
        .join("\n");
    } else {
      content = "";
    }
    // role:"system" 混在 messages 里时同样提到最前，不按原始位置透传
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

// 对已转换的消息估算 prompt token（中日韩字符约 1 token，其他字符 0.25 token）
export function estimatePromptTokens(messages: { content: string }[]): number {
  return messages.reduce((sum: number, m) => sum + estimateTokens(m.content), 0);
}
