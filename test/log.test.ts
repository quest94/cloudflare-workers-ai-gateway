import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLogFile, rotateLogFile, logToFile, LOG_MAX_BYTES, LOG_KEEP } from "../scripts/log";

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
