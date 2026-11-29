import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 单文件纯逻辑测试，无需 jsdom / workers 环境
    environment: "node",
    include: ["test/**/*.test.ts"],
    // 测试均为纯逻辑，无全局状态依赖；复用 worker 进程，避免每文件重启的 ~470ms 开销
    isolate: false,
  },
});
