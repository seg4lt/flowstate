/// <reference types="vitest" />
import path from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

/** @wterm packages ship .map files without source .ts — strip to silence dev noise. */
function stripWtermSourcemapComments(): Plugin {
  return {
    name: "strip-wterm-sourcemaps",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("@wterm/")) return;
      if (!id.includes("/dist/") && !id.includes("\\dist\\")) return;
      if (!/sourceMappingURL=/.test(code)) return;
      return {
        code: code.replace(/\n?\/\/# sourceMappingURL=.*$/gm, ""),
        map: null,
      };
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), stripWtermSourcemapComments()],

  // @pierre/diffs' worker entry uses ES-module code splitting under
  // the hood. Vite's default IIFE format for workers rejects that
  // ("UMD and IIFE output formats are not supported for
  // code-splitting builds"), so we switch the worker build to ES
  // modules. Modern browsers and the Tauri webview both support
  // `new Worker(url, { type: "module" })`.
  worker: {
    format: "es",
  },

  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },

  // WASM cores must not be prebundled.
  optimizeDeps: {
    exclude: ["@wterm/dom", "@wterm/core", "@wterm/react"],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },

  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/test/setup.ts",
  },
}));
