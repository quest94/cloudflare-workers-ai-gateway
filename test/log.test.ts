import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLogFile, rotateLogFile, logToFile, toLogLine, LOG_MAX_BYTES, LOG_KEEP } from "../lib/log";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "serverlog-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("toLogLine", () => {
  it("字符串参数原样拼接", () => {
    expect(toLogLine(["a", "b"])).toBe("a b");
  });
  it("对象参数 JSON.stringify 成单行", () => {
    expect(toLogLine([{ a: 1 }])).toBe('{"a":1}');
  });
  it("BigInt 参数序列化失败退化为 String（不抛错）", () => {
    expect(() => toLogLine([1n])).not.toThrow();
    expect(toLogLine([1n])).toBe("1");
  });
  it("循环引用参数序列化失败退化为 String（不抛错）", () => {
    const circ: any = {};
    circ.self = circ;
    expect(() => toLogLine([circ])).not.toThrow();
  });
});

describe("rotateLogFile", () => {
  it("文件不存在时为 no-op", () => {
    expect(() => rotateLogFile(join(dir, "nope.log"))).not.toThrow();
  });
  it("未超限时不轮转", () => {
    const p = join(dir, "server.log");
    writeFileSync(p, "x".repeat(100));
    rotateLogFile(p);
    expect(existsSync(p)).toBe(true);
    expect(existsSync(`${p}.1`)).toBe(false);
  });
  it("超限时 server.log 移为 server.log.1（rename 不留原文件）", () => {
    const p = join(dir, "server.log");
    writeFileSync(p, "y".repeat(LOG_MAX_BYTES + 1));
    rotateLogFile(p);
    expect(existsSync(p)).toBe(false);
    expect(existsSync(`${p}.1`)).toBe(true);
    expect(statSync(`${p}.1`).size).toBe(LOG_MAX_BYTES + 1);
  });
  it("轮转链：触发文件超限且 server.log.1..5 存在时最旧的被删，其余递增", () => {
    const p = join(dir, "server.log");
    for (let i = 1; i <= LOG_KEEP; i++) writeFileSync(`${p}.${i}`, i.toString());
    writeFileSync(p, "y".repeat(LOG_MAX_BYTES + 1));
    rotateLogFile(p);
    expect(existsSync(`${p}.5`)).toBe(true);
    expect(readFileSync(`${p}.5`, "utf8")).toBe("4");
    expect(readFileSync(`${p}.4`, "utf8")).toBe("3");
    expect(readFileSync(`${p}.1`, "utf8")).toBe("y".repeat(LOG_MAX_BYTES + 1));
  });
  it("越界删除失败（server.log.5 为目录）时返回 false", () => {
    const p = join(dir, "server.log");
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
  it("轮转失败时跳过写文件（不向超大文件追加）", () => {
    const p = join(dir, "a.log");
    process.env.LOG_FILE = p;
    writeFileSync(p, "z".repeat(LOG_MAX_BYTES + 1));
    mkdirSync(`${p}.${LOG_KEEP}`); // 越界删除失败 → 轮转失败
    logToFile("new");
    expect(readFileSync(p, "utf8")).toBe("z".repeat(LOG_MAX_BYTES + 1)); // 未追加
    delete process.env.LOG_FILE;
  });
});
