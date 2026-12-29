import type { Request, Response } from "express";
import type { Redis } from "ioredis";
import type { ObjectId } from "mongodb";
import type { Run } from "./db.js";
import { runChannel } from "./queue.js";
import type { WorkspaceScope } from "./scope.js";

const HEARTBEAT_MS = 20_000;
/** The browser reconnects by itself, which checks its access again. */
const MAX_STREAM_MS = 10 * 60_000;

/** Fans Redis notifications out to the browsers watching a run, over one connection. */
export class RunEvents {
  private listeners = new Map<string, Set<() => void>>();

  constructor(private subscriber: Redis) {
    subscriber.on("message", (channel: string) => this.listeners.get(channel)?.forEach((notify) => notify()));
  }

  private async watch(channel: string, notify: () => void): Promise<() => void> {
    const set = this.listeners.get(channel) ?? new Set();
    this.listeners.set(channel, set.add(notify));
    await this.subscriber.subscribe(channel);
    return () => {
      set.delete(notify);
      if (set.size || this.listeners.get(channel) !== set) return;
      this.listeners.delete(channel);
      this.subscriber.unsubscribe(channel).catch(() => {});
    };
  }

  /** Streams the run's state. The database is read on every change, so a missed or repeated notice does no harm. */
  async stream(req: Request, res: Response, scope: WorkspaceScope, runId: ObjectId, view: (run: Run) => unknown): Promise<void> {
    await scope.run(runId);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
    res.write("retry: 3000\n\n");

    let closed = false, sending = false, again = false;
    let stop: (() => void) | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(limit);
      stop?.();
      res.end();
    };
    const send = async () => {
      if (closed) return;
      if (sending) { again = true; return; }
      sending = true;
      try {
        do {
          again = false;
          const run = await scope.run(runId);
          if (closed) return;
          res.write(`data: ${JSON.stringify(view(run))}\n\n`);
          if (run.finishedAt) return close();
        } while (again);
      } catch {
        close();
      } finally {
        sending = false;
      }
    };
    // The regular re-read covers a notice lost while Redis was reconnecting.
    const heartbeat = setInterval(() => void send(), HEARTBEAT_MS);
    const limit = setTimeout(close, MAX_STREAM_MS);
    req.on("close", close);
    stop = await this.watch(runChannel(runId.toHexString()), () => void send());
    if (closed) return stop();
    await send();
  }
}
