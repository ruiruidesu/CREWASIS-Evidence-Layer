import { z } from "zod";

const flag = z.enum(["true", "false"]).default("false").transform((v) => v === "true");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  MONGODB_URL: z.string().min(1),
  MONGODB_DB: z.string().default("crewasis"),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, "must be at least 32 characters"),
  ENGINE_URL: z.url(),
  ENGINE_TOKEN: z.string().min(24, "must be at least 24 characters"),
  /** The address people open in the browser. Writes from any other origin are refused. */
  APP_ORIGIN: z.url().transform((v) => new URL(v).origin),
  /** Needed to register unless SIGNUP_OPEN is true. Invited people never need it. */
  SIGNUP_CODE: z.string().optional(),
  SIGNUP_OPEN: flag,
  /** Lets visitors look around the sample workspace as a read-only member. */
  DEMO_ENABLED: flag,
  /** Analyses per day for each workspace and each person, and for everyone together. */
  DAILY_RUN_LIMIT: z.coerce.number().int().positive().default(20),
  SITE_DAILY_RUN_LIMIT: z.coerce.number().int().positive().default(100),
  /** Number of reverse proxies in front of the API. */
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  WEB_DIR: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const given = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const parsed = schema.safeParse(given);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid settings:\n${lines.join("\n")}`);
  }
  return parsed.data;
}
