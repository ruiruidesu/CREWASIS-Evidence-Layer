import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { api } from "../api";
import { day, domain, sentence, words } from "../format";
import { TREND_STAGES, type Peer, type Project, type Workspace } from "../types";
import { Dialog, Field, Loading, Problem } from "../ui";

const EMPTY: Peer = { competitor: "", websiteUrl: "", reason: "" };

/** Creates a project, or edits one when `project` is given. */
export function ProjectForm({ workspace, project, onDone }: { workspace: Workspace; project?: Project; onDone: (p: Project) => void }) {
  const [peers, setPeers] = useState<Peer[]>(project?.peers.map((p) => ({ ...p, websiteUrl: p.websiteUrl && domain(p.websiteUrl) })) ?? [EMPTY, EMPTY]);
  const save = useMutation({
    mutationFn: (body: object) => project
      ? api<{ project: Project }>(`/workspaces/${workspace.id}/projects/${project.id}`, "PATCH", body)
      : api<{ project: Project }>(`/workspaces/${workspace.id}/projects`, "POST", body),
    onSuccess: (r) => onDone(r.project),
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    save.mutate({
      ...(!project && { brand: f.get("brand") }), category: f.get("category"), websiteUrl: f.get("websiteUrl"), hypothesis: f.get("hypothesis"),
      trendStage: f.get("trendStage") || null,
      peers: peers.filter((p) => p.competitor.trim()).map((p) => ({ ...p, websiteUrl: p.websiteUrl?.trim() || null })),
    });
  };
  const set = (i: number, change: Partial<Peer>) => setPeers(peers.map((p, k) => (k === i ? { ...p, ...change } : p)));
  return (
    <form onSubmit={submit}>
      {!project && <Field label="Your brand">{(id) => <input id={id} name="brand" required maxLength={80} />}</Field>}
      <Field label="What you sell">{(id) => <input id={id} name="category" required maxLength={120} defaultValue={project?.category} placeholder="Minimalist wallets" />}</Field>
      <Field label="Your store's website">{(id) => <input id={id} name="websiteUrl" required defaultValue={project && domain(project.websiteUrl)} placeholder="example.com" />}</Field>
      <Field label="An idea you want tested (optional)">{(id) => <textarea id={id} name="hypothesis" rows={2} maxLength={600} defaultValue={project?.hypothesis} placeholder="Lead with durability instead of materials" />}</Field>
      <Field label="Where is this market heading? (optional)" hint="Your own judgement. It is shown with the results and does not change any number.">{(id) =>
        <select id={id} name="trendStage" defaultValue={project?.trendStage ?? ""}>
          <option value="">Not sure</option>{TREND_STAGES.map((s) => <option key={s} value={s}>{sentence(s)}</option>)}
        </select>}</Field>
      <fieldset>
        <legend>Competitors (up to 3)</legend>
        <p className="muted">Prices and reviews can be read from Shopify stores that use Judge.me, Stamped.io or Loox.</p>
        {peers.map((p, i) => (
          <div className="peer" key={i}>
            <input aria-label={`Competitor ${i + 1} name`} placeholder="Name" maxLength={80} value={p.competitor} onChange={(e) => set(i, { competitor: e.target.value })} />
            <input aria-label={`Competitor ${i + 1} website`} placeholder="Website" value={p.websiteUrl ?? ""} onChange={(e) => set(i, { websiteUrl: e.target.value })} />
            <input aria-label={`Competitor ${i + 1} reason`} placeholder="Why they are comparable" maxLength={300} required={!!p.competitor.trim()} value={p.reason} onChange={(e) => set(i, { reason: e.target.value })} />
            <button type="button" className="plain" aria-label={`Remove competitor ${i + 1}`} onClick={() => setPeers(peers.filter((_, k) => k !== i))}>✕</button>
          </div>
        ))}
        {peers.length < 3 && <button type="button" className="plain" onClick={() => setPeers([...peers, EMPTY])}>+ Add a competitor</button>}
      </fieldset>
      {project && <p className="muted">Changing a website or competitor clears the collected evidence. Finished analyses are kept.</p>}
      <Problem error={save.error} />
      <button disabled={save.isPending}>{project ? "Save" : "Create project"}</button>
    </form>
  );
}

export function Projects({ workspace }: { workspace: Workspace }) {
  const [adding, setAdding] = useState(false);
  const navigate = useNavigate();
  const client = useQueryClient();
  const list = useQuery({ queryKey: ["projects", workspace.id], queryFn: () => api<{ projects: Project[] }>(`/workspaces/${workspace.id}/projects`) });
  const open = (p: Project) => { void client.invalidateQueries({ queryKey: ["projects", workspace.id] }); navigate(`/w/${workspace.id}/p/${p.id}`); };
  const sample = useMutation({
    mutationFn: () => api<{ project: Project }>(`/workspaces/${workspace.id}/projects/sample`, "POST"), onSuccess: (r) => open(r.project),
  });
  const canEdit = workspace.role !== "viewer";
  return (
    <>
      <div className="title"><h1>Projects</h1>{canEdit && <button onClick={() => setAdding(true)}>New project</button>}</div>
      <Problem error={list.error ?? sample.error} />
      {list.isPending && <Loading />}
      {list.data?.projects.length === 0 && (
        <div className="empty">
          <h2>No projects yet</h2>
          <p>A project is one brand and the competitors you want to compare it with.</p>
          {canEdit && <button className="secondary" onClick={() => sample.mutate()} disabled={sample.isPending}>{sample.isPending ? "Adding…" : "Add a sample project"}</button>}
        </div>
      )}
      <ul className="grid">
        {list.data?.projects.map((p) => (
          <li key={p.id}><Link className="card" to={`/w/${workspace.id}/p/${p.id}`}>
            <h2>{p.brand}</h2><p>{p.category}</p>
            <p className="muted">{p.peers.length ? `vs ${p.peers.map((x) => words(x.competitor)).join(", ")}` : "No competitors yet"}</p>
            <p className="muted">Added {day(p.createdAt)}</p>
          </Link></li>
        ))}
      </ul>
      {adding && <Dialog title="New project" onClose={() => setAdding(false)}><ProjectForm workspace={workspace} onDone={open} /></Dialog>}
    </>
  );
}
