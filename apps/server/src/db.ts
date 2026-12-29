import { MongoClient, type Collection, type Db, type ObjectId } from "mongodb";

export const ROLES = ["viewer", "analyst", "owner"] as const;
export type Role = (typeof ROLES)[number];

export interface User { _id: ObjectId; email: string; name: string; passwordHash: string | null; createdAt: Date }
/** One refresh token. A token is used once; using it twice revokes its family. */
export interface Session { _id: ObjectId; userId: ObjectId; family: string; tokenHash: string; usedAt: Date | null; expiresAt: Date }
export interface Workspace { _id: ObjectId; name: string; demo?: boolean; createdAt: Date }
export interface Membership { _id: ObjectId; workspaceId: ObjectId; userId: ObjectId; role: Role; createdAt: Date }
export interface Invite { _id: ObjectId; workspaceId: ObjectId; email: string; role: Role; tokenHash: string; createdBy: ObjectId; expiresAt: Date }
export interface AuditEntry { _id: ObjectId; workspaceId: ObjectId; userId: ObjectId; action: string; detail: string; at: Date }

export interface Evidence {
  evidence_id: string; source: string; type: string; content: string; observed_at: string; relevance: number;
  analog?: Record<string, unknown> | null;
}
export interface Peer { competitor: string; websiteUrl: string | null; reason: string }
export interface Driver { name: string; type: string; description: string; evidence_ids: string[]; evidence_count: number; weight: number }
export interface Candidate { id: string; action: string; rationale: string; competitor_basis: string; mechanism: string; evidence_ids: string[] }
/** Model output kept together with the evidence it was produced from. */
export interface Generated<T> { items: T[]; fingerprint: string; model: string; generatedAt: Date }

export const TREND_STAGES = ["emerging", "accelerating", "mainstream", "saturating", "declining"] as const;

export interface Project {
  _id: ObjectId; workspaceId: ObjectId; brand: string; category: string; websiteUrl: string; hypothesis: string;
  trendStage: (typeof TREND_STAGES)[number] | null; peers: Peer[];
  evidence: Evidence[]; cadence: Record<string, unknown> | null;
  drivers: Generated<Driver> | null; candidates: Generated<Candidate> | null;
  createdBy: ObjectId; createdAt: Date; updatedAt: Date;
}

export const STEPS = ["pricing", "reviews", "cadence", "drivers", "recommendations", "simulate"] as const;
export type StepName = (typeof STEPS)[number];
export type StepStatus = "waiting" | "running" | "retrying" | "done" | "skipped" | "failed";
export interface Coverage { name: string; domain: string | null; collected: boolean; refused?: boolean }
export interface Step { status: StepStatus; attempts: number; message: string; coverage?: Coverage[]; startedAt: Date | null; finishedAt: Date | null }
export type RunStatus = "queued" | "running" | "completed" | "partial" | "failed";

export interface Run {
  _id: ObjectId; workspaceId: ObjectId; projectId: ObjectId; status: RunStatus;
  /** Present only while the run is live; the unique index on it allows one live run per project. */
  liveProjectId?: ObjectId;
  steps: Record<StepName, Step>; error: string | null;
  /** What this result was computed from, frozen so its citations never change. */
  evidence: Evidence[]; drivers: Generated<Driver> | null; candidates: Generated<Candidate> | null;
  result: Record<string, unknown> | null;
  createdBy: ObjectId; createdAt: Date; updatedAt: Date; finishedAt: Date | null;
}

/** Analyses started per day by one workspace, one person, or the whole site. */
export interface Usage { _id: string; count: number; expiresAt: Date }

export interface Store {
  client: MongoClient; db: Db;
  users: Collection<User>; sessions: Collection<Session>; workspaces: Collection<Workspace>;
  memberships: Collection<Membership>; invites: Collection<Invite>; audit: Collection<AuditEntry>;
  projects: Collection<Project>; runs: Collection<Run>; usage: Collection<Usage>;
}

export async function openStore(url: string, name: string): Promise<Store> {
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 10_000, ignoreUndefined: true });
  await client.connect();
  const db = client.db(name);
  const store: Store = {
    client, db,
    users: db.collection("users"), sessions: db.collection("sessions"), workspaces: db.collection("workspaces"),
    memberships: db.collection("memberships"), invites: db.collection("invites"), audit: db.collection("audit"),
    projects: db.collection("projects"), runs: db.collection("runs"), usage: db.collection("usage"),
  };
  await Promise.all([
    store.users.createIndex({ email: 1 }, { unique: true }),
    store.sessions.createIndex({ tokenHash: 1 }, { unique: true }),
    store.sessions.createIndex({ family: 1 }),
    store.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    store.memberships.createIndex({ workspaceId: 1, userId: 1 }, { unique: true }),
    store.memberships.createIndex({ userId: 1 }),
    store.invites.createIndex({ tokenHash: 1 }, { unique: true }),
    store.invites.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    store.invites.createIndex({ workspaceId: 1 }),
    store.audit.createIndex({ workspaceId: 1, at: -1 }),
    store.projects.createIndex({ workspaceId: 1, createdAt: -1 }),
    store.runs.createIndex({ workspaceId: 1, projectId: 1, createdAt: -1 }),
    store.usage.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    store.runs.createIndex({ liveProjectId: 1 }, { unique: true, partialFilterExpression: { liveProjectId: { $exists: true } } }),
  ]);
  return store;
}

export const isDuplicate = (err: unknown) => (err as { code?: number } | null)?.code === 11000;
