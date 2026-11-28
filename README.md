# Workers AI Gateway

将 Cloudflare Workers AI 的 API 转换为 OpenAI 兼容格式的网关，可直接对接 Claude Code 等使用 OpenAI API 的前端客户端。

## 功能

- **OpenAI 兼容接口**：提供 `/v1/chat/completions` 和 `/v1/models`，前端无需改动即可切换到 Workers AI 后端
- **流式 / 非流式**：两种模式均支持，流式响应包含心跳防冷启动超时
- **API Key 鉴权**：通过环境变量配置，未配置时放行所有请求
- **多模态降级**：`messages` 中数组形式的多模态内容自动抽取文本片段转发

## 接口

| 路径 | 方法 | 说明 |
|------|------|------|
| `/v1/chat/completions` | POST | 文本生成（OpenAI 兼容） |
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
API_KEY=your-secret-key
```

线上环境：

```bash
npx wrangler secret put API_KEY
```

> **不要**将 API Key 写入 `wrangler.jsonc` 的 `vars` 字段。

### 3. 本地开发

```bash
npm run dev
```

> `dev` 脚本内部调用 `pnpm seedLocalDb`，需先安装 pnpm。

### 4. 部署

```bash
npm run deploy
```

## 测试

```bash
npm run test
```

> 现有测试断言的是模板遗留路由，与当前网关不匹配。

## 其他命令

```bash
npm run cf-typegen   # 重新生成 worker-configuration.d.ts
```

## 项目结构

- `src/index.ts` — 网关全部逻辑：鉴权、CORS、路由、SSE 解析、OpenAI 格式转换
- `src/endpoints/`、`migrations/`、`tests/` — 模板遗留物，与网关无关
