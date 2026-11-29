// 流式工具调用的累积槽位：id（稳定锚点）、name（工具名）、arguments（已累积的 JSON 文本）。
// 被累积逻辑（stream.ts）、token 估算（ai.ts）与两个协议分支（openai.ts / anthropic.ts）共享，
// 故独立成最底层类型模块，避免各模块为取类型而跨层依赖 stream.ts。
export interface AccumulatedToolCall {
  id: string;
  name: string;
  arguments: string;
}
