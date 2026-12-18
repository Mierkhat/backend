import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

/** Each cycle still uses the database leases in the individual services. */
export interface JobRunnerOptions {
  /** Injectable delay used between rounds; production defaults to a real timer. */
  sleep?: (milliseconds: number) => Promise<void>;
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
  let active: Promise<void> | undefined;
  let window: Promise<void> | undefined;
  let stopped = false;
  let wake: (() => void) | undefined;
  const canStart = () => !stopped && enabled();
  function runOnce(): Promise<void> {
    if (active) return active;
    if (!canStart()) return Promise.resolve();
    active = (async () => {
      const results = await Promise.allSettled(tasks.map((task) => task()));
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
