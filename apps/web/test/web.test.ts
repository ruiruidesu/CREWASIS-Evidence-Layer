import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { day, momentumBasis, percent, ranked } from "../src/format";
import type { Run } from "../src/types";

afterEach(() => vi.unstubAllGlobals());
const answer = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });

it("renews an expired sign-in once for many requests and repeats them", async () => {
  let signedIn = false;
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url);
    if (url === "/api/auth/refresh") { await new Promise((r) => setTimeout(r, 5)); signedIn = true; return answer(204); }
    return signedIn ? answer(200, { url }) : answer(401, { code: "not_signed_in", message: "Please sign in." });
  });
  expect(await Promise.all([api("/a"), api("/b"), api("/c")])).toHaveLength(3);
  expect(calls.filter((c) => c === "/api/auth/refresh")).toHaveLength(1);
});

it("does not loop when the sign-in cannot be renewed", async () => {
  const fetcher = vi.fn(async () => answer(401, { code: "not_signed_in", message: "Please sign in." }));
  vi.stubGlobal("fetch", fetcher);
  await expect(api("/me")).rejects.toMatchObject({ status: 401 });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("explains a failed connection and an unreadable answer", async () => {
  vi.stubGlobal("fetch", async () => { throw new TypeError("x"); });
  await expect(api("/me")).rejects.toMatchObject({ code: "offline" });
  vi.stubGlobal("fetch", async () => new Response("<html>", { status: 502 }));
  await expect(api("/me")).rejects.toMatchObject({ status: 502, message: "Something went wrong. Please try again." });
});

it("writes percentages with a sign, except for zero", () => {
  expect([0.042, -0.0982, 0, 0.0001, -0.0001].map(percent)).toEqual(["+4.2%", "−9.8%", "0.0%", "0.0%", "0.0%"]);
});

it("shows a plain date as that day in every time zone", () => {
  const zone = process.env.TZ;
  try {
    for (const tz of ["America/Los_Angeles", "UTC", "Asia/Shanghai", "Pacific/Auckland"]) {
      process.env.TZ = tz;
      expect(day("2026-12-28")).toBe("Dec 28, 2026");
    }
  } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
});

it("explains momentum without internal file names", () => {
  expect(momentumBasis("review cadence file is stale (collected 2026-09-22, 97 days before this analysis) -- re-run scripts/collect_review_cadence.py"))
    .toBe("Review dates were last collected on Sep 22, 2026, too long ago to use. A new analysis refreshes them.");
  expect(momentumBasis("dormant: 0 posts in 0-59 day window (recent=0, prior=0)")).toBe("No reviews in the last 59 days.");
});

it("ranks by expected lift and keeps strategies without a score last", () => {
  const candidate = (id: string) => ({ id });
  const scored = (id: string, expected: number) => ({ id, scorable: true, simulation: { expected } });
  const run = {
    candidates: { items: ["none", "low", "bad", "high"].map(candidate) },
    result: { candidates: [scored("low", -0.1), { id: "bad", scorable: false }, scored("high", 0.05)] },
  } as unknown as Run;
  expect(ranked(run).map((r) => r.candidate.id)).toEqual(["high", "low", "none", "bad"]);
});
