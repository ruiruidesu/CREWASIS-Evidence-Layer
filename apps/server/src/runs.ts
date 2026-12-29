import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Redis } from "ioredis";
import { STEPS, isDuplicate, type Evidence, type Run, type Step, type StepName } from "./db.js";
import { HttpError } from "./errors.js";
import { runChannel, type RunQueue } from "./queue.js";
import type { RunLimits, WorkspaceScope } from "./scope.js";

/** Identifies what the model would read, so unchanged evidence is not paid for twice. */
export function fingerprint(evidence: Evidence[], extra = ""): string {
  const parts = evidence.map((e) => `${e.evidence_id}\n${e.relevance}\n${e.content}`).sort();
  return createHash("sha256").update(JSON.stringify([parts, extra])).digest("hex");
}

const waiting = (): Step => ({ status: "waiting", attempts: 0, message: "", startedAt: null, finishedAt: null });

/** Starts an analysis, or returns the one already running for this project. */
export async function startRun(
  scope: WorkspaceScope, queue: RunQueue, projectId: ObjectId, userId: ObjectId, limits: RunLimits,
): Promise<{ runId: ObjectId; deduplicated: boolean }> {
  await scope.project(projectId);
  const live = await scope.liveRun(projectId);
  if (live) return { runId: live._id, deduplicated: true };
  const now = new Date();
  const run: Omit<Run, "workspaceId"> = {
    _id: new ObjectId(), projectId, liveProjectId: projectId, status: "queued", error: null,
    steps: Object.fromEntries(STEPS.map((s) => [s, waiting()])) as Record<StepName, Step>,
    evidence: [], drivers: null, candidates: null, result: null,
    createdBy: userId, createdAt: now, updatedAt: now, finishedAt: null,
  };
  try {
    await scope.addRun(run);
  } catch (err) {
    if (!isDuplicate(err)) throw err;
    const winner = await scope.liveRun(projectId); // Two clicks at the same moment.
    if (winner) return { runId: winner._id, deduplicated: true };
    throw new HttpError(409, "run_conflict", "Another analysis has just finished. Please try again.");
  }
  // Counted after the run is in place, so a second click finds that run instead of using up the limit.
  const undo = await scope.spendRun(userId, limits).catch(async (err: unknown) => {
    await scope.removeRun(run._id);
    throw err;
  });
  try {
    await queue.start(scope.workspaceId.toHexString(), run._id.toHexString());
  } catch (err) {
    await undo();
    await finishRun(scope, run._id, "failed", "The analysis could not be queued.");
    throw err;
  }
  return { runId: run._id, deduplicated: false };
}

export function finishRun(scope: WorkspaceScope, id: ObjectId, status: "completed" | "partial" | "failed", error: string | null, extra: Partial<Run> = {}) {
  return scope.updateLiveRun(id, { $set: { ...extra, status, error, finishedAt: new Date() }, $unset: { liveProjectId: "" } });
}

export const announce = (redis: Redis, runId: ObjectId) => redis.publish(runChannel(runId.toHexString()), "changed");
