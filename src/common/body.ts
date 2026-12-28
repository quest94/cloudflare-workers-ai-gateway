import { MAX_BODY_BYTES } from "./constants";

// 解析 JSON 请求体：body 大小上限、JSON.parse、非对象校验三个防御性步骤，
// OpenAI / Anthropic 两个入口共用，唯一差异是错误格式，通过 err 构造器注入。
export type JsonBodyResult =
  | { body: any; bodyText: string; error?: never }
  | { body?: never; bodyText?: never; error: Response };

export async function parseJsonBody(
  request: Request,
  err: (status: number, type: string, message: string) => Response
): Promise<JsonBodyResult> {
  const bodyText = await request.text();
  // 按 UTF-8 字节数而非 UTF-16 码元长度比较：中文 1 字符 3 字节，码元比较会放行大于 10MB 的 body。
  // encodeInto 复用输出缓冲区（按上限预分配），避免大 body 下 encode() 整份复制
  const byteCount = new TextEncoder().encodeInto(bodyText, new Uint8Array(MAX_BODY_BYTES + 3)).written;
  if (byteCount > MAX_BODY_BYTES) {
    return { error: err(413, "invalid_request_error", "payload too large") };
  }
  let body: any;
  try {
    body = JSON.parse(bodyText);
  } catch {
    // 坏 JSON 是客户端问题，应 400 而非 500
    return { error: err(400, "invalid_request_error", "Invalid JSON") };
  }
  // JSON.parse("null") 会返回 null 不抛错，需显式拦截非对象 body，避免下面访问属性抛 TypeError
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: err(400, "invalid_request_error", "request body must be a JSON object") };
  }
  return { body, bodyText };
}
