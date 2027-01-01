# LLM Gateway

多 Provider 的 OpenAI / Anthropic Messages 兼容网关：将模型请求按 `<prefix>/<model>` 路由到 Anthropic、DeepSeek、火山引擎等后端，Cloudflare Workers AI（`@cf/*`）为原生特殊后端，统一转换为 OpenAI / Anthropic 兼容格式，可直接对接 Claude Code 等前端客户端。

## 功能

- **OpenAI 兼容接口**：提供 `/v1/chat/completions` 和 `/v1/models`，前端无需改动即可切换后端
- **Anthropic Messages 兼容接口**：提供 `/v1/messages`，按 `model` 自动分流
- **多 Provider 路由**：模型 ID 形如 `<prefix>/<model>`（如 `anthropic/claude-sonnet-4-5`、`deepseek/deepseek-chat`、`volcengine/ark-code-latest`），按 `src/routing/providers.json` 配置路由到对应上游；`@cf/*` 即 Cloudflare Workers AI 原生后端
- **格式互转**：上游格式与客户端请求格式不一致时自动双向转换（OpenAI ↔ Anthropic 请求体、上游 SSE → 前端 SSE）
- **分类器兜底**：Claude Code auto mode 的安全分类器请求自动改写到兜底 provider，详见「分类器兜底」一节
- **流式 / 非流式**：两种模式均支持，流式响应包含心跳防冷启动超时
- **多模态降级**：`messages` 中数组形式的多模态内容自动抽取文本片段转发

## 接口

| 路径 | 方法 | 说明 |
|------|------|------|
| `/v1/chat/completions` | POST | 文本生成（OpenAI 兼容） |
| `/v1/messages` | POST | 文本生成（Anthropic Messages 兼容，按 model 分流） |
| `/v1/messages/count_tokens` | POST | token 计数（本地估算，不调上游、不消耗上游凭证） |
| `/v1/models` | GET | 可用模型列表（OpenAI `list` 格式；当前列表为空，待重新选型） |
| `/health` | GET | 健康检查（无需鉴权） |

## Provider 分流

`model` 必须形如 `<prefix>/<model>`，只按前缀路由到 `src/routing/providers.json` 配置的 provider；未知前缀或无斜杠的裸模型名 → 400（列出可用前缀）。

- **第三方 provider**：按 `supported_formats` 直转或转换后经 `proxyToProvider` 转发；凭证按 `provider.envVar` → 前缀推导大写名 → 客户端请求头三级取
- **Cloudflare Workers AI**（`@cf/*`）：上游格式即 `cloudflare-workers-ai`（Workers AI binding 原生格式），不经 HTTP 代理，由 `routing/router.ts` 直接分发到 `upstream/workers-ai.ts` 走 AI binding 转换
- **分类器请求**（`anthropic-beta` 含 `dangerous-tool-use-*`、`body` 含 `safeguards`、或 system 含分类器安全监控特征）命中 `bans_classifier: true` 的 provider 且配置了兜底时，改写 `model` 为兜底目标

新增 provider：在 `src/routing/providers.json` 加一项（`prefix` / `openaiBaseUrl` / `anthropicBaseUrl`（按上游格式二选一或都配）/ `supported_formats` / 可选 `envVar`、`bans_classifier`（上游拦截分类器请求时显式 true）），并按前缀使用模型（如 `anthropic/claude-sonnet-4-5`）。

## 分类器兜底

### 背景

Claude Code auto mode 的安全监控流程会向 Messages API 发分类器请求。当安全监控在本机运行时，分类器请求的 system prompt 含特定字符，部分 provider 的 WAF 会拦截这些字符导致分类器请求持续报错，auto mode 安全流程无法完成。

网关为此增加 `bans_classifier` 配置：当请求路由到的 provider 禁止分类器请求（`bans_classifier: true`，上游 WAF 拦截分类器请求）时，把分类器请求改写到兜底 provider，绕过 WAF 拦截，让 auto mode 在自建/替代后端上继续可用。

### 请求识别

分类器请求按三信号任一命中即判定（客户端版本差异或本机分类器 fallback 可能只发其一）：

- `anthropic-beta` 头含 `dangerous-tool-use-2026-09-03`
- body 含 `safeguards` 数组
- system prompt（顶层 `system` 或 messages 内 system 消息，兼容 string 与 blocks 数组）含安全监控特征文本

### 改写规则

- 改写 `model` 为兜底目标（`providers.json` 顶层 `classifier.fallback`），请求 body 与 `anthropic-beta` 头原样透传——分类器协议要求 beta 头与 safeguards 成对转发给上游，网关只换路由、不动内容
- 兜底凭证从网关侧环境解析（`envVar` 或前缀推导大写名），不取客户端请求头——前端凭证与原 provider 绑定，发给兜底 provider 语义已失效
- 兜底改写只发生一次：兜底 provider 自身的 `bans_classifier` 不再参与判定，不会循环改写
- 兜底 provider 未配置、解析不到凭证或无法服务本次入口格式（baseUrl 可解析）时，分类器请求原样透传给原 provider 并告警（改写后必 400 时不硬改）

### 降级操作

当 Claude Code auto mode 分类器请求持续报错时：

1. 在 `providers.json` 把会拦截分类器请求的 provider 标记为 `bans_classifier: true`
2. 在顶层 `classifier.fallback` 配置一个不会拦截分类器请求的 provider 与模型名

配置示例（把 `fj-189` 标记为禁止分类器（上游拦截分类器请求），兜底到 `teleai`）：

```json
{
  "classifier": {
    "fallback": { "provider": "teleai", "model": "Xing4.1-Preview" }
  }
}
```

分类器请求自动改写到兜底 provider，普通请求不受影响。

## 快速开始

网关有两种启动方式，按部署形态二选一：Cloudflare Workers（`wrangler dev` / `wrangler deploy`）与 Node Server（`server.ts` 直接跑）。两者共用同一份 `handleRequest` 处理逻辑。

### Cloudflare Workers 启动方式

部署到 Cloudflare Workers（`wrangler dev` / `wrangler deploy`）。

#### 1. 安装依赖

```bash
npm install
```

#### 2. 配置凭证

Workers AI（`@cf/*`）路由需配置 `WORKERS_AI_API_KEY`：

```bash
npx wrangler secret put WORKERS_AI_API_KEY
```

其他 provider 按 `src/routing/providers.json` 中各 provider 的 `envVar` 配置 secret（如 `ANTHROPIC_API_KEY`、`VOLCENGINE_API_KEY`、`TELEAI_API_KEY`）：

```bash
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put VOLCENGINE_API_KEY
npx wrangler secret put TELEAI_API_KEY
```

> **不要**将 API Key 写入 `wrangler.jsonc` 的 `vars` 字段。

#### 3. 本地开发

```bash
npm run dev
```

> wrangler 4.x 的 `dev` 需要 Cloudflare 认证（`CLOUDFLARE_API_TOKEN`）。

#### 4. 部署

```bash
npm run deploy
```

### Node Server 启动方式

用 Node HTTP server 直接跑 `handleRequest`（`server.ts`），无需 wrangler。本方式下 AI binding 不可用，`@cf/*` 路由会抛错，provider 路由可用。

#### 1. 配置凭证

凭证来源：`.dev.vars` 文件打底（项目根目录，已被 `.gitignore` 忽略），`process.env` 同名键覆盖——启动命令里 `export` / `$env:` 注入的凭证无需写文件。全部按全大写键名读入，清单见 `src/routing/providers.json` 各 provider 的 `envVar`（如 `ANTHROPIC_API_KEY`、`VOLCENGINE_API_KEY`）。

#### 2. 启动

先进入项目目录，然后执行：

```bash
npm run server
```

等价于 `npx tsx server.ts`（npx 按需拉取 tsx，无需额外安装）。也可按 shell 类型直接执行：

PowerShell：

```powershell
$env:VOLCENGINE_API_KEY="你的token"; Set-ExecutionPolicy -ExecutionPolicy Bypass -Scope Process; npx tsx server.ts
```

Bash（Git Bash / WSL）：

```bash
export VOLCENGINE_API_KEY="你的token" && npx tsx server.ts
```

启动成功日志同时写入 `logs/server.<启动日期 yyyymmdd>.log`（超 10MB 自动轮转，保留 5 份，`LOG_FILE` 可覆盖路径）。

#### 环境变量

| 变量 | 作用 | 默认 |
|------|------|------|
| `PORT` | 监听端口 | `8787` |
| `LOG_FILE` | 日志文件路径（超 10MB 轮转，保留 5 份） | `logs/server.<启动日期 yyyymmdd>.log` |

## 其他命令

```bash
npm run cf-typegen   # 重新生成 worker-configuration.d.ts
npm test            # 运行测试（vitest）
npm run test:watch  # 测试监听模式
```

## 项目结构

```
src/
├── entry/          # HTTP 入口
│   ├── index.ts        # 入口 fetch（统一补 CORS）+ handleRequest 路由 / 鉴权 / 404
│   ├── openai.ts       # /v1/chat/completions 处理（校验 + 分流）
│   └── anthropic.ts    # /v1/messages 处理（校验 + 分流）
├── routing/        # 模型路由
│   ├── providers.json  # 多 Provider 配置（前缀 / baseUrl / 支持格式 / 分类器兜底）
│   ├── providers.ts    # splitModel / findProviderByModel（纯前缀路由）/ upstreamFormat
│   ├── router.ts       # routeToProvider（纯前缀路由与分类器兜底，按格式分发）
│   └── classifier.ts   # isClassifierRequest（三信号判定）+ applyClassifierFallback（兜底改写）
├── upstream/       # 上游处理
│   ├── http-upstream.ts # HTTP 上游处理（凭证链、URL 绑定、直转/转换转发、响应格式转换）
│   ├── workers-ai.ts    # cloudflare-workers-ai 格式专属：请求体转换、binding 封装、tool_calls 累积、两个入口的胶水
│   ├── proxy.ts         # proxyToProvider 通用上游转发（超时、响应头白名单、凭证注入）
│   ├── convert.ts       # OpenAI ↔ Anthropic 请求体双向转换
│   ├── response.ts      # 上游 SSE → 前端 SSE 两条链路 + 非流式聚合转换
│   ├── stream.ts        # 流式骨架、非流式聚合
│   └── sse.ts           # 上游 SSE 逐行容错解析
├── models/         # 模型列表
│   ├── models.json  # /v1/models 模型列表数据
│   └── models.ts    # 模型列表预序列化导出（当前列表为空，待重新选型）
└── common/         # 共享基础模块
    ├── constants.ts     # 心跳 / stall / 连接超时等阈值、body 上限、CJK 正则
    ├── env.ts           # Env 接口（AI binding + 鉴权 / Anthropic 凭证 secret）
    ├── types.ts         # 共享类型（AccumulatedToolCall）
    ├── utils.ts         # token 估算 / 文本抽取 / 恒时比较 / 生成 ID 等
    ├── errors.ts        # errorResponse / anthropicError / openaiError
    └── body.ts          # parseJsonBody（请求体解析，两接口共用）
```

- `wrangler.jsonc` — Worker 配置（仅 `AI` 一个 binding）
- `server.ts` — Node HTTP server 入口（绕过 wrangler 直接跑 handleRequest）
- `test/` — Vitest 测试，按模块拆分（`utils` / `stream` / `sse` / `body` / `convert` / `response` / `providers` / `integration` / `providers-integration` / `workers-ai`）
- `logs/` — `server.ts` 的日志输出（超 10MB 自动轮转，已 gitignore，不入库）

## 与 llm-gateway-docs 仓库的协作

本仓库只存放代码、配置与测试，不建设计文档目录；产品设计、技术设计、实现规划等设计文档统一放在 llm-gateway-docs 仓库（[GitHub](https://github.com/quest94/llm-gateway-docs)）。

- 新增特性先写文档：在 llm-gateway-docs 仓库（[GitHub](https://github.com/quest94/llm-gateway-docs)）写产品设计 / 技术设计 / 实现规划文档，再动本仓库代码（命名与目录约定见其 [README.md](https://github.com/quest94/llm-gateway-docs/blob/main/README.md)）。
