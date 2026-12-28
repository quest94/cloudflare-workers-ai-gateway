import { vi } from "vitest";
import type { Env } from "../src/common/env";

// 构造一个模拟 Workers AI SSE 输出的异步迭代器（逐行 yield，带换行符）
export async function* sse(lines: string[]): AsyncIterable<string> {
  for (const line of lines) yield line + "\n";
}

// 构造一个假的 env：AI.run 返回给定的 SSE 流
export function makeEnv(lines: string[]): Env {
  const run = vi.fn(async () => sse(lines));
  return { AI: { run } as unknown as Env["AI"] };
}

export function jsonRequest(path: string, body: unknown, init?: RequestInit): Request {
  return new Request(`https://gateway.example.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    body: JSON.stringify(body),
    ...init,
  });
}
