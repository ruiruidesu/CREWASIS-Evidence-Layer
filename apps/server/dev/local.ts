/**
 * Starts everything on one computer without Docker: databases, engine, API, worker and the web app.
 * With --built it runs the production build (npm run preview) instead of the live-reloading one.
 */
import "../test/binaries.js";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoMemoryServer } from "mongodb-memory-server";
import { RedisMemoryServer } from "redis-memory-server";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const dbPath = path.join(root, ".dev", "mongo");
await mkdir(dbPath, { recursive: true });
// Accounts and projects are kept in .dev/mongo between starts; queued jobs are not.
const mongo = await MongoMemoryServer.create({ instance: { dbPath, storageEngine: "wiredTiger" } });
const redis = new RedisMemoryServer();
const secret = () => randomBytes(32).toString("hex");
const token = secret();
const enginePort = "8010";
const built = process.argv.includes("--built");
const origin = `http://localhost:${built ? 4000 : 5173}`;
const env = {
  ...process.env, NODE_ENV: built ? "production" : "development", PORT: "4000", MONGODB_URL: mongo.getUri(),
  REDIS_URL: `redis://${await redis.getHost()}:${await redis.getPort()}`,
  JWT_SECRET: secret(), ENGINE_URL: `http://127.0.0.1:${enginePort}`, ENGINE_TOKEN: token,
  APP_ORIGIN: origin, SIGNUP_OPEN: "true", DEMO_ENABLED: "true",
  ...(built && { WEB_DIR: path.join(root, "apps/web/dist") }),
};

const children: ChildProcess[] = [];
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill();
  await Promise.allSettled([mongo.stop({ doCleanup: false }), redis.stop()]);
  process.exit(code);
}
const run = (name: string, command: string, args: string[], cwd: string) => {
  const child = spawn(command, args, { cwd: path.join(root, cwd), env, stdio: "inherit" });
  child.on("error", (err) => { console.error(`${name}: ${err.message}`); void stop(1); });
  child.on("exit", (code) => { if (!stopping) { console.error(`${name} stopped (${code})`); void stop(1); } });
  children.push(child);
};
const windows = process.platform === "win32";
const venv = path.join(root, "services/engine/.venv", windows ? "Scripts/python.exe" : "bin/python");
const python = process.env.PYTHON ?? (existsSync(venv) ? venv : windows ? "python" : "python3");
run("engine", python, ["-m", "uvicorn", "service.main:app", "--port", enginePort], "services/engine");
const node = (file: string) => (built ? [`dist/${file}.js`] : ["--import", "tsx", `src/${file}.ts`]);
run("api", process.execPath, node("api"), "apps/server");
run("worker", process.execPath, node("worker-main"), "apps/server");
if (!built) run("web", process.execPath, [path.join(root, "node_modules/vite/bin/vite.js")], "apps/web");
console.log(`\nCREWASIS: ${origin}  (Ctrl+C stops it)\n`);
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
