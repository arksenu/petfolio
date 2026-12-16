import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: {
    jsx: "automatic",
  },
  define: {
    __DEV__: false,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
      "@shared": path.resolve(__dirname, "shared"),
    },
  },
  test: {
    environment: "node",
    setupFiles: ["./tests/setup-native-boundary.ts"],
    env: {
      EXPO_PUBLIC_API_BASE_URL: "http://127.0.0.1:9",
      EXPO_PUBLIC_OAUTH_PORTAL_URL: "https://oauth.example.test",
      EXPO_PUBLIC_APP_ID: "petfolio-test-app",
    },
  },
});
