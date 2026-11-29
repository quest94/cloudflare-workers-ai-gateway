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
  // chunked 无 content-length 时前面的 content-length 拦截会漏过，这里补一道防御性检查
  if (bodyText.length > MAX_BODY_BYTES) {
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
