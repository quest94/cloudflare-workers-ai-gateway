import { extractText } from "../common/utils";

// ===== OpenAI chat completions ↔ Anthropic Messages 请求体转换 =====
// 纯函数、导出可测。工具调用 / tools 的双向映射与 ai.ts 的
// convertAnthropicTools / convertAnthropicToolChoice 互逆。

// OpenAI tools → Anthropic tools
export function openAIToolsToAnthropic(tools: any): unknown {
  if (!Array.isArray(tools)) return undefined;
  const converted = tools
    .filter((t: any) => typeof t?.function?.name === "string" && t.function.name)
    .map((t: any) => ({
      name: t.function.name,
      description: t.function.description ?? "",
      input_schema: t.function.parameters ?? { type: "object", properties: {} },
    }));
  return converted.length ? converted : undefined;
}

// Anthropic tools → OpenAI tools
export function anthropicToolsToOpenAI(tools: any): unknown {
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

// Anthropic tool_choice → OpenAI（any→required，tool→具名 function）
export function anthropicToolChoiceToOpenAI(tc: any): unknown {
  if (!tc || typeof tc !== "object") return undefined;
  if (tc.type === "auto") return "auto";
  if (tc.type === "any") return "required";
  if (tc.type === "none") return "none";
  if (tc.type === "tool" && tc.name) return { type: "function", function: { name: tc.name } };
  return undefined;
}

// OpenAI tool_choice → Anthropic（required→any）
export function openAIToolChoiceToAnthropic(tc: any): unknown {
  if (tc === "auto") return { type: "auto" };
  if (tc === "required") return { type: "any" };
  if (tc === "none") return { type: "none" };
  if (tc && typeof tc === "object") {
    if (tc.type === "function" && tc.function?.name) {
      return { type: "tool", name: tc.function.name };
    }
    if (tc.type === "function" && tc.name) {
      return { type: "tool", name: tc.name };
    }
  }
  return undefined;
}

// OpenAI chat completions body → Anthropic Messages body
export function openaiChatToAnthropic(body: any): any {
  const messages: any[] = [];
  const systemParts: string[] = [];

  for (const m of body.messages ?? []) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "system") {
      const text = extractText(m.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      // assistant 工具调用历史 → tool_use blocks（arguments 字符串化）
      const content: any[] = [];
      const text = extractText(m.content);
      if (text) content.push({ type: "text", text });
      for (const tc of m.tool_calls) {
        let input: any = {};
        try {
          input = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          input = { _raw_arguments: tc?.function?.arguments };
        }
        content.push({
          type: "tool_use",
          id: tc?.id ?? "",
          name: tc?.function?.name ?? "",
          input,
        });
      }
      messages.push({ role: "assistant", content });
      continue;
    }
    if (m.role === "tool") {
      // tool 消息 → tool_result block：挂到前一条 user 消息（Anthropic 语义 tool_result
      // 属于 user 轮）；前一条非 user 数组形态时新建 user 消息承载。
      // 挂载时把前一条 user 的纯文本升级成 text block，以容纳混合 content
      const text = extractText(m.content);
      const block: any = {
        type: "tool_result",
        tool_use_id: m.tool_call_id ?? "",
        content: text,
      };
      const last = messages[messages.length - 1];
      if (last && last.role === "user") {
        if (Array.isArray(last.content)) {
          last.content.push(block);
        } else {
          last.content = [
            ...(last.content ? [{ type: "text", text: last.content }] : []),
            block,
          ];
        }
      } else {
        messages.push({ role: "user", content: [block] });
      }
      continue;
    }
    messages.push({ role: m.role, content: extractText(m.content) });
  }

  const result: any = { messages, model: body.model };
  if (systemParts.length) result.system = systemParts.join("\n\n");
  if (typeof body.max_tokens === "number") result.max_tokens = body.max_tokens;
  else if (typeof body.max_completion_tokens === "number") result.max_tokens = body.max_completion_tokens;
  if (typeof body.temperature === "number") result.temperature = body.temperature;
  if (typeof body.top_p === "number") result.top_p = body.top_p;
  const stop = body.stop;
  if (typeof stop === "string" && stop) result.stop_sequences = [stop];
  else if (Array.isArray(stop) && stop.length) result.stop_sequences = stop;
  if (body.tools !== undefined) result.tools = openAIToolsToAnthropic(body.tools);
  if (body.tool_choice !== undefined) result.tool_choice = openAIToolChoiceToAnthropic(body.tool_choice);
  if (body.stream === true) result.stream = true;
  return result;
}

// Anthropic Messages body → OpenAI chat completions body
export function anthropicToOpenAIChat(body: any): any {
  const messages: any[] = [];

  if (body.system) {
    const sysText = extractText(body.system);
    if (sysText) messages.push({ role: "system", content: sysText });
  }

  for (const m of body.messages ?? []) {
    if (!m || typeof m !== "object") continue;
    if (typeof m.content === "string") {
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    if (Array.isArray(m.content)) {
      const textParts: string[] = [];
      const toolUses: any[] = [];
      for (const c of m.content) {
        if (!c || typeof c !== "object") continue;
        if (c.type === "text") {
          if (typeof c.text === "string" && c.text) textParts.push(c.text);
        } else if (c.type === "tool_use") {
          toolUses.push({
            id: c.id ?? "",
            type: "function",
            function: { name: c.name ?? "", arguments: JSON.stringify(c.input ?? {}) },
          });
        }
        // tool_result 在 assistant 轮里通常不出现；user 轮里的 tool_result 转成 tool 消息
      }
      if (m.role === "assistant") {
        const msg: any = { role: "assistant", content: textParts.join("\n\n") || null };
        if (toolUses.length) msg.tool_calls = toolUses;
        messages.push(msg);
      } else if (toolUses.length === 0 && m.content.some((c: any) => c?.type === "tool_result")) {
        // user 轮含 tool_result：text 块保留为 user 消息（顺序在前），tool_result 拆成 tool 消息
        if (textParts.length) {
          messages.push({ role: "user", content: textParts.join("\n\n") });
        }
        for (const c of m.content) {
          if (c?.type !== "tool_result") continue;
          const text = extractText(c.content);
          messages.push({
            role: "tool",
            tool_call_id: c.tool_use_id ?? "",
            content: text,
          });
        }
      } else {
        messages.push({ role: m.role, content: m.content.map((c: any) => (c.type === "text" ? c.text : "")).filter(Boolean).join("\n\n") || "" });
      }
    }
  }

  const result: any = { messages, model: body.model };
  if (typeof body.max_tokens === "number") result.max_tokens = body.max_tokens;
  if (typeof body.temperature === "number") result.temperature = body.temperature;
  if (typeof body.top_p === "number") result.top_p = body.top_p;
  const stop = body.stop_sequences;
  if (typeof stop === "string" && stop) result.stop = stop;
  else if (Array.isArray(stop) && stop.length) result.stop = stop;
  if (body.tools !== undefined) result.tools = anthropicToolsToOpenAI(body.tools);
  if (body.tool_choice !== undefined) result.tool_choice = anthropicToolChoiceToOpenAI(body.tool_choice);
  if (body.stream === true) result.stream = true;
  return result;
}
