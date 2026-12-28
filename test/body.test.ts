import { describe, it, expect } from "vitest";
import { parseJsonBody } from "../src/common/body";
import { openaiError, anthropicError } from "../src/common/errors";

function req(body: string): Request {
  return new Request("https://x/v1/chat/completions", { method: "POST", body });
}

describe("parseJsonBody", () => {
  it("合法 JSON 对象返回 body 与 bodyText", async () => {
    const r = await parseJsonBody(req('{"a":1}'), openaiError);
    expect(r.error).toBeUndefined();
    expect(r.body).toEqual({ a: 1 });
    expect(r.bodyText).toBe('{"a":1}');
  });

  it("坏 JSON 返回 400", async () => {
    const r = await parseJsonBody(req("not-json"), openaiError);
    expect(r.error?.status).toBe(400);
  });

  it("null / 数组 / 原始值返回 400", async () => {
    for (const b of ["null", "[1]", '"str"', "42"]) {
      const r = await parseJsonBody(req(b), openaiError);
      expect(r.error?.status).toBe(400);
    }
  });

  it("超大 body 返回 413", async () => {
    const big = JSON.stringify({ data: "x".repeat(10 * 1024 * 1024 + 1) });
    const r = await parseJsonBody(req(big), openaiError);
    expect(r.error?.status).toBe(413);
  });

  it("错误格式由 err 构造器决定（Anthropic）", async () => {
    const r = await parseJsonBody(req("bad"), anthropicError);
    expect(r.error?.status).toBe(400);
    const body = await r.error!.json();
    expect(body.type).toBe("error");
  });
});
