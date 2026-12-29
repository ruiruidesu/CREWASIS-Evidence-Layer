import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api } from "../api";
import { day, domain, moment, momentumBasis, percent, ranked, sentence, words } from "../format";
import { STEPS, type Candidate, type Confidence, type Evidence, type ProjectDetail, type Run, type RunSummary, type Scored, type Simulation, type StepName, type Workspace } from "../types";
import { Dialog, Loading, Problem } from "../ui";
import { ProjectForm } from "./Projects";

const STEP_NAMES: Record<StepName, string> = {
  pricing: "Collect prices", reviews: "Collect reviews", cadence: "Measure review momentum",
  drivers: "Find what drives demand", recommendations: "Propose strategies", simulate: "Simulate outcomes",
};
const STATUS: Record<RunSummary["status"], string> = {
  queued: "Waiting", running: "Running", completed: "Complete", partial: "Complete with gaps", failed: "Failed",
};
const COMPONENTS: [keyof Omit<Confidence, "verdict">, string][] = [
  ["evidence_strength", "Evidence strength"], ["outcome_certainty", "Outcome certainty"],
  ["competitive_support", "Competitive support"], ["opportunity_confidence", "Opportunity confidence"],
];

/** Follows a live run over SSE. If the stream is refused, the normal client takes over, which can renew the sign-in. */
function useLiveRun(base: string, live: RunSummary | undefined, onEnd: () => void): RunSummary | undefined {
  const [run, setRun] = useState<RunSummary>();
  const id = live?.id;
  useEffect(() => {
    if (!id) return;
    let source: EventSource | undefined, timer: number | undefined, over = false;
    const take = (next: RunSummary) => {
      setRun(next);
      if (next.finishedAt) { over = true; source?.close(); onEnd(); }
    };
    const open = () => {
      source = new EventSource(`/api${base}/runs/${id}/events`);
      source.onmessage = (e) => take(JSON.parse(e.data as string) as RunSummary);
      source.onerror = () => {
        if (over || source?.readyState !== EventSource.CLOSED) return; // The browser retries short interruptions.
        timer = window.setTimeout(async () => {
          const r = await api<{ run: RunSummary }>(`${base}/runs/${id}`).catch(() => null);
          if (over) return;
          if (r) take(r.run);
          if (!over) open();
        }, 3000);
      };
    };
    open();
    return () => { over = true; source?.close(); clearTimeout(timer); };
  }, [base, id]);
  return run?.id === id ? run : live;
}

function Progress({ run }: { run: RunSummary }) {
  const finished = STEPS.filter((s) => ["done", "skipped", "failed"].includes(run.steps[s].status)).length;
  return (
    <section className="card" aria-label="Analysis progress">
      <div className="title"><h2>{run.finishedAt ? STATUS[run.status] : "Analysis in progress"}</h2><span className="muted">{moment(run.createdAt)}</span></div>
      {!run.finishedAt && <progress max={STEPS.length} value={finished} aria-label="Steps finished" />}
      {run.error && <p className="problem">{run.error}</p>}
      <ol className="steps">
        {STEPS.map((s) => {
          const step = run.steps[s];
          const names = (refused: boolean) => step.coverage?.filter((c) => !c.collected && !!c.refused === refused).map((c) => words(c.name)).join(", ");
          const [refused, missing] = [names(true), names(false)];
          const never = run.finishedAt && !["done", "skipped", "failed"].includes(step.status);
          return (
            <li key={s} className={never ? "skipped" : step.status}>
              <strong>{STEP_NAMES[s]}</strong>
              <span className="tag">{never ? "not finished" : step.status}{step.attempts > 1 && `, try ${step.attempts}`}</span>
              {step.message && <p className="muted">{step.message}{refused && `. Refused automated requests: ${refused}`}{missing && `. Nothing usable from: ${missing}`}</p>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const SCALE = 0.4; // The simulation never goes beyond ±40%.
const place = (x: number) => `${Math.min(100, Math.max(0, ((x + SCALE) / (2 * SCALE)) * 100))}%`;

function Outcome({ sim }: { sim: Simulation }) {
  const [low, high] = sim.range_80;
  return (
    <div className="outcome">
      <div className="numbers">
        <div><span className="big">{percent(sim.expected)}</span><small>average simulated lift</small></div>
        <div><span>{percent(low)} to {percent(high)}</span><small>middle 80% of scenarios</small></div>
        <div><span>{percent(sim.downside)}</span><small>worst 5% start here</small></div>
      </div>
      <div className="range" aria-hidden="true">
        <i className="zero" /><i className="band" style={{ left: place(low), right: `calc(100% - ${place(high)})` }} />
        <i className="low" style={{ left: place(sim.downside) }} /><i className="mean" style={{ left: place(sim.expected) }} />
      </div>
      <div className="axis" aria-hidden="true"><span>−40%</span><span>0</span><span>+40%</span></div>
    </div>
  );
}

function ConfidenceDetail({ value, imputed }: { value: Confidence; imputed: string[] }) {
  return (
    <details>
      <summary>Confidence: {words(value.verdict)}</summary>
      <dl className="meters">
        {COMPONENTS.map(([key, label]) => (
          <div key={key}><dt>{label}</dt><dd><meter min={0} max={100} value={value[key]} aria-label={label} /> {Math.round(value[key])} / 100</dd></div>
        ))}
      </dl>
      {imputed.length > 0 && <p className="muted">No evidence was available for {imputed.map(words).join(", ")}, so a neutral default is used. The simulated lift depends partly on it.</p>}
    </details>
  );
}

function Sources({ ids, evidence, onOpen }: { ids: string[]; evidence: Evidence[]; onOpen: (e: Evidence) => void }) {
  return (
    <p className="sources">Sources: {ids.map((id) => {
      const record = evidence.find((e) => e.evidence_id === id);
      return record ? <button key={id} className="chip" onClick={() => onOpen(record)}>{id}</button> : <span key={id} className="chip">{id} (missing)</span>;
    })}</p>
  );
}

function Strategy({ rank, candidate, score, run, onOpen }: { rank: number; candidate: Candidate; score: Scored | undefined; run: Run; onOpen: (e: Evidence) => void }) {
  return (
    <li className="card">
      <h3><span className="rank">{rank}</span>{candidate.action}</h3>
      {score?.scorable ? <Outcome sim={score.simulation} /> : <p className="problem">Not simulated: {score?.reason ?? "no result was returned"}</p>}
      <p><strong>Why:</strong> {candidate.rationale}</p>
      <p><strong>What competitors show:</strong> {candidate.competitor_basis}</p>
      <p><strong>How it should work:</strong> {candidate.mechanism}</p>
      {score?.scorable && <ConfidenceDetail value={score.confidence} imputed={score.imputed_inputs} />}
      <Sources ids={candidate.evidence_ids} evidence={run.evidence} onOpen={onOpen} />
    </li>
  );
}

function Results({ run, hypothesis, onOpen }: { run: Run; hypothesis: string; onOpen: (e: Evidence) => void }) {
  const result = run.result!;
  const strategies = ranked(run);
  return (
    <>
      <section>
        <h2>Strategies, best simulated result first</h2>
        <p className="notice">These are scenarios, not forecasts. They assume that a change like this can move sales by at most 20%, and that limit has not been checked against real sales. Use the order to decide what to test first.</p>
        {strategies.length
          ? <ol className="strategies">{strategies.map(({ candidate, score }, i) => <Strategy key={candidate.id} rank={i + 1} {...{ candidate, score, run, onOpen }} />)}</ol>
          : <p className="empty">No strategies were proposed from this evidence.</p>}
        {run.candidates && strategies.length > 0 && <p className="muted">Proposed by {run.candidates.model} on {day(run.candidates.generatedAt)}. Simulated on {day(run.createdAt)}.</p>}
      </section>
      <section className="card">
        <h2>{hypothesis ? "Your idea" : "The project as a whole"}</h2>
        {hypothesis && <p>{hypothesis}</p>}
        <Outcome sim={result.simulation} />
        <ConfidenceDetail value={result.confidence} imputed={result.imputed_inputs} />
        <p className="muted">Scored on all the evidence in this project. The wording of the idea itself is not analysed.</p>
        <p><strong>Most useful thing to find out next:</strong> {result.information_priority.question}</p>
      </section>
      <section className="card">
        <h2>Competitor momentum</h2>
        <ul className="rows">{result.competitor_evidence.theme_velocity.map((v) => (
          <li key={v.competitor}><span><strong>{sentence(v.competitor)}</strong><br /><span className="muted">{momentumBasis(v.basis)}</span></span>
            <span className="value">{v.velocity === null ? "Not measurable" : percent(v.velocity)}</span></li>))}
        </ul>
        {!result.competitor_evidence.theme_velocity.length && <p className="muted">This project has no competitors yet.</p>}
      </section>
      {!!run.drivers?.items.length && (
        <section className="card">
          <h2>What drives demand</h2>
          <ul className="rows">{run.drivers.items.map((d) => (
            <li key={d.name}><span><strong>{d.name}</strong> <span className={`tag ${/barrier|headwind/.test(d.type) ? "against" : "for"}`}>{/barrier|headwind/.test(d.type) ? "against" : "for"}</span><br />{d.description}
              <Sources ids={d.evidence_ids} evidence={run.evidence} onOpen={onOpen} /></span></li>))}
          </ul>
        </section>
      )}
      <section className="card">
        <h2>Evidence</h2>
        <ul className="rows">{run.evidence.map((e) => (
          <li key={e.evidence_id}><span><button className="chip" onClick={() => onOpen(e)}>{e.evidence_id}</button> {sentence(e.source)}<br />
            <span className="muted">{e.content.slice(0, 160)}…</span></span><span className="muted">{day(e.observed_at)}</span></li>))}
        </ul>
        <details><summary>How the scores are calculated</summary><p>{result.scoring_note}</p><ul>{result.simulation.assumptions.map((a) => <li key={a}>{a}</li>)}</ul></details>
      </section>
    </>
  );
}

export function ProjectPage({ workspace }: { workspace: Workspace }) {
  const { projectId = "" } = useParams();
  const base = `/workspaces/${workspace.id}`;
  const key = ["project", workspace.id, projectId];
  const client = useQueryClient();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [record, setRecord] = useState<Evidence | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);

  const detail = useQuery({ queryKey: key, queryFn: () => api<ProjectDetail>(`${base}/projects/${projectId}`) });
  const older = useQuery({ queryKey: ["run", chosen], enabled: !!chosen, queryFn: () => api<{ run: Run }>(`${base}/runs/${chosen}`) });
  const reload = () => client.invalidateQueries({ queryKey: key });
  const start = useMutation({
    mutationFn: () => api<{ runId: string }>(`${base}/projects/${projectId}/runs`, "POST"),
    onSuccess: () => { setChosen(null); return reload(); },
  });
  const remove = useMutation({
    mutationFn: () => api(`${base}/projects/${projectId}`, "DELETE"),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ["projects", workspace.id] }); navigate(`/w/${workspace.id}`); },
  });
  const runs = detail.data?.runs ?? [];
  const live = useLiveRun(base, runs.find((r) => !r.finishedAt), reload);

  if (detail.isPending) return <Loading />;
  if (!detail.data) return <><Problem error={detail.error} /><Link to={`/w/${workspace.id}`}>Back to projects</Link></>;
  const { project, latest } = detail.data;
  const shown = chosen ? older.data?.run : latest;
  const status = live ?? (chosen ? shown : runs[0]);
  const canEdit = workspace.role !== "viewer";
  return (
    <>
      <p><Link to={`/w/${workspace.id}`}>← Projects</Link></p>
      <div className="title">
        <div><h1>{project.brand}</h1>
          <p className="muted">{project.category}, <a href={project.websiteUrl} target="_blank" rel="noreferrer">{domain(project.websiteUrl)}</a>{project.trendStage && `, market ${project.trendStage}`}</p></div>
        <div className="actions">
          {canEdit && <button className="secondary" disabled={!!live} onClick={() => setEditing(true)}>Edit</button>}
          {workspace.role === "owner" && <button className="secondary danger" disabled={remove.isPending}
            onClick={() => { if (confirm(`Delete ${project.brand} and all its analyses? This cannot be undone.`)) remove.mutate(); }}>Delete</button>}
          {canEdit && <button disabled={!!live || start.isPending} onClick={() => start.mutate()}>{live ? "Analysing…" : "Run analysis"}</button>}
        </div>
      </div>
      <Problem error={start.error ?? remove.error ?? older.error} />
      {status && (live || status.status !== "completed") && <Progress run={status} />}
      {chosen && <p className="notice">You are looking at an earlier analysis. <button className="plain" onClick={() => setChosen(null)}>Show the latest</button></p>}
      {chosen && older.isPending && <Loading />}
      {shown?.result && <Results run={shown} hypothesis={project.hypothesis} onOpen={setRecord} />}
      {!runs.length && <div className="empty"><h2>Nothing analysed yet</h2><p>An analysis collects public prices and reviews, then proposes and simulates strategies. It usually takes a few minutes.</p></div>}
      {runs.length > 1 && (
        <section className="card"><h2>Earlier analyses</h2>
          <ul className="rows">{runs.map((r) => (
            <li key={r.id}><span>{moment(r.createdAt)} <span className="tag">{STATUS[r.status]}</span></span>
              {r.finishedAt && <button className="plain" onClick={() => { setChosen(r.id); scrollTo({ top: 0 }); }}>View</button>}</li>))}
          </ul></section>
      )}
      {editing && <Dialog title={`Edit ${project.brand}`} onClose={() => setEditing(false)}>
        <ProjectForm workspace={workspace} project={project} onDone={() => { setEditing(false); void reload(); }} /></Dialog>}
      {record && <Dialog title={record.evidence_id} onClose={() => setRecord(null)}>
        <p className="muted">{sentence(record.source)}, collected {day(record.observed_at)}, relevance {record.relevance.toFixed(2)}</p>
        <p className="record">{record.content}</p></Dialog>}
    </>
  );
}
