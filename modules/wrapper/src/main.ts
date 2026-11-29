import { loadConfig } from "./config.ts";
import { WrapperService } from "./service.ts";
import { createWrapperServer } from "./server.ts";

const config = loadConfig();
const service = new WrapperService(config);
const { server, url } = createWrapperServer(service);
server.listen(config.port, config.host, () => {
  console.log(`DevMoter Wrapper: ${url} (loopback only, data: ${config.dataDir})`);
});
const shutdown = async () => {
  server.close();
  await service.shutdown();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
