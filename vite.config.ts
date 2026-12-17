import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { contentSecurityPolicy } from "./server/csp.ts";

const api = `http://localhost:${process.env.API_PORT ?? 8787}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // the same "only this origin" policy as production, so hand tracking can't phone home in dev either
    headers: { "Content-Security-Policy": contentSecurityPolicy(true) },
    proxy: {
      "/api": { target: api, changeOrigin: false },
      "/assets/objects": { target: api, changeOrigin: false },
    },
  },
  build: {
    chunkSizeWarningLimit: 2500,
  },
});
