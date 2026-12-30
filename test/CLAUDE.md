# test/ 测试基建

- 测试框架用 **Vitest**（`npm test` 走 `vitest run`，`npm run test:watch` 走监听模式），配置在 `vitest.config.mts`，用例统一放本目录，按被测模块拆分为 `utils.test.ts` / `stream.test.ts` / `sse.test.ts` / `body.test.ts` / `convert.test.ts` / `response.test.ts` / `providers.test.ts` / `integration.test.ts` / `providers-integration.test.ts` / `workers-ai.test.ts` / `log.test.ts` / `server.test.ts` / `timeout.test.ts`。
- 用例在 Node 环境跑，不依赖 `workerd` runtime。被测代码是各模块导出的纯函数 / `handleRequest` / `handleMessages` 等——为此这些函数都加了 `export`。测试文件的 import 直接指向各模块，`entry/index.ts` 只导出 `handleRequest` 与 `default`；`server.test.ts` 测 `server.ts` 导出的 `handler`（Node http handler，直接写 res、不返回 `Response`），用真实 http server + `node:http` 客户端发请求，断言落在 `res.writeHead` / `res.end` 与上游 `fetch` 的调用上。
- 模拟 Workers AI 的标准做法：构造一个 `Env`，其 `AI.run` 用 `vi.fn(async () => sse(...))` 返回一个逐行 `yield` 的 SSE 异步迭代器（见 `test/helpers.ts` 的 `makeEnv` / `sse` / `jsonRequest` 工具函数）。
- 模拟 Anthropic 透传：用 `vi.stubGlobal("fetch", ...)` 拦截上游 `fetch`（anthropic/claude-* 经 anthropic provider 路由后由 `proxyToProvider` 发出），断言转发目标 URL、`x-api-key`、`anthropic-beta` 头与 body 原样透传。
- `handleRequest` / `handleMessages` 返回的是标准 `Response`，断言时直接 `resp.json()` / `resp.text()`；流式分支断言返回体里包含对应的事件名（如 `event: message_start`）。
- `tsconfig.json` 的 `include` 只有 `["src"]`，故 `tsc --noEmit` 不检查 `test/`；测试文件由 vitest 的 esbuild 转译运行，改各模块的导出签名时若影响测试，`npm test` 会即时暴露。`models.json` 的 JSON 导入由 `moduleResolution: "bundler"` 隐式支持（无需显式 `resolveJsonModule`）。
- CI 同时跑 `npx tsc --noEmit`（类型检查）与 `npm test`（测试）——vitest 的 esbuild 转换不校验类型，只跑测试会漏掉 `src/entry/index.ts` 的类型错误。

## 本地鉴权

在 `.dev.vars`（已被 `.gitignore` 忽略）中设置 `WORKERS_AI_API_KEY=...`（Workers AI 鉴权）、`ANTHROPIC_API_KEY=...`（透传 Anthropic 用的统一凭证）；provider 凭证按 `src/routing/providers.json` 各 provider 的 `envVar` 命名配置（如 `VOLCENGINE_API_KEY`），线上统一用 `npx wrangler secret put <键名>` 注入。不要把它们写进 `wrangler.jsonc` 的 `vars`。
