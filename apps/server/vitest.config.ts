import { defineConfig } from "vitest/config";
export default defineConfig({ test: { globalSetup: "./test/services.ts", testTimeout: 20_000, hookTimeout: 60_000 } });
