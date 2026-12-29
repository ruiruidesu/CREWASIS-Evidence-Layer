import { ObjectId, type Filter, type UpdateFilter } from "mongodb";
import { isDuplicate, type Project, type Run, type Store } from "./db.js";
import { HttpError, notFound } from "./errors.js";

export interface RunLimits { each: number; site: number }

export function toId(value: unknown, what: string): ObjectId {
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/.test(value)) throw notFound(what);
  return new ObjectId(value);
}

/**
 * All access to customer data goes through here. Each query is pinned to one
 * workspace, so a route cannot reach another customer's records by forgetting
 * a filter: it never gets the raw collections.
 */
export class WorkspaceScope {
  constructor(private store: Store, readonly workspaceId: ObjectId) {}

  private in<T>(filter: Filter<T>): Filter<T> {
    return { $and: [filter, { workspaceId: this.workspaceId }] } as unknown as Filter<T>;
  }

  projects() {
    return this.store.projects
      .find(this.in<Project>({}), { projection: { evidence: 0, cadence: 0, drivers: 0, candidates: 0 } })
      .sort({ createdAt: -1 }).limit(200).toArray();
  }

  async project(id: ObjectId): Promise<Project> {
    const found = await this.store.projects.findOne(this.in<Project>({ _id: id }));
    if (!found) throw notFound("Project");
    return found as Project;
  }

  async addProject(project: Omit<Project, "_id" | "workspaceId">): Promise<ObjectId> {
    const doc = { ...project, _id: new ObjectId(), workspaceId: this.workspaceId };
    await this.store.projects.insertOne(doc);
    return doc._id;
  }

  async updateProject(id: ObjectId, set: Partial<Omit<Project, "_id" | "workspaceId">>): Promise<void> {
    const res = await this.store.projects.updateOne(this.in<Project>({ _id: id }), { $set: { ...set, updatedAt: new Date() } });
    if (!res.matchedCount) throw notFound("Project");
  }

  async deleteProject(id: ObjectId): Promise<void> {
    const res = await this.store.projects.deleteOne(this.in<Project>({ _id: id }));
    if (!res.deletedCount) throw notFound("Project");
    await this.store.runs.deleteMany(this.in<Run>({ projectId: id }));
  }

  runs(projectId: ObjectId) {
    return this.store.runs
      .find(this.in<Run>({ projectId }), { projection: { evidence: 0, drivers: 0, candidates: 0, result: 0 } })
      .sort({ createdAt: -1 }).limit(30).toArray();
  }

  async run(id: ObjectId): Promise<Run> {
    const found = await this.store.runs.findOne(this.in<Run>({ _id: id }));
    if (!found) throw notFound("Run");
    return found as Run;
  }

  liveRun(projectId: ObjectId) {
    return this.store.runs.findOne(this.in<Run>({ liveProjectId: projectId })) as Promise<Run | null>;
  }

  latestResult(projectId: ObjectId) {
    return this.store.runs.findOne(
      this.in<Run>({ projectId, status: { $in: ["completed", "partial"] } }), { sort: { createdAt: -1 } }) as Promise<Run | null>;
  }

  /**
   * Counts one more analysis against today's limits and returns how to take it
   * back. The counters live outside the runs, so deleting a project does not
   * reset them, and each step is atomic, so parallel requests cannot pass together.
   */
  async spendRun(userId: ObjectId, limits: RunLimits): Promise<() => Promise<void>> {
    const day = new Date().toISOString().slice(0, 10);
    const expiresAt = new Date(Date.now() + 3 * 86_400_000);
    const spent: string[] = [];
    const undo = async () => {
      if (spent.length) await this.store.usage.updateMany({ _id: { $in: spent } }, { $inc: { count: -1 } });
    };
    for (const [key, limit, who] of [
      [`${day}:workspace:${this.workspaceId.toHexString()}`, limits.each, "This workspace has"],
      [`${day}:user:${userId.toHexString()}`, limits.each, "You have"],
      [`${day}:site`, limits.site, "The site has"],
    ] as const) {
      const take = () => this.store.usage.updateOne({ _id: key, count: { $lt: limit } }, { $inc: { count: 1 }, $setOnInsert: { expiresAt } }, { upsert: true });
      try {
        // At the limit the filter finds nothing and the insert hits the existing id.
        // Two first requests at once also collide, so a collision is tried again.
        await take().catch((err: unknown) => { if (!isDuplicate(err)) throw err; return take(); });
      } catch (err) {
        await undo();
        if (!isDuplicate(err)) throw err;
        throw new HttpError(429, "daily_limit", `${who} used all ${limit} analyses for today. The count starts again at midnight UTC.`);
      }
      spent.push(key);
    }
    return undo;
  }

  async addRun(run: Omit<Run, "workspaceId">): Promise<void> {
    await this.store.runs.insertOne({ ...run, workspaceId: this.workspaceId });
  }

  async removeRun(id: ObjectId): Promise<void> {
    await this.store.runs.deleteOne(this.in<Run>({ _id: id }));
  }

  /** Changes a run only while it is still live, so a late job cannot reopen a finished one. */
  async updateLiveRun(id: ObjectId, update: UpdateFilter<Run>): Promise<boolean> {
    const set = { ...(update.$set as object | undefined), updatedAt: new Date() };
    const res = await this.store.runs.updateOne(
      this.in<Run>({ _id: id, liveProjectId: { $exists: true } }), { ...update, $set: set } as UpdateFilter<Run>);
    return res.matchedCount > 0;
  }

  async record(userId: ObjectId, action: string, detail = ""): Promise<void> {
    await this.store.audit.insertOne({ _id: new ObjectId(), workspaceId: this.workspaceId, userId, action, detail, at: new Date() });
  }
}
