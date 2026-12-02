import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules, createModuleRegistry } from "@devmoter/module-registry";
import { createHomeApi } from "./api.ts";
import { ConfigError, readAllowedHosts, readServerConfig } from "./config.ts";
import { createStaticHandler } from "./static.ts";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(appDir, "../..");
const distDir = path.join(appDir, "dist");
const { version } = JSON.parse(readFileSync(path.join(appDir, "package.json"), "utf8")) as { version: string };

let config;
let allowedHosts;
try {
  config = readServerConfig(process.env);
  allowedHosts = readAllowedHosts(process.env);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`devmoter-home: ${error.message}`);
    process.exit(1);
  }
  throw error;
}

const api = createHomeApi({
  root: repoRoot,
  version,
  registry: createModuleRegistry(builtinModules),
  env: process.env,
  bind: config,
  allowedHosts
});
const serveStatic = createStaticHandler(distDir, { allowedHosts });
const serveAgent = createStaticHandler(path.join(repoRoot, "apps/agent/dist"), { allowedHosts, agentMount: true });

const server = createServer((req, res) => {
  api
    .handle(req, res)
    .then((handled) => (handled ? undefined : (req.url ?? "").startsWith("/apps/agent/") ? serveAgent(req, res) : serveStatic(req, res)))
    .catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
});

server.listen(config.port, config.host, () => {
  console.log(`devmoter-home ${version} listening on http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port}/`);
});
