import path from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

const stubPngRequires: Plugin = {
  name: "stub-png-requires",
  enforce: "pre",
  transform(code, id) {
    if (!id.includes(`${path.sep}app${path.sep}login.tsx`)) {
      return null;
    }
    return code.replace(/require\("@\/assets\/images\/icon\.png"\)/g, '"icon"');
  },
};

export default defineConfig({
  plugins: [stubPngRequires],
  esbuild: {
    jsx: "automatic",
  },
  define: {
    __DEV__: "true",
  },
  test: {
    environment: "node",
    fileParallelism: false,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, ".."),
      "expo-web-browser": path.resolve(__dirname, "stubs/expo-web-browser.ts"),
      "expo-linking": path.resolve(__dirname, "stubs/expo-linking.ts"),
      "expo-constants": path.resolve(__dirname, "stubs/expo-constants.ts"),
    },
  },
});
