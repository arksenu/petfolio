import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: {
    jsx: "automatic",
  },
  test: {
    environment: "happy-dom",
    env: {
      JWT_SECRET: "placeholder-not-a-secret",
      VITE_APP_ID: "petfolio-test-app",
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, ".."),
      "@shared": path.resolve(__dirname, "../shared"),
    },
  },
});
