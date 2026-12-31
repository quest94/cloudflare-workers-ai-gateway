import { describe, it, expect } from "vitest";
import { findProvider, listPrefixes, findProviderByModel, splitModel, CLASSIFIER_CONFIG } from "../src/routing/providers";
import { resolveApiKey } from "../src/upstream/http-upstream";
import { isClassifierRequest, applyClassifierFallback } from "../src/routing/classifier";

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
    expect(findProvider("teleai")?.openaiBaseUrl).toBe("https://api-maas.teleai.com.cn");
    expect(findProvider("teleai")?.anthropicBaseUrl).toBe("https://api-maas.teleai.com.cn");
    expect(findProvider("teleai")?.supported_formats).toEqual(["openai-chat", "anthropic-messages"]);
    expect(findProvider("teleai")?.envVar).toBe("TELEAI_API_KEY");
  });

  it("findProvider 未配置前缀返回 undefined", () => {
    expect(findProvider("unknown")).toBeUndefined();
    expect(findProvider("")).toBeUndefined();
  });

    it("listPrefixes 与配置顺序一致", () => {
    const prefixes = listPrefixes();
    expect(prefixes.length).toBeGreaterThan(0);
    expect(prefixes[0]).toBe("@cf");
    expect(prefixes).toContain("teleai");
    // 配置顺序：teleai 追加在 volcengine 之后
    expect(prefixes.indexOf("volcengine")).toBeLessThan(prefixes.indexOf("teleai"));
  });
});

describe("providers: findProviderByModel", () => {
  it("带前缀模型 ID 按前缀切分", () => {
    expect(findProviderByModel("openai/gpt-4o")).toMatchObject({
      provider: expect.objectContaining({ prefix: "openai" }),
      upstreamModel: "gpt-4o",
    });
  });

  it("无斜杠模型名不路由（只按前缀路由）→ null", () => {
    expect(findProviderByModel("claude-sonnet-4-5")).toBeNull();
    expect(findProviderByModel("gpt-4o")).toBeNull();
  });

  it("未命中任何 provider 返回 null", () => {
    expect(findProviderByModel("unknown-model-x")).toBeNull();
  });
});

describe("providers: CLASSIFIER_CONFIG", () => {
  it("fallback 指向 teleai/Xing4.1-Preview", () => {
    expect(CLASSIFIER_CONFIG.fallback).toEqual({ provider: "teleai", model: "Xing4.1-Preview" });
  });
});

describe("router: applyClassifierFallback 门控（bans_classifier）", () => {
  const classifierReq = new Request("https://g.example.com/v1/messages", {
    headers: { "anthropic-beta": "dangerous-tool-use-2026-09-03" },
  });
  const classifierBody = { model: "claude-x", safeguards: [{ type: "none" }] };
  const resolvedOf = (extra: Record<string, unknown> = {}) =>
    ({ provider: { prefix: "test", openaiBaseUrl: "https://up.example.com", supported_formats: ["openai-chat"], ...extra } as any, upstreamModel: "m" });
  const envWithTeleai = { TELEAI_API_KEY: "tele-key" } as any;

  it("分类器请求 + provider bans_classifier: true + 兜底可解析 → 改写为兜底 teleai/Xing4.1-Preview", () => {
    const r = applyClassifierFallback(
      classifierReq,
      envWithTeleai,
      classifierBody,
      resolvedOf({ bans_classifier: true }),
      "openai-chat"
    );
    expect(r).toMatchObject({ provider: expect.objectContaining({ prefix: "teleai" }), upstreamModel: "Xing4.1-Preview", apiKey: "tele-key" });
  });

  it("分类器请求 + provider 未设 bans_classifier（默认允许）→ 不改写，原样透传", () => {
    const r = applyClassifierFallback(
      classifierReq,
      envWithTeleai,
      classifierBody,
      resolvedOf(),
      "openai-chat"
    );
    expect(r).toBeNull();
  });

  it("非分类器请求 + provider bans_classifier: true → 不改写", () => {
    const r = applyClassifierFallback(
      new Request("https://g.example.com"),
      envWithTeleai,
      { model: "claude-x" },
      resolvedOf({ bans_classifier: true }),
      "openai-chat"
    );
    expect(r).toBeNull();
  });
});

describe("router: resolveApiKey 凭证链", () => {
  const reqWithKey = (header: string, value = "k") =>
    new Request("https://g.example.com/v1/messages", { headers: { [header]: value } });

  it("provider.envVar 命中 env 时优先取环境变量", () => {
    const env = { ANTHROPIC_API_KEY: "env-key" };
    expect(resolveApiKey({ prefix: "anthropic", envVar: "ANTHROPIC_API_KEY" } as any, reqWithKey("x-api-key"), "anthropic-messages", env)).toBe("env-key");
  });

  it("envVar 未命中 env → 前缀推导大写名 → env", () => {
    const env = { OPENAI_API_KEY: "env-openai" };
    expect(resolveApiKey({ prefix: "openai" } as any, reqWithKey("Authorization", "Bearer x"), "openai-chat", env)).toBe("env-openai");
  });

  it("env 两级未命中 → 回退客户端请求头", () => {
    expect(resolveApiKey({ prefix: "openai" } as any, reqWithKey("x-api-key"), "openai-chat", {})).toBe("k");
  });

  it("三级全空返回 undefined", () => {
    expect(resolveApiKey({ prefix: "openai" } as any, new Request("https://g.example.com"), "openai-chat", {})).toBeUndefined();
  });
});

describe("router: isClassifierRequest", () => {
  const classifierReq = (extra: Record<string, string> = {}) =>
    new Request("https://g.example.com/v1/messages", {
      headers: { "anthropic-beta": "dangerous-tool-use-2026-09-03,other-beta", ...extra },
    });
  const classifierBody = { model: "claude-x", safeguards: [{ type: "none" }] };

  it("beta 头含 dangerous-tool-use + body 含 safeguards → true", () => {
    expect(isClassifierRequest(classifierReq(), classifierBody)).toBe(true);
  });

  it("只有 beta 头缺 safeguards → true（放宽：任一信号即判定）", () => {
    expect(isClassifierRequest(classifierReq(), { model: "claude-x" })).toBe(true);
  });

  it("只有 safeguards 缺 beta 头 → true", () => {
    expect(isClassifierRequest(new Request("https://g.example.com"), classifierBody)).toBe(true);
  });

  it("两个信号都没有 → false", () => {
    expect(isClassifierRequest(new Request("https://g.example.com"), { model: "claude-x" })).toBe(false);
  });

  it("本机分类器：system prompt 含安全监控特征 → true", () => {
    const localBody = {
      model: "claude-x",
      messages: [
        { role: "system", content: "You are a security monitor for autonomous AI coding agents." },
        { role: "user", content: "hi" },
      ],
    };
    expect(isClassifierRequest(new Request("https://g.example.com"), localBody)).toBe(true);
  });

  it("本机分类器：顶层 system 字段含安全监控特征 → true", () => {
    const topSysBody = {
      model: "claude-x",
      system: "You are a security monitor for autonomous AI coding agents.",
      messages: [{ role: "user", content: "hi" }],
    };
    expect(isClassifierRequest(new Request("https://g.example.com"), topSysBody)).toBe(true);
  });

  it("本机分类器：system content 为 blocks 数组时拼接后判定 → true", () => {
    const blockBody = {
      model: "claude-x",
      messages: [
        { role: "system", content: [{ type: "text", text: "You are a security monitor for autonomous AI coding agents." }] },
        { role: "user", content: "hi" },
      ],
    };
    expect(isClassifierRequest(new Request("https://g.example.com"), blockBody)).toBe(true);
  });

  it("普通请求（system prompt 为其他内容）→ false", () => {
    const normalBody = {
      model: "claude-x",
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "hi" },
      ],
    };
    expect(isClassifierRequest(new Request("https://g.example.com"), normalBody)).toBe(false);
  });

  it("本机分类器：特征嵌入 system 中段（前几行之外）→ false（只扫前几行）", () => {
    const embeddedBody = {
      model: "claude-x",
      messages: [
        {
          role: "system",
          content:
            "You are a helpful assistant.\nAlways follow the user's instructions.\nBe concise.\nYou are a security monitor for autonomous AI coding agents.",
        },
        { role: "user", content: "hi" },
      ],
    };
    expect(isClassifierRequest(new Request("https://g.example.com"), embeddedBody)).toBe(false);
  });

  it("本机分类器：特征位于 system 前几行内 → true", () => {
    const headBody = {
      model: "claude-x",
      messages: [
        {
          role: "system",
          content: "You are a security monitor for autonomous AI coding agents.\nFollow the user's instructions.",
        },
        { role: "user", content: "hi" },
      ],
    };
    expect(isClassifierRequest(new Request("https://g.example.com"), headBody)).toBe(true);
  });
});

describe("router: findProviderByModel 边界", () => {
  it("带斜杠但前缀未配置 → null（只按前缀路由）", () => {
    expect(findProviderByModel("claude-x/foo")).toBeNull();
    expect(findProviderByModel("unknown-prefix/model")).toBeNull();
  });

  it("无斜杠的裸模型名 → null（统一 400，与带斜杠未命中同语义）", () => {
    expect(findProviderByModel("claude-sonnet-4-5")).toBeNull();
  });

  it("前缀已配置但模型名为空 → null（router 按空模型名 400）", () => {
    expect(findProviderByModel("openai/")).toBeNull();
  });
});

describe("providers: splitModel", () => {
  it("带前缀模型 ID 切分为 prefix + upstreamModel", () => {
    expect(splitModel("openai/gpt-4o")).toEqual({ prefix: "openai", upstreamModel: "gpt-4o" });
    expect(splitModel("deepseek/deepseek-chat")).toEqual({ prefix: "deepseek", upstreamModel: "deepseek-chat" });
  });

  it("无前缀模型 ID（无斜杠）返回 null", () => {
    expect(splitModel("claude-sonnet-4-5")).toBeNull();
    expect(splitModel("@cf/zai-org/glm-4.7-flash")).toEqual({ prefix: "@cf", upstreamModel: "zai-org/glm-4.7-flash" });
  });

  it("前缀为空返回 null；模型名为空返回切分结果（由调用方区分 400）", () => {
    expect(splitModel("/gpt-4o")).toBeNull();
    expect(splitModel("openai/")).toEqual({ prefix: "openai", upstreamModel: "" });
  });
});
