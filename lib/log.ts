import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 单文件超 10MB 触发轮转；保留最近 5 份（server.log.1 .. server.log.5）
export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const LOG_KEEP = 5;

// 日志文件路径：LOG_FILE 环境变量优先，否则脚本上一级 logs/server.log；每次调用确保父目录存在
// 不缓存：运行期切换 LOG_FILE 应即时生效（本地调试常按需改路径）
export function resolveLogFile(): string {
  const fromEnv = process.env.LOG_FILE;
  const p = fromEnv
    ? fromEnv
    : join(dirname(fileURLToPath(import.meta.url)), "..", "logs", "server.log");
  mkdirSync(dirname(p), { recursive: true });
  return p;
}

// console 参数序列化成单行文本：字符串原样，对象 JSON.stringify；
// 序列化失败（BigInt / 循环引用）退化为 String(a)，保证不抛错吞掉日志
export function toLogLine(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === "string") return a;
      try {
        return JSON.stringify(a) ?? String(a);
      } catch {
        return String(a);
      }
    })
    .join(" ");
}

// 超限轮转：p.4→p.5 … p.1→p.2，p→p.1；越界旧文件先删；各段尽力而为不中断
// 返回 true 表示轮转完成；任一段失败返回 false（调用方据此跳过写文件，避免静默膨胀）
export function rotateLogFile(filePath: string): boolean {
  if (!existsSync(filePath)) return true;
  if (statSync(filePath).size < LOG_MAX_BYTES) return true;
  const oldest = `${filePath}.${LOG_KEEP}`;
  if (existsSync(oldest)) {
    try { unlinkSync(oldest); } catch { return false; }
  }
  for (let i = LOG_KEEP - 1; i >= 1; i--) {
    const src = `${filePath}.${i}`;
    if (!existsSync(src)) continue;
    try { renameSync(src, `${filePath}.${i + 1}`); } catch { return false; }
  }
  try { renameSync(filePath, `${filePath}.1`); } catch { return false; }
  return true;
}

// 终端日志镜像写文件：写前轮转；轮转失败时跳过写文件（不向超大文件追加）
export function logToFile(line: string): void {
  const p = resolveLogFile();
  if (!rotateLogFile(p)) return;
  appendFileSync(p, line.endsWith("\n") ? line : `${line}\n`);
}
