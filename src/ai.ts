import { estimateTokens } from "./utils";
import type { AccumulatedToolCall } from "./types";

// 工具调用 token 估算：无有效调用时为 0，避免 JSON.stringify([]) 把 "[]" 算成 1 token
export function estimateToolTokens(tools: AccumulatedToolCall[]): number {
  return tools.length ? estimateTokens(JSON.stringify(tools)) : 0;
}

// 输出 token 估算 = 文本 + 工具调用，两个协议分支的流式/非流式共用，
// 避免 openai.ts / anthropic.ts 里重复 "estimateTokens(text) + estimateToolTokens(tools)"
export function estimateOutputTokens(text: string, tools: AccumulatedToolCall[]): number {
  return estimateTokens(text) + estimateToolTokens(tools);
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
