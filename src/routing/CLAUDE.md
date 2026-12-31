# routing/ 模型路由

| 文件 | 职责 |
|------|------|
| `providers.json` | 多 Provider 配置（`prefix` / `openaiBaseUrl` / `anthropicBaseUrl` / `supported_formats` / `bans_classifier`（默认 false，显式 true 表示上游禁止分类器请求）/ `envVar`）；`supported_formats` 含 `cloudflare-workers-ai` 即 binding 转换分支；顶层 `classifier.fallback` 为分类器兜底目标 |
| `providers.ts` | `splitModel`（切分 `<prefix>/<model>`，模型名为空返回切分结果由调用方区分 400）、`findProviderByModel`（纯前缀路由）、`upstreamFormat`（入口格式受支持则直转，否则转另一种受支持格式）、`findProvider`、`listPrefixes`、`CLASSIFIER_CONFIG` |
| `router.ts` | `routeToProvider`（纯前缀路由；分类器兜底；先定上游消息格式再按格式分发：`cloudflare-workers-ai` → workers-ai.ts，`openai-chat` / `anthropic-messages` → http-upstream.ts） |
| `classifier.ts` | `isClassifierRequest`（beta 头 / safeguards / system 安全监控特征三信号任一）+ `applyClassifierFallback`（兜底改写：解析结果 + 兜底凭证；兜底 provider 必须显式配 `envVar` 且能服务入口格式才改写，落空原样透传并告警） |

## 约束

- 模型 ID 必须带 `<prefix>/` 前缀；无斜杠裸模型名与未知前缀统一 400 并列出可用前缀（`model_match` glob 兜底已移除）。
- 凭证动态读取处 `resolved.provider` 用 `Provider` 类型，不得退化为 `any`。
