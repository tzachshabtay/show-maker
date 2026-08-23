import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { providerBridgePlugin } from "./server/providerBridge.ts";

export default defineConfig({
  plugins: [react(), providerBridgePlugin()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  envPrefix: ["VITE_", "TAURI_ENV_"],
});
