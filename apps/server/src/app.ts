import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import cookieParser from "cookie-parser";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import type { Redis } from "ioredis";
import { ObjectId } from "mongodb";
import type { Logger } from "pino";
import { z } from "zod";
import { Auth, checkPassword, hashPassword, hashToken, newToken } from "./auth.js";
import type { Config } from "./config.js";
import { ROLES, TREND_STAGES, isDuplicate, type Invite, type Membership, type Project, type Run, type Store, type User } from "./db.js";
import type { Engine } from "./engine.js";
import { HttpError, notFound } from "./errors.js";
import { RunEvents } from "./events.js";
import type { RunQueue } from "./queue.js";
import { startRun } from "./runs.js";
import { addSampleProject, demoUser } from "./sample.js";
import { toId } from "./scope.js";

export interface AppDeps { config: Config; store: Store; redis: Redis; subscriber: Redis; queue: RunQueue; engine: Engine; log: Logger }

const text = (max: number) => z.string().trim().min(1).max(max);
const website = z.string().trim().max(300).transform((value, ctx) => {
  const host = /^(?:https?:\/\/)?([^/?#]+)/i.exec(value)?.[1]?.toLowerCase() ?? "";
  if (/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(host)) return `https://${host}`;
  ctx.addIssue({ code: "custom", message: "Enter a website such as example.com" });
  return z.NEVER;
});
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const password = z.string().min(10, "Use at least 10 characters").max(200);
const role = z.enum(ROLES);

const registerBody = z.strictObject({
  email, password, name: text(80), workspaceName: text(80).optional(),
  signupCode: z.string().max(200).optional(), inviteToken: z.string().max(100).optional(),
});
const loginBody = z.strictObject({ email, password: z.string().min(1).max(200) });
const peersField = z.array(z.strictObject({ competitor: text(80), websiteUrl: website.nullable(), reason: text(300) })).max(3)
  .refine((p) => new Set(p.map((x) => x.competitor.toLowerCase())).size === p.length, "Each competitor can be listed once");
const projectBody = z.strictObject({
  brand: text(80), category: text(120), websiteUrl: website, hypothesis: z.string().trim().max(600).default(""),
  trendStage: z.enum(TREND_STAGES).nullable().default(null), peers: peersField.default([]),
});
const projectPatch = z.strictObject({
  category: text(120), websiteUrl: website, hypothesis: z.string().trim().max(600),
  trendStage: z.enum(TREND_STAGES).nullable(), peers: peersField,
}).partial();

const same = (a: string, b: string) => timingSafeEqual(Buffer.from(hashToken(a)), Buffer.from(hashToken(b)));

const userView = (u: User, demo: boolean) => ({ id: u._id, email: demo ? null : u.email, name: u.name, demo });
const projectView = (p: Partial<Project>) => ({
  id: p._id, brand: p.brand, category: p.category, websiteUrl: p.websiteUrl, hypothesis: p.hypothesis,
  trendStage: p.trendStage, peers: p.peers, createdAt: p.createdAt, updatedAt: p.updatedAt,
});
const runSummary = (r: Run) => ({
  id: r._id, projectId: r.projectId, status: r.status, steps: r.steps, error: r.error, createdAt: r.createdAt, finishedAt: r.finishedAt,
});
const runView = (r: Run) => ({ ...runSummary(r), evidence: r.evidence, drivers: r.drivers, candidates: r.candidates, result: r.result });

export function createApp({ config, store, redis, subscriber, queue, engine, log }: AppDeps): Express {
  const auth = new Auth(config, store);
  const events = new RunEvents(subscriber);
  const app = express();
  const https = config.APP_ORIGIN.startsWith("https:");
  app.disable("x-powered-by");
  app.set("trust proxy", config.TRUST_PROXY);
  app.use(helmet({
    strictTransportSecurity: https,
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: https ? [] : null } },
  }));

  app.get("/api/health", async (_req, res) => {
    const up = async (check: Promise<unknown>) => {
      const late = new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000).unref());
      return Promise.race([check, late]).then(() => true, () => false);
    };
    const [mongodb, redisUp, engineUp] = await Promise.all([
      up(store.db.command({ ping: 1 })), up(redis.ping()),
      up(fetch(new URL("/health", config.ENGINE_URL)).then((r) => { if (!r.ok) throw new Error(); })),
    ]);
    const ok = mongodb && redisUp && engineUp;
    res.status(ok ? 200 : 503).json({ ok, mongodb, redis: redisUp, engine: engineUp });
  });

  const api = express.Router();
  const limiter = (windowMs: number, limit: number): RequestHandler => rateLimit({
    windowMs, limit, standardHeaders: "draft-8", legacyHeaders: false, skip: () => config.NODE_ENV === "test",
    handler: (_req, _res, next) => next(new HttpError(429, "rate_limited", "Too many attempts. Please wait and try again.")),
  });
  api.use(limiter(60_000, 300));
  api.use((req, res, next) => {
    // Cookies travel with requests other sites start; the Origin header shows where one came from.
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.get("origin") !== config.APP_ORIGIN) {
      throw new HttpError(403, "wrong_origin", "This request did not come from the CREWASIS app.");
    }
    res.set("cache-control", "no-store");
    next();
  });
  api.use(express.json({ limit: "64kb" }), cookieParser());

  // ---- Accounts ----
  const tight = limiter(15 * 60_000, 20);

  api.get("/auth/options", (_req, res) => {
    res.json({ signup: config.SIGNUP_OPEN ? "open" : config.SIGNUP_CODE ? "code" : "invite", demo: config.DEMO_ENABLED });
  });

  const findInvite = async (token: string, address: string): Promise<Invite> => {
    const invite = await store.invites.findOne({ tokenHash: hashToken(token), expiresAt: { $gt: new Date() } });
    if (!invite || invite.email !== address) {
      throw new HttpError(400, "invalid_invite", "This invitation has expired or was made for another email address.");
    }
    return invite;
  };
  const join = async (invite: Invite, userId: ObjectId) => {
    const used = await store.invites.deleteOne({ _id: invite._id });
    if (!used.deletedCount) throw new HttpError(400, "invalid_invite", "This invitation has already been used.");
    await store.memberships.insertOne({ _id: new ObjectId(), workspaceId: invite.workspaceId, userId, role: invite.role, createdAt: new Date() })
      .catch((err: unknown) => { if (!isDuplicate(err)) throw err; });
  };
  const addWorkspace = async (name: string, userId: ObjectId) => {
    const workspace = { _id: new ObjectId(), name, createdAt: new Date() };
    await store.workspaces.insertOne(workspace);
    await store.memberships.insertOne({ _id: new ObjectId(), workspaceId: workspace._id, userId, role: "owner", createdAt: new Date() });
    return workspace;
  };

  api.post("/auth/register", tight, async (req, res) => {
    const body = registerBody.parse(req.body);
    const invite = body.inviteToken ? await findInvite(body.inviteToken, body.email) : null;
    if (!invite && !config.SIGNUP_OPEN && !(config.SIGNUP_CODE && same(body.signupCode ?? "", config.SIGNUP_CODE))) {
      throw new HttpError(403, "signup_closed", config.SIGNUP_CODE ? "The sign-up code is not correct." : "You need an invitation to register.");
    }
    const user: User = { _id: new ObjectId(), email: body.email, name: body.name, passwordHash: await hashPassword(body.password), createdAt: new Date() };
    try {
      await store.users.insertOne(user);
    } catch (err) {
      if (isDuplicate(err)) throw new HttpError(409, "email_taken", "An account with this email already exists. Please sign in.");
      throw err;
    }
    if (invite) await join(invite, user._id);
    else await addWorkspace(body.workspaceName ?? `${body.name}'s workspace`, user._id);
    await auth.signIn(res, user._id);
    res.status(201).json({ user: userView(user, false) });
  });

  api.post("/auth/login", tight, async (req, res) => {
    const body = loginBody.parse(req.body);
    const user = await store.users.findOne({ email: body.email });
    if (!(await checkPassword(user?.passwordHash, body.password)) || !user) {
      throw new HttpError(401, "wrong_credentials", "The email or password is not correct.");
    }
    await auth.signIn(res, user._id);
    res.json({ user: userView(user, false) });
  });

  api.post("/auth/demo", tight, async (_req, res) => {
    const user = config.DEMO_ENABLED ? await demoUser(store) : null;
    if (!user) throw new HttpError(503, "demo_unavailable", "The demo is not available right now.");
    await auth.signIn(res, user._id, true);
    res.json({ user: userView(user, true) });
  });

  api.post("/auth/refresh", limiter(60_000, 60), async (req, res) => {
    await auth.refresh(req, res);
    res.status(204).end();
  });
  api.post("/auth/logout", async (req, res) => {
    await auth.signOut(req, res);
    res.status(204).end();
  });

  api.use(auth.requireUser);
  const noDemo: RequestHandler = (req, _res, next) => {
    if (req.caller!.demo) throw new HttpError(403, "demo_read_only", "The demo is read-only. Register to use your own workspace.");
    next();
  };

  api.get("/me", async (req, res) => {
    const user = await store.users.findOne({ _id: req.caller!.userId });
    if (!user) throw new HttpError(401, "not_signed_in", "Please sign in.");
    const memberships = await store.memberships.find({ userId: user._id }).toArray();
    const workspaces = await store.workspaces.find({ _id: { $in: memberships.map((m) => m.workspaceId) } }).sort({ createdAt: 1 }).toArray();
    res.json({
      user: userView(user, req.caller!.demo),
      workspaces: workspaces.map((w) => ({ id: w._id, name: w.name, role: memberships.find((m) => m.workspaceId.equals(w._id))!.role })),
    });
  });
  api.post("/invites/accept", noDemo, async (req, res) => {
    const { token } = z.strictObject({ token: z.string().max(100) }).parse(req.body);
    const user = await store.users.findOne({ _id: req.caller!.userId });
    if (!user) throw notFound("Account");
    const invite = await findInvite(token, user.email);
    await join(invite, user._id);
    res.json({ workspaceId: invite.workspaceId });
  });
  api.post("/workspaces", noDemo, async (req, res) => {
    const { name } = z.strictObject({ name: text(80) }).parse(req.body);
    if ((await store.memberships.countDocuments({ userId: req.caller!.userId, role: "owner" })) >= 10) {
      throw new HttpError(409, "too_many_workspaces", "You can own up to 10 workspaces.");
    }
    const w = await addWorkspace(name, req.caller!.userId);
    res.status(201).json({ workspace: { id: w._id, name: w.name, role: "owner" } });
  });

  // ---- One workspace ----
  const viewer = auth.requireRole("viewer"), analyst = auth.requireRole("analyst"), owner = auth.requireRole("owner");
  const ws = "/workspaces/:workspaceId";

  api.get(`${ws}/members`, owner, async (req, res) => {
    const workspaceId = req.scope!.workspaceId;
    const [members, invites, audit] = await Promise.all([
      store.memberships.find({ workspaceId }).sort({ createdAt: 1 }).toArray(),
      store.invites.find({ workspaceId, expiresAt: { $gt: new Date() } }).toArray(),
      store.audit.find({ workspaceId }).sort({ at: -1 }).limit(50).toArray(),
    ]);
    const ids = [...members.map((m) => m.userId), ...audit.map((a) => a.userId)];
    const people = new Map((await store.users.find({ _id: { $in: ids } }).toArray()).map((u) => [u._id.toHexString(), u]));
    res.json({
      members: members.map((m) => ({ userId: m.userId, role: m.role, name: people.get(m.userId.toHexString())?.name, email: people.get(m.userId.toHexString())?.email })),
      invites: invites.map((i) => ({ id: i._id, email: i.email, role: i.role, expiresAt: i.expiresAt })),
      audit: audit.map((a) => ({ id: a._id, who: people.get(a.userId.toHexString())?.name ?? "Former member", action: a.action, detail: a.detail, at: a.at })),
    });
  });
  api.post(`${ws}/invites`, owner, async (req, res) => {
    const body = z.strictObject({ email, role }).parse(req.body);
    const token = newToken();
    const workspaceId = req.scope!.workspaceId;
    const known = await store.users.findOne({ email: body.email });
    if (known && (await store.memberships.findOne({ workspaceId, userId: known._id }))) {
      throw new HttpError(409, "already_member", "This person is already in the workspace. You can change their role above.");
    }
    await store.invites.deleteMany({ workspaceId, email: body.email });
    await store.invites.insertOne({
      _id: new ObjectId(), workspaceId, ...body, tokenHash: hashToken(token), createdBy: req.caller!.userId, expiresAt: new Date(Date.now() + 7 * 86_400_000),
    });
    await req.scope!.record(req.caller!.userId, "invited", `${body.email} as ${body.role}`);
    // After the #, so the token is not sent to servers or written to their logs.
    res.status(201).json({ link: `${config.APP_ORIGIN}/invite#${token}` });
  });
  api.delete(`${ws}/invites/:inviteId`, owner, async (req, res) => {
    const gone = await store.invites.deleteOne({ _id: toId(req.params.inviteId, "Invitation"), workspaceId: req.scope!.workspaceId });
    if (!gone.deletedCount) throw notFound("Invitation");
    res.status(204).end();
  });
  // Owners cannot change their own membership, so a workspace always keeps one.
  const otherMember: RequestHandler = (req, _res, next) => {
    if (toId(req.params.userId, "Member").equals(req.caller!.userId)) {
      throw new HttpError(409, "own_membership", "Another owner has to change your own role.");
    }
    next();
  };
  /** Someone who loses the owner role must not get back in with an invitation made before. */
  const dropInvites = async (workspaceId: ObjectId, userId: ObjectId) => {
    const user = await store.users.findOne({ _id: userId });
    await store.invites.deleteMany({ workspaceId, $or: [{ createdBy: userId }, ...(user ? [{ email: user.email }] : [])] });
  };
  /** Two owners can remove each other at the same moment. Each request then puts back what it changed. */
  const keepAnOwner = async (before: Membership) => {
    if (await store.memberships.findOne({ workspaceId: before.workspaceId, role: "owner" })) return;
    await store.memberships.replaceOne({ _id: before._id }, before, { upsert: true });
    throw new HttpError(409, "last_owner", "A workspace needs at least one owner.");
  };
  api.patch(`${ws}/members/:userId`, owner, otherMember, async (req, res) => {
    const body = z.strictObject({ role }).parse(req.body);
    const userId = toId(req.params.userId, "Member");
    const before = await store.memberships.findOneAndUpdate({ workspaceId: req.scope!.workspaceId, userId }, { $set: body });
    if (!before) throw notFound("Member");
    await keepAnOwner(before);
    if (body.role !== "owner") await dropInvites(before.workspaceId, userId);
    await req.scope!.record(req.caller!.userId, "changed a role", body.role);
    res.status(204).end();
  });
  api.delete(`${ws}/members/:userId`, owner, otherMember, async (req, res) => {
    const before = await store.memberships.findOneAndDelete({ workspaceId: req.scope!.workspaceId, userId: toId(req.params.userId, "Member") });
    if (!before) throw notFound("Member");
    await keepAnOwner(before);
    await dropInvites(before.workspaceId, before.userId);
    await req.scope!.record(req.caller!.userId, "removed a member");
    res.status(204).end();
  });

  // ---- Projects and analyses ----
  api.get(`${ws}/projects`, viewer, async (req, res) => {
    res.json({ projects: (await req.scope!.projects()).map(projectView) });
  });
  const roomForProject = async (scope: NonNullable<Express.Request["scope"]>) => {
    if ((await scope.projects()).length >= 100) throw new HttpError(409, "too_many_projects", "A workspace can hold up to 100 projects.");
  };
  api.post(`${ws}/projects`, analyst, async (req, res) => {
    const body = projectBody.parse(req.body);
    await roomForProject(req.scope!);
    const now = new Date();
    const id = await req.scope!.addProject({
      ...body, evidence: [], cadence: null, drivers: null, candidates: null, createdBy: req.caller!.userId, createdAt: now, updatedAt: now,
    });
    await req.scope!.record(req.caller!.userId, "created a project", body.brand);
    res.status(201).json({ project: projectView(await req.scope!.project(id)) });
  });
  api.post(`${ws}/projects/sample`, analyst, async (req, res) => {
    await roomForProject(req.scope!);
    const id = await addSampleProject(req.scope!, engine, req.caller!.userId);
    res.status(201).json({ project: projectView(await req.scope!.project(id)) });
  });
  api.get(`${ws}/projects/:projectId`, viewer, async (req, res) => {
    const project = await req.scope!.project(toId(req.params.projectId, "Project"));
    const [runs, latest] = await Promise.all([req.scope!.runs(project._id), req.scope!.latestResult(project._id)]);
    res.json({ project: projectView(project), runs: runs.map((r) => runSummary(r as Run)), latest: latest && runView(latest) });
  });
  api.patch(`${ws}/projects/:projectId`, analyst, async (req, res) => {
    const body = projectPatch.parse(req.body);
    const scope = req.scope!;
    const project = await scope.project(toId(req.params.projectId, "Project"));
    if (await scope.liveRun(project._id)) throw new HttpError(409, "run_active", "Wait for the running analysis to finish before editing.");
    const stores = (p: Pick<Project, "websiteUrl" | "peers">) => JSON.stringify([p.websiteUrl, p.peers.map((x) => [x.competitor, x.websiteUrl])]);
    // Evidence about other stores must not support conclusions about these ones.
    const reset = stores({ ...project, ...body }) !== stores(project)
      ? { evidence: [], cadence: null, drivers: null, candidates: null } : {};
    await scope.updateProject(project._id, { ...body, ...reset });
    await scope.record(req.caller!.userId, "edited a project", project.brand);
    res.json({ project: projectView(await scope.project(project._id)) });
  });
  api.delete(`${ws}/projects/:projectId`, owner, async (req, res) => {
    const project = await req.scope!.project(toId(req.params.projectId, "Project"));
    await req.scope!.deleteProject(project._id);
    await req.scope!.record(req.caller!.userId, "deleted a project", project.brand);
    res.status(204).end();
  });
  api.post(`${ws}/projects/:projectId/runs`, analyst, async (req, res) => {
    const { runId, deduplicated } = await startRun(
      req.scope!, queue, toId(req.params.projectId, "Project"), req.caller!.userId,
      { each: config.DAILY_RUN_LIMIT, site: config.SITE_DAILY_RUN_LIMIT });
    if (!deduplicated) await req.scope!.record(req.caller!.userId, "started an analysis");
    res.status(deduplicated ? 200 : 202).json({ runId, deduplicated });
  });
  api.get(`${ws}/runs/:runId`, viewer, async (req, res) => {
    res.json({ run: runView(await req.scope!.run(toId(req.params.runId, "Run"))) });
  });
  api.get(`${ws}/runs/:runId/events`, viewer, (req, res) =>
    events.stream(req, res, req.scope!, toId(req.params.runId, "Run"), runSummary));

  api.use(() => { throw notFound("Page"); });
  app.use("/api", api);

  if (config.WEB_DIR) {
    const dir = path.resolve(config.WEB_DIR);
    app.use("/assets", express.static(path.join(dir, "assets"), { immutable: true, maxAge: "1y", fallthrough: false }));
    app.use(express.static(dir, { index: false }));
    app.get("/{*path}", (_req, res) => res.set("cache-control", "no-cache").sendFile(path.join(dir, "index.html")));
  }

  const onError: ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof z.ZodError) {
      const first = err.issues[0]!;
      const where = first.path.length ? `${first.path.join(".")}: ` : "";
      res.status(400).json({ code: "invalid_input", message: `${where}${first.message}` });
    } else if (err instanceof HttpError) {
      res.status(err.status).json({ code: err.code, message: err.message });
    } else if (typeof err?.status === "number" && err.status >= 400 && err.status < 500) {
      res.status(err.status).json({ code: "bad_request", message: "The request could not be read." });
    } else {
      log.error({ err, method: req.method, path: req.path }, "request failed");
      res.status(500).json({ code: "internal", message: "Something went wrong. Please try again." });
    }
  };
  app.use(onError);
  return app;
}
