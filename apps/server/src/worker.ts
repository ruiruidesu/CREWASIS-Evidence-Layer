import { UnrecoverableError, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { ObjectId } from "mongodb";
import type { Logger } from "pino";
import { STEPS, type Coverage, type Generated, type Project, type Run, type Step, type StepName, type Store } from "./db.js";
import { EngineError, type Engine } from "./engine.js";
import { HttpError } from "./errors.js";
import { QUEUE, type RunQueue, type StepJob } from "./queue.js";
import { announce, finishRun, fingerprint } from "./runs.js";
import { WorkspaceScope } from "./scope.js";

interface Outcome { message: string; coverage?: Coverage[]; skipped?: boolean }
interface Deps { store: Store; redis: Redis; engine: Engine; log: Logger }

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const covered = (c: Coverage[]) => `${c.filter((x) => x.collected).length} of ${count(c.length, "store")}`;

/** Drops results whose cited records no longer exist. */
function stillCited<T extends { evidence_ids: string[] }>(kept: Generated<T> | null, project: Project): Generated<T> | null {
  if (!kept) return null;
  const ids = new Set(project.evidence.map((e) => e.evidence_id));
  return { ...kept, items: kept.items.filter((x) => x.evidence_ids.length > 0 && x.evidence_ids.every((id) => ids.has(id))) };
}

const driversPrint = (p: Project) => fingerprint(p.evidence, `${p.brand}|${p.category}|${p.hypothesis}`);
const candidatesPrint = (p: Project) =>
  fingerprint(p.evidence, JSON.stringify([p.brand, p.category, p.peers.map((x) => x.competitor), p.drivers?.items ?? []]));

async function perform(step: StepName, scope: WorkspaceScope, run: Run, engine: Engine): Promise<Outcome> {
  const project = await scope.project(run.projectId);
  switch (step) {
    case "pricing":
    case "reviews": {
      const { evidence, coverage } = await engine[step](project);
      await scope.updateProject(project._id, { evidence });
      return { message: `${step === "pricing" ? "Prices" : "Reviews"} found for ${covered(coverage)}`, coverage };
    }
    case "cadence": {
      const { cadence, coverage } = await engine.cadence(project);
      await scope.updateProject(project._id, { cadence });
      return { message: `Review momentum measurable for ${covered(coverage)}`, coverage };
    }
    case "drivers": {
      if (!project.evidence.length) return { message: "No evidence was collected, so there is nothing to analyse.", skipped: true };
      const print = driversPrint(project);
      if (project.drivers?.fingerprint === print) return { message: "Evidence unchanged; kept the existing drivers" };
      const out = await engine.drivers(project);
      await scope.updateProject(project._id, { drivers: { items: out.drivers, fingerprint: print, model: out.model, generatedAt: new Date() } });
      return { message: `${count(out.drivers.length, "driver")} found, ${out.rejected.length} rejected or adjusted` };
    }
    case "recommendations": {
      if (!project.evidence.length) return { message: "No evidence was collected, so there is nothing to recommend.", skipped: true };
      const print = candidatesPrint(project);
      if (project.candidates?.fingerprint === print) return { message: "Evidence unchanged; kept the existing strategies" };
      const out = await engine.recommendations(project);
      const items = out.recommendations.map(({ action, rationale, competitor_basis, mechanism, evidence_ids }) => ({
        id: new ObjectId().toHexString(), action, rationale, competitor_basis, mechanism, evidence_ids,
      }));
      await scope.updateProject(project._id, { candidates: { items, fingerprint: print, model: out.model, generatedAt: new Date() } });
      return { message: `${count(items.length, "strategy", "strategies")} proposed, ${out.rejected.length} rejected or adjusted` };
    }
    case "simulate": {
      if (!project.evidence.length) {
        throw new EngineError("no_evidence", "No public prices or reviews could be collected for these websites, so nothing was analysed.", false);
      }
      const usable = { ...project, drivers: stillCited(project.drivers, project), candidates: stillCited(project.candidates, project) };
      const result = await engine.analyze(usable);
      const others = STEPS.filter((s) => s !== "simulate").map((s) => run.steps[s].status);
      const status = others.every((s) => s === "done") ? "completed" : "partial";
      const message = `10,000 scenarios for the project and ${count(usable.candidates?.items.length ?? 0, "strategy", "strategies")}`;
      const done: Step = { ...run.steps.simulate, status: "done", message, finishedAt: new Date() };
      await finishRun(scope, run._id, status, null, {
        evidence: project.evidence, drivers: usable.drivers, candidates: usable.candidates, result,
        ...({ "steps.simulate": done } as object),
      });
      return { message };
    }
  }
}

export async function processStep(job: Pick<Job<StepJob>, "data" | "attemptsMade" | "opts">, { store, redis, engine, log }: Deps): Promise<void> {
  const { step } = job.data;
  const scope = new WorkspaceScope(store, new ObjectId(job.data.workspaceId));
  const id = new ObjectId(job.data.runId);
  const run = await scope.run(id).catch((err: unknown) => {
    if (err instanceof HttpError) return null;
    throw err; // A database problem is worth another try.
  });
  if (!run?.liveProjectId) return; // Deleted, or already finished.

  const attempt = job.attemptsMade + 1;
  const save = async (change: Partial<Step>) => {
    const set = Object.fromEntries(Object.entries(change).map(([k, v]) => [`steps.${step}.${k}`, v]));
    await scope.updateLiveRun(id, { $set: { ...set, status: "running" } });
    await announce(redis, id);
  };
  await save({ status: "running", attempts: attempt, message: "", startedAt: run.steps[step].startedAt ?? new Date() });

  try {
    const fresh = await scope.run(id);
    const { message, coverage, skipped } = await perform(step, scope, fresh, engine);
    if (step === "simulate") await announce(redis, id);
    else await save({ status: skipped ? "skipped" : "done", message, ...(coverage && { coverage }), finishedAt: new Date() });
  } catch (err) {
    const known = err instanceof EngineError ? err : null;
    if (!known) log.error({ err, step, runId: job.data.runId }, "step failed unexpectedly");
    const message = known?.message ?? "Something went wrong in this step.";
    if ((known?.retryable ?? true) && attempt < (job.opts.attempts ?? 1)) {
      await save({ status: "retrying", message });
      throw err;
    }
    const skipped = known?.code === "llm_not_configured";
    await save({
      status: skipped ? "skipped" : "failed", finishedAt: new Date(),
      message: skipped ? "The language model is not set up on this server, so this step was skipped." : message,
    });
    // A store that is down or a missing model leaves less to analyse, and the
    // run says so. Only the simulation itself decides whether there is a result.
    if (step !== "simulate") return;
    await finishRun(scope, id, "failed", message);
    await announce(redis, id);
    throw new UnrecoverableError(message);
  }
}

/** Closes runs whose jobs disappeared (Redis lost its data, or a crash between saving and queueing). */
export async function closeAbandonedRuns({ store, redis }: Pick<Deps, "store" | "redis">, queue: RunQueue, olderThanMs = 10 * 60_000): Promise<number> {
  const stuck = await store.runs
    .find({ liveProjectId: { $exists: true }, updatedAt: { $lt: new Date(Date.now() - olderThanMs) } }, { projection: { workspaceId: 1 } })
    .limit(100).toArray();
  let closed = 0;
  for (const { _id, workspaceId } of stuck) {
    if (await queue.canFinish(_id.toHexString())) continue;
    if (await finishRun(new WorkspaceScope(store, workspaceId), _id, "failed", "The analysis was interrupted. Please start it again.")) closed++;
    await announce(redis, _id);
  }
  return closed;
}

export function startWorker(deps: Deps, connection: Redis, concurrency = 4): Worker<StepJob> {
  const worker = new Worker<StepJob>(QUEUE, (job) => processStep(job, deps), { connection, concurrency, lockDuration: 60_000 });
  worker.on("error", (err) => deps.log.error({ err }, "worker connection error"));
  return worker;
}
