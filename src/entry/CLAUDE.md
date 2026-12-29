# entry/ HTTP 入口

| 文件 | 职责 |
|------|------|
| `index.ts` | `default.fetch`（统一补 CORS 头）+ `handleRequest`（路由 / 404 兜底；不做鉴权，鉴权在 routing 层仅保护 Workers AI 分支；请求处理顺序与流式要点见 `../CLAUDE.md`「请求处理架构」） |
| `openai.ts` | `handleChatCompletions`（`/v1/chat/completions`：校验 + 分流） |
| `anthropic.ts` | `handleMessages`（`/v1/messages`：校验 + 分流）、`handleCountTokens`（`POST /v1/messages/count_tokens` 本地估算 token，不调上游） |

## 约束

- `index.ts` 只导出 `handleRequest` 与 `default`（测试 import 直接指向各模块，其余函数按需 export）。
