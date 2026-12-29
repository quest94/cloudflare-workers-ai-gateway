# src/ 代码结构

按职责分五层，依赖方向自上而下 `entry → routing → upstream → common`（`models/` 独立，仅被 entry 引用），无循环。

```text
src/
├── entry/        HTTP 入口（CORS / 路由分发）
├── routing/      模型路由（前缀路由 / Provider 配置 / 分类器兜底）
├── upstream/     上游处理（Workers AI / HTTP 上游 / 转换 / SSE 流）
├── models/       模型列表（/v1/models 数据）
└── common/       共享基础模块（类型 / 工具 / 错误 / 请求体解析）
```

## 模块职责

| 模块 | 职责 | 详情 |
|------|------|------|
| `entry/` | `default.fetch`（统一补 CORS）+ `handleRequest` 路由 / 404；两个接口 handler（不做鉴权，鉴权在 routing 层仅保护 Workers AI 分支） | `entry/CLAUDE.md` |
| `routing/` | `routeToProvider` 纯前缀路由；`providers.json` 配置；分类器请求判定与兜底改写 | `routing/CLAUDE.md` |
| `upstream/` | Workers AI 转换分支与 HTTP 上游分支；请求体双向转换；上游 SSE → 前端 SSE | `upstream/CLAUDE.md` |
| `models/` | `/v1/models` 列表数据与预序列化导出 | `models/CLAUDE.md` |
| `common/` | 共享类型、token 估算、错误 helper、请求体解析 | `common/CLAUDE.md` |

## 两类接口与 Provider 分流

网关同时提供 OpenAI 兼容与 Anthropic Messages 兼容两套接口，支持任意第三方 provider（模型 ID `<prefix>/<model>`，前缀路由到 `routing/providers.json` 配置的 provider）：

- **OpenAI 兼容**（`/v1/chat/completions`、`/v1/models`）：`@cf/*` 走 Workers AI 转换；带 provider 前缀走 `routeToProvider`（先定上游格式：入口格式受支持则直转，否则转另一种受支持格式后转发）。
- **Anthropic Messages 兼容**（`/v1/messages`）：`@cf/*` 走 Workers AI 转换；provider 前缀按 `supported_formats` 直转或转换；无斜杠的裸模型名 → 400（所有路由必须带 `<prefix>/` 前缀）。透传分支原样转发请求 body 与 `anthropic-beta` 头，使 Claude Code auto mode 的 server-side classifier 检查可生效（见 [auto-mode-classifier-billing](https://code.claude.com/docs/en/auto-mode-classifier-billing)）。
- **分类器兜底**：分类器请求（`anthropic-beta` 含 `dangerous-tool-use-2026-09-03`、`body` 含 `safeguards`、或 system prompt 含本机分类器安全监控特征——任一信号即判定）命中 `supports_classifier: false` 的 provider 且配置了 `classifier.fallback` 时，改写 `model` 为兜底目标（兜底 provider 必须显式配 `envVar` 与可服务入口格式的 baseUrl 才改写，凭证排除客户端请求头回退；落空原样透传原 provider 并告警）。
- **凭证策略**：网关不持有上游 key，普通路由按 `provider.envVar` → 前缀推导大写名 → 客户端请求头三级取；前缀未配置 → 400 列出可用前缀。

## 请求处理架构（src/entry/index.ts）

单个 `fetch` 处理器按顺序处理（入口 `fetch` 先统一补 CORS 头，再委托 `handleRequest`）：

0. **`GET /health`**：健康检查，置于鉴权之前——外部拨测无需携带凭证即可探活。
0.5. **`HEAD /api/hello`**：Claude Code 启动时的连接预热探测，直接返回 200 静默消除日志噪音。
1. **CORS 预检**：`OPTIONS` 统一返回允许 `Content-Type, Authorization, anthropic-*, x-api-key` 的响应头；置于鉴权之前——浏览器预检不携带凭证头，先鉴权会挡掉所有浏览器客户端。
2. **鉴权（仅 @cf/* 路由）**：Workers AI 分支受 `WORKERS_AI_API_KEY` 保护（接受 `Authorization: Bearer` 与 `x-api-key`），由 routing 层校验；第三方 provider 路由透传，鉴权由上游负责。必鉴权：未配置或凭证不匹配均 401。
2.5. **请求体大小上限**：声明 content-length 且超 `MAX_BODY_BYTES` 时 413（chunked 无长度时无法提前拦，属防御性兜底）。
2.6. **`POST /v1/messages/count_tokens`**：Claude Code 的 token 计数接口（/context、上下文窗口管理）。纯计数请求不上游调用，按网关自身口径估算（中日韩字符约 1 token，其他字符 0.25 token）；实现见 `entry/anthropic.ts` 的 `handleCountTokens`。
3. **`GET /v1/models`**：返回 `models/models.json` 的模型列表（OpenAI `list` 格式）。
4. **`POST /v1/chat/completions`**：校验 `model` 形如 `<prefix>/<model>`、`messages` 必填（多模态数组内容只抽取 `type === "text"` 片段拼接）；model 走 `routeToProvider`；按 `stream` 分流——流式重新封装为 `chat.completion.chunk` SSE，非流式聚合全文返回单个 `chat.completion`；Workers AI 分支 usage 按启发式估算，仅流式带 `stream_options.include_usage` 时追加 usage 收尾块，HTTP provider 透传真实 usage。
5. **`POST /v1/messages`**：`model` 走 `routeToProvider`（只按前缀路由）；透传分支 body 与 `anthropic-beta` 头原样转发、关键响应头原样回传、凭证按三级链取；Workers AI 转换分支输出转回 Anthropic 流式事件序列（`message_start` → `content_block_start` → `content_block_delta` → `content_block_stop` → `message_delta` → `message_stop`），流式用 `ping` 事件做心跳。
6. **兜底 404**：未匹配路径按入口格式返回 404（Anthropic 路径用 Anthropic 错误格式，其余用 OpenAI 格式）。

流式实现要点：先发带 `role: "assistant"` 的首块；心跳 timer 只建一次，静默超过 15 秒才补发（OpenAI 用 `: heartbeat\n\n` 注释行，Anthropic 用 `ping` 事件），收到文本则刷新 `lastActivity`；结束前必发 `finish_reason: "stop"` 块，再按需发 usage 块，最后 `data: [DONE]`；异常以 `data: {"error": ...}` 返回并在 `finally` 中清理心跳、关闭流（`close` 包 try/catch——客户端 `cancel()` 后再 close 会抛 TypeError）。客户端断开时 `cancel()` 置位标记并调用上游迭代器的 `return()` 提前终止上游消费，`parseSSEChunks` 的 `onText` 返回 `false` 也会停止消费。
