// Worker 运行环境绑定与 secret。Ai 类型来自 wrangler 生成的 worker-configuration.d.ts。
// provider.envVar 声明的上游凭证（如 VOLCENGINE_API_KEY）由部署时 secret put 注入，
// 运行时经 upstream/http-upstream.ts 的 resolveApiKey 与 routing/classifier.ts 按需读取。
// 约束：索引签名仅供 provider.envVar 动态读取使用；固定 secret（WORKERS_AI_API_KEY /
// ANTHROPIC_API_KEY）仍走具名字段，不得经索引签名访问——具名字段提供拼写检查。
export type Env = {
  AI: Ai;
  // 两者均为 secret，未设置时运行时是 undefined，故声明为可选
  WORKERS_AI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
} & Record<string, string | undefined>;
