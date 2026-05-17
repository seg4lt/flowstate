import { defineConfig } from "vite";

export default defineConfig({
  server: {
    port: 5199,
    strictPort: true,
  },
  optimizeDeps: {
    exclude: ["@wterm/ghostty"],
  },
});
