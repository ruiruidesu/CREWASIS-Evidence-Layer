import { readFile } from "node:fs/promises";
import { ObjectId } from "mongodb";
import { STEPS, isDuplicate, type Candidate, type Driver, type Evidence, type Peer, type Project, type Step, type StepName, type Store } from "./db.js";
import type { Engine } from "./engine.js";
import { WorkspaceScope } from "./scope.js";

interface Sample {
  brand: string; category: string; websiteUrl: string; hypothesis: string; peers: Peer[]; collectedOn: string;
  generatedAt: string; model: string; evidence: Evidence[]; cadence: Record<string, unknown>;
  drivers: Driver[]; candidates: Omit<Candidate, "id">[];
}

/** Adds the Ridge Wallet project with its real data as collected in September 2026. */
export async function addSampleProject(scope: WorkspaceScope, engine: Engine, userId: ObjectId): Promise<ObjectId> {
  const sample = JSON.parse(await readFile(new URL("../sample/ridge-wallet.json", import.meta.url), "utf8")) as Sample;
  const now = new Date();
  // The empty fingerprint marks output made outside this platform, so the next analysis replaces it.
  const from = { fingerprint: "", model: sample.model, generatedAt: new Date(sample.generatedAt) };
  const project: Omit<Project, "_id" | "workspaceId"> = {
    brand: sample.brand, category: sample.category, websiteUrl: sample.websiteUrl, hypothesis: sample.hypothesis,
    trendStage: null, peers: sample.peers, evidence: sample.evidence, cadence: sample.cadence,
    drivers: { ...from, items: sample.drivers },
    candidates: { ...from, items: sample.candidates.map((c) => ({ ...c, id: new ObjectId().toHexString() })) },
    createdBy: userId, createdAt: now, updatedAt: now,
  };
  const result = await engine.analyze({ ...project, _id: new ObjectId(), workspaceId: scope.workspaceId });
  const projectId = await scope.addProject(project);
  const step = (name: StepName): Step => ({
    status: "done", attempts: 1, startedAt: now, finishedAt: now,
    message: name === "simulate" ? "10,000 scenarios for the project and each strategy" : `Sample data from ${sample.collectedOn}`,
  });
  await scope.addRun({
    _id: new ObjectId(), projectId, status: "completed", error: null,
    steps: Object.fromEntries(STEPS.map((s) => [s, step(s)])) as Record<StepName, Step>,
    evidence: project.evidence, drivers: project.drivers, candidates: project.candidates, result,
    createdBy: userId, createdAt: now, updatedAt: now, finishedAt: now,
  });
  return projectId;
}

const DEMO_EMAIL = "demo@crewasis.invalid";
export const demoUser = (store: Store) => store.users.findOne({ email: DEMO_EMAIL });

/** Creates the shared read-only demo workspace once. */
export async function ensureDemo(store: Store, engine: Engine): Promise<void> {
  if (await demoUser(store)) return;
  const user = { _id: new ObjectId(), email: DEMO_EMAIL, name: "Demo visitor", passwordHash: null, createdAt: new Date() };
  const workspace = { _id: new ObjectId(), name: "Demo workspace", demo: true, createdAt: new Date() };
  await addSampleProject(new WorkspaceScope(store, workspace._id), engine, user._id);
  await store.workspaces.insertOne(workspace);
  await store.memberships.insertOne({ _id: new ObjectId(), workspaceId: workspace._id, userId: user._id, role: "viewer", createdAt: new Date() });
  // Last, because the user's presence means the demo is ready.
  await store.users.insertOne(user).catch((err: unknown) => { if (!isDuplicate(err)) throw err; });
}
