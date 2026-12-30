import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";

const host = process.env.TAURI_DEV_HOST;
const tauriConf = path.resolve(__dirname, "src-tauri/tauri.conf.json");
const version = existsSync(tauriConf)
  ? JSON.parse(readFileSync(tauriConf, "utf8")).version
  : JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")).version;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
  define: { __APP_VERSION__: JSON.stringify(version) },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? { protocol: "ws", host, port: 1421 }
      : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
});
