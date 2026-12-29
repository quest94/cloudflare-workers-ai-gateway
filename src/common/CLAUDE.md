# common/ 共享基础模块

最底层被各层引用，无内部依赖。

| 文件 | 职责 |
|------|------|
| `constants.ts` | 时间阈值（心跳 / stall / 连接超时）、body 上限 `MAX_BODY_BYTES`、CJK 正则 |
| `env.ts` | `Env` 接口（`AI: Ai`、`WORKERS_AI_API_KEY?: string`、`ANTHROPIC_API_KEY?: string`，分别对应 `wrangler.jsonc` 的 `ai.binding`、Workers AI 鉴权 secret、Anthropic 透传凭证 secret；索引签名仅供 provider.envVar 动态读取，固定 secret 走具名字段） |
| `types.ts` | `AccumulatedToolCall` 等共享类型 |
| `utils.ts` | `estimateTokens`（CJK 启发式估算）/ `extractText` / `safeEqual`（恒时比较）/ `genId` / `safeReturn`（安全终止上游迭代器）/ `isModelNotFound` |
| `errors.ts` | `errorResponse` / `anthropicError` / `openaiError` |
| `body.ts` | `parseJsonBody`（请求体解析：大小上限按 UTF-8 字节数、JSON.parse、非对象校验，两接口共用，错误格式经 err 构造器注入） |

## 约束

- Anthropic 错误响应统一走 `anthropicError(status, type, message)` helper，不要手写嵌套 error 对象。
- 请求体大小上限按 UTF-8 字节数比较（`TextEncoder().encodeInto` 复用输出缓冲区），中文 body 码元比较会放行超限请求。
