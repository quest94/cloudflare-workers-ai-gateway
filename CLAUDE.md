# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目性质

这是一个**Cloudflare Workers AI 兼容 OpenAI 接口格式的转换器**，也就是一个用来**兼容 OpenAI 的 Cloudflare Workers AI 网关**

主要功能是：把 OpenAPI 格式的前端请求转换成 Cloudflare Workers AI 的请求，把 `POST /v1/chat/completions` 请求转发给 Cloudflare 的 Workers AI，并按 OpenAI 的流式/非流式格式返回。

关键判断：`wrangler.jsonc` 的 `main` 指向 `src/index.ts`，这是一个直接用 `fetch` 手写路由的 Worker，**没有挂载 Hono/chanfana**。仓库里的 `src/endpoints/`（tasks、dummy）、`src/types.ts`、`migrations/`、`tests/` 是模板遗留物，与当前网关入口无连接。修改 API 行为时只看 `src/index.ts`。

## 常用命令

```bash
npm install                # 安装依赖
npm run dev                # 本地开发（脚本内部调用 pnpm seedLocalDb，需先装 pnpm）
npm run deploy             # 部署；predeploy 会先执行 D1 远端迁移
npm run cf-typegen         # 重新生成 worker-configuration.d.ts（不要手改该文件）
npm run schema             # 仅对模板的 chanfana 路由有意义，当前入口不适用
npm run test               # 先 wrangler deploy --dry-run 做构建校验，再跑 Vitest
```

跑单个测试文件 / 单个用例：

```bash
npx vitest run --config tests/vitest.config.mts tests/integration/tasks.test.ts
npx vitest run --config tests/vitest.config.mts -t "should create a new task"
```

注意：`tests/` 断言的是模板的 `/tasks`、`/dummy` 路由，而当前入口 `src/index.ts` 不提供这些路由，因此现有集成测试与当前网关不匹配。

本地鉴权：在 `.dev.vars`（已被 `.gitignore` 忽略）中设置 `API_KEY=...`；线上用 `npx wrangler secret put API_KEY`。不要把它写进 `wrangler.jsonc` 的 `vars`。

## 请求处理架构（src/index.ts）

单个 `fetch` 处理器按顺序处理：

1. **鉴权**：`env.API_KEY` 存在时要求所有请求带 `Authorization: Bearer <API_KEY>`，否则 401；未配置则放行。注意该检查发生在 CORS 预检之前。
2. **CORS 预检**：`OPTIONS` 统一返回允许 `Content-Type, Authorization` 的响应头。
3. **`GET /v1/models`**：返回硬编码的 Workers AI 模型列表（OpenAI `list` 格式），每个模型旁用注释写明选型理由（省额度 / 工具调用友好 / 编程专用等）。
4. **`POST /v1/chat/completions`**：
   - 校验 `model`、`messages` 必填；`messages` 中数组形式的多模态内容只抽取 `type === "text"` 的片段拼接后转发。
   - **无论客户端是否要流式，都调用 `env.AI.run(model, { stream: true })`**，统一由 `parseSSEChunks` 按行解析 Workers AI 的 SSE 输出（兼容 `response` / `response_text` 字段，忽略 `[DONE]` 与注释行）。
   - 之后按 `stream` 分成两支：流式重新封装为 OpenAI `chat.completion.chunk` SSE；非流式则聚合全文，返回单个 `chat.completion`。
   - `usage` 始终按启发式估算（中日韩字符约 1 token，其他字符 0.25 token），仅在流式请求带 `stream_options.include_usage` 时追加 usage 收尾块。
5. **`GET /health`** 与兜底 404。

流式实现要点：先发带 `role: "assistant"` 的首块；每 15 秒发 `: heartbeat\n\n` 注释心跳防止冷启动超时，收到文本后重置计时；结束前必发 `finish_reason: "stop"` 块，再按需发 usage 块，最后 `data: [DONE]`；异常以 `data: {"error": ...}` 返回并在 `finally` 中清理心跳、关闭流。

## 容易踩的坑

- `package.json` 的 `dev` 脚本**依赖 pnpm**，而 README / `package-lock.json` 用的是 npm；新增脚本时保持与现有工具一致，或在改动前统一包管理器。
- 模板遗留的 D1 binding（`DB`，`predeploy` 会对其跑迁移）和 `AI` binding 都在 `wrangler.jsonc` 中；网关本身只使用 `AI`。
- 模型 ID 必须与 Workers AI 实际可用模型一致；新增/替换模型时同时更新 `/v1/models` 列表。
- `src/index.ts` 自己声明了 `Env` 接口（仅含 `AI: Ai` 和 `API_KEY: string`，分别对应 `wrangler.jsonc` 的 `ai.binding` 与线上 secret）；`src/types.ts` 中的 `Env` 只服务于未被引用的 chanfana 端点。
- SSE 解析已刻意避开 `JSON.parse` 直接消费流的方式，改动时保持“逐行 + 容错”的解析语义。
- `GET /v1/models` 返回的 `created` 字段是硬编码的固定时间戳（`1677610602`），非动态生成；新增模型时沿用同一值即可，不必计算当前时间。
