import { defineConfig } from "vite";

// Tauri dev server conventions: fixed port, no clear screen.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
  },
  build: {
    target: "chrome105",
    outDir: "dist",
    assetsDir: "assets",
  },
});