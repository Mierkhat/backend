import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

export type JobCycleOutcome = "ok" | "failed";

/** Bounded per-cycle metric. It never includes request headers or payloads. */
export interface JobCycleMetric {
  event: "jobs.cycle";
  outcome: JobCycleOutcome;
  durationMs: number;
  results: { ok: number; failed: number };
}

export interface JobRunnerMetrics {
  cycles: number;
  ok: number;
  failed: number;
  totalDurationMs: number;
  lastDurationMs: number | null;
}

/** Each cycle still uses the database leases in the individual services. */
export interface JobRunnerOptions {
  /** Injectable delay used between rounds; production defaults to a real timer. */
  sleep?: (milliseconds: number) => Promise<void>;
  /** Injectable clock for deterministic cycle latency. */
  now?: () => number;
  /** Receives bounded cycle metrics. Defaults to no reporting. */
  report?: (metric: JobCycleMetric) => void;
}

export function logJobCycle(metric: JobCycleMetric): void {
  console.log(JSON.stringify(metric));
}

export function createJobRunner(
  tasks: (() => Promise<unknown>)[],
  enabled = () => true,
  options: JobRunnerOptions = {},
) {
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const now = options.now ?? Date.now;
  const report = options.report ?? (() => {});
  const metrics: JobRunnerMetrics = {
    cycles: 0,
    ok: 0,
    failed: 0,
    totalDurationMs: 0,
    lastDurationMs: null,
  };
  let active: Promise<void> | undefined;
  let window: Promise<void> | undefined;
  let stopped = false;
  let wake: (() => void) | undefined;
  const canStart = () => !stopped && enabled();
  function runOnce(): Promise<void> {
    if (active) return active;
    if (!canStart()) return Promise.resolve();
    active = (async () => {
      const startedAt = now();
      const results = await Promise.allSettled(
        tasks.map((task) => {
          try {
            return Promise.resolve(task());
          } catch (error) {
            return Promise.reject(error);
          }
        }),
      );
      const elapsed = now() - startedAt;
      const durationMs =
        Number.isFinite(elapsed) && elapsed >= 0 ? Math.round(elapsed) : 0;
      const ok = results.filter((result) => result.status === "fulfilled").length;
      const failedCount = results.length - ok;
      const outcome: JobCycleOutcome = failedCount === 0 ? "ok" : "failed";
      metrics.cycles += 1;
      metrics[outcome] += 1;
      metrics.totalDurationMs += durationMs;
      metrics.lastDurationMs = durationMs;
      try {
        report({
          event: "jobs.cycle",
          outcome,
          durationMs,
          results: { ok, failed: failedCount },
        });
      } catch {
        /* Metrics must never hide a task result or failure. */
      }
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })().finally(() => {
      active = undefined;
    });
    return active;
  }
  function pauseBetweenRounds(): Promise<void> {
    let resume!: () => void;
    const stoppedEarly = new Promise<void>((resolve) => {
      resume = resolve;
    });
    wake = () => {
      wake = undefined;
      resume();
    };
    // Race the injected clock against shutdown so stop() never waits for a
    // pending test clock (or the remainder of the production interval).
    return Promise.race([sleep(15000), stoppedEarly]).finally(() => {
      if (wake) wake = undefined;
    });
  }
  function runWindow(): Promise<void> {
    if (window) return window;
    window = (async () => {
      for (let round = 0; round < 4 && canStart(); round++) {
        if (round) {
          await pauseBetweenRounds();
          if (!canStart()) break;
        }
        await runOnce();
      }
    })().finally(() => {
      window = undefined;
    });
    return window;
  }
  // Shutdown signal: no new round starts after this, a round that already
  // started still runs to the end, and a window sleeping between rounds
  // wakes at once instead of holding shutdown for the rest of the pause.
  function stop(): void {
    if (stopped) return;
    stopped = true;
    wake?.();
  }
  return {
    runOnce,
    runWindow,
    stop,
    getMetrics: (): JobRunnerMetrics => ({ ...metrics }),
    settle: async () => {
      await Promise.allSettled([active, window]);
    },
  };
}

export function registerScheduledJobs(
  app: FastifyInstance,
  secret: string | undefined,
  run: () => Promise<void>,
) {
  app.route({
    method: ["GET", "POST"],
    url: "/v1/internal/run",
    config: { rateLimit: false },
    handler: async (request, reply) => {
      const digest = (value: string) =>
        createHash("sha256").update(value).digest();
      if (
        !secret ||
        !timingSafeEqual(
          digest(request.headers.authorization ?? ""),
          digest("Bearer " + secret),
        )
      )
        return reply.code(401).send({ code: "Unauthorized" });
      await run();
      return { completed: true };
    },
  });
}
