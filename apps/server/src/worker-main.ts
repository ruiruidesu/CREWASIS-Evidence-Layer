import { pino } from "pino";
import { loadConfig } from "./config.js";
import { openStore } from "./db.js";
import { Engine } from "./engine.js";
import { RunQueue, connect } from "./queue.js";
import { closeAbandonedRuns, startWorker } from "./worker.js";

const log = pino({ name: "worker" });
const config = loadConfig();
const store = await openStore(config.MONGODB_URL, config.MONGODB_DB);
const redis = connect(config.REDIS_URL);
redis.on("error", (err: Error) => log.error({ err }, "redis connection error"));
const queue = new RunQueue(redis);
const worker = startWorker({ store, redis, engine: new Engine(config), log }, connect(config.REDIS_URL));
log.info("waiting for work");

const sweep = setInterval(() => {
  closeAbandonedRuns({ store, redis }, queue).then(
    (n) => { if (n) log.warn({ runs: n }, "closed interrupted runs"); },
    (err: unknown) => log.error({ err }, "could not check for interrupted runs"));
}, 60_000);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(sweep);
  // A step still running after this is picked up again by the next worker.
  setTimeout(() => process.exit(1), 25_000).unref();
  await worker.close();
  await queue.close();
  redis.disconnect();
  await store.client.close();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
