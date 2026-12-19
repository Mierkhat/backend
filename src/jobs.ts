import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

export interface NamedJobTask {
  name: string;
  run: () => Promise<unknown>;
}

export type JobTask = (() => Promise<unknown>) | NamedJobTask;
export type JobTaskOutcome = "ok" | "failed";

export interface JobTaskResult {
  name: string;
  outcome: JobTaskOutcome;
}

export interface JobCycleEvent {
  event: "jobs.cycle";
  outcome: JobTaskOutcome;
  tasks: JobTaskResult[];
}

/** Each cycle still uses the database leases in the individual services. */
export interface JobRunnerOptions {
  /** Injectable delay used between rounds; production defaults to a real timer. */
  sleep?: (milliseconds: number) => Promise<void>;
  /** Receives one bounded outcome event per cycle. Defaults to no reporting. */
  report?: (event: JobCycleEvent) => void;
}

const MAX_TASK_NAME_LENGTH = 48;

function taskBaseName(task: JobTask, index: number): string {
  const raw = typeof task === "function" ? task.name : task.name;
  return typeof raw === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)
    ? raw.slice(0, MAX_TASK_NAME_LENGTH)
    : `task-${index + 1}`;
}

function boundedTaskNames(tasks: JobTask[]): string[] {
  const seen = new Map<string, number>();
  return tasks.map((task, index) => {
    const base = taskBaseName(task, index);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    if (count === 0) return base;
    const suffix = `-${count + 1}`;
    return base.slice(0, MAX_TASK_NAME_LENGTH - suffix.length) + suffix;
  });
}

/** Logs only bounded task names and outcomes, never error text or request data. */
export function logJobCycle({ event, outcome, tasks }: JobCycleEvent): void {
  console.log(JSON.stringify({ event, outcome, tasks }));
}

export function createJobRunner(
  tasks: JobTask[],
  enabled = () => true,
  options: JobRunnerOptions = {},
) {
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const report = options.report ?? (() => {});
  const names = boundedTaskNames(tasks);
  const entries = tasks.map((task, index) => ({
    name: names[index]!,
    run: typeof task === "function" ? task : task.run,
  }));
  let active: Promise<void> | undefined;
  let window: Promise<void> | undefined;
  let stopped = false;
  let wake: (() => void) | undefined;
  const canStart = () => !stopped && enabled();
  function runOnce(): Promise<void> {
    if (active) return active;
    if (!canStart()) return Promise.resolve();
    active = (async () => {
      const results = await Promise.allSettled(
        entries.map((entry) => {
          try {
            return Promise.resolve(entry.run());
          } catch (error) {
            return Promise.reject(error);
          }
        }),
      );
      const tasks = entries.map((entry, index): JobTaskResult => ({
        name: entry.name,
        outcome: results[index]?.status === "fulfilled" ? "ok" : "failed",
      }));
      const outcome: JobTaskOutcome = tasks.every(
        (task) => task.outcome === "ok",
      )
        ? "ok"
        : "failed";
      try {
        report({ event: "jobs.cycle", outcome, tasks });
      } catch {
        /* Reporting must never hide a task result or failure. */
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
