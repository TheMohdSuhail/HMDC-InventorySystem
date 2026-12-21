"use client";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Background saving for the sale entry screen.
 *
 * Every scan goes into an outbox kept in localStorage, so the cursor never waits
 * for the network. Whatever is waiting is sent together, in order, as one batch;
 * scans made meanwhile form the next batch. Network or
 * server errors are retried until they succeed (each scan carries a request key,
 * so a retry is never counted twice). Scans the server rejects (unknown product,
 * not enough stock, duplicate order ID…) move to a "not saved" list that stays
 * until the user retries or removes them. Nothing is dropped silently, even if
 * the page is closed or reloaded.
 */

export type CheckJob = { id: string; kind: "check"; entry: string; orderNo: string; at: number };
export type ScanJob = {
  id: string;
  kind: "scan";
  entry: string;
  orderNo: string;
  ownerId: string;
  code: string;
  quantity: string;
  at: number;
};
export type Job = CheckJob | ScanJob;
export type Failed = ScanJob & { error: string };
type Box = { jobs: Job[]; failed: Failed[]; blocked: Record<string, string>; beat: number };

/** Thrown for answers that will not change on retry. */
class Rejected extends Error {}

const PREFIX = "sales-outbox:";
const STALE_MS = 15000;
/** Most jobs sent at once; the server accepts no more than this. */
const MAX_BATCH = 50;
/** Give up on an answer after this long and send again (safe: jobs carry request keys). */
const TIMEOUT_MS = 45000;
type JobResult = {
  id: string;
  error?: string;
  duplicate?: boolean;
  product?: { id: string; name: string };
};

function read(key: string): Box | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as Box) : null;
  } catch {
    return null;
  }
}

async function send(url: string, body: unknown) {
  let r: Response;
  try {
    r = await fetch(url, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(
      (e as Error).name === "TimeoutError" ? "Server is not answering — will retry" : "No connection — will retry",
    );
  }
  if (r.status === 401) {
    location.assign("/login");
    throw new Error("Please log in — scans are kept and will save after login");
  }
  const result = await r.json().catch(() => null);
  if (r.ok && result) return result;
  const message = (result as { error?: string } | null)?.error || `Server error ${r.status}`;
  // 4xx (except timeouts / rate limits) means the scan itself is wrong.
  if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) throw new Rejected(message);
  throw new Error(message);
}

export type Handlers<Order> = {
  /** `order` is missing if the order got another ID after the scan was saved. */
  saved: (job: ScanJob, result: { order?: Order; product: { id: string; name: string } }) => void;
  rejected: (job: Job, error: string) => void;
  duplicate: (job: CheckJob, order?: Order) => void;
  idle: () => void;
};

export function useSalesOutbox<Order>(userId: string, handlers: Handlers<Order>) {
  const key = useRef("");
  const box = useRef<Box>({ jobs: [], failed: [], blocked: {}, beat: 0 });
  const [jobs, setJobs] = useState<Job[]>([]);
  const [failed, setFailed] = useState<Failed[]>([]);
  const [problem, setProblem] = useState("");
  const running = useRef(false);
  // Bumped on every mount/unmount so a loop from an earlier mount stops touching the outbox.
  const gen = useRef(0);
  const wake = useRef<() => void>(() => {});
  const on = useRef(handlers);
  on.current = handlers;

  const persist = useCallback(() => {
    box.current.beat = Date.now();
    setJobs([...box.current.jobs]);
    setFailed([...box.current.failed]);
    try {
      localStorage.setItem(key.current, JSON.stringify(box.current));
    } catch {
      // Storage full or blocked: the in-memory queue still works for this tab.
    }
  }, []);

  const pump = useCallback(async () => {
    if (running.current || !key.current) return;
    running.current = true;
    const g = gen.current;
    const b = box.current;
    const live = () => g === gen.current;
    let delay = 1000;
    let limit = MAX_BATCH;
    const finish = (done: Job[]) => {
      const ids = new Set(done.map((x) => x.id));
      b.jobs = b.jobs.filter((x) => !ids.has(x.id));
    };
    const reject = (job: Job, message: string) => {
      if (job.kind === "scan") b.failed.push({ ...job, error: message });
      // A bad order ID check blocks the scans that follow it.
      else b.blocked[job.entry] = message;
    };
    try {
      while (live() && b.jobs.length) {
        // Scans of an order ID that was refused earlier are not sent at all.
        const refused = b.jobs.filter((x) => x.kind === "scan" && b.blocked[x.entry]);
        if (refused.length) {
          finish(refused);
          for (const job of refused) reject(job, b.blocked[job.entry]);
          persist();
          for (const job of refused) on.current.rejected(job, b.blocked[job.entry]);
          continue;
        }
        const batch = b.jobs.slice(0, limit);
        try {
          const { results, orders } = (await send("/api/orders", { action: "scans", jobs: batch })) as {
            results: JobResult[];
            orders: Record<string, Order | undefined>;
          };
          if (!live()) return;
          const byId = new Map(results.map((r) => [r.id, r]));
          // Update the outbox first and tell the screen after, so an error there cannot lose or repeat a scan.
          finish(batch.filter((x) => byId.has(x.id)));
          for (const job of batch) {
            const r = byId.get(job.id);
            if (r?.error) reject(job, r.error);
            else if (r?.duplicate)
              b.blocked[job.entry] =
                `Duplicate order ID ${job.orderNo} — it was already saved, so this scan was not added`;
          }
          delay = 1000;
          limit = MAX_BATCH;
          setProblem("");
          persist();
          for (const job of batch) {
            const r = byId.get(job.id);
            if (!r) continue;
            if (r.error) on.current.rejected(job, r.error);
            else if (job.kind === "check") {
              if (r.duplicate) on.current.duplicate(job, orders[job.orderNo]);
            } else if (r.product) on.current.saved(job, { order: orders[job.orderNo], product: r.product });
          }
        } catch (e) {
          if (!live()) return;
          const message = (e as Error).message;
          if (e instanceof Rejected) {
            // The whole batch was refused: send jobs singly to find the one at fault.
            if (batch.length > 1) {
              limit = 1;
              continue;
            }
            finish(batch);
            reject(batch[0], message);
            persist();
            on.current.rejected(batch[0], message);
            continue;
          }
          // Network or server trouble: keep the jobs and try again shortly, with fewer at once.
          limit = Math.max(1, Math.ceil(limit / 2));
          setProblem(message);
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, delay);
            wake.current = () => {
              clearTimeout(t);
              resolve();
            };
          });
          delay = Math.min(delay * 2, 15000);
        }
      }
      if (!live()) return;
      // Forget blocked entries once nothing waits on them.
      b.blocked = {};
      persist();
      on.current.idle();
    } finally {
      if (live()) running.current = false;
    }
  }, [persist]);

  // Load this tab's outbox and adopt outboxes left by closed tabs or a reload.
  useEffect(() => {
    const g = ++gen.current;
    running.current = false;
    const b: Box = { jobs: [], failed: [], blocked: {}, beat: 0 };
    box.current = b;
    const myKey = `${PREFIX}${userId}:${crypto.randomUUID()}`;
    key.current = myKey;
    /** Takes over outboxes whose tab was closed or reloaded. Returns true if it found work. */
    const adopt = () => {
      let found = false;
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (!k?.startsWith(`${PREFIX}${userId}:`) || k === myKey) continue;
          const other = read(k);
          if (other && Date.now() - other.beat < STALE_MS) continue; // another open tab owns it
          if (other) {
            // A job can sit in two left-over outboxes; keep one copy.
            const ids = new Set([...b.jobs, ...b.failed].map((j) => j.id));
            const jobs = other.jobs.filter((j) => !ids.has(j.id));
            const failed = other.failed.filter((j) => !ids.has(j.id));
            b.jobs.push(...jobs);
            b.failed.push(...failed);
            Object.assign(b.blocked, other.blocked);
            found ||= jobs.length > 0 || failed.length > 0;
          }
          localStorage.removeItem(k);
        }
      } catch {
        // Storage unavailable: nothing to adopt.
      }
      if (found) {
        // Oldest scans first. Jobs being sent right now are removed by ID, so order does not matter to them.
        b.jobs.sort((x, y) => x.at - y.at);
      }
      return found;
    };
    adopt();
    persist();
    void pump();
    const beat = setInterval(() => {
      if (adopt()) {
        persist();
        void pump();
        return;
      }
      b.beat = Date.now();
      try {
        localStorage.setItem(myKey, JSON.stringify(b));
      } catch {}
    }, 5000);
    // On reload or tab close, mark this outbox as left behind so the next page takes it at once.
    const leave = () => {
      try {
        if (b.jobs.length || b.failed.length) localStorage.setItem(myKey, JSON.stringify({ ...b, beat: 0 }));
        else localStorage.removeItem(myKey);
      } catch {}
    };
    window.addEventListener("pagehide", leave);
    const online = () => wake.current();
    window.addEventListener("online", online);
    return () => {
      clearInterval(beat);
      window.removeEventListener("online", online);
      window.removeEventListener("pagehide", leave);
      // Reading the live counter here is the point: it stops this mount's loop.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (gen.current === g) gen.current++;
      wake.current();
      // Leave unfinished work behind as stale so the next mount adopts it.
      try {
        if (b.jobs.length || b.failed.length) {
          b.beat = 0;
          localStorage.setItem(myKey, JSON.stringify(b));
        } else localStorage.removeItem(myKey);
      } catch {}
    };
  }, [userId, persist, pump]);

  // Warn before closing while scans are still on their way.
  useEffect(() => {
    if (!jobs.length) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [jobs.length]);

  const add = useCallback(
    (job: Omit<CheckJob, "id" | "at"> | Omit<ScanJob, "id" | "at">) => {
      box.current.jobs.push({ ...job, id: crypto.randomUUID(), at: Date.now() } as Job);
      persist();
      void pump();
    },
    [persist, pump],
  );
  const retry = useCallback(
    (id: string) => {
      const f = box.current.failed.find((x) => x.id === id);
      if (!f) return;
      box.current.failed = box.current.failed.filter((x) => x.id !== id);
      delete box.current.blocked[f.entry];
      // Same request key: if it was in fact saved, the server will not add it again.
      const { error: _error, ...job } = f;
      void _error;
      box.current.jobs.push({ ...job, at: Date.now() });
      persist();
      void pump();
    },
    [persist, pump],
  );
  const remove = useCallback(
    (id: string) => {
      box.current.failed = box.current.failed.filter((x) => x.id !== id);
      persist();
    },
    [persist],
  );
  const retryNow = useCallback(() => wake.current(), []);

  return { jobs, failed, problem, add, retry, remove, retryNow };
}
