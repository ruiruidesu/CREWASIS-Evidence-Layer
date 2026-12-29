import http from "node:http";
import { UnrecoverableError, Worker } from "bullmq";
import { ObjectId } from "mongodb";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import { QUEUE, RunQueue, connect, type StepJob } from "../src/queue.js";
import { closeAbandonedRuns, processStep } from "../src/worker.js";
import { start, type Harness } from "./harness.js";

let h: Harness;
beforeAll(async () => { h = await start({ DAILY_RUN_LIMIT: "5" }); });
afterAll(() => h.stop());
afterEach(() => { h.engine.calls = []; h.engine.failures.clear(); h.engine.gate = null; });

type Person = Awaited<ReturnType<Harness["person"]>>;
const go = async (p: Person, id: string) => (await p.agent.post(`${p.ws}/projects/${id}/runs`)).body as { runId: string; deduplicated: boolean };
const hold = () => { let open!: () => void; h.engine.gate = new Promise<void>((r) => { open = r; }); return open; };

describe("an analysis", () => {
  it("runs every step in order and freezes what it used", async () => {
    const p = await h.person();
    const id = await h.project(p);
    const run = await h.finished(p, (await go(p, id)).runId);
    expect(run.status).toBe("completed");
    const at = (m: string) => h.engine.calls.indexOf(m as never);
    expect([...h.engine.calls].sort()).toEqual(["analyze", "cadence", "drivers", "pricing", "recommendations", "reviews"]);
    expect(at("pricing")).toBeLessThan(at("reviews"));
    expect(Math.max(at("reviews"), at("cadence"))).toBeLessThan(at("drivers"));
    expect(at("drivers")).toBeLessThan(at("recommendations"));
    expect(at("recommendations")).toBeLessThan(at("analyze"));
    expect(run.evidence.map((e: { evidence_id: string }) => e.evidence_id)).toEqual(["ev-1", "ev-2"]);
    expect(run.candidates.items[0].evidence_ids).toEqual(["ev-1", "ev-2"]);
    expect(run.result.scored).toBe(1);
  });

  it("does not pay the model again when the evidence is unchanged", async () => {
    const p = await h.person();
    const id = await h.project(p);
    await h.finished(p, (await go(p, id)).runId);
    h.engine.calls = [];
    const again = await h.finished(p, (await go(p, id)).runId);
    expect(again.status).toBe("completed");
    expect(h.engine.calls).not.toContain("drivers");
    expect(h.engine.calls).not.toContain("recommendations");
  });

  it("turns simultaneous requests into one run", async () => {
    const p = await h.person();
    const id = await h.project(p);
    const open = hold();
    const answers = await Promise.all(Array.from({ length: 8 }, () => go(p, id)));
    expect(new Set(answers.map((a) => a.runId)).size).toBe(1);
    expect(answers.filter((a) => !a.deduplicated)).toHaveLength(1);
    await p.agent.patch(`${p.ws}/projects/${id}`).send({ category: "x" }).expect(409);
    open();
    await h.finished(p, answers[0]!.runId);
    expect(h.engine.calls.filter((c) => c === "pricing")).toHaveLength(1);
  });

  it("retries a temporary failure and then succeeds", async () => {
    h.engine.fail("reviews", 2, "engine_unreachable", true);
    const p = await h.person();
    const run = await h.finished(p, (await go(p, await h.project(p))).runId);
    expect(run.status).toBe("completed");
    expect(run.steps.reviews).toMatchObject({ status: "done", attempts: 3 });
  });

  it("carries on without a source that stays down, and says so", async () => {
    h.engine.fail("cadence", 9, "engine_timeout", true);
    const p = await h.person();
    const run = await h.finished(p, (await go(p, await h.project(p))).runId);
    expect(run.status).toBe("partial");
    expect(run.steps.cadence).toMatchObject({ status: "failed", attempts: 3 });
    expect(run.result).not.toBeNull();
  });

  it("does not retry a permanent failure, and skips model steps without a key", async () => {
    h.engine.fail("drivers", 9, "llm_not_configured", false);
    h.engine.fail("recommendations", 9, "llm_rejected", false);
    const p = await h.person();
    const run = await h.finished(p, (await go(p, await h.project(p))).runId);
    expect(run.status).toBe("partial");
    expect(run.steps.drivers).toMatchObject({ status: "skipped", attempts: 1 });
    expect(run.steps.recommendations).toMatchObject({ status: "failed", attempts: 1 });
    expect(run.candidates).toBeNull();
  });

  it("fails instead of inventing a result when nothing was collected", async () => {
    h.engine.fail("pricing", 9, "x", false);
    h.engine.fail("reviews", 9, "x", false);
    const p = await h.person();
    const run = await h.finished(p, (await go(p, await h.project(p))).runId);
    expect(run).toMatchObject({ status: "failed", result: null });
    expect(run.error).toMatch(/nothing was analysed/);
    expect(h.engine.calls).not.toContain("drivers");
    expect(h.engine.calls).not.toContain("analyze");
  });

  it("drops evidence when the stores change, but keeps finished runs", async () => {
    const p = await h.person();
    const id = await h.project(p);
    const { runId } = await go(p, id);
    await h.finished(p, runId);
    await p.agent.patch(`${p.ws}/projects/${id}`).send({ hypothesis: "Something else" }).expect(200);
    expect((await h.store.projects.findOne({ _id: new ObjectId(id) }))!.evidence).toHaveLength(2);
    await p.agent.patch(`${p.ws}/projects/${id}`).send({ peers: [] }).expect(200);
    expect(await h.store.projects.findOne({ _id: new ObjectId(id) })).toMatchObject({ evidence: [], drivers: null, candidates: null });
    expect((await p.agent.get(`${p.ws}/runs/${runId}`)).body.run.evidence).toHaveLength(2);
  });

  it("stops at the daily limit", async () => {
    const p = await h.person();
    const id = await h.project(p);
    for (let i = 0; i < 5; i++) await h.finished(p, (await go(p, id)).runId);
    const res = await p.agent.post(`${p.ws}/projects/${id}/runs`).expect(429);
    expect(res.body.code).toBe("daily_limit");
    // Neither deleting the project nor opening another workspace gives new analyses.
    await p.agent.delete(`${p.ws}/projects/${id}`).expect(204);
    await p.agent.post(`${p.ws}/projects/${await h.project(p)}/runs`).expect(429);
    const other = { ...p, ws: `/api/workspaces/${(await p.agent.post("/api/workspaces").send({ name: "Second" }).expect(201)).body.workspace.id}` };
    await p.agent.post(`${other.ws}/projects/${await h.project(other)}/runs`).expect(429);
  });

  it("does not let parallel requests pass the daily limit together", async () => {
    const p = await h.person();
    const ids = await Promise.all(Array.from({ length: 12 }, () => h.project(p)));
    const answers = await Promise.all(ids.map((id) => p.agent.post(`${p.ws}/projects/${id}/runs`)));
    expect(answers.filter((a) => a.status === 202)).toHaveLength(5);
    expect(answers.filter((a) => a.status === 429)).toHaveLength(7);
    await Promise.all(answers.filter((a) => a.status === 202).map((a) => h.finished(p, a.body.runId)));
  });

  it("limits the whole site", async () => {
    const small = await start({ SITE_DAILY_RUN_LIMIT: "1" }, { worker: false });
    try {
      const [a, b] = [await small.person(), await small.person()];
      await a.agent.post(`${a.ws}/projects/${await small.project(a)}/runs`).expect(202);
      const id = await small.project(b);
      for (let i = 0; i < 2; i++) await b.agent.post(`${b.ws}/projects/${id}/runs`).expect(429);
      // A refused start is not counted against the person.
      expect(await small.store.usage.countDocuments({ _id: { $regex: b.userId }, count: { $gt: 0 } })).toBe(0);
    } finally { await small.stop(); }
  });

  it("closes a run whose jobs were lost and leaves a working one alone", async () => {
    const p = await h.person();
    const [lost, busy] = [await h.project(p), await h.project(p)];
    const open = hold();
    const a = await go(p, lost), b = await go(p, busy);
    await expect.poll(() => h.engine.calls.length).toBeGreaterThanOrEqual(4);
    h.queue.canFinish = async (runId) => runId !== a.runId;
    expect(await closeAbandonedRuns(h, h.queue, -1000)).toBe(1);
    open();
    expect((await h.finished(p, a.runId)).status).toBe("failed");
    expect((await h.finished(p, b.runId)).status).toBe("completed");
  });

  it("goes on to the later steps when one dies outside our code", async () => {
    const other = await start({}, { worker: false });
    const seen: string[] = [];
    const worker = new Worker<StepJob>(QUEUE, async (job) => {
      seen.push(job.data.step);
      if (job.data.step === "reviews") throw new UnrecoverableError("job stalled more than allowable limit");
    }, { connection: connect(other.config.REDIS_URL), prefix: "dies" });
    const queue = new RunQueue(other.redis, 20, "dies");
    try {
      await queue.start(new ObjectId().toHexString(), new ObjectId().toHexString());
      await expect.poll(() => seen, { timeout: 5000 }).toContain("simulate");
    } finally { await worker.close(); await queue.close(); await other.stop(); }
  });

  it("does not mistake a database problem for a deleted run", async () => {
    const broken = { ...h.store, runs: { findOne: async () => { throw new Error("connection lost"); } } } as never;
    const job = { data: { workspaceId: new ObjectId().toHexString(), runId: new ObjectId().toHexString(), step: "pricing" as const }, attemptsMade: 0, opts: { attempts: 3 } };
    await expect(processStep(job, { ...h, store: broken, log: pino({ level: "silent" }) })).rejects.toThrow("connection lost");
    await expect(processStep(job, { ...h, log: pino({ level: "silent" }) })).resolves.toBeUndefined();
  });

  it("knows from the queue whether a run can still finish", async () => {
    const idle = await start({}, { worker: false });
    try {
      const runId = new ObjectId().toHexString();
      expect(await idle.queue.canFinish(runId)).toBe(false);
      await idle.queue.start(new ObjectId().toHexString(), runId);
      expect(await idle.queue.canFinish(runId)).toBe(true);
    } finally { await idle.stop(); }
  });
});

describe("live progress", () => {
  it("streams each change until the run ends", async () => {
    const p = await h.person();
    const id = await h.project(p);
    const open = hold();
    const { runId } = await go(p, id);
    const login = await h.browser().post("/api/auth/login").send({ email: p.email, password: "correct horse" });
    const cookie = login.get("Set-Cookie")!.map((c) => c.split(";")[0]).join("; ");
    const seen: { status: string; steps: Record<string, { status: string }> }[] = [];
    await new Promise<void>((resolve, reject) => {
      http.get(`${h.url}${p.ws}/runs/${runId}/events`, { headers: { cookie } }, (res) => {
        expect(res.headers["content-type"]).toBe("text/event-stream");
        let buffer = "";
        res.setEncoding("utf8").on("data", (chunk: string) => {
          buffer += chunk;
          for (let i; (i = buffer.indexOf("\n\n")) >= 0; buffer = buffer.slice(i + 2)) {
            const line = buffer.slice(0, i);
            if (line.startsWith("data: ")) { seen.push(JSON.parse(line.slice(6))); open(); }
          }
        }).on("end", resolve);
      }).on("error", reject);
    });
    expect(seen.length).toBeGreaterThan(3);
    expect(seen[0]!.steps.simulate!.status).toBe("waiting");
    expect(seen.at(-1)).toMatchObject({ status: "completed", steps: { simulate: { status: "done" } } });
  });
});

describe("the engine client", () => {
  const project = { brand: "A", websiteUrl: "https://a.com", evidence: [], peers: [] } as never;
  const answering = (status: number, body: unknown) =>
    new Engine({ ENGINE_URL: "http://engine.test", ENGINE_TOKEN: "t" }, async () => new Response(JSON.stringify(body), { status }));
  it("passes on whether a failure is worth retrying", async () => {
    await expect(answering(503, { code: "llm_not_configured", message: "no key", retryable: false }).pricing(project)).rejects.toMatchObject({ code: "llm_not_configured", retryable: false });
    await expect(answering(500, "boom").pricing(project)).rejects.toMatchObject({ retryable: true });
    await expect(answering(422, {}).pricing(project)).rejects.toMatchObject({ retryable: false });
  });
  it("treats a connection failure as temporary", async () => {
    const down = new Engine({ ENGINE_URL: "http://engine.test", ENGINE_TOKEN: "t" }, async () => { throw new TypeError("fetch failed"); });
    await expect(down.pricing(project)).rejects.toMatchObject({ code: "engine_unreachable", retryable: true });
  });
});

it("refuses to start with weak or missing settings", () => {
  expect(() => loadConfig({ JWT_SECRET: "short" } as NodeJS.ProcessEnv)).toThrow(/JWT_SECRET[\s\S]*MONGODB_URL|MONGODB_URL[\s\S]*JWT_SECRET/);
});
