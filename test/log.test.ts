import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLogFile, rotateLogFile, logToFile, toLogLine, redactCredentialHeaders, credentialHeadersOnly, LOG_FILE_STAMP, LOG_MAX_BYTES, LOG_KEEP } from "../lib/log";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "serverlog-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.LOG_FILE; });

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

describe("redactCredentialHeaders", () => {
  it("凭证头值替换为 ***，其余头原样", () => {
    expect(redactCredentialHeaders({
      "Content-Type": "application/json",
      Authorization: "Bearer sk-secret",
      "x-api-key": "k",
    })).toEqual({
      "Content-Type": "application/json",
      Authorization: "***",
      "x-api-key": "***",
    });
  });
  it("头名大小写不敏感", () => {
    expect(redactCredentialHeaders({ "X-Api-Key": "k" })).toEqual({ "X-Api-Key": "***" });
  });
  it("多值凭证头逐值脱敏", () => {
    expect(redactCredentialHeaders({ "x-api-key": ["a", "b"] })).toEqual({ "x-api-key": ["***", "***"] });
  });
  it("Headers 实例形式同样脱敏（不静默失效；Headers 归一化后键名为小写）", () => {
    expect(redactCredentialHeaders(new Headers({ Authorization: "Bearer sk-secret", "content-type": "application/json" }))).toEqual({
      authorization: "***",
      "content-type": "application/json",
    });
  });
  it("string[][] 形式同样脱敏", () => {
    expect(redactCredentialHeaders([["Authorization", "Bearer sk-secret"], ["other", "keep"]] as string[][])).toEqual({
      Authorization: "***",
      other: "keep",
    });
  });
  it("重复头名保留全部值（逐项脱敏）", () => {
    expect(redactCredentialHeaders([["x-api-key", "a"], ["x-api-key", "b"]] as string[][])).toEqual({
      "x-api-key": ["***", "***"],
    });
  });
  it("覆盖常见凭证头命名；x-goog-api-client（客户端库标识）不误脱敏", () => {
    const out = redactCredentialHeaders({
      "api-key": "k1",
      "x-auth-token": "k9",
      "x-goog-api-key": "k2",
      "x-azure-api-key": "k3",
      "x-goog-api-client": "gl-node/2.1",
      "other": "keep",
    });
    expect(out).toEqual({ "api-key": "***", "x-auth-token": "***", "x-goog-api-key": "***", "x-azure-api-key": "***", "x-goog-api-client": "gl-node/2.1", other: "keep" });
  });
});

describe("credentialHeadersOnly", () => {
  it("只保留 authorization / x-api-key / api-key 且值已脱敏", () => {
    expect(credentialHeadersOnly({
      "Content-Type": "application/json",
      Authorization: "Bearer sk-secret",
      "api-key": "k",
    })).toEqual({ Authorization: "***", "api-key": "***" });
  });
  it("Headers 实例形式只筛出 authorization / x-api-key / api-key", () => {
    expect(credentialHeadersOnly(new Headers({ Authorization: "Bearer sk-secret", "api-key": "k" }))).toEqual({
      authorization: "***",
      "api-key": "***",
    });
  });
  it("重复头名保留全部值（逐项脱敏）", () => {
    expect(credentialHeadersOnly([["x-api-key", "a"], ["x-api-key", "b"]] as string[][])).toEqual({
      "x-api-key": ["***", "***"],
    });
  });
});

describe("resolveLogFile 日期戳", () => {
  it("默认路径带启动日期 server.<yyyymmdd>.log（LOG_FILE 未设）", () => {
    const prev = process.env.LOG_FILE;
    delete process.env.LOG_FILE;
    const p = resolveLogFile();
    if (prev !== undefined) process.env.LOG_FILE = prev;
    // 用例内构造期望日期戳，不依赖模块加载时刻与执行时刻同一天
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    expect(p.endsWith(`server.${stamp}.log`)).toBe(true);
    // 独立格式断言：不依赖构造日期，防 padStart 失效等格式化错误
    expect(p).toMatch(/server\.\d{8}\.log$/);
  });
});
