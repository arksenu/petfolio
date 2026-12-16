import path from "node:path";
import { defineConfig } from "vitest/config";

const repoRoot = path.resolve(__dirname);
const dbUser = process.env.USER || "ubuntu";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";
process.env.VITE_APP_ID = process.env.VITE_APP_ID || "petfolio-test-app";
process.env.EXPO_PUBLIC_API_BASE_URL =
  process.env.EXPO_PUBLIC_API_BASE_URL || "http://127.0.0.1:3099";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  `mysql://${dbUser}@localhost/petfolio_delete_all_test?socketPath=/var/run/mysqld/mysqld.sock`;

export default defineConfig({
  define: {
    __DEV__: "false",
    window: "globalThis.window",
  },
  esbuild: {
    jsx: "automatic",
  },
  resolve: {
    alias: {
      "@": repoRoot,
      "@shared": path.join(repoRoot, "shared"),
    },
  },
  test: {
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
