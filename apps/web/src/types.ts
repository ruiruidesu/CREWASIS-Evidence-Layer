export type Role = "viewer" | "analyst" | "owner";
export interface Me { user: { id: string; email: string | null; name: string; demo: boolean }; workspaces: Workspace[] }
export interface Workspace { id: string; name: string; role: Role }
export interface Peer { competitor: string; websiteUrl: string | null; reason: string }
export const TREND_STAGES = ["emerging", "accelerating", "mainstream", "saturating", "declining"] as const;
export interface Project {
  id: string; brand: string; category: string; websiteUrl: string; hypothesis: string;
  trendStage: (typeof TREND_STAGES)[number] | null; peers: Peer[]; createdAt: string; updatedAt: string;
}
export const STEPS = ["pricing", "reviews", "cadence", "drivers", "recommendations", "simulate"] as const;
export type StepName = (typeof STEPS)[number];
export interface Step {
  status: "waiting" | "running" | "retrying" | "done" | "skipped" | "failed"; attempts: number; message: string;
  coverage?: { name: string; domain: string | null; collected: boolean; refused?: boolean }[];
}
export interface RunSummary {
  id: string; projectId: string; status: "queued" | "running" | "completed" | "partial" | "failed";
  steps: Record<StepName, Step>; error: string | null; createdAt: string; finishedAt: string | null;
}
export interface Evidence { evidence_id: string; source: string; type: string; content: string; observed_at: string; relevance: number }
export interface Driver { name: string; type: string; description: string; evidence_ids: string[]; weight: number }
export interface Candidate { id: string; action: string; rationale: string; competitor_basis: string; mechanism: string; evidence_ids: string[] }
interface Generated<T> { items: T[]; model: string; generatedAt: string }
export interface Simulation { expected: number; range_80: [number, number]; downside: number; assumptions: string[] }
export interface Confidence {
  evidence_strength: number; outcome_certainty: number; competitive_support: number; opportunity_confidence: number;
  verdict: "low" | "moderate" | "moderate_high" | "high";
}
export type Scored =
  | { id: string; scorable: false; reason: string }
  | { id: string; scorable: true; simulation: Simulation; confidence: Confidence; imputed_inputs: string[] };
export interface Result {
  iterations: number; simulation: Simulation; confidence: Confidence; imputed_inputs: string[]; candidates: Scored[]; scoring_note: string;
  information_priority: { question: string; level: string };
  competitor_evidence: { theme_velocity: { competitor: string; velocity: number | null; basis: string }[]; patterns: string[] };
}
export interface Run extends RunSummary {
  evidence: Evidence[]; drivers: Generated<Driver> | null; candidates: Generated<Candidate> | null; result: Result | null;
}
export interface ProjectDetail { project: Project; runs: RunSummary[]; latest: Run | null }
export interface Team {
  members: { userId: string; role: Role; name: string; email: string }[];
  invites: { id: string; email: string; role: Role; expiresAt: string }[];
  audit: { id: string; who: string; action: string; detail: string; at: string }[];
}
