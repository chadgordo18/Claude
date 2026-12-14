import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  root: "web",
  resolve: { alias: { "@domain": path.resolve(import.meta.dirname, "src/domain"), "@seed": path.resolve(import.meta.dirname, "src/seed") } },
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: { port: 5173, proxy: { "/api": "http://localhost:8787" } },
  test: { root: ".", include: ["tests/**/*.test.ts"], testTimeout: 30000 },
} as never);
