import { expect, it, vi } from "vitest";
import type { DeploymentBundle } from "@mierkhat/sdk";
import type { Providers } from "./providers.js";
import type { AttemptRow } from "./store.js";
import {
  observeOne,
  reconciliationDiagnosticsChannel,
  reconcileOne,
  type ReconciliationEvent,
} from "./worker.js";

const hash = "a".repeat(64);
const bundle = { environment: "testnet", epoch: "e1" } as DeploymentBundle;

function setup(row: Partial<AttemptRow> | undefined) {
  const store = {
    getAttempt: vi.fn().mockResolvedValue(row),
    claim: vi.fn(),
    record: vi.fn(),
    update: vi.fn(),
  };
  const run = vi.fn().mockRejectedValue(new Error("ProvidersUnavailable"));
  const observe = () =>
    observeOne(store, { run } as unknown as Providers, [bundle], "testnet", hash);
  return { store, run, observe };
}

it.each(["pending", "succeeded"])(
  "reports an unavailable provider and leaves the %s row alone",
  async (state) => {
    const { store, observe } = setup({ epoch: "e1", state });
    expect(await observe()).toMatchObject({
      tracked: true,
      storedState: state,
      observed: { state: "unknown" },
    });
    expect(store.claim).not.toHaveBeenCalled();
    expect(store.record).not.toHaveBeenCalled();
    expect(store.update).not.toHaveBeenCalled();
  },
);

it("does not query a provider for an untracked hash", async () => {
  const { run, observe } = setup(undefined);
  expect(await observe()).toMatchObject({ tracked: false, storedState: null });
  expect(run).not.toHaveBeenCalled();
});

it("reports admission age and no last attempt for a never-retried hash", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T12:05:00.000Z"));
  try {
    const { observe } = setup({
      epoch: "e1",
      state: "recorded",
      version: "0",
      created_at: new Date("2026-12-18T12:00:00.000Z"),
      observation: null,
    });

    expect(await observe()).toMatchObject({
      reconciliation: {
        firstAdmittedAt: "2026-12-18T12:00:00.000Z",
        lastAttemptAt: null,
        ageSinceAdmissionMs: 300_000,
        ageSinceLastAttemptMs: null,
      },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("reports age since admission and the most recent persisted observation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T12:10:00.000Z"));
  try {
    const { observe } = setup({
      epoch: "e1",
      state: "unknown",
      version: "3",
      created_at: new Date("2026-12-18T12:00:00.000Z"),
      observation: {
        hash,
        state: "unknown",
        observedAt: "2026-12-18T12:09:00.000Z",
      },
    });

    expect(await observe()).toMatchObject({
      reconciliation: {
        firstAdmittedAt: "2026-12-18T12:00:00.000Z",
        lastAttemptAt: "2026-12-18T12:09:00.000Z",
        ageSinceAdmissionMs: 600_000,
        ageSinceLastAttemptMs: 60_000,
      },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("records an unavailable observation as unknown for the same pending hash", async () => {
  const row = {
    environment: "testnet",
    tx_hash: hash,
    epoch: "e1",
    state: "pending",
    version: "3",
  } as AttemptRow;
  const store = {
    claim: vi.fn().mockResolvedValue(row),
    renewLease: vi.fn().mockResolvedValue(true),
    record: vi.fn(),
    update: vi.fn().mockResolvedValue(true),
  };
  const run = vi.fn().mockRejectedValue(new Error("ProvidersUnavailable"));

  await expect(
    reconcileOne(store as never, { run } as unknown as Providers, [bundle]),
  ).resolves.toBe(true);

  expect(store.update).toHaveBeenCalledTimes(1);
  expect(store.update).toHaveBeenCalledWith(
    row,
    expect.objectContaining({ hash, state: "unknown" }),
    expect.any(String),
  );
  expect(store.record).not.toHaveBeenCalled();
});

it("keeps a pending observation on the claimed row instead of a new attempt", async () => {
  const row = {
    environment: "testnet",
    tx_hash: hash,
    epoch: "e1",
    state: "recorded",
    version: "0",
  } as AttemptRow;
  const store = {
    claim: vi.fn().mockResolvedValue(row),
    renewLease: vi.fn().mockResolvedValue(true),
    record: vi.fn(),
    update: vi.fn().mockResolvedValue(true),
  };
  const run = vi.fn().mockResolvedValue({
    hash,
    state: "pending",
    rawStatus: "PENDING",
    observedAt: new Date().toISOString(),
  });

  await expect(
    reconcileOne(store as never, { run } as unknown as Providers, [bundle]),
  ).resolves.toBe(true);

  expect(store.update).toHaveBeenCalledWith(
    row,
    expect.objectContaining({ hash, state: "pending" }),
    expect.any(String),
  );
  expect(store.record).not.toHaveBeenCalled();
});

function reconcileHarness(
  runResult: unknown,
  events: ReconciliationEvent[],
  reject = false,
) {
  const row = {
    environment: "testnet",
    tx_hash: hash,
    epoch: "e1",
    state: "recorded",
    version: "0",
  } as AttemptRow;
  const store = {
    claim: vi.fn().mockResolvedValue(row),
    renewLease: vi.fn().mockResolvedValue(true),
    record: vi.fn(),
    update: vi.fn().mockResolvedValue(true),
  };
  const run = reject
    ? vi.fn().mockRejectedValue(runResult)
    : vi.fn().mockResolvedValue(runResult);
  const reconcile = () =>
    reconcileOne(store as never, { run } as unknown as Providers, [bundle], {
      onEvent: (event) => events.push(event),
    });
  return { row, store, run, reconcile };
}

it("tracks a known success awaiting metadata separately from a lookup failure", async () => {
  const delayedEvents: ReconciliationEvent[] = [];
  const awaiting = reconcileHarness(
    {
      hash,
      state: "pending",
      rawStatus: "SUCCESS_AWAITING_RECEIPT",
      provenance: "confirmed-without-receipt",
      observedAt: new Date().toISOString(),
    },
    delayedEvents,
  );
  await expect(awaiting.reconcile()).resolves.toBe(true);
  expect(delayedEvents).toHaveLength(1);
  expect(delayedEvents[0]).toMatchObject({
    event: "reconciliation.attempt",
    outcome: "awaiting_receipt",
    financialFailure: false,
    environment: "testnet",
    epoch: "e1",
  });
  expect(awaiting.store.update).toHaveBeenCalledWith(
    awaiting.row,
    expect.objectContaining({ hash, state: "pending" }),
    expect.any(String),
  );
  expect(awaiting.store.record).not.toHaveBeenCalled();

  const unavailableEvents: ReconciliationEvent[] = [];
  const unavailable = reconcileHarness(
    new Error("ProvidersUnavailable"),
    unavailableEvents,
    true,
  );
  await expect(unavailable.reconcile()).resolves.toBe(true);
  expect(unavailableEvents).toHaveLength(1);
  expect(unavailableEvents[0]).toMatchObject({
    event: "reconciliation.attempt",
    outcome: "provider_unavailable",
    financialFailure: false,
  });
  expect(unavailable.store.update).toHaveBeenCalledWith(
    unavailable.row,
    expect.objectContaining({ hash, state: "unknown" }),
    expect.any(String),
  );
  expect(unavailable.store.record).not.toHaveBeenCalled();
});

it("reports pending and confirmed failure outcomes without replacing evidence", async () => {
  const pendingEvents: ReconciliationEvent[] = [];
  const pending = reconcileHarness(
    {
      hash,
      state: "pending",
      rawStatus: "PENDING",
      observedAt: new Date().toISOString(),
    },
    pendingEvents,
  );
  await pending.reconcile();
  expect(pendingEvents[0]).toMatchObject({
    outcome: "pending",
    financialFailure: false,
  });
  expect(pending.store.record).not.toHaveBeenCalled();

  const failedEvents: ReconciliationEvent[] = [];
  const failed = reconcileHarness(
    {
      hash,
      state: "failed",
      rawStatus: "FAILED",
      observedAt: new Date().toISOString(),
    },
    failedEvents,
  );
  await failed.reconcile();
  expect(failedEvents[0]).toMatchObject({
    outcome: "failed",
    financialFailure: true,
  });
});

it("publishes bounded reconciliation metrics without hash or provider data and preserves stored terminal evidence", async () => {
  const events: ReconciliationEvent[] = [];
  const subscription = (event: unknown) => {
    events.push(event as ReconciliationEvent);
  };
  reconciliationDiagnosticsChannel.subscribe(subscription);
  try {
    const harness = reconcileHarness(
      {
        hash,
        state: "failed",
        rawStatus: "FAILED",
        observedAt: new Date().toISOString(),
      },
      [],
    );
    await reconcileOne(
      harness.store as never,
      { run: harness.run } as unknown as Providers,
      [bundle],
    );
  } finally {
    reconciliationDiagnosticsChannel.unsubscribe(subscription);
  }
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    event: "reconciliation.attempt",
    outcome: "failed",
    financialFailure: true,
  });
  expect(JSON.stringify(events[0])).not.toContain(hash);

  const evidence = {
    hash,
    state: "succeeded" as const,
    ledger: 777,
    observedAt: "2026-12-18T12:00:00.000Z",
  };
  const terminalStore = {
    getAttempt: vi.fn().mockResolvedValue({
      epoch: "e1",
      state: "succeeded",
      version: "2",
      created_at: new Date("2026-12-18T11:00:00.000Z"),
      observation: evidence,
    }),
    claim: vi.fn(),
    record: vi.fn(),
    update: vi.fn(),
  };
  const unavailable = vi.fn().mockRejectedValue(new Error("ProvidersUnavailable"));
  const report = await observeOne(
    terminalStore,
    { run: unavailable } as unknown as Providers,
    [bundle],
    "testnet",
    hash,
  );
  expect(report).toMatchObject({
    tracked: true,
    storedState: "succeeded",
    observed: { state: "unknown" },
  });
  expect(terminalStore.claim).not.toHaveBeenCalled();
  expect(terminalStore.record).not.toHaveBeenCalled();
  expect(terminalStore.update).not.toHaveBeenCalled();
});
