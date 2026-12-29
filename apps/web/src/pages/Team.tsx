import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api } from "../api";
import { day, moment } from "../format";
import type { Me, Role, Team, Workspace } from "../types";
import { Field, Loading, Problem } from "../ui";

const ROLES: Record<Role, string> = {
  viewer: "Viewer: can read", analyst: "Analyst: can edit projects and run analyses", owner: "Owner: can also manage people and delete",
};
const options = Object.entries(ROLES).map(([value, label]) => <option key={value} value={value}>{label}</option>);

export function TeamPage({ workspace, me }: { workspace: Workspace; me: Me }) {
  const base = `/workspaces/${workspace.id}`;
  const client = useQueryClient();
  const [copied, setCopied] = useState(false);
  const team = useQuery({ queryKey: ["team", workspace.id], queryFn: () => api<Team>(`${base}/members`) });
  const reload = () => client.invalidateQueries({ queryKey: ["team", workspace.id] });
  const invite = useMutation({ mutationFn: (body: object) => api<{ link: string }>(`${base}/invites`, "POST", body), onSuccess: () => { setCopied(false); void reload(); } });
  const change = useMutation({ mutationFn: ([path, method, body]: [string, string, object?]) => api(`${base}${path}`, method, body), onSettled: reload });
  const submit = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); invite.mutate(Object.fromEntries(new FormData(e.currentTarget))); };
  return (
    <>
      <h1>Team</h1>
      <Problem error={team.error ?? change.error} />
      {team.isPending && <Loading />}
      {team.data && <>
        <section className="card">
          <h2>People</h2>
          <ul className="rows">{team.data.members.map((m) => (
            <li key={m.userId}>
              <span><strong>{m.name}</strong><br /><span className="muted">{m.email}</span></span>
              {m.userId === me.user.id ? <span className="muted">You, {m.role}</span> : <>
                <select aria-label={`Role of ${m.name}`} value={m.role} disabled={change.isPending}
                  onChange={(e) => change.mutate([`/members/${m.userId}`, "PATCH", { role: e.target.value }])}>{options}</select>
                <button className="plain danger" disabled={change.isPending}
                  onClick={() => { if (confirm(`Remove ${m.name} from this workspace?`)) change.mutate([`/members/${m.userId}`, "DELETE"]); }}>Remove</button>
              </>}
            </li>))}
            {team.data.invites.map((i) => (
              <li key={i.id}><span>{i.email}<br /><span className="muted">Invited as {i.role}, valid until {day(i.expiresAt)}</span></span>
                <button className="plain danger" onClick={() => change.mutate([`/invites/${i.id}`, "DELETE"])}>Cancel</button></li>))}
          </ul>
        </section>
        <form className="card" onSubmit={submit}>
          <h2>Invite someone</h2>
          <Field label="Email">{(id) => <input id={id} name="email" type="email" required />}</Field>
          <Field label="Role">{(id) => <select id={id} name="role">{options}</select>}</Field>
          <Problem error={invite.error} />
          <button disabled={invite.isPending}>Create invitation link</button>
          {invite.data && (
            <div className="notice"><p>Send this link to them. It works once, for 7 days, and is only shown now.</p>
              <input readOnly aria-label="Invitation link" value={invite.data.link} onFocus={(e) => e.target.select()} />
              <button type="button" className="secondary" onClick={() => navigator.clipboard.writeText(invite.data.link).then(() => setCopied(true), () => {})}>{copied ? "Copied" : "Copy"}</button></div>
          )}
        </form>
        <section className="card"><h2>Recent activity</h2>
          {team.data.audit.length ? <ul className="log">{team.data.audit.map((a) => <li key={a.id}><time>{moment(a.at)}</time> {a.who} {a.action}{a.detail && `: ${a.detail}`}</li>)}</ul> : <p className="muted">Nothing yet.</p>}
        </section>
      </>}
    </>
  );
}
