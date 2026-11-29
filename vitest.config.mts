import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 单文件纯逻辑测试，无需 jsdom / workers 环境
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
