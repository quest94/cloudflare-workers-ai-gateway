# CLAUDE.md

## 项目性质

多 Provider 的 OpenAI / Anthropic Messages 兼容网关：前端请求按 `<prefix>/<model>` 路由到各上游（Cloudflare Workers AI 为原生后端之一），统一转换为 OpenAI / Anthropic Messages 兼容格式返回。

关键判断：`wrangler.jsonc` 的 `main` 指向 `src/entry/index.ts`——直接用 `fetch` 手写路由的 Worker，无 Hono、无 D1 binding；代码按职责分五层，详见 `src/CLAUDE.md`。

## 子目录

| 目录 | 内容 | 详情 |
|------|------|------|
| `src/` | 源码五层：entry / routing / upstream / models / common | `src/CLAUDE.md` |
| `lib/` | 本地支撑模块：`log.ts`（轮转日志，被 server.ts 引用） | `lib/CLAUDE.md` |
| `test/` | Vitest 测试用例，按被测模块拆分 | `test/CLAUDE.md` |
| `logs/` | `server.ts` 日志输出（gitignore，不入库） | — |

## 常用命令

```bash
npm install                # 安装依赖
npm run dev                # 本地开发（wrangler dev）
npm run deploy             # 部署
npm run cf-typegen         # 重新生成 worker-configuration.d.ts（不要手改该文件）
npm test                   # 运行测试（vitest run）
npm run test:watch         # 测试监听模式
```

Node Server 启动入口：`npx tsx server.ts`（Node HTTP server 直跑 handleRequest，无需 wrangler；AI binding 不可用，`@cf/*` 路由会抛错，provider 路由可用）。

## 容易踩的坑（仓库级）

- 包管理器统一用 npm：`package.json` 与 `package-lock.json` 均为 npm 产物，新增脚本保持 npm 习惯。
- `wrangler.jsonc` 只有 `AI` 一个 binding；网关本身不使用 D1。

## 与 docs/ 的协作

设计文档统一放在 llm-gateway-docs 仓库（本地工作区 `../docs/`），本仓库只存放代码、配置与测试：

- 新增特性先写文档再动代码：在 llm-gateway-docs 仓库写产品设计 / 技术设计 / 实现规划文档（命名与目录约定见其 [README.md](https://github.com/quest94/llm-gateway-docs/blob/main/README.md)），再改本仓库代码；纯实现层改动（重构、bug 修复）不必先写文档。

## 引用约束

- README.md 只与对方仓库的 README 互相引用（GitHub 地址），不引用任何 CLAUDE.md 的内容。
- README 编写原则：面向人放稳定摘要（定位、功能、接口、命令、结构），不复述约定细节（约定细节在本文件与对方仓库的 README 中）；README 不引用 CLAUDE.md。
- README 不含本地项目路径概念：README 面向人描述项目自身，不写本地路径标注（如「`code/`」）；通用工作流步骤（「先进入项目目录」）可以保留。
- 引用风格按受众分：README.md 引用仓库用 GitHub 地址（面向人、可点击）；本 CLAUDE.md 引用仓库用本地相对目录（`../docs/`，面向本地 agent 直接导航）。
