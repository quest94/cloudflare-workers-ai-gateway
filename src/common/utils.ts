import { CJK_RE } from "./constants";

// 实际转发目标（分类器兜底改写后的真实 provider/model）旁路映射：
// router 写入、server.ts 日志读取，不进请求头——上游透传头由 proxy 构造时按需写入，
// 避免在客户端原请求上 mutate headers（Request.headers 冻结，mutate 会抛错）。
const FORWARD_INFO = new WeakMap<Request, string>();
export function setForwardInfo(request: Request, info: string): void {
  FORWARD_INFO.set(request, info);
}
export function getForwardInfo(request: Request): string | undefined {
  return FORWARD_INFO.get(request);
}

// 启发式 token 估算（中日韩字符约 1 token，其他字符 0.25 token）
export function estimateTokens(text: string): number {
  if (!text) return 0;
  // 一次扫描统计 CJK 字符数（U+4E00–U+9FFF 汉字、U+3040–U+30FF 假名、U+AC00–U+D7AF 谚文），
  // 其余按 0.25 token/UTF-16 码元估算。大 prompt 下逐字符正则会成为 CPU 热点，故整体扫描；
  // 用 replace 剔除 CJK 后按长度差计数，避免 match 为每个命中字符分配数组元素。
  const nonCjk = text.replace(CJK_RE, "").length;
  const cjk = text.length - nonCjk;
  return Math.ceil(cjk + nonCjk * 0.25);
}

// 从 OpenAI / Anthropic 的 content 字段抽取文本：string 直返，
// 数组形式只取 type === "text" 且 text 为 string 的片段拼接（多模态 content 中的图片等被忽略）
export function extractText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      // 非字符串 text（数字/对象）整项丢弃：否则会被 join 隐式转成 "[object Object]"
      // 或留下空段造成尾部多余换行
      .filter((c: any) => c?.type === "text" && typeof c?.text === "string")
      .map((c: any) => c.text)
      .join("\n");
  return "";
}

// 恒时比较 API key，避免逐字符短路比较的时序侧信道。
// 长度不同直接返回 false（仅泄露长度，不泄露内容）。
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 生成并发安全 ID：时间戳 + 随机后缀，同毫秒的并发请求不会碰撞
export function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

// 安全终止上游迭代器：流可能已被客户端取消 / 上游已关闭，return() 会抛 TypeError，
// 静默吞掉即可（终止只是提前结束消费的优化，失败不影响正确性）
export function safeReturn(aiResponse: any) {
  try {
    aiResponse?.return?.();
  } catch {
    // 上游流已关闭，无需处理
  }
}

// 判断是否为"模型不存在"类错误：上游对无效 model 抛错时 message 带相关字样。
// 这类错误应映射为 404 而非 500，客户端（OpenAI SDK / Claude Code）的重试与报错展示更友好。
export function isModelNotFound(e: any): boolean {
  const msg = String(e?.message ?? e).toLowerCase();
  return /model.*(not found|not exist|invalid|no such)|no such model|unknown model/.test(msg);
}
