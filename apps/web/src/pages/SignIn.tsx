import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { api } from "../api";
import type { Me } from "../types";
import { Field, Problem } from "../ui";

const values = (form: HTMLFormElement) =>
  Object.fromEntries([...new FormData(form)].filter(([, v]) => v !== "")) as Record<string, string>;

export function SignIn({ inviteToken }: { inviteToken?: string }) {
  const [mode, setMode] = useState<"login" | "register">(inviteToken ? "register" : "login");
  const client = useQueryClient();
  const navigate = useNavigate();
  const options = useQuery({ queryKey: ["options"], queryFn: () => api<{ signup: "open" | "code" | "invite"; demo: boolean }>("/auth/options") });
  const enter = useMutation({
    mutationFn: async ({ path, body }: { path: string; body?: Record<string, string> }) => {
      await api(path, "POST", body);
      if (inviteToken && path === "/auth/login") await api("/invites/accept", "POST", { token: inviteToken });
    },
    onSuccess: async () => {
      await client.resetQueries({ queryKey: ["me"] });
      navigate("/", { replace: true });
    },
  });
  const register = mode === "register";
  const canRegister = !!inviteToken || (options.data && options.data.signup !== "invite");
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = values(e.currentTarget);
    enter.mutate({ path: register ? "/auth/register" : "/auth/login", body: register && inviteToken ? { ...body, inviteToken } : body });
  };
  return (
    <main className="welcome">
      <section>
        <p className="logo"><img src="/icon.svg" alt="" width="30" height="30" />CREWASIS</p>
        <h1>Know what your competitors are doing, and what to do about it.</h1>
        <p className="lead">CREWASIS reads the public prices and reviews of the stores you compete with, proposes concrete strategies and simulates each one. Every conclusion links to the record it came from.</p>
        {options.data?.demo && !inviteToken && (
          <button className="secondary" disabled={enter.isPending} onClick={() => enter.mutate({ path: "/auth/demo" })}>Look around the demo</button>
        )}
      </section>
      <form className="card" onSubmit={submit} key={mode}>
        <h2>{register ? "Create your account" : "Sign in"}</h2>
        {inviteToken && <p>You were invited to a workspace. Use the email address the invitation was made for.</p>}
        {register && <Field label="Your name">{(id) => <input id={id} name="name" required maxLength={80} autoComplete="name" />}</Field>}
        <Field label="Email">{(id) => <input id={id} name="email" type="email" required autoComplete="email" />}</Field>
        <Field label="Password" hint={register ? "At least 10 characters" : undefined}>{(id) =>
          <input id={id} name="password" type="password" required minLength={register ? 10 : 1} maxLength={200} autoComplete={register ? "new-password" : "current-password"} />}</Field>
        {register && !inviteToken && options.data?.signup === "code" &&
          <Field label="Sign-up code">{(id) => <input id={id} name="signupCode" required autoComplete="off" />}</Field>}
        <Problem error={enter.error} />
        <button disabled={enter.isPending}>{enter.isPending ? "One moment…" : register ? "Create account" : "Sign in"}</button>
        {canRegister && (
          <button type="button" className="plain" onClick={() => { enter.reset(); setMode(register ? "login" : "register"); }}>
            {register ? "I already have an account" : "Create an account"}
          </button>
        )}
      </form>
    </main>
  );
}

export function Invite({ me }: { me: Me | null }) {
  const [token] = useState(() => location.hash.slice(1));
  const client = useQueryClient();
  const navigate = useNavigate();
  const accept = useMutation({
    mutationFn: () => api<{ workspaceId: string }>("/invites/accept", "POST", { token }),
    onSuccess: async ({ workspaceId }) => {
      await client.invalidateQueries({ queryKey: ["me"] });
      navigate(`/w/${workspaceId}`, { replace: true });
    },
  });
  if (!me || me.user.demo) return <SignIn inviteToken={token} />;
  return (
    <main className="narrow"><h1>Join the workspace</h1>
      <p>You are signed in as {me.user.email}.</p>
      <Problem error={accept.error} />
      <button onClick={() => accept.mutate()} disabled={accept.isPending}>Accept the invitation</button></main>
  );
}
