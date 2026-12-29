import "./binaries.js";
import { MongoMemoryServer } from "mongodb-memory-server";
import { RedisMemoryServer } from "redis-memory-server";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext { mongoUrl: string; redisUrl: string }
}

/** Real MongoDB and Redis servers for the tests; CI points at its own instead. */
export default async function setup(project: TestProject) {
  const mongo = process.env.TEST_MONGODB_URL ? null : await MongoMemoryServer.create();
  const redis = process.env.TEST_REDIS_URL ? null : new RedisMemoryServer();
  project.provide("mongoUrl", process.env.TEST_MONGODB_URL ?? mongo!.getUri());
  project.provide("redisUrl", process.env.TEST_REDIS_URL ?? `redis://${await redis!.getHost()}:${await redis!.getPort()}`);
  return async () => { await Promise.all([mongo?.stop(), redis?.stop()]); };
}
