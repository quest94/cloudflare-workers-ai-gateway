import { describe, it, expect } from "vitest";
import { findProvider, listPrefixes } from "../src/providers";
import { splitModel } from "../src/router";

describe("providers", () => {
  it("findProvider 命中已配置前缀", () => {
    expect(findProvider("openai")?.openaiBaseUrl).toBe("https://api.openai.com");
    expect(findProvider("anthropic")?.supported_formats).toEqual(["anthropic-messages"]);
    expect(findProvider("deepseek")?.supported_formats).toEqual(["openai-chat", "anthropic-messages"]);
    expect(findProvider("fj-189")?.supported_formats).toEqual(["openai-chat"]);
    expect(findProvider("fj-189")?.anthropicBaseUrl).toBeUndefined();
    expect(findProvider("volcengine")?.supported_formats).toEqual(["openai-chat", "anthropic-messages"]);
    expect(findProvider("volcengine")?.openaiBaseUrl).toBe("https://ark.cn-beijing.volces.com/api/coding/v3");
    expect(findProvider("volcengine")?.anthropicBaseUrl).toBe("https://ark.cn-beijing.volces.com/api/coding");
  });

  it("findProvider 未配置前缀返回 undefined", () => {
    expect(findProvider("unknown")).toBeUndefined();
    expect(findProvider("")).toBeUndefined();
  });

  it("listPrefixes 与配置顺序一致", () => {
    expect(listPrefixes()).toEqual(["openai", "anthropic", "deepseek", "fj-189", "volcengine"]);
  });
});

describe("router: splitModel", () => {
  it("带前缀模型 ID 切分为 prefix + upstreamModel", () => {
    expect(splitModel("openai/gpt-4o")).toEqual({ prefix: "openai", upstreamModel: "gpt-4o" });
    expect(splitModel("deepseek/deepseek-chat")).toEqual({ prefix: "deepseek", upstreamModel: "deepseek-chat" });
  });

  it("无前缀模型 ID（无斜杠）返回 null", () => {
    expect(splitModel("claude-sonnet-4-5")).toBeNull();
    expect(splitModel("@cf/zai-org/glm-4.7-flash")).toEqual({ prefix: "@cf", upstreamModel: "zai-org/glm-4.7-flash" });
  });

  it("前缀或模型名为空返回 null", () => {
    expect(splitModel("/gpt-4o")).toBeNull();
    expect(splitModel("openai/")).toBeNull();
  });
});
