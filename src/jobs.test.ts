import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import {
  createJobRunner,
  registerScheduledJobs,
  type JobCycleEvent,
} from "./jobs.js";
afterEach(() => vi.useRealTimers());

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

it("rejects unauthenticated scheduler invocations without running jobs", async () => {
  const app = Fastify(),
    run = vi.fn(async () => {});
  registerScheduledJobs(app, "dedicated-scheduler-capability", run);
  for (const method of ["GET", "POST"] as const) {
    for (const authorization of [
      undefined,
      "Bearer wrong",
      "Bearer dedicated-scheduler-capability-extra",
    ])
      expect(
        (
          await app.inject({
            method,
            url: "/v1/internal/run",
            headers: authorization ? { authorization } : {},
          })
        ).statusCode,
      ).toBe(401);
  }
  expect(run).not.toHaveBeenCalled();
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/v1/internal/run",
        headers: { authorization: "Bearer dedicated-scheduler-capability" },
      })
    ).statusCode,
  ).toBe(200);
  expect(run).toHaveBeenCalledTimes(1);
  await app.close();
});

it("keeps an unconfigured scheduler closed", async () => {
  const app = Fastify(),
    run = vi.fn(async () => {});
  registerScheduledJobs(app, undefined, run);
  expect(
    (await app.inject({ method: "GET", url: "/v1/internal/run" })).statusCode,
  ).toBe(401);
  expect(run).not.toHaveBeenCalled();
  await app.close();
});

it("shares overlapping cycles, resumes after failures, and honors a worker pause", async () => {
  let release!: () => void;
  const task = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  let enabled = true;
  const runner = createJobRunner([task], () => enabled);
  const first = runner.runOnce(),
    second = runner.runOnce();
  expect(task).toHaveBeenCalledTimes(1);
  release();
  await Promise.all([first, second]);
  task.mockRejectedValueOnce(Error("Provider unavailable"));
  await expect(runner.runOnce()).rejects.toThrow("Provider unavailable");
  task.mockResolvedValueOnce(undefined);
  await runner.runOnce();
  enabled = false;
  await runner.runOnce();
  expect(task).toHaveBeenCalledTimes(3);
});

it("bounds background work and shares an active window across requests", async () => {
  vi.useFakeTimers();
  const task = vi.fn(async () => {}),
    runner = createJobRunner([task]);
  const first = runner.runWindow(),
    second = runner.runWindow();
  await vi.runAllTimersAsync();
  await Promise.all([first, second]);
  expect(task).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(60000);
  expect(task).toHaveBeenCalledTimes(4);
});

it("drains the started round after stop and starts no new round", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const task = vi
    .fn<() => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValue(undefined);
  const runner = createJobRunner([task]);
  const first = runner.runWindow(),
    second = runner.runWindow();
  expect(second).toBe(first);
  expect(runner.runOnce()).not.toBe(first);
  expect(task).toHaveBeenCalledTimes(1);
  runner.stop();
  runner.stop();
  let settled = false;
  const settling = runner.settle().then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  release();
  await Promise.all([first, settling]);
  expect(settled).toBe(true);
  await vi.advanceTimersByTimeAsync(60000);
  await runner.runOnce();
  await runner.runWindow();
  expect(task).toHaveBeenCalledTimes(1);
});


it("uses an injected clock to prove four rounds and the exact spacing", async () => {
  const waits: number[] = [];
  const releases: (() => void)[] = [];
  const sleep = vi.fn((milliseconds: number) => {
    waits.push(milliseconds);
    return new Promise<void>((resolve) => releases.push(resolve));
  });
  const task = vi.fn(async () => {});
  const runner = createJobRunner([task], () => true, { sleep });
  const window = runner.runWindow();

  // Round one starts synchronously. Each controlled tick admits exactly one
  // subsequent round, without relying on wall-clock time.
  await flushMicrotasks();
  expect(task).toHaveBeenCalledTimes(1);
  expect(waits).toEqual([15000]);
  releases.shift()!();
  await flushMicrotasks();
  expect(task).toHaveBeenCalledTimes(2);
  expect(waits).toEqual([15000, 15000]);
  releases.shift()!();
  await flushMicrotasks();
  expect(task).toHaveBeenCalledTimes(3);
  releases.shift()!();
  await window;
  expect(task).toHaveBeenCalledTimes(4);
  expect(waits).toEqual([15000, 15000, 15000]);
});

it("shares one controlled window and lets stop interrupt an injected delay", async () => {
  let release!: () => void;
  const sleep = vi.fn(
    () => new Promise<void>((resolve) => { release = resolve; }),
  );
  const task = vi.fn(async () => {});
  const runner = createJobRunner([task], () => true, { sleep });
  const first = runner.runWindow();
  const second = runner.runWindow();
  expect(second).toBe(first);
  await flushMicrotasks();
  expect(task).toHaveBeenCalledTimes(1);
  expect(sleep).toHaveBeenCalledTimes(1);
  runner.stop();
  await first;
  expect(task).toHaveBeenCalledTimes(1);
  // The injected clock may still be pending; it cannot admit another round.
  release();
});

it("logs each task outcome so two concurrent failures remain diagnosable", async () => {
  const events: JobCycleEvent[] = [];
  const runner = createJobRunner(
    [
      { name: "reconcile", run: async () => "done" },
      {
        name: "setup",
        run: async () => {
          throw new Error("private first failure token=secret");
        },
      },
      {
        name: "watches",
        run: async () => {
          throw new Error("private second failure token=secret");
        },
      },
    ],
    () => true,
    { report: (event) => events.push(event) },
  );

  await expect(runner.runOnce()).rejects.toThrow("private first failure");
  expect(events).toEqual([
    {
      event: "jobs.cycle",
      outcome: "failed",
      tasks: [
        { name: "reconcile", outcome: "ok" },
        { name: "setup", outcome: "failed" },
        { name: "watches", outcome: "failed" },
      ],
    },
  ]);
  expect(JSON.stringify(events)).not.toContain("private");
  expect(JSON.stringify(events)).not.toContain("secret");
});

it("bounds and de-duplicates task names without exposing unsafe text", async () => {
  const events: JobCycleEvent[] = [];
  const runner = createJobRunner(
    [
      { name: "reconcile", run: async () => {} },
      {
        name: "reconcile",
        run: async () => {
          throw new Error("failed");
        },
      },
      { name: "invalid name token=secret", run: async () => {} },
      { name: "a".repeat(100), run: async () => {} },
    ],
    () => true,
    { report: (event) => events.push(event) },
  );

  await expect(runner.runOnce()).rejects.toThrow("failed");
  expect(events).toHaveLength(1);
  expect(events[0]!.tasks).toEqual([
    { name: "reconcile", outcome: "ok" },
    { name: "reconcile-2", outcome: "failed" },
    { name: "task-3", outcome: "ok" },
    { name: "a".repeat(48), outcome: "ok" },
  ]);
  for (const task of events[0]!.tasks) {
    expect(task.name.length).toBeLessThanOrEqual(48);
    expect(task.name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  }
  expect(JSON.stringify(events)).not.toContain("secret");
});

it("reports one bounded outcome cycle for overlapping single-flight runs", async () => {
  const events: JobCycleEvent[] = [];
  let release!: () => void;
  let calls = 0;
  const runner = createJobRunner(
    [
      {
        name: "reconcile",
        run: () => {
          calls++;
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      },
    ],
    () => true,
    { report: (event) => events.push(event) },
  );

  const first = runner.runOnce();
  const second = runner.runOnce();
  expect(second).toBe(first);
  expect(calls).toBe(1);
  expect(events).toHaveLength(0);
  release();
  await Promise.all([first, second]);
  expect(events).toEqual([
    {
      event: "jobs.cycle",
      outcome: "ok",
      tasks: [{ name: "reconcile", outcome: "ok" }],
    },
  ]);
});
