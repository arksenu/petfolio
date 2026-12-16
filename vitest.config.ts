import path from "node:path";
import { defineConfig } from "vitest/config";

const databaseUrl =
  process.env.DATABASE_URL ?? "mysql://petfolio@127.0.0.1:3306/petfolio";

export default defineConfig({
  esbuild: {
    jsx: "automatic",
  },
  test: {
    environment: "node",
    env: {
      DATABASE_URL: databaseUrl,
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname),
    },
  },
});
