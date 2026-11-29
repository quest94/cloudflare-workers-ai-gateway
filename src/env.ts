// Worker 运行环境绑定与 secret。Ai 类型来自 wrangler 生成的 worker-configuration.d.ts。
export interface Env {
  AI: Ai;
  // 两者均为 secret，未设置时运行时是 undefined，故声明为可选
  ACCESS_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
}
