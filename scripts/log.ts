import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 单文件超 10MB 触发轮转；保留最近 5 份（dev.log.1 .. dev.log.5）
export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const LOG_KEEP = 5;

// 日志文件路径：LOG_FILE 环境变量优先，否则脚本上一级 logs/dev.log；每次调用确保父目录存在
// 不缓存：运行期切换 LOG_FILE 应即时生效（本地调试常按需改路径）
export function resolveLogFile(): string {
  const fromEnv = process.env.LOG_FILE;
  const p = fromEnv
    ? fromEnv
    : join(dirname(fileURLToPath(import.meta.url)), "..", "logs", "dev.log");
  mkdirSync(dirname(p), { recursive: true });
  return p;
}

// 超限轮转：p.4→p.5 … p.1→p.2，p→p.1；越界旧文件先删；各段 rename 尽力而为不中断
export function rotateLogFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  if (statSync(filePath).size < LOG_MAX_BYTES) return;
  const oldest = `${filePath}.${LOG_KEEP}`;
  if (existsSync(oldest)) {
    try { unlinkSync(oldest); } catch { /* 尽力而为：删除失败不中断链 */ }
  }
  for (let i = LOG_KEEP - 1; i >= 1; i--) {
    const src = `${filePath}.${i}`;
    if (!existsSync(src)) continue;
    try { renameSync(src, `${filePath}.${i + 1}`); } catch { /* 尽力而为 */ }
  }
  try { renameSync(filePath, `${filePath}.1`); } catch { /* 尽力而为 */ }
}

// 终端日志镜像写文件：写前轮转，追加补尾换行
export function logToFile(line: string): void {
  const p = resolveLogFile();
  rotateLogFile(p);
  appendFileSync(p, line.endsWith("\n") ? line : `${line}\n`);
}
