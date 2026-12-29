export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

let refreshing: Promise<boolean> | null = null;
/** One refresh at a time, shared by every request that needs it. */
const refresh = () => (refreshing ??= fetch("/api/auth/refresh", { method: "POST" })
  .then((r) => r.ok, () => false).finally(() => { refreshing = null; }));

export async function api<T = void>(path: string, method = "GET", body?: unknown): Promise<T> {
  const send = () => fetch(`/api${path}`, {
    method, ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
  let res: Response;
  try {
    res = await send();
    if (res.status === 401 && !path.startsWith("/auth/") && (await refresh())) res = await send();
  } catch {
    throw new ApiError(0, "offline", "The server could not be reached. Check your connection and try again.");
  }
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as (T & { code?: string; message?: string }) | null;
  if (!res.ok || !data) {
    throw new ApiError(res.status, data?.code ?? "unknown", data?.message ?? "Something went wrong. Please try again.");
  }
  return data;
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong.");
