# scripts/ 本地工具脚本

| 文件 | 职责 |
|------|------|
| `dev.ts` | 无 wrangler 认证的本地启动：Node HTTP server 直接跑 `handleRequest`，不依赖 workerd / wrangler / Cloudflare 认证；启动时包装 `console.log` / `console.error` 镜像写文件；端口 `PORT`，`.dev.vars` 与 `process.env`（仅全大写键）叠加为 Env |
| `log.ts` | 轮转文件日志：`resolveLogFile`（`LOG_FILE` 环境变量优先，否则 `logs/dev.log`，父目录不存在则建）、`rotateLogFile`（超 `LOG_MAX_BYTES`=10MB 轮转，`dev.log → dev.log.1..5` 保留 `LOG_KEEP`=5 份，任一段失败返回 false）、`logToFile`（轮转失败跳过写文件）、`toLogLine`（console 参数序列化成单行，BigInt / 循环引用退化为 String 不抛错） |

## 约束

- 启动日志文案用半角标点（终端按 GBK 显示时全角标点会乱码）；成功提示用产品名「llm-gateway」，不写脚本名。
- 日志镜像写文件失败（如磁盘满）时静默丢弃，不影响终端输出与请求转发。
