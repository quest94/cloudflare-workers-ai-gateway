import { vi } from "vitest";
import type { Env } from "../src/common/env";

// 构造一个模拟 Workers AI SSE 输出的异步迭代器（逐行 yield，带换行符）
export async function* sse(lines: string[]): AsyncIterable<string> {
  for (const line of lines) yield line + "\n";
}

// 构造一个假的 env：AI.run 返回给定的 SSE 流
export function makeEnv(lines: string[]): Env {
  const run = vi.fn(async () => sse(lines));
  return {
    AI: { run } as unknown as Env["AI"],
    // Workers AI 分支必鉴权：默认带上凭证，鉴权失败用例按需清空
    WORKERS_AI_API_KEY: "secret",
  };
}

export function jsonRequest(path: string, body: unknown, init?: RequestInit): Request {
  // Workers AI 分支必鉴权：@cf/* 模型自动注入 Bearer 凭证（与 makeEnv 的 WORKERS_AI_API_KEY 对应）
  const isCf = typeof body === "object" && body !== null && (body as any).model?.startsWith?.("@cf/");
  const headers = isCf
    ? { Authorization: "Bearer secret", ...(init?.headers ?? {}) }
    : (init?.headers ?? {});
  return new Request(`https://gateway.example.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    ...init,
  });
}
