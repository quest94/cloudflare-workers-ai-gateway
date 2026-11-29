// 心跳间隔：静默超过该时长补发心跳防客户端超时
export const HEARTBEAT_MS = 15_000;
// 流式兜底：静默超过该时长视为上游挂死，发 error 事件并终止流
export const STALL_TIMEOUT_MS = 300_000;
// 透传 Anthropic 的连接阶段超时：数秒内拿不到响应头视为连不上，避免 Worker 无限等待
export const CONNECT_TIMEOUT_MS = 30_000;

// 请求体大小上限：防恶意大 body 白耗 Worker CPU/内存（10MB）
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

// CJK 区间正则提到模块级：避免流式分支每个 chunk 都重建 RegExp 对象。
// String.prototype.replace 不读取/不依赖 lastIndex（那是 exec/test 的行为），
// 模块级共享安全。
export const CJK_RE = /[一-鿿぀-ヿ가-힯]/g;
