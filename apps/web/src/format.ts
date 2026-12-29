import type { Candidate, Run, Scored } from "./types";

export const percent = (x: number) => {
  const v = Math.round(x * 1000) / 10;
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)}%`;
};
export const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
export const moment = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export const words = (s: string) => s.replace(/_/g, " ");
export const sentence = (s: string) => { const w = words(s); return w.charAt(0).toUpperCase() + w.slice(1); };
export const domain = (url: string) => url.replace(/^https?:\/\//, "");

/** Strategies with their scores, best expected lift first and unscorable ones last. */
export function ranked(run: Run): { candidate: Candidate; score: Scored | undefined }[] {
  const scores = new Map(run.result?.candidates.map((s) => [s.id, s]));
  const lift = (s: Scored | undefined) => (s?.scorable ? s.simulation.expected : -Infinity);
  return (run.candidates?.items ?? [])
    .map((candidate) => ({ candidate, score: scores.get(candidate.id) }))
    .sort((a, b) => (lift(b.score) === lift(a.score) ? 0 : lift(b.score) - lift(a.score)));
}
