import path from "node:path";
import { defineConfig } from "vitest/config";

const repoRoot = path.resolve(__dirname, "..");

export default defineConfig({
  root: repoRoot,
  esbuild: {
    jsx: "automatic",
  },
  define: {
    __DEV__: "true",
  },
  resolve: {
    alias: {
      "@": repoRoot,
      "react-native": path.join(repoRoot, "tests/stubs/react-native.cjs"),
    },
  },
  test: {
    environment: "node",
    env: {
      EXPO_OS: "ios",
    },
    include: ["tests/uncleared-health-notifications.test.tsx"],
  },
});
