import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react-swc";
import { createServer } from "vite";

/** Serves only the component page. It never proxies, so nothing here can reach a daemon that somebody is using. */
export async function startFixLoopHost(): Promise<{ url: string; stop: () => Promise<void> }> {
  const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const server = await createServer({ configFile: false, root: app, cacheDir: path.join(app, "node_modules/.vite-fix-loop"), logLevel: "error", plugins: [react()], define: { __APP_VERSION__: '"test"' }, resolve: { alias: { "@": path.join(app, "src") } },
    optimizeDeps: { entries: ["tests-e2e/fix-loop-component.html"] }, server: { host: "127.0.0.1", port: 0, hmr: false, watch: null, fs: { allow: [path.resolve(app, "..")] } } });
  await server.listen();
  const { port } = server.httpServer!.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/tests-e2e/fix-loop-component.html`, stop: () => server.close() };
}
