import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AdaptiveRateController } from "./adaptive.js";
import { validateGatewayConfig } from "./config.js";
import { createGatewayServer } from "./gateway.js";
import { Store } from "./store.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(await readFile(path.join(root, "gateway.config.json"), "utf8"));
validateGatewayConfig(config);
const store = await Store.open(root, config);
const controller = new AdaptiveRateController(config.adaptive, store.controllerSnapshot ?? {});
const server = createGatewayServer({ config, controller, store });
const { host, port } = config.listen;
const servicePath = path.join(root, "runtime", "service.json");

async function persistService(extra = {}) {
  await writeFile(servicePath, `${JSON.stringify({
    pid: process.pid,
    host,
    port,
    startedAt: new Date().toISOString(),
    ...extra,
  }, null, 2)}\n`, { mode: 0o600 });
}

server.on("clientError", (_error, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
});

server.on("error", async (error) => {
  console.error(`Gateway server error: ${error?.stack ?? error}`);
  await close(1);
});

server.listen(port, host, async () => {
  await persistService();
  await store.record("gateway_started", { host, port });
  await store.flush(controller);
  console.log(`NimPulse listening on http://${host}:${port}`);
});

let closing = false;
async function close(exitCode = 0) {
  if (closing) return;
  closing = true;
  const forcedExit = setTimeout(() => process.exit(exitCode), 10000);
  forcedExit.unref();
  try {
    await store.record("gateway_stopping", { exitCode });
    await store.flush(controller).catch(() => {});
  } finally {
    server.close(async () => {
      await store.flush(controller).catch(() => {});
      await persistService({ stoppedAt: new Date().toISOString(), exitCode }).catch(() => {});
      process.exit(exitCode);
    });
  }
}

process.on("SIGTERM", () => close(0));
process.on("SIGINT", () => close(0));
process.on("uncaughtException", async (error) => {
  console.error(`Uncaught gateway error: ${error?.stack ?? error}`);
  await close(1);
});
process.on("unhandledRejection", async (error) => {
  console.error(`Unhandled gateway rejection: ${error?.stack ?? error}`);
  await close(1);
});
