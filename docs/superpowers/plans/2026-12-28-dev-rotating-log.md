# dev.ts 轮转文件日志 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本地启动脚本 `scripts/dev.ts` 的终端日志镜像写入文件，文件超 10MB 自动轮转（保留最近 5 份）。

**Architecture:** 日志逻辑抽到独立模块 `scripts/log.ts`（可单测），`dev.ts` 启动时把 `console.log` / `console.error` 全局替换为「原输出 + 写文件」的包装；写前检查文件大小，超限按 `dev.log → dev.log.1 → … → dev.log.5` 递增重命名（最旧的删除）。

**Tech Stack:** Node 18+ 原生 `node:fs` / `node:path` / `node:url`；tsx 运行；vitest 测试。零新增依赖。

**Spec:** 设计经用户批准（2026-12-28 会话）：10MB 触发、保留 5 份、递增命名、默认项目根 `logs/dev.log`、`LOG_FILE` 环境变量覆盖、仅本地脚本不动 Worker 运行时路径。

## Global Constraints

- 零新增依赖，只用 Node 内置模块
- 只改 `scripts/` 下文件；不动 `src/`、`test/` 既有文件（仅新增 `test/log.test.ts`）
- 轮转参数固定：`LOG_MAX_BYTES = 10 * 1024 * 1024`，`LOG_KEEP = 5`
- 默认路径：脚本目录上一级 `logs/dev.log`；`process.env.LOG_FILE` 有值时优先
- `tsconfig.json` 的 include 只有 `["src"]`，`tsc --noEmit` 不检查 `scripts/`——测试由 vitest 覆盖

## Review Focus

- **日志目录不存在**：首次写日志前建目录（`mkdirSync recursive`），否则 append 抛 ENOENT 崩溃启动
- **日志文件已超限但轮转失败**（如 dev.log.5 删除失败）：轮转链应尽力而为，单段 rename 失败不中断写日志
- **LOG_FILE 指向已存在的大文件**：同样走轮转，不是追加到超大文件
- **多行 console.log 输出**（数组/对象参数）：包装层把参数序列化成单行文本再写文件

---

### Task 1: scripts/log.ts 轮转日志模块

**Files:**
- Create: `code/scripts/log.ts`
- Test: `code/test/log.test.ts`

**Interfaces:**
- Produces:
  - `export const LOG_MAX_BYTES: number`（10MB）、`export const LOG_KEEP: number`（5）
  - `export function resolveLogFile(): string` — 返回日志文件全路径（LOG_FILE 优先，否则 scripts/../logs/dev.log），首次调用时确保父目录存在
  - `export function rotateLogFile(filePath: string): boolean` — 文件存在且 `statSync.size >= LOG_MAX_BYTES` 时，按 keep 递减重命名（`p.4→p.5` … `p→p.1`，越界旧文件先删）；不存在或未超限时为 no-op（返回 true）；任一段 rename/unlink 失败返回 false（调用方跳过写文件）
  - `export function toLogLine(args: unknown[]): string` — console 参数序列化成单行：字符串原样，对象 JSON.stringify；序列化失败（BigInt/循环引用）退化为 String(a)，不抛错
  - `export function logToFile(line: string): void` — `rotateLogFile` 返回 true 才 `appendFileSync(filePath, line 以 \n 结尾)`；返回 false 时跳过写文件

- [ ] **Step 1: 写失败测试**

`code/test/log.test.ts`：

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLogFile, rotateLogFile, logToFile, toLogLine, LOG_MAX_BYTES, LOG_KEEP } from "../scripts/log";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "devlog-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("resolveLogFile", () => {
  it("LOG_FILE 有值时优先返回该路径", () => {
    process.env.LOG_FILE = join(dir, "custom.log");
    expect(resolveLogFile()).toBe(join(dir, "custom.log"));
    delete process.env.LOG_FILE;
  });
  it("无 LOG_FILE 时返回 logs/dev.log 且父目录被创建", () => {
    delete process.env.LOG_FILE;
    const p = resolveLogFile();
    expect(p.replace(/\\/g, "/")).toMatch(/logs\/dev\.log$/);
  });
});

describe("rotateLogFile", () => {
  it("文件不存在时为 no-op", () => {
    expect(() => rotateLogFile(join(dir, "nope.log"))).not.toThrow();
  });
  it("未超限时不轮转", () => {
    const p = join(dir, "dev.log");
    writeFileSync(p, "x".repeat(100));
    rotateLogFile(p);
    expect(existsSync(p)).toBe(true);
    expect(existsSync(`${p}.1`)).toBe(false);
  });
  it("超限时 dev.log 移为 dev.log.1（rename 不留原文件）", () => {
    const p = join(dir, "dev.log");
    writeFileSync(p, "y".repeat(LOG_MAX_BYTES + 1));
    rotateLogFile(p);
    expect(existsSync(p)).toBe(false);          // 原文件已移走
    expect(existsSync(`${p}.1`)).toBe(true);   // 旧内容轮转为 .1
    expect(statSync(`${p}.1`).size).toBe(LOG_MAX_BYTES + 1);
  });
  it("轮转链：触发文件超限且 dev.log.1..5 存在时最旧的被删，其余递增", () => {
    const p = join(dir, "dev.log");
    for (let i = 1; i <= LOG_KEEP; i++) writeFileSync(`${p}.${i}`, i.toString());
    writeFileSync(p, "y".repeat(LOG_MAX_BYTES + 1)); // 触发文件必须超限
    rotateLogFile(p);
    // 原 .5 被删；.1→.2 .2→.3 .3→.4 .4→.5；p→p.1
    expect(existsSync(`${p}.5`)).toBe(true);
    expect(readFileSync(`${p}.5`, "utf8")).toBe("4");
    expect(readFileSync(`${p}.4`, "utf8")).toBe("3");
    expect(readFileSync(`${p}.1`, "utf8")).toBe("y".repeat(LOG_MAX_BYTES + 1));
  });
  it("越界删除失败（dev.log.5 为目录）时返回 false", () => {
    const p = join(dir, "dev.log");
    writeFileSync(p, "y".repeat(LOG_MAX_BYTES + 1));
    mkdirSync(`${p}.${LOG_KEEP}`); // 越界旧文件为目录 → unlink 失败
    expect(rotateLogFile(p)).toBe(false);
  });
});

describe("logToFile", () => {
  it("追加写入并补尾换行", () => {
    process.env.LOG_FILE = join(dir, "a.log");
    logToFile("hello");
    logToFile("world\n");
    expect(readFileSync(join(dir, "a.log"), "utf8")).toBe("hello\nworld\n");
    delete process.env.LOG_FILE;
  });
  it("超限追加时先轮转再写新行", () => {
    const p = join(dir, "a.log");
    process.env.LOG_FILE = p;
    writeFileSync(p, "z".repeat(LOG_MAX_BYTES + 1));
    logToFile("new");
    expect(readFileSync(`${p}.1`, "utf8")).toBe("z".repeat(LOG_MAX_BYTES + 1));
    expect(readFileSync(p, "utf8")).toBe("new\n");
    delete process.env.LOG_FILE;
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd code && npx vitest run test/log.test.ts`
Expected: FAIL（`Cannot find module '../scripts/log'`）

- [ ] **Step 3: 实现 `code/scripts/log.ts`**

导出与签名（实现者写 body）：

```ts
export const LOG_MAX_BYTES: number;   // 10 * 1024 * 1024
export const LOG_KEEP: number;        // 5
export function resolveLogFile(): string;
export function rotateLogFile(filePath: string): boolean;
export function logToFile(line: string): void;
```

算法要点：
- `resolveLogFile`：结果缓存（模块级变量）；`process.env.LOG_FILE` 非空时用它，否则 `join(dirname(fileURLToPath(import.meta.url)), "..", "logs", "dev.log")`；首次调用对父目录 `mkdirSync(recursive: true)`。
- `rotateLogFile`：文件不存在或 `statSync.size < LOG_MAX_BYTES` 直接 return true；先删越界的 `${filePath}.${LOG_KEEP}`（存在才删，失败 return false），再从 `i = LOG_KEEP - 1` 递减到 1 把 `${filePath}.${i}` rename 到 `${filePath}.${i + 1}`（不存在则跳过，失败 return false），最后 rename `filePath` → `${filePath}.1`（失败 return false）；成功 return true。
- `logToFile`：`resolveLogFile()` → `rotateLogFile` 返回 true 才 `appendFileSync(p, line 以 \n 结尾)`；返回 false 时跳过写文件（不向超大文件追加）。

实现只用 `node:fs`（appendFileSync / existsSync / mkdirSync / renameSync / statSync / unlinkSync）、`node:path`、`node:url`。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd code && npx vitest run test/log.test.ts`
Expected: PASS（全部用例绿）

- [ ] **Step 5: 提交**

```bash
cd code && git add scripts/log.ts test/log.test.ts && git commit -m "feat: 新增 scripts/log.ts 轮转文件日志模块"
```

---

### Task 2: dev.ts 接入日志镜像

**Files:**
- Modify: `code/scripts/dev.ts`（开头 import；server.listen 回调内加一行说明；console.log/error 包装）

**Interfaces:**
- Consumes: Task 1 的 `logToFile`、`resolveLogFile`

- [ ] **Step 1: 接入包装**

`code/scripts/dev.ts` 顶部 import 区加：

```ts
import { logToFile, resolveLogFile } from "./log";
```

在 `const s = createServer(handler);` 之前（包装必须覆盖其后全部日志输出）加：

```ts
// 日志镜像写文件（超 10MB 轮转，保留 5 份；LOG_FILE 可覆盖路径）
{
  const realLog = console.log;
  const realError = console.error;
  const mirror = (...args: unknown[]) => {
    const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
    realLog(line);
    logToFile(line);
  };
  console.log = mirror;
  console.error = (...args: unknown[]) => {
    const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
    realError(line);
    logToFile(line);
  };
}
```

`server.listen` 回调里现有 `console.log(`dev.ts listening on ...`)` 之前加一行：

```ts
console.log(`日志同时写入 ${resolveLogFile()}（超 10MB 轮转，保留 5 份）`);
```

- [ ] **Step 2: 手动验证端到端**

Run（PowerShell 下用 `Start-Process` 后台或 Bash 后台启动后 curl）：
```
cd code && (npx tsx scripts/dev.ts &) && sleep 2 && curl -s http://localhost:8787/health && echo && cat logs/dev.log
```
Expected: curl 返回 `OK`；`logs/dev.log` 含 listening 行与「日志同时写入 …」行

- [ ] **Step 3: 回归验证**

Run: `cd code && npx tsc --noEmit && npm test`
Expected: tsc 无输出；全部既有测试 + log.test.ts 通过

- [ ] **Step 4: 提交**

```bash
cd code && git add scripts/dev.ts && git commit -m "feat: dev.ts 日志镜像写文件（轮转）"
```
