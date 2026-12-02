import { defineConfig, type Plugin } from "vite";
import { readFile } from "node:fs/promises";
import { resolveBuildId } from "./scripts/build-id.mjs";

// Separate, non-deployed bundle. Do not copy the standalone worker, pair page,
// root-scope manifest or arbitrary public files into the shared HOME origin.
const mount = "/apps/fast/";
const assets = ["icon-192.png", "apple-touch-icon.png"] as const;

function mountedEntry(): Plugin {
  return {
    name: "devmoter-home-mounted-entry",
    apply: "build",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return html
          .replace(/<link rel="manifest"[^>]*\/>/g, "")
          .replace(/<meta name="(?:mobile-web-app-capable|apple-mobile-web-app-capable|apple-mobile-web-app-status-bar-style)"[^>]*\/>/g, "");
      }
    },
    async generateBundle() {
      const read = (name: string) => readFile(new URL("./public/" + name, import.meta.url));
      const login = (await read("login.html")).toString("utf8")
        .replace(/(href|src)="\/(icon-192\.png|apple-touch-icon\.png|login\.js)"/g, '$1="' + mount + '$2"')
        .replace("</main>", '<p class="foot"><a href="/">HOME に戻る / Return to HOME</a></p></main>');
      this.emitFile({ type: "asset", fileName: "login.html", source: login });
      this.emitFile({ type: "asset", fileName: "login.js", source: await read("login.js") });
      for (const name of assets) this.emitFile({ type: "asset", fileName: name, source: await read(name) });
      this.emitFile({ type: "asset", fileName: "build.json", source: JSON.stringify({ build: resolveBuildId() || null, mount, experimental: true }) + "\n" });
    }
  };
}

export default defineConfig({
  base: mount,
  publicDir: false,
  define: { __DEVMOTER_BUILD__: JSON.stringify(resolveBuildId()) },
  plugins: [mountedEntry()],
  build: { outDir: "dist-home", emptyOutDir: true, target: "es2022" }
});
