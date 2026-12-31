# lib/ 本地支撑模块

| 文件 | 职责 |
|------|------|
| `log.ts` | 轮转文件日志：`resolveLogFile`（`LOG_FILE` 环境变量优先，否则 `logs/server.<启动日期 yyyymmdd>.log`，启动日期进程加载时固定一次，父目录不存在则建）、`rotateLogFile`（超 `LOG_MAX_BYTES`=10MB 轮转，`server.<日期>.log → .1..5` 保留 `LOG_KEEP`=5 份，任一段失败返回 false）、`logToFile`（轮转失败跳过写文件）、`toLogLine`（console 参数序列化成单行，BigInt / 循环引用退化为 String 不抛错）、`redactCredentialHeaders`（凭证头值替换为 `***`）、`credentialHeadersOnly`（筛出凭证头并脱敏） |

## 约束

- 启动日志文案用半角标点（终端按 GBK 显示时全角标点会乱码）；成功提示用产品名「llm-gateway」，不写脚本名。
- 日志镜像写文件失败（如磁盘满）时静默丢弃，不影响终端输出与请求转发。
