import { ObjectId } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureDemo } from "../src/sample.js";
import { ORIGIN, start, type Harness } from "./harness.js";

let h: Harness;
beforeAll(async () => { h = await start({ DEMO_ENABLED: "true" }, { worker: false }); });
afterAll(() => h.stop());

type Person = Awaited<ReturnType<Harness["person"]>>;
async function joinAs(owner: Person, role: string): Promise<Person> {
  const other = await h.person();
  const { body } = await owner.agent.post(`${owner.ws}/invites`).send({ email: other.email, role }).expect(201);
  await other.agent.post("/api/invites/accept").send({ token: body.link.split("#")[1] }).expect(200);
  return { ...other, ws: owner.ws, workspaceId: owner.workspaceId };
}

describe("sign-in", () => {
  it("sets httpOnly cookies and never returns the password hash", async () => {
    const res = await h.browser().post("/api/auth/register").send({ email: "Cookie@Example.com", password: "correct horse", name: "C" }).expect(201);
    const cookies = res.get("Set-Cookie")!;
    expect(cookies).toHaveLength(2);
    for (const c of cookies) expect(c).toMatch(/HttpOnly.*SameSite=Lax/i);
    expect(res.body.user.email).toBe("cookie@example.com");
    expect(JSON.stringify(res.body)).not.toMatch(/hash|argon/i);
  });
  it("gives the same answer for a wrong password and an unknown account", async () => {
    const p = await h.person();
    const a = await h.browser().post("/api/auth/login").send({ email: p.email, password: "wrong password" }).expect(401);
    const b = await h.browser().post("/api/auth/login").send({ email: "nobody@example.com", password: "wrong password" }).expect(401);
    expect(a.body).toEqual(b.body);
  });
  it("refuses operators in place of text", async () => {
    await h.browser().post("/api/auth/login").send({ email: { $ne: null }, password: { $ne: null } }).expect(400);
  });
  it("refuses writes from another site", async () => {
    for (const origin of ["https://evil.example", "null"]) {
      const res = await request(h.url).post("/api/auth/login").set("Origin", origin).send({ email: "a@example.com", password: "x" });
      expect(res.body.code).toBe("wrong_origin");
    }
    await request(h.url).post("/api/auth/logout").expect(403);
  });
  it("rejects tokens signed with another key or without a signature", async () => {
    const id = new ObjectId().toHexString();
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const body = b64({ sub: id, iss: "crewasis", exp: 4e9 });
    for (const token of [`${b64({ alg: "none" })}.${body}.`, `${b64({ alg: "HS256" })}.${body}.${"A".repeat(43)}`]) {
      await request(h.url).get("/api/me").set("Cookie", `crewasis_access=${token}`).expect(401);
    }
  });
  it("rotates refresh tokens and revokes the whole family when an old one is replayed", async () => {
    const res = await h.browser().post("/api/auth/register").send({ email: "rotate@example.com", password: "correct horse", name: "R" });
    const pick = (r: request.Response) => r.get("Set-Cookie")!.find((c) => c.startsWith("crewasis_refresh"))!.split(";")[0]!;
    const refresh = (cookie: string) => request(h.url).post("/api/auth/refresh").set("Origin", ORIGIN).set("Cookie", cookie);
    const first = pick(res);
    const second = pick(await refresh(first).expect(204));
    expect(second).not.toBe(first);
    await h.store.sessions.updateMany({ usedAt: { $ne: null } }, { $set: { usedAt: new Date(Date.now() - 60_000) } });
    await refresh(first).expect(401);
    await refresh(second).expect(401);
  });
  it("ends the session on sign-out", async () => {
    const p = await h.person();
    await p.agent.post("/api/auth/logout").expect(204);
    await p.agent.get("/api/me").expect(401);
    await p.agent.post("/api/auth/refresh").expect(401);
  });
});

describe("registration rules", () => {
  it("needs the code or an invitation when sign-up is not open", async () => {
    const closed = await start({ SIGNUP_OPEN: "false", SIGNUP_CODE: "let-me-in" }, { worker: false });
    try {
      const send = (extra: object) => closed.browser().post("/api/auth/register").send({ email: "n@example.com", password: "correct horse", name: "N", ...extra });
      await send({}).expect(403);
      await send({ signupCode: "wrong" }).expect(403);
      await send({ inviteToken: "made-up" }).expect(400);
      await send({ signupCode: "let-me-in" }).expect(201);
      await send({ signupCode: "let-me-in" }).expect(409);
    } finally { await closed.stop(); }
  });
  it("binds an invitation to one email address and one use", async () => {
    const owner = await h.person(), wrong = await h.person(), right = await h.person();
    const { body } = await owner.agent.post(`${owner.ws}/invites`).send({ email: right.email, role: "analyst" }).expect(201);
    const token = body.link.split("#")[1];
    expect(JSON.stringify(await h.store.invites.find().toArray())).not.toContain(token);
    await wrong.agent.post("/api/invites/accept").send({ token }).expect(400);
    await right.agent.post("/api/invites/accept").send({ token }).expect(200);
    await right.agent.post("/api/invites/accept").send({ token }).expect(400);
  });
});

describe("workspace isolation", () => {
  it("hides every resource of workspace B from a member of workspace A", async () => {
    const a = await h.person(), b = await h.person();
    const own = await h.project(a), theirs = await h.project(b, { brand: "Secret brand" });
    const { body } = await b.agent.post(`${b.ws}/projects/${theirs}/runs`).expect(202);
    const patch = { category: "stolen" };
    // Through B's workspace, and through A's own workspace with B's ids.
    for (const ws of [b.ws, a.ws]) {
      const answers = await Promise.all([
        a.agent.get(`${ws}/projects/${theirs}`), a.agent.patch(`${ws}/projects/${theirs}`).send(patch), a.agent.delete(`${ws}/projects/${theirs}`),
        a.agent.post(`${ws}/projects/${theirs}/runs`), a.agent.get(`${ws}/runs/${body.runId}`), a.agent.get(`${ws}/runs/${body.runId}/events`),
      ]);
      for (const r of answers) { expect(r.status).toBe(404); expect(r.text).not.toContain("Secret brand"); }
    }
    for (const r of await Promise.all([
      a.agent.get(`${b.ws}/projects`), a.agent.get(`${b.ws}/members`), a.agent.post(`${b.ws}/projects`).send({}),
      a.agent.post(`${b.ws}/invites`).send({ email: a.email, role: "owner" }), a.agent.patch(`${b.ws}/members/${b.userId}`).send({ role: "viewer" }),
      a.agent.delete(`${b.ws}/members/${b.userId}`),
    ])) expect(r.status).toBe(404);
    const list = await a.agent.get(`${a.ws}/projects`).expect(200);
    expect(list.body.projects.map((p: { id: string }) => p.id)).toEqual([own]);
    expect((await b.agent.get(`${b.ws}/projects/${theirs}`).expect(200)).body.project.category).toBe("Wallets");
  });
});

describe("roles", () => {
  it("lets each role do what it should and no more", async () => {
    const owner = await h.person();
    const id = await h.project(owner);
    const people = { viewer: await joinAs(owner, "viewer"), analyst: await joinAs(owner, "analyst"), owner };
    const actions: [string, (p: Person) => request.Test, Record<string, number>][] = [
      ["read", (p) => p.agent.get(`${p.ws}/projects/${id}`), { viewer: 200, analyst: 200, owner: 200 }],
      ["edit", (p) => p.agent.patch(`${p.ws}/projects/${id}`).send({ category: "New" }), { viewer: 403, analyst: 200, owner: 200 }],
      ["create", (p) => p.agent.post(`${p.ws}/projects`).send({ brand: "X", category: "Y", websiteUrl: "x.com" }), { viewer: 403, analyst: 201, owner: 201 }],
      ["members", (p) => p.agent.get(`${p.ws}/members`), { viewer: 403, analyst: 403, owner: 200 }],
      ["invite", (p) => p.agent.post(`${p.ws}/invites`).send({ email: "z@example.com", role: "viewer" }), { viewer: 403, analyst: 403, owner: 201 }],
      ["run", (p) => p.agent.post(`${p.ws}/projects/${id}/runs`), { viewer: 403, analyst: 202, owner: 200 }],
      ["delete", (p) => p.agent.delete(`${p.ws}/projects/${id}`), { viewer: 403, analyst: 403, owner: 204 }],
    ];
    for (const [name, act, expected] of actions) for (const [who, status] of Object.entries(expected)) {
      expect((await act(people[who as keyof typeof people])).status, `${who} ${name}`).toBe(status);
    }
  });
  it("applies a role change and a removal to the very next request", async () => {
    const owner = await h.person();
    const member = await joinAs(owner, "analyst");
    await member.agent.get(`${owner.ws}/projects`).expect(200);
    await owner.agent.patch(`${owner.ws}/members/${member.userId}`).send({ role: "viewer" }).expect(204);
    await member.agent.post(`${owner.ws}/projects`).send({ brand: "X", category: "Y", websiteUrl: "x.com" }).expect(403);
    await owner.agent.delete(`${owner.ws}/members/${member.userId}`).expect(204);
    await member.agent.get(`${owner.ws}/projects`).expect(404);
  });
  it("cancels the invitations of someone who is removed or demoted", async () => {
    const owner = await h.person();
    for (const act of [
      (id: string) => owner.agent.delete(`${owner.ws}/members/${id}`),
      (id: string) => owner.agent.patch(`${owner.ws}/members/${id}`).send({ role: "viewer" }),
    ]) {
      const leaving = await joinAs(owner, "owner"), friend = await h.person();
      const link = async (who: Person, email: string) => (await who.agent.post(`${owner.ws}/invites`).send({ email, role: "owner" }).expect(201)).body.link.split("#")[1];
      await leaving.agent.post(`${owner.ws}/invites`).send({ email: leaving.email, role: "owner" }).expect(409);
      const token = await link(leaving, friend.email);
      await act(leaving.userId).expect(204);
      await friend.agent.post("/api/invites/accept").send({ token }).expect(400);
    }
  });
  it("still has an owner after two owners remove each other at once", async () => {
    for (let i = 0; i < 5; i++) {
      const a = await h.person();
      const b = await joinAs(a, "owner");
      await Promise.all([a.agent.delete(`${a.ws}/members/${b.userId}`), b.agent.patch(`${a.ws}/members/${a.userId}`).send({ role: "viewer" })]);
      expect(await h.store.memberships.countDocuments({ workspaceId: new ObjectId(a.workspaceId), role: "owner" })).toBeGreaterThan(0);
    }
  });
  it("keeps at least one owner", async () => {
    const owner = await h.person();
    await owner.agent.patch(`${owner.ws}/members/${owner.userId}`).send({ role: "viewer" }).expect(409);
    await owner.agent.delete(`${owner.ws}/members/${owner.userId}`).expect(409);
  });
});

describe("demo", () => {
  it("is read-only and cannot leave its workspace", async () => {
    await h.browser().post("/api/auth/demo").expect(503);
    await Promise.all([ensureDemo(h.store, h.engine)]);
    await ensureDemo(h.store, h.engine);
    const agent = h.browser();
    const res = await agent.post("/api/auth/demo").expect(200);
    expect(res.get("Set-Cookie")).toHaveLength(1);
    const me = (await agent.get("/api/me").expect(200)).body;
    expect(me.workspaces).toHaveLength(1);
    const ws = `/api/workspaces/${me.workspaces[0].id}`;
    const { projects } = (await agent.get(`${ws}/projects`).expect(200)).body;
    expect(projects.map((p: { brand: string }) => p.brand)).toEqual(["Ridge Wallet"]);
    const detail = (await agent.get(`${ws}/projects/${projects[0].id}`).expect(200)).body;
    expect(detail.latest.evidence).toHaveLength(5);
    await agent.post(`${ws}/projects/${projects[0].id}/runs`).expect(403);
    await agent.post(`${ws}/projects/sample`).expect(403);
    await agent.post("/api/workspaces").send({ name: "Mine" }).expect(403);
    await agent.post("/api/invites/accept").send({ token: "x" }).expect(403);
  });
});

describe("input", () => {
  it("accepts only public website names", async () => {
    const p = await h.person();
    for (const websiteUrl of ["localhost", "http://127.0.0.1", "10.0.0.1", "mongodb", "https://a.com:6379", "https://u:p@a.com", "javascript:alert(1)"]) {
      await p.agent.post(`${p.ws}/projects`).send({ brand: "X", category: "Y", websiteUrl }).expect(400);
    }
    const id = await h.project(p, { websiteUrl: "HTTPS://Shop.Example.com/path?q=1" });
    expect((await p.agent.get(`${p.ws}/projects/${id}`)).body.project.websiteUrl).toBe("https://shop.example.com");
  });
  it("answers bad ids and bad JSON without a server error", async () => {
    const p = await h.person();
    await p.agent.get(`${p.ws}/projects/not-an-id`).expect(404);
    await p.agent.get("/api/workspaces/xyz/projects").expect(404);
    await p.agent.post(`${p.ws}/projects`).set("Content-Type", "application/json").send("{oops").expect(400);
    await p.agent.get("/api/nothing-here").expect(404);
  });
});
