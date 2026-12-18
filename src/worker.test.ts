import { expect, it, vi } from "vitest";
import type { DeploymentBundle } from "@mierkhat/sdk";
import type { Providers } from "./providers.js";
import type { AttemptRow } from "./store.js";
import { observeOne, reconcileOne } from "./worker.js";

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
