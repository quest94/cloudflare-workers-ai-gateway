# upstream/ 上游处理

| 文件 | 职责 |
|------|------|
| `http-upstream.ts` | HTTP 上游（`openai-chat` / `anthropic-messages`）处理：`resolveApiKey` 凭证链、`buildConverters` 转换器构造、`handleHttpUpstream`（URL 绑定、直转或转换后经 proxy 转发、响应按前端格式转换） |
| `workers-ai.ts` | Workers AI 专属：请求体转换（`openaiChatToWorkersAI` / `anthropicToWorkersAI`）、`buildWorkersAIOptions`、binding 调用封装（`runWorkersAIAsOpenAI` / `runWorkersAIAsAnthropic`，usage 的 prompt_tokens 走估算）、流式 tool_calls 累积（`accumulateToolCalls` / `validToolCalls`）、两个入口的胶水（`handleViaWorkersAI` / `handleMessagesViaWorkersAI`，router 按 entryFormat 分发） |
| `proxy.ts` | `proxyToProvider` 通用上游转发（超时重试、连接超时、响应头透传白名单按 anthropicStyle 参数化；实际转发 provider/model 经旁路映射 WeakMap 传给 server.ts 日志显示真实目标，不进请求头；凭证头格式由调用方按 provider 支持格式决定，key 值从客户端请求取） |
| `timeout.ts` | `withUpstreamTimeout` 超时重试包装（默认阈值序列 10、10、20、20、此后每次 +10s 至 90s，重试 10 次、总窗口 480s；客户端断开不重试）、`upstreamTotalTimeoutMs` 总超时计算 |
| `convert.ts` | OpenAI ↔ Anthropic 请求体双向转换（system 抽取、tool_calls ↔ tool_use/tool_result、tools/tool_choice 互逆映射）；workers-ai.ts 的 Anthropic tools 转换复用其互逆函数 |
| `response.ts` | 上游 SSE → 前端 SSE 两条链路（`streamAnthropicAsOpenAIChunks` / `streamOpenAIAsAnthropicEvents`）+ 非流式聚合转换（`collectUpstream` / `upstreamOpenAIAsAnthropic` / `upstreamAnthropicAsOpenAI`） |
| `stream.ts` | `streamAIAsSSE` 流式骨架（心跳 / stall 兜底 / 异常清理）、`collectFullText` 非流式聚合 |
| `sse.ts` | `extractChunk`（上游块文本抽取）、`parseSSEChunks`（回调式逐行容错解析）、`sseDataLines`（跨 chunk 缓冲共享迭代器，response.ts 的 generator 链路复用） |

## 约束

- 转换分支强制上游 `stream: true`：JSON 非流式响应进入 SSE 聚合路径会输出空内容。
- SSE 解析保持「逐行 + 容错」语义（跨 chunk 缓冲、坏行忽略），不得改为直接消费流的 `JSON.parse`。
- `createSSEStream`（response.ts）在 stall 兜底与客户端 cancel 路径用 `safeReturn(consume)` 显式终止上游消费，与 `streamAIAsSSE` 对齐。
