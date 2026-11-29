// 统一错误响应：OpenAI 分支用 {error:{message}}，Anthropic 分支用 {type:"error"}
export function errorResponse(
  status: number,
  body: { error: { message: string; type?: string } } | { type: "error"; error: { type: string; message: string } }
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// Anthropic 错误响应快捷构造：统一 {type:"error", error:{type,message}} 结构，
// 免去 handleMessages / proxyToAnthropic / handleRequest 里反复手写嵌套对象
export function anthropicError(status: number, type: string, message: string): Response {
  return errorResponse(status, { type: "error", error: { type, message } });
}

// OpenAI 错误响应快捷构造：统一 {error:{message,type}} 结构，与 anthropicError 对称
export function openaiError(status: number, type: string, message: string): Response {
  return errorResponse(status, { error: { message, type } });
}
