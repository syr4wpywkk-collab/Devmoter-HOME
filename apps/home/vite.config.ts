import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { builtinModules, createModuleRegistry } from "@devmoter/module-registry";
import { createHomeApi } from "./server/api.ts";

const appDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(appDir, "../..");
const { version } = JSON.parse(readFileSync(path.join(appDir, "package.json"), "utf8")) as { version: string };
const DEV_HOST = "127.0.0.1";
const DEV_PORT = 5178;

// Serves the read-only HOME API from the Vite dev server so `npm run dev` is one process.
function homeApi(): Plugin {
  return {
    name: "devmoter-home-api",
    apply: "serve",
    configureServer(server) {
      const api = createHomeApi({
        root: repoRoot,
        version,
        registry: createModuleRegistry(builtinModules),
        env: process.env,
        bind: { host: DEV_HOST, port: DEV_PORT }
      });
      server.middlewares.use((req, res, next) => {
        api.handle(req, res).then((handled) => (handled ? undefined : next()), next);
      });
    }
  };
}

export default defineConfig({
  root: appDir,
  define: {
    __HOME_VERSION__: JSON.stringify(version)
  },
  plugins: [homeApi()],
  server: {
    host: DEV_HOST,
    port: DEV_PORT,
    strictPort: true,
    fs: {
      strict: true,
      allow: [appDir, path.join(repoRoot, "packages"), path.join(repoRoot, "node_modules")]
    }
  },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        index: path.join(appDir, "index.html"),
        recovery: path.join(appDir, "recovery.html")
      }
    }
  }
});
