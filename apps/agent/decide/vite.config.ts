import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const appDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(appDir, "../../..");
const servicePort = Number(process.env.DECIDE_PORT ?? 8765);

// Dev: the Decide service runs separately (npm run start or node services/decision/src/cli.ts) and
// the proxy adds its session token, so the token never needs to be typed into the page.
export default defineConfig({
  root: appDir,
  server: {
    host: "127.0.0.1",
    port: 5179,
    strictPort: true,
    fs: { strict: true, allow: [appDir, path.join(repoRoot, "packages")] },
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${servicePort}`,
        headers: process.env.DECIDE_TOKEN ? { "x-decide-token": process.env.DECIDE_TOKEN } : {},
      },
    },
  },
  build: { target: "es2022", outDir: "dist", emptyOutDir: true, modulePreload: { polyfill: false } },
});
