import { createHash, randomBytes } from "node:crypto";
import argon2 from "argon2";
import type { CookieOptions, NextFunction, Request, Response } from "express";
import { SignJWT, jwtVerify } from "jose";
import { ObjectId } from "mongodb";
import type { Config } from "./config.js";
import { ROLES, type Role, type Store } from "./db.js";
import { HttpError, notFound } from "./errors.js";
import { WorkspaceScope, toId } from "./scope.js";

const ACCESS_SECONDS = 15 * 60;
const REFRESH_MS = 30 * 24 * 3600 * 1000;
/** Two tabs may refresh at the same moment; that is not a stolen token. */
const REUSE_GRACE_MS = 10_000;
const ACCESS = "crewasis_access";
const REFRESH = "crewasis_refresh";

export interface Caller { userId: ObjectId; demo: boolean }

declare global {
  namespace Express {
    interface Request { caller?: Caller; scope?: WorkspaceScope; role?: Role }
  }
}

export const newToken = () => randomBytes(32).toString("base64url");
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const hashPassword = (password: string) => argon2.hash(password, { type: argon2.argon2id });

let decoy: Promise<string> | undefined;
/** Takes the same time whether or not the account exists. */
export async function checkPassword(hash: string | null | undefined, password: string): Promise<boolean> {
  const ok = await argon2.verify(hash ?? (await (decoy ??= hashPassword(newToken()))), password);
  return ok && !!hash;
}

export class Auth {
  private key: Uint8Array;
  constructor(private config: Config, private store: Store) {
    this.key = new TextEncoder().encode(config.JWT_SECRET);
  }

  private cookie(path: string): CookieOptions {
    return { httpOnly: true, sameSite: "lax", secure: this.config.APP_ORIGIN.startsWith("https:"), path };
  }

  async signIn(res: Response, userId: ObjectId, demo = false, family = newToken()): Promise<void> {
    const access = await new SignJWT({ demo }).setProtectedHeader({ alg: "HS256" })
      .setSubject(userId.toHexString()).setIssuer("crewasis").setIssuedAt().setExpirationTime(`${ACCESS_SECONDS}s`).sign(this.key);
    res.cookie(ACCESS, access, { ...this.cookie("/api"), maxAge: ACCESS_SECONDS * 1000 });
    if (demo) return; // Visitors get no long-lived session.
    const refresh = newToken();
    await this.store.sessions.insertOne({
      _id: new ObjectId(), userId, family, tokenHash: hashToken(refresh), usedAt: null, expiresAt: new Date(Date.now() + REFRESH_MS),
    });
    res.cookie(REFRESH, refresh, { ...this.cookie("/api/auth"), maxAge: REFRESH_MS });
  }

  async refresh(req: Request, res: Response): Promise<void> {
    const denied = new HttpError(401, "signed_out", "Please sign in again.");
    const token: unknown = req.cookies?.[REFRESH];
    if (typeof token !== "string") throw denied;
    const now = new Date();
    const session = await this.store.sessions.findOne({ tokenHash: hashToken(token), expiresAt: { $gt: now } });
    if (!session) throw denied;
    const claimed = await this.store.sessions.updateOne({ _id: session._id, usedAt: null }, { $set: { usedAt: now } });
    if (!claimed.modifiedCount) {
      const fresh = await this.store.sessions.findOne({ _id: session._id });
      if (!fresh?.usedAt || now.getTime() - fresh.usedAt.getTime() > REUSE_GRACE_MS) {
        await this.store.sessions.deleteMany({ family: session.family });
        throw denied;
      }
    }
    await this.signIn(res, session.userId, false, session.family);
  }

  async signOut(req: Request, res: Response): Promise<void> {
    const token: unknown = req.cookies?.[REFRESH];
    if (typeof token === "string") {
      const session = await this.store.sessions.findOne({ tokenHash: hashToken(token) });
      if (session) await this.store.sessions.deleteMany({ family: session.family });
    }
    res.clearCookie(ACCESS, this.cookie("/api"));
    res.clearCookie(REFRESH, this.cookie("/api/auth"));
  }

  requireUser = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const token: unknown = req.cookies?.[ACCESS];
    try {
      if (typeof token !== "string") throw new Error("no token");
      const { payload } = await jwtVerify(token, this.key, { issuer: "crewasis", algorithms: ["HS256"] });
      req.caller = { userId: new ObjectId(payload.sub), demo: payload.demo === true };
    } catch {
      throw new HttpError(401, "not_signed_in", "Please sign in.");
    }
    next();
  };

  /** Loads the caller's role from the database on every request, so a removed or downgraded member loses access at once. */
  requireRole = (needed: Role) => async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const workspaceId = toId(req.params.workspaceId, "Workspace");
    const membership = await this.store.memberships.findOne({ workspaceId, userId: req.caller!.userId });
    // Not 403: people outside a workspace should not learn that it exists.
    if (!membership) throw notFound("Workspace");
    if (ROLES.indexOf(membership.role) < ROLES.indexOf(needed)) {
      throw new HttpError(403, "forbidden", `This needs the ${needed} role in this workspace.`);
    }
    req.scope = new WorkspaceScope(this.store, workspaceId);
    req.role = membership.role;
    next();
  };
}
