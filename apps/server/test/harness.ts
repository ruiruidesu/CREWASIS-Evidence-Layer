import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import { pino } from "pino";
import request from "supertest";
import { inject } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { openStore, type Evidence, type Project } from "../src/db.js";
import { Engine, EngineError } from "../src/engine.js";
import { RunQueue, connect } from "../src/queue.js";
import { startWorker } from "../src/worker.js";

// Test files run at the same time, so each gets its own Redis database and with it its own queue.
const REDIS = `${inject("redisUrl")}/${Number(process.env.VITEST_POOL_ID ?? 0) % 16}`;
export const ORIGIN = "http://app.test";
const log = pino({ level: "silent" });

export const record = (id: string, content = `content of ${id}`): Evidence =>
  ({ evidence_id: id, source: "test", type: "consumer_discussion", content, observed_at: "2026-12-01", relevance: 0.8, analog: null });

type Method = "pricing" | "reviews" | "cadence" | "drivers" | "recommendations" | "analyze";

/** Stands in for the Python service: records calls and can be told to fail. */
export class FakeEngine extends Engine {
  calls: Method[] = [];
  failures = new Map<Method, EngineError[]>();
  gate: Promise<void> | null = null;
  constructor() { super({ ENGINE_URL: "http://engine.invalid", ENGINE_TOKEN: "x" }); }
  fail(method: Method, times: number, code: string, retryable: boolean) {
    this.failures.set(method, Array.from({ length: times }, () => new EngineError(code, `${method}: ${code}`, retryable)));
  }
  private async call(method: Method) {
    this.calls.push(method);
    await this.gate;
    const failure = this.failures.get(method)?.shift();
    if (failure) throw failure;
  }
  private add(p: Project, id: string) {
    return { evidence: [...p.evidence.filter((e) => e.evidence_id !== id), record(id)], coverage: [{ name: p.brand, domain: "a.com", collected: true }] };
  }
  override async pricing(p: Project) { await this.call("pricing"); return this.add(p, "ev-1"); }
  override async reviews(p: Project) { await this.call("reviews"); return this.add(p, "ev-2"); }
  override async cadence(p: Project) { await this.call("cadence"); return { cadence: { peers: {} }, coverage: [{ name: p.brand, domain: "a.com", collected: false }] }; }
  override async drivers() {
    await this.call("drivers");
    return { drivers: [{ name: "D", type: "demand_driver", description: "d", evidence_ids: ["ev-1"], evidence_count: 1, weight: 0.8 }], rejected: [], model: "m" };
  }
  override async recommendations() {
    await this.call("recommendations");
    return { recommendations: [{ action: "A", rationale: "r", competitor_basis: "c", mechanism: "m", evidence_ids: ["ev-1", "ev-2"] }], rejected: [], model: "m" };
  }
  override async analyze(p: Project) { await this.call("analyze"); return { iterations: 10_000, scored: p.candidates?.items.length ?? 0 }; }
}

export async function start(settings: Partial<Record<keyof Config, string>> = {}, { worker = true } = {}) {
  const config = loadConfig({
    NODE_ENV: "test", MONGODB_URL: inject("mongoUrl"), MONGODB_DB: `t${randomBytes(6).toString("hex")}`, REDIS_URL: REDIS,
    JWT_SECRET: "j".repeat(40), ENGINE_URL: "http://engine.invalid", ENGINE_TOKEN: "e".repeat(30), APP_ORIGIN: ORIGIN, SIGNUP_OPEN: "true", ...settings,
  } as NodeJS.ProcessEnv);
  const store = await openStore(config.MONGODB_URL, config.MONGODB_DB);
  const redis = connect(config.REDIS_URL), subscriber = connect(config.REDIS_URL), blocking = connect(config.REDIS_URL);
  const queue = new RunQueue(redis, 20);
  const engine = new FakeEngine();
  const jobs = worker ? startWorker({ store, redis, engine, log }, blocking) : null;
  const server = createServer(createApp({ config, store, redis, subscriber, queue, engine, log }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** A browser: keeps its cookies and sends the app's Origin. */
  const browser = () => {
    const agent = request.agent(url).set("Origin", ORIGIN);
    return agent;
  };
  let n = 0;
  const person = async (extra: object = {}) => {
    const agent = browser();
    const email = `p${++n}-${randomBytes(3).toString("hex")}@example.com`;
    await agent.post("/api/auth/register").send({ email, password: "correct horse", name: `Person ${n}`, ...extra }).expect(201);
    const me = await agent.get("/api/me").expect(200);
    return { agent, email, userId: me.body.user.id as string, ws: `/api/workspaces/${me.body.workspaces[0].id}`, workspaceId: me.body.workspaces[0].id as string };
  };
  const project = async (who: Awaited<ReturnType<typeof person>>, extra: object = {}) => {
    const res = await who.agent.post(`${who.ws}/projects`)
      .send({ brand: "Acme", category: "Wallets", websiteUrl: "acme.com", peers: [{ competitor: "Rival", websiteUrl: "rival.com", reason: "same size" }], ...extra })
      .expect(201);
    return res.body.project.id as string;
  };
  const finished = async (who: Awaited<ReturnType<typeof person>>, runId: string) => {
    for (let i = 0; i < 200; i++) {
      const { body } = await who.agent.get(`${who.ws}/runs/${runId}`).expect(200);
      if (body.run.finishedAt) return body.run;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("the run did not finish");
  };
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await jobs?.close();
    await queue.queue.obliterate({ force: true }).catch(() => {});
    await queue.close();
    for (const c of [redis, subscriber, blocking]) c.disconnect();
    await store.db.dropDatabase();
    await store.client.close();
  };
  return { config, store, redis, queue, engine, url, browser, person, project, finished, stop };
}
export type Harness = Awaited<ReturnType<typeof start>>;
