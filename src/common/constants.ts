// 心跳间隔：静默超过该时长补发心跳防客户端超时
export const HEARTBEAT_MS = 15_000;
// 流式兜底：静默超过该时长视为上游挂死，发 error 事件并终止流
export const STALL_TIMEOUT_MS = 300_000;
// 透传上游的连接阶段超时：拿不到响应头视为连不上/上游挂死，避免 Worker 无限等待。
// 放宽到 60s：auto mode 的 safeguards 请求 body 可达 1MB，上游处理大请求可能超过 30s
export const CONNECT_TIMEOUT_MS = 60_000;
// 上游整体超时重试：首次 30s，每次重试累加 10s，最多重试 5 次（共 6 次尝试）。
// 最终失败报告总超时 = 各次尝试窗口之和 30+40+50+60+70+80 = 330s。
export const UPSTREAM_TIMEOUT_MS = 30_000;
export const UPSTREAM_TIMEOUT_STEP_MS = 10_000;
export const UPSTREAM_MAX_RETRIES = 5;

// 请求体大小上限：防恶意大 body 白耗 Worker CPU/内存（10MB）
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

// CJK 区间正则提到模块级：避免流式分支每个 chunk 都重建 RegExp 对象。
// String.prototype.replace 不读取/不依赖 lastIndex（那是 exec/test 的行为），
// 模块级共享安全。
export const CJK_RE = /[一-鿿぀-ヿ가-힯]/g;
