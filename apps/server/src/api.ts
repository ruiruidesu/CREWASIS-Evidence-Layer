import { createServer } from "node:http";
import { pino } from "pino";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openStore } from "./db.js";
import { Engine } from "./engine.js";
import { RunQueue, connect } from "./queue.js";
import { ensureDemo } from "./sample.js";

const log = pino({ name: "api" });
const config = loadConfig();
const store = await openStore(config.MONGODB_URL, config.MONGODB_DB);
const redis = connect(config.REDIS_URL), subscriber = connect(config.REDIS_URL);
for (const c of [redis, subscriber]) c.on("error", (err: Error) => log.error({ err }, "redis connection error"));
const queue = new RunQueue(redis);
const engine = new Engine(config);

const server = createServer(createApp({ config, store, redis, subscriber, queue, engine, log }));
server.listen(config.PORT, () => log.info({ port: config.PORT }, "listening"));

let stopping = false;
if (config.DEMO_ENABLED) void (async () => {
  while (!stopping) {
    try { await ensureDemo(store, engine); return log.info("demo ready"); }
    catch (err) { log.warn({ err: (err as Error).message }, "demo not ready yet"); }
    await new Promise((r) => setTimeout(r, 5000));
  }
})();

async function stop() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close();
  server.closeAllConnections(); // Open progress streams would keep it alive.
  await queue.close();
  redis.disconnect();
  subscriber.disconnect();
  await store.client.close();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
