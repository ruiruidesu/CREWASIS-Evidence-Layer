import { FlowProducer, Queue, type FlowJob, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import type { StepName } from "./db.js";

export const QUEUE = "analysis";
export interface StepJob { workspaceId: string; runId: string; step: StepName }

export const runChannel = (runId: string) => `crewasis:run:${runId}`;
/** BullMQ's blocking reads need unlimited retries per request. */
export const connect = (url: string) => new Redis(url, { maxRetriesPerRequest: null });

const jobId = (runId: string, step: StepName) => `${runId}-${step}`;

export class RunQueue {
  readonly queue: Queue;
  private flows: FlowProducer;
  constructor(redis: Redis, private backoffMs = 5_000, prefix = "bull") {
    this.queue = new Queue(QUEUE, { connection: redis, prefix });
    this.flows = new FlowProducer({ connection: redis, prefix });
  }

  /**
   * One job per step. A parent starts when its children are finished:
   * pricing -> reviews -+
   *             cadence -+-> drivers -> recommendations -> simulate
   * Pricing and reviews run in order because both add evidence records.
   * The fixed job ids make a repeated enqueue of the same run a no-op.
   */
  async start(workspaceId: string, runId: string): Promise<void> {
    const node = (step: StepName, attempts: number, children?: FlowJob[]): FlowJob => ({
      name: step, queueName: QUEUE, data: { workspaceId, runId, step } satisfies StepJob, children,
      opts: {
        jobId: jobId(runId, step), attempts, backoff: { type: "exponential", delay: this.backoffMs },
        // A step that dies with its worker must not keep the later steps waiting forever.
        ignoreDependencyOnFailure: true,
        removeOnComplete: { age: 86_400 }, removeOnFail: { age: 7 * 86_400 },
      } satisfies JobsOptions,
    });
    await this.flows.add(
      node("simulate", 3, [node("recommendations", 3, [node("drivers", 3, [
        node("reviews", 3, [node("pricing", 3)]), node("cadence", 3),
      ])])]));
  }

  /** False when the run's last job is gone or has failed, so the run can never finish. */
  async canFinish(runId: string): Promise<boolean> {
    const state = await this.queue.getJobState(jobId(runId, "simulate"));
    return !["failed", "unknown", "completed"].includes(state);
  }

  async close(): Promise<void> {
    await Promise.all([this.queue.close(), this.flows.close()]);
  }
}
