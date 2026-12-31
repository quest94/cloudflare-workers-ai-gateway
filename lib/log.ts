import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 单文件超 10MB 触发轮转；保留最近 5 份（server.<日期>.log.1 .. server.<日期>.log.5）
export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const LOG_KEEP = 5;

// 日志文件路径：LOG_FILE 环境变量优先，否则脚本上一级 logs/server.<启动日期 yyyymmdd>.log；
// 启动日期在进程启动时固定一次（模块加载即定），运行期切换 LOG_FILE 应即时生效（本地调试常按需改路径）。
// 预期行为：进程跨午夜运行时，新日志仍写入启动日期的文件——不随运行期日期滚动，
// 需要按日分文件请显式设置 LOG_FILE。
const START_DATE = new Date();
export const LOG_FILE_STAMP = `${START_DATE.getFullYear()}${String(START_DATE.getMonth() + 1).padStart(2, "0")}${String(START_DATE.getDate()).padStart(2, "0")}`;

export function resolveLogFile(): string {
  const fromEnv = process.env.LOG_FILE;
  const p = fromEnv
    ? fromEnv
    : join(dirname(fileURLToPath(import.meta.url)), "..", "logs", `server.${LOG_FILE_STAMP}.log`);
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

// 凭证类请求头（大小写不敏感）：值一律替换为 ***，仅保留「头存在」这一事实。
// 覆盖 Anthropic / OpenAI / Google / Azure 等常见凭证头命名；新增凭证头命名时在此追加。
const CREDENTIAL_HEADER_NAMES = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-goog-api-key",
  "x-azure-api-key",
]);

// 网关错误日志只展示这三个凭证头的存在性（客户端最常用的携带方式）。
// 口径与 redactCredentialHeaders 不同：后者覆盖全部凭证头名并脱敏值，
// 本集合刻意收窄——新增凭证头时若需展示存在性，先在此集合追加。
const PRESENCE_ONLY_HEADER_NAMES = new Set(["authorization", "x-api-key", "api-key"]);

// 凭证头值脱敏：值一律替换为 ***（多值头逐值处理）
function redactHeaderValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(() => "***");
  return "***";
}

// 请求头归一化：兼容普通对象 / Headers 实例 / string[][] 三种形式，统一转成普通对象。
// 不归一化时 Object.entries 对 Headers 实例与 string[][] 遍历不到键名，脱敏会静默失效
// （凭证值原样落日志）——两个脱敏函数入口统一走本函数。
// 重复头名保留全部值（折叠成数组，redactHeaderValue 对数组逐值脱敏），不静默取单一值。
function normalizeHeaders(headers: HeadersInit | Record<string, unknown>): Record<string, unknown> {
  if (headers instanceof Headers) return entriesToObject(headers);
  if (Array.isArray(headers)) return entriesToObject(headers as string[][]);
  return headers as Record<string, unknown>;
}

function entriesToObject(entries: Iterable<[string, unknown]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

// 请求头脱敏：凭证头值替换为 ***，其余头原样。
// 用于打印请求头前统一脱敏，避免凭证落日志文件（日志会长期留存并可能外发）。
export function redactCredentialHeaders(headers: HeadersInit | Record<string, unknown>): Record<string, unknown> {
  const h = normalizeHeaders(headers);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(h)) {
    out[k] = CREDENTIAL_HEADER_NAMES.has(k.toLowerCase()) ? redactHeaderValue(v) : v;
  }
  return out;
}

// 从请求头中筛出凭证类头并脱敏（供日志只展示凭证头的存在与否，其余头不打印）。
// 与 redactCredentialHeaders 的口径差异见 PRESENCE_ONLY_HEADER_NAMES 注释。
export function credentialHeadersOnly(headers: HeadersInit | Record<string, unknown>): Record<string, unknown> {
  const h = normalizeHeaders(headers);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(h)) {
    if (PRESENCE_ONLY_HEADER_NAMES.has(k.toLowerCase())) out[k] = redactHeaderValue(v);
  }
  return out;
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
