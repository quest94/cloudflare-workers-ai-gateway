import { describe, it, expect } from "vitest";
import { estimateTokens, extractText, safeEqual, isModelNotFound } from "../src/common/utils";

describe("estimateTokens", () => {
  it("空串返回 0", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("CJK 字符按 1 token 计", () => {
    expect(estimateTokens("你好世界")).toBe(4);
  });

  it("非 CJK 字符按 0.25 token 计（向上取整）", () => {
    expect(estimateTokens("abcd")).toBe(1); // 4 * 0.25 = 1
    expect(estimateTokens("abcde")).toBe(2); // 5 * 0.25 = 1.25 → 2
  });

  it("混合内容分别计数", () => {
    expect(estimateTokens("你好ab")).toBe(3); // 2 + 2*0.25 = 2.5 → 3
  });
});

describe("extractText", () => {
  it("字符串直接返回", () => {
    expect(extractText("hello")).toBe("hello");
  });

  it("数组只抽取 type=text 且 text 为字符串的片段", () => {
    expect(
      extractText([
        { type: "text", text: "a" },
        { type: "image_url", image_url: {} },
        { type: "text", text: "b" },
        { type: "text", text: 42 }, // 非字符串 text 整项丢弃
      ])
    ).toBe("a\nb");
  });

  it("纯字符串 text 数组无尾部换行", () => {
    expect(extractText([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
  });

  it("非字符串非数组返回空串", () => {
    expect(extractText(null)).toBe("");
    expect(extractText(undefined)).toBe("");
    expect(extractText(123)).toBe("");
  });
});

describe("safeEqual", () => {
  it("相同串返回 true，不同串返回 false", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
  });

  it("长度不同直接返回 false", () => {
    expect(safeEqual("abc", "ab")).toBe(false);
  });
});

describe("isModelNotFound", () => {
  it("匹配模型不存在类错误", () => {
    expect(isModelNotFound(new Error("Model not found"))).toBe(true);
    expect(isModelNotFound({ message: "no such model" })).toBe(true);
    expect(isModelNotFound("unknown model foo")).toBe(true);
  });

  it("不匹配普通错误", () => {
    expect(isModelNotFound(new Error("timeout"))).toBe(false);
  });
});
