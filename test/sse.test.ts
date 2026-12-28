import { describe, it, expect } from "vitest";
import { extractChunk, parseSSEChunks } from "../src/upstream/sse";
import { errorResponse } from "../src/common/errors";
import { sse } from "./helpers";

describe("extractChunk", () => {
  it("支持 response / response_text 字符串", () => {
    expect(extractChunk({ response: "a" }).text).toBe("a");
    expect(extractChunk({ response_text: "b" }).text).toBe("b");
  });

  it("支持 response 对象（content + tool_calls）", () => {
    const r = extractChunk({ response: { content: "c", tool_calls: [{ id: "1" }] } });
    expect(r.text).toBe("c");
    expect(r.toolCalls).toHaveLength(1);
  });

  it("支持 OpenAI choices[0].delta 形态", () => {
    const r = extractChunk({ choices: [{ delta: { content: "d", tool_calls: [{ id: "2" }] } }] });
    expect(r.text).toBe("d");
    expect(r.toolCalls).toHaveLength(1);
  });
});

describe("parseSSEChunks", () => {
  it("逐行解析并聚合文本", async () => {
    const texts: string[] = [];
    await parseSSEChunks(
      sse(['data: {"response":"a"}', 'data: {"response":"b"}', "data: [DONE]"]),
      (t) => {
        texts.push(t);
      }
    );
    expect(texts).toEqual(["a", "b"]);
  });

  it("忽略注释行与非 JSON 行", async () => {
    const texts: string[] = [];
    await parseSSEChunks(sse([": heartbeat", "not json", 'data: {"response":"x"}']), (t) => {
      texts.push(t);
    });
    expect(texts).toEqual(["x"]);
  });

  it("跨 chunk 拆分的多字节 UTF-8 字符不产生乱码", async () => {
    const bytes = new TextEncoder().encode('data: {"response":"你好"}');
    // 手工拆成不完整的多字节边界
    const part1 = bytes.slice(0, 10);
    const part2 = bytes.slice(10);
    const texts: string[] = [];
    await parseSSEChunks(
      (async function* () {
        yield part1;
        yield part2;
      })(),
      (t) => {
        texts.push(t);
      }
    );
    expect(texts.join("")).toBe("你好");
  });

  it("流末尾无换行符时仍处理最后一行", async () => {
    const texts: string[] = [];
    await parseSSEChunks(
      (async function* () {
        yield 'data: {"response":"tail"}';
      })(),
      (t) => {
        texts.push(t);
      }
    );
    expect(texts).toEqual(["tail"]);
  });

  it("onText 返回 false 停止消费", async () => {
    const texts: string[] = [];
    let yields = 0;
    await parseSSEChunks(
      (async function* () {
        yields++;
        yield 'data: {"response":"a"}\n';
        yields++;
        yield 'data: {"response":"b"}\n';
        yields++;
        yield 'data: {"response":"c"}\n';
      })(),
      (t) => {
        texts.push(t);
        return false; // 首段即停止
      }
    );
    expect(texts).toEqual(["a"]);
    expect(yields).toBe(1); // 停止后不再消费上游
  });
});

describe("errorResponse", () => {
  it("返回 JSON 与指定状态码", async () => {
    const resp = errorResponse(404, { error: { message: "nope", type: "x" } });
    expect(resp.status).toBe(404);
    expect(await resp.json()).toEqual({ error: { message: "nope", type: "x" } });
  });
});
