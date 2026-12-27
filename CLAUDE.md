# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目性质

这是一个**Cloudflare Workers AI 网关**，把前端请求转换成 Workers AI 调用，并按 OpenAI / Anthropic Messages 兼容格式返回。

关键判断：`wrangler.jsonc` 的 `main` 指向 `src/index.ts`，这是一个直接用 `fetch` 手写路由的 Worker，**没有 Hono/chanfana，也没有 D1 binding**。代码已按职责拆分到 `src/` 下多个模块，`src/index.ts` 只保留入口、路由与鉴权；各模块职责见下方「代码结构」。

## 代码结构（src/）

| 文件 | 职责 |
|------|------|
| `index.ts` | 入口 `default.fetch`（统一补 CORS）+ `handleRequest` 路由 / 鉴权 / 404 |
| `constants.ts` | 时间阈值（心跳 / stall / 连接超时）、body 上限、CJK 正则 |
| `env.ts` | `Env` 接口（AI binding + 两个 secret） |
| `types.ts` | `AccumulatedToolCall` 等共享类型（最底层，被 stream/ai/openai/anthropic 引用） |
| `models.json` | `/v1/models` 模型列表数据；`models.ts` 预序列化导出 `MODELS_JSON` |
| `utils.ts` | `estimateTokens` / `extractText` / `safeEqual` / `genId` / `safeReturn` / `isModelNotFound` |
| `errors.ts` | `errorResponse` / `anthropicError` / `openaiError` |
| `sse.ts` | `extractChunk` / `parseSSEChunks`（逐行容错解析 Workers AI SSE） |
| `stream.ts` | `AccumulatedToolCall` 累积、`streamAIAsSSE` 流式骨架、`collectFullText` 非流式聚合 |
| `ai.ts` | `buildAIOptions` / `convertAnthropicTools` / `convertAnthropicToolChoice` / `estimateToolTokens` |
| `messages.ts` | `convertOpenAIMessages` / `convertAnthropicMessages` / `estimatePromptTokens` |
| `openai.ts` | `handleChatCompletions`（`/v1/chat/completions`） |
| `anthropic.ts` | `handleMessages`（`/v1/messages` 入口，统一走 routeToProvider）/ `handleMessagesViaWorkersAI`（Workers AI 转换，回调注入路由） |
| `providers.json` | 多 Provider 配置（prefix / type / baseUrl / supported_formats / model_match / supports_classifier / envVar）；顶层 `classifier.fallback` 为分类器兜底目标；`providers.ts` 导出 `findProvider` / `findProviderByModel` / `listPrefixes` / `CLASSIFIER_CONFIG` |
| `router.ts` | `splitModel`（`<prefix>/<model>` 切分）+ `routeToProvider`（模型解析：前缀切分优先、model_match glob 兜底；分类器检测与兜底改写；workers-ai 分支经回调注入；`@cf` 与 `claude-*` 收编后无特判） |
| `proxy.ts` | `proxyToProvider` 通用上游转发（连接超时、响应头透传白名单按 anthropicStyle 参数化；凭证头格式由调用方按 provider 支持格式决定，key 值从客户端请求取） |
| `convert.ts` | OpenAI ↔ Anthropic 请求体双向转换（system 抽取、tool_calls ↔ tool_use/tool_result、tools/tool_choice 互逆映射） |
| `response.ts` | 上游 SSE → 前端 SSE 两条链路（`streamAnthropicAsOpenAIChunks` / `streamOpenAIAsAnthropicEvents`）+ 非流式聚合转换 |

依赖方向自上而下：`index → openai/anthropic → router → proxy/convert/response → providers → sse/utils/errors/constants/types`，无循环。

## 两类接口与 Provider 分流

网关同时提供 OpenAI 兼容与 Anthropic Messages 兼容两套接口，并支持任意第三方 provider（模型 ID `<prefix>/<model>`，前缀路由到 `src/providers.json` 配置的 provider）：

- **OpenAI 兼容**（`/v1/chat/completions`、`/v1/models`）：`@cf/*` 走 Workers AI 转换（`@cf` provider，type workers-ai）；带 provider 前缀走 `routeToProvider`（支持 `openai-chat` 则直转，否则转 Anthropic 格式后转发）。
- **Anthropic Messages 兼容**（`/v1/messages`）：`@cf/*` 走 Workers AI 转换；provider 前缀按 `supported_formats` 直转或转换；裸 `claude-*` 按 anthropic provider 的 `model_match: "claude-*"` 归属路由透传到 `api.anthropic.com`。透传分支原样转发请求 body 与 `anthropic-beta` 头，使 Claude Code auto mode 的 server-side classifier 检查可生效（见 [auto-mode-classifier-billing](https://code.claude.com/docs/en/auto-mode-classifier-billing)）。
- **分类器兜底**：分类器请求（`anthropic-beta` 含 `dangerous-tool-use-2026-09-03`、`body` 含 `safeguards`、或 system prompt 含本机分类器安全监控特征——任一信号即判定）命中 `supports_classifier: false` 的 provider 且配置了 `classifier.fallback` 时，改写 `model` 为兜底目标（兜底 provider 必须显式配 `envVar` 与可服务入口格式的 baseUrl 才改写，凭证排除客户端请求头回退；落空原样透传原 provider 并告警）。
- 凭证策略：网关不持有上游 key，普通路由按 `provider.envVar` → 前缀推导大写名 → 客户端请求头三级取；前缀未配置 → 400 列出可用前缀。

## 常用命令

```bash
npm install                # 安装依赖
npm run dev                # 本地开发（直接 wrangler dev）
npm run deploy             # 部署
npm run cf-typegen         # 重新生成 worker-configuration.d.ts（不要手改该文件）
npm test                   # 运行测试（vitest run）
npm run test:watch         # 测试监听模式
```

### 本地启动：wrangler 不可用时用 scripts/dev.ts

wrangler 4.x 的 `dev` 启动时强制建立 remote proxy session，必须先调 Cloudflare `/accounts` 认证——无 `CLOUDFLARE_API_TOKEN` 或 token 无效时直接起不来（哪怕 Worker 只有 AI binding、不需要云端代理）。

绕过方式：`npx tsx scripts/dev.ts`，用 Node HTTP server 直接跑 `handleRequest`，不依赖 workerd / wrangler / Cloudflare 认证（Node 18+ 原生支持 Request/Response/fetch/ReadableStream；`AI` binding 在 provider 路由下不被调用，`@cf/*` 路由会抛错）。`.dev.vars` 的 `ACCESS_API_KEY` / `ANTHROPIC_API_KEY` 会自动读入。

## 测试基建

- 测试框架用 **Vitest**（`npm test` 走 `vitest run`，`npm run test:watch` 走监听模式），配置在 `vitest.config.mts`，用例统一放 `test/` 目录，按被测模块拆分为 `utils.test.ts` / `stream.test.ts` / `ai.test.ts` / `messages.test.ts` / `sse.test.ts` / `integration.test.ts` / `providers.test.ts` / `convert.test.ts` / `response.test.ts` / `providers-integration.test.ts`。
- 用例在 Node 环境跑，不依赖 `workerd` runtime。被测代码是各模块导出的纯函数 / `handleRequest` / `handleMessages` 等——为此这些函数都加了 `export`。测试文件的 import 直接指向各模块，`index.ts` 只导出 `handleRequest` 与 `default`。
- 模拟 Workers AI 的标准做法：构造一个 `Env`，其 `AI.run` 用 `vi.fn(async () => sse(...))` 返回一个逐行 `yield` 的 SSE 异步迭代器（见 `test/helpers.ts` 的 `makeEnv` / `sse` / `jsonRequest` 工具函数）。
- 模拟 Anthropic 透传：用 `vi.stubGlobal("fetch", ...)` 拦截上游 `fetch`（claude-* 经 anthropic provider 路由后由 `proxyToProvider` 发出），断言转发目标 URL、`x-api-key`、`anthropic-beta` 头与 body 原样透传。
- `handleRequest` / `handleMessages` 返回的是标准 `Response`，断言时直接 `resp.json()` / `resp.text()`；流式分支断言返回体里包含对应的事件名（如 `event: message_start`）。
- `tsconfig.json` 的 `include` 只有 `["src"]`，故 `tsc --noEmit` 不检查 `test/`；测试文件由 vitest 的 esbuild 转译运行，改各模块的导出签名时若影响测试，`npm test` 会即时暴露。`models.json` 的 JSON 导入由 `moduleResolution: "bundler"` 隐式支持（无需显式 `resolveJsonModule`）；新增/替换模型只改 `src/models.json`，选型理由记在 `src/models.ts` 顶部注释。
- CI 同时跑 `npx tsc --noEmit`（类型检查）与 `npm test`（测试）——vitest 的 esbuild 转换不校验类型，只跑测试会漏掉 `src/index.ts` 的类型错误。
- Anthropic 错误响应统一走 `anthropicError(status, type, message)` helper，不要再手写 `errorResponse(status, { type: "error", error: { type, message } })` 嵌套对象。

本地鉴权：在 `.dev.vars`（已被 `.gitignore` 忽略）中设置 `ACCESS_API_KEY=...`（网关自身鉴权）、`ANTHROPIC_API_KEY=...`（透传 Anthropic 用的统一凭证）；线上用 `npx wrangler secret put ACCESS_API_KEY` / `npx wrangler secret put ANTHROPIC_API_KEY`。不要把它们写进 `wrangler.jsonc` 的 `vars`。

## 请求处理架构（src/index.ts）

单个 `fetch` 处理器按顺序处理（入口 `fetch` 先统一补 CORS 头，再委托 `handleRequest`）：

1. **CORS 预检**：`OPTIONS` 统一返回允许 `Content-Type, Authorization, anthropic-*, x-api-key` 的响应头；置于鉴权之前——浏览器预检不携带凭证头，先鉴权会挡掉所有浏览器客户端。
2. **鉴权**：`env.ACCESS_API_KEY` 存在时校验请求凭证，**同时接受 `Authorization: Bearer <ACCESS_API_KEY>` 与 `x-api-key: <ACCESS_API_KEY>`**（Anthropic 生态客户端如 Claude Code 用后者），不匹配返回 401 JSON；未配置则放行。
3. **`GET /v1/models`**：返回硬编码的 Workers AI 模型列表（OpenAI `list` 格式），每个模型旁用注释写明选型理由（省额度 / 工具调用友好 / 编程专用等）。
4. **`POST /v1/chat/completions`**：
   - 校验 `model`、`messages` 必填；`messages` 中数组形式的多模态内容只抽取 `type === "text"` 的片段拼接后转发。
   - **无论客户端是否要流式，都调用 `env.AI.run(model, { stream: true })`**，统一由 `parseSSEChunks` 按行解析 Workers AI 的 SSE 输出（兼容 `response` / `response_text` 字段，忽略 `[DONE]` 与注释行）。
   - 之后按 `stream` 分成两支：流式重新封装为 OpenAI `chat.completion.chunk` SSE；非流式则聚合全文，返回单个 `chat.completion`。
   - `usage` 始终按启发式估算（中日韩字符约 1 token，其他字符 0.25 token），仅在流式请求带 `stream_options.include_usage` 时追加 usage 收尾块。
5. **`POST /v1/messages`**（Anthropic Messages 兼容）：
   - 解析请求 `model` 字段统一走 `routeToProvider`：`@cf/*` → Workers AI 转换分支（`@cf` provider，type workers-ai）；带 provider 前缀 → 按 `supported_formats` 直转或转换；裸 `claude-*` 按 anthropic provider 的 `model_match: "claude-*"` 归属透传到 `api.anthropic.com`；未命中任何 provider → 400。
   - 透传分支：请求 body 原样转发（保留 `safeguards` 等字段），`anthropic-beta` 头原样转发（与 `safeguards` 成对，缺失则 auto mode classifier 失效）；响应 body 与关键响应头（`retry-after`、`x-should-retry`、`request-id`、`anthropic-ratelimit-unified-*`）原样回传；凭证按三级链取（`envVar` → 前缀推导 → 客户端请求头）。
   - Workers AI 转换分支：将 Anthropic 的 `system`（string 或 content blocks）和 `content`（string / text / tool_use / tool_result）转成 Workers AI 的简单 messages 格式，输出再转回 Anthropic 流式事件序列（`message_start` → `content_block_start` → `content_block_delta` → `content_block_stop` → `message_delta` → `message_stop`），流式用 `ping` 事件做心跳。
6. **`GET /health`** 与兜底 404。

流式实现要点：先发带 `role: "assistant"` 的首块；心跳 timer 只建一次，静默超过 15 秒才补发（OpenAI 用 `: heartbeat\n\n` 注释行，Anthropic 用 `ping` 事件），收到文本则刷新 `lastActivity`；结束前必发 `finish_reason: "stop"` 块，再按需发 usage 块，最后 `data: [DONE]`；异常以 `data: {"error": ...}` 返回并在 `finally` 中清理心跳、关闭流（`close` 包 try/catch——客户端 `cancel()` 后再 close 会抛 TypeError）。客户端断开时 `cancel()` 置位标记并调用上游迭代器的 `return()` 提前终止 Workers AI 消费，`parseSSEChunks` 的 `onText` 返回 `false` 也会停止消费。

## 容易踩的坑

- 包管理器统一用 npm：`package.json` 与 `package-lock.json` 均为 npm 产物，新增脚本时保持 npm 习惯。
- `wrangler.jsonc` 只有 `AI` 一个 binding；网关本身不使用 D1。
- 模型 ID 必须与 Workers AI 实际可用模型一致；新增/替换模型时更新 `src/models.json`。
- `Env` 接口在 `src/env.ts`（含 `AI: Ai`、`ACCESS_API_KEY?: string`、`ANTHROPIC_API_KEY?: string`，分别对应 `wrangler.jsonc` 的 `ai.binding`、网关鉴权 secret、Anthropic 透传凭证 secret）。
- SSE 解析已刻意避开 `JSON.parse` 直接消费流的方式，改动时保持“逐行 + 容错”的解析语义。
- `GET /v1/models` 返回的 `created` 字段是硬编码的固定时间戳（`1677610602`），非动态生成；新增模型时沿用同一值即可，不必计算当前时间。
