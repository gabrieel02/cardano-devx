import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  server: {
    proxy: {
      "/koios-preprod": {
        target: "https://preprod.koios.rest/api/v1",
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/koios-preprod/, ""),
      },
    },
  },
  plugins: [
    react(),
    nodePolyfills({
      include: ["buffer", "crypto", "stream", "events"],
      globals: {
        Buffer: true,
        global: true,
        process: true,
      },
    }),
  ],
});