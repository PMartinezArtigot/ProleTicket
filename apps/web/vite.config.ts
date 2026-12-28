import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { profileFor } from "./src/config/networkProfile.ts";

export default defineConfig(({ mode }) => {
  const profile = profileFor(mode);
  const proxy = {
    "/api": {
      target: "http://127.0.0.1:" + profile.apiPort,
      changeOrigin: true,
    },
  };
  return {
    plugins: [react()],
    build: { outDir: profile.outDir },
    server: { host: "localhost", port: profile.port, strictPort: true, proxy },
    preview: {
      host: "localhost",
      port: profile.testnet ? profile.port : 4173,
      strictPort: true,
      proxy,
    },
  };
});
