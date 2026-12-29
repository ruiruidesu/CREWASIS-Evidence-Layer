import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Navigate, NavLink, Route, Routes, useNavigate, useParams } from "react-router";
import { ApiError, api } from "./api";
import { Invite, SignIn } from "./pages/SignIn";
import { ProjectPage } from "./pages/ProjectPage";
import { Projects } from "./pages/Projects";
import { TeamPage } from "./pages/Team";
import type { Me } from "./types";
import { Loading, Problem } from "./ui";
import "./style.css";

function Shell({ me }: { me: Me }) {
  const { workspaceId } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const signOut = useMutation({
    mutationFn: () => api("/auth/logout", "POST"),
    onSuccess: () => { client.clear(); navigate("/"); },
  });
  const workspace = me.workspaces.find((w) => w.id === workspaceId);
  if (!workspace) return <Navigate to={`/w/${me.workspaces[0]!.id}`} replace />;
  return (
    <>
      <header className="top">
        <Link to={`/w/${workspace.id}`} className="logo"><img src="/icon.svg" alt="" width="26" height="26" />CREWASIS</Link>
        <select aria-label="Workspace" value={workspace.id} onChange={(e) => navigate(`/w/${e.target.value}`)}>
          {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        <nav>
          <NavLink to={`/w/${workspace.id}`} end>Projects</NavLink>
          {workspace.role === "owner" && <NavLink to={`/w/${workspace.id}/team`}>Team</NavLink>}
        </nav>
        <span className="who">{me.user.name}<span className="tag">{workspace.role}</span></span>
        <button className="plain" onClick={() => signOut.mutate()}>{me.user.demo ? "Leave demo" : "Sign out"}</button>
      </header>
      {me.user.demo && <p className="banner">You are looking at a read-only demo with real data collected in September 2026.</p>}
      <main key={workspace.id}>
        <Problem error={signOut.error} />
        <Routes>
          <Route index element={<Projects workspace={workspace} />} />
          <Route path="p/:projectId" element={<ProjectPage workspace={workspace} />} />
          {workspace.role === "owner" && <Route path="team" element={<TeamPage workspace={workspace} me={me} />} />}
          <Route path="*" element={<p>This page does not exist. <Link to={`/w/${workspace.id}`}>Go to your projects</Link></p>} />
        </Routes>
      </main>
    </>
  );
}

function NoWorkspace() {
  const client = useQueryClient();
  const create = useMutation({
    mutationFn: () => api("/workspaces", "POST", { name: "My workspace" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["me"] }),
  });
  return (
    <main className="narrow"><h1>You are not in any workspace</h1>
      <p>Ask an owner for an invitation, or create a workspace of your own.</p>
      <Problem error={create.error} />
      <button onClick={() => create.mutate()} disabled={create.isPending}>Create a workspace</button></main>
  );
}

function App() {
  const me = useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/me") });
  if (me.isPending) return <main><Loading /></main>;
  const signedOut = me.error instanceof ApiError && me.error.status === 401;
  if (me.error && !signedOut) return <main className="narrow"><Problem error={me.error} /><button onClick={() => me.refetch()}>Try again</button></main>;
  const user = me.data && !signedOut ? me.data : null;
  return (
    <Routes>
      <Route path="/invite" element={<Invite me={user} />} />
      {!user ? <Route path="*" element={<SignIn />} />
        : !user.workspaces.length ? <Route path="*" element={<NoWorkspace />} />
        : <>
            <Route path="/w/:workspaceId/*" element={<Shell me={user} />} />
            <Route path="*" element={<Navigate to={`/w/${user.workspaces[0]!.id}`} replace />} />
          </>}
    </Routes>
  );
}

const client = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, retry: (n, err) => n < 2 && !(err instanceof ApiError && err.status >= 400 && err.status < 500) } },
});
createRoot(document.getElementById("root")!).render(
  <StrictMode><QueryClientProvider client={client}><BrowserRouter><App /></BrowserRouter></QueryClientProvider></StrictMode>,
);
