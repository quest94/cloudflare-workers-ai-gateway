# Workers AI Gateway

将 Cloudflare Workers AI 的 API 转换为 OpenAI / Anthropic Messages 兼容格式的网关，可直接对接 Claude Code 等使用 OpenAI / Anthropic API 的前端客户端。

## 功能

- **OpenAI 兼容接口**：提供 `/v1/chat/completions` 和 `/v1/models`，前端无需改动即可切换到 Workers AI 后端
- **Anthropic Messages 兼容接口**：提供 `/v1/messages`，按 `model` 自动分流——`@cf/*` 走 Workers AI 转换，其余（如 `claude-*`）透传到 `api.anthropic.com`
- **流式 / 非流式**：两种模式均支持，流式响应包含心跳防冷启动超时
- **API Key 鉴权**：通过环境变量配置，未配置时放行所有请求
- **多模态降级**：`messages` 中数组形式的多模态内容自动抽取文本片段转发

## 接口

| 路径 | 方法 | 说明 |
|------|------|------|
| `/v1/chat/completions` | POST | 文本生成（OpenAI 兼容） |
| `/v1/messages` | POST | 文本生成（Anthropic Messages 兼容，按 model 分流） |
| `/v1/models` | GET | 可用模型列表（OpenAI `list` 格式） |
| `/health` | GET | 健康检查 |

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 配置鉴权（可选）

本地开发：在项目根目录创建 `.dev.vars`（已被 `.gitignore` 忽略）：

```
ACCESS_API_KEY=your-secret-key
ANTHROPIC_API_KEY=your-anthropic-key
```

线上环境：

```bash
npx wrangler secret put ACCESS_API_KEY
npx wrangler secret put ANTHROPIC_API_KEY
```

> **不要**将 API Key 写入 `wrangler.jsonc` 的 `vars` 字段。
> `ANTHROPIC_API_KEY` 仅在 `/v1/messages` 透传分支（非 `@cf/*` 模型）使用。

### 3. 本地开发

```bash
npm run dev
```

### 4. 部署

```bash
npm run deploy
```

## 其他命令

```bash
npm run cf-typegen   # 重新生成 worker-configuration.d.ts
npm test            # 运行测试（vitest）
npm run test:watch  # 测试监听模式
```

## 项目结构

```
src/
├── index.ts        # 入口 fetch（统一补 CORS）+ 路由 / 鉴权 / 404
├── constants.ts    # 心跳 / stall / 连接超时等阈值、body 上限、CJK 正则
├── env.ts          # Env 接口（AI binding + 鉴权 / Anthropic 凭证 secret）
├── types.ts        # 共享类型（AccumulatedToolCall）
├── models.json     # /v1/models 模型列表数据
├── models.ts       # 模型列表预序列化导出（选型理由见注释）
├── utils.ts        # token 估算 / 文本抽取 / 恒时比较 / 生成 ID 等
├── errors.ts       # errorResponse / anthropicError / openaiError
├── body.ts         # parseJsonBody（请求体解析，两接口共用）
├── sse.ts          # Workers AI SSE 逐行容错解析
├── stream.ts       # 工具调用累积、流式骨架、非流式聚合
├── ai.ts           # AI 调用参数构造、Anthropic tools/tool_choice 转换
├── messages.ts     # OpenAI / Anthropic 消息格式转 Workers AI 形态
├── openai.ts       # /v1/chat/completions 处理
└── anthropic.ts    # /v1/messages 分流、Anthropic 透传、Workers AI 转换
```

- `wrangler.jsonc` — Worker 配置（仅 `AI` 一个 binding）
- `test/` — Vitest 测试，按模块拆分（`utils` / `stream` / `ai` / `messages` / `sse` / `body` / `integration`）
