import type { Config } from "./config.js";
import type { Candidate, Coverage, Driver, Evidence, Peer, Project } from "./db.js";

export class EngineError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) {
    super(message);
  }
}

interface Collected { evidence: Evidence[]; coverage: Coverage[] }
type RawCandidate = Omit<Candidate, "id">;

/** Client for the internal Python analysis service. */
export class Engine {
  constructor(private config: Pick<Config, "ENGINE_URL" | "ENGINE_TOKEN">, private fetcher: typeof fetch = fetch) {}

  private async post<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
    let res: Response;
    try {
      res = await this.fetcher(new URL(path, this.config.ENGINE_URL), {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
        headers: { "content-type": "application/json", "x-engine-token": this.config.ENGINE_TOKEN },
      });
    } catch (err) {
      const timedOut = (err as Error).name === "TimeoutError";
      throw new EngineError(timedOut ? "engine_timeout" : "engine_unreachable",
        timedOut ? "The analysis service took too long." : "The analysis service could not be reached.", true);
    }
    if (res.ok) return (await res.json()) as T;
    const detail = (await res.json().catch(() => ({}))) as { code?: string; message?: string; retryable?: boolean };
    throw new EngineError(detail.code ?? `engine_${res.status}`,
      detail.message ?? `The analysis service answered with status ${res.status}.`, detail.retryable ?? res.status >= 500);
  }

  private storefronts(p: Project) {
    return {
      brand: p.brand, websiteUrl: p.websiteUrl, evidence: p.evidence,
      peers: p.peers.map(({ competitor, websiteUrl }: Peer) => ({ competitor, websiteUrl })),
    };
  }

  private model(p: Project) {
    return {
      brand: p.brand, category: p.category, action: p.hypothesis, evidence: p.evidence,
      drivers: p.drivers?.items ?? [], peers: p.peers.map((x) => x.competitor),
    };
  }

  // Node's fetch gives up after 300 s without an answer, so every limit stays below that.
  pricing(p: Project) { return this.post<Collected>("/v1/collect/pricing", this.storefronts(p), 120_000); }
  reviews(p: Project) { return this.post<Collected>("/v1/collect/reviews", this.storefronts(p), 240_000); }
  cadence(p: Project) {
    return this.post<{ cadence: Record<string, unknown>; coverage: Coverage[] }>("/v1/collect/cadence", this.storefronts(p), 270_000);
  }
  drivers(p: Project) {
    return this.post<{ drivers: Driver[]; rejected: unknown[]; model: string }>("/v1/drivers", { ...this.model(p), drivers: [] }, 270_000);
  }
  recommendations(p: Project) {
    return this.post<{ recommendations: RawCandidate[]; rejected: unknown[]; model: string }>("/v1/recommendations", this.model(p), 270_000);
  }
  analyze(p: Project) {
    return this.post<Record<string, unknown>>("/v1/analyze", {
      ...this.model(p), topic: p.brand, trendStage: p.trendStage, cadence: p.cadence,
      candidates: (p.candidates?.items ?? []).map(({ id, action, evidence_ids }) => ({ id, action, evidence_ids })),
    }, 60_000);
  }
}
