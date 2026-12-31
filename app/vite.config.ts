import react from "@vitejs/plugin-react-swc";
import { readFileSync } from "node:fs";
import path from "path";
import { defineConfig } from "vite";

// Its notice asks people to run a command that only the maintainers of this repository should run.
process.env.BROWSERSLIST_IGNORE_OLD_DATA ??= "1";

const uiPort = Number(process.env.RUNPHANTOM_UI_PORT ?? "5948");
const backendPort = Number(process.env.RUNPHANTOM_PORT ?? "5947");
const backendUrl = `http://localhost:${backendPort}`;
const rootPackage = JSON.parse(
  readFileSync(path.resolve(__dirname, "../package.json"), "utf8"),
) as { version?: string };
const appVersion = process.env.RUNPHANTOM_VERSION || rootPackage.version || "dev";

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    port: uiPort,
    // The daemon only accepts changes from RUNPHANTOM_UI_PORT, so a silently moved UI would answer 403.
    strictPort: true,
    proxy: {
      "/api": backendUrl,
      "/v1": backendUrl,
      "/health": backendUrl,
      "/ws": { target: backendUrl.replace(/^http/, "ws"), ws: true },
    },
  },
});
