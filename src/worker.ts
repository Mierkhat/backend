import { randomUUID } from "node:crypto";
import diagnostics from "node:diagnostics_channel";
import {
  decodeEnvelope,
  decodeReceipt,
  validateIntent,
  type DeploymentBundle,
  type Environment,
  type Observation,
} from "@mierkhat/sdk";
import type { Store } from "./store.js";
import type { Providers } from "./providers.js";

export type ReconciliationOutcome =
  | "succeeded"
  | "failed"
  | "pending"
  | "awaiting_receipt"
  | "unknown"
  | "provider_unavailable";

/** Bounded reconciliation metric. No hash, payload, header or provider URL. */
export interface ReconciliationEvent {
  event: "reconciliation.attempt";
  outcome: ReconciliationOutcome;
  /** True only for a confirmed on-chain failure, never a delayed lookup. */
  financialFailure: boolean;
  durationMs: number;
  environment?: Environment;
  epoch?: string;
}

export interface ReconcileOptions {
  onEvent?: (event: ReconciliationEvent) => void;
}

export const reconciliationDiagnosticsChannel = diagnostics.channel(
  "mierkhat:reconciliation",
);

function classifyObservation(observation: Observation): ReconciliationOutcome {
  if (observation.state === "failed") return "failed";
  if (observation.state === "succeeded") return "succeeded";
  if (
    observation.rawStatus === "SUCCESS_AWAITING_RECEIPT" ||
    observation.provenance === "confirmed-without-receipt"
  )
    return "awaiting_receipt";
  if (observation.state === "pending") return "pending";
  return "unknown";
}

function boundedEpoch(epoch: unknown): string | undefined {
  return typeof epoch === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(epoch)
    ? epoch
    : undefined;
}

function reportReconciliation(
  options: ReconcileOptions,
  event: ReconciliationEvent,
): void {
  try {
    options.onEvent?.(event);
  } catch {
    /* Metrics must never disrupt reconciliation. */
  }
  try {
    if (reconciliationDiagnosticsChannel.hasSubscribers)
      reconciliationDiagnosticsChannel.publish(event);
  } catch {
    /* Metrics must never disrupt reconciliation. */
  }
}

export async function reconcileOne(
  store: Store,
  providers: Providers,
  bundles: DeploymentBundle[],
  workerIdOrOptions: string | ReconcileOptions = randomUUID(),
  options: ReconcileOptions = {},
): Promise<boolean> {
  const workerId =
    typeof workerIdOrOptions === "string" ? workerIdOrOptions : randomUUID();
  const reconcileOptions =
    typeof workerIdOrOptions === "string" ? options : workerIdOrOptions;
  const startedAt = Date.now();
  const row = await store.claim(workerId);
  if (!row) return false;
  let renewing = false;
  const heartbeat = setInterval(() => {
    if (renewing) return;
    renewing = true;
    void store
      .renewLease(row, workerId)
      .catch(() => false)
      .finally(() => {
        renewing = false;
      });
  }, 10000);
  const bundle = bundles.find(
    (b) => b.environment === row.environment && b.epoch === row.epoch,
  );
  let observation: Observation = {
    state: "unknown",
    hash: row.tx_hash,
    observedAt: new Date().toISOString(),
  };
  let lookupFailed = false;
  try {
    if (bundle)
      observation = await providers.run(row.environment, async (server) => {
        const found = await decodeReceipt(server, bundle, row.tx_hash);
        if (
          found.state === "succeeded" ||
          found.state === "failed" ||
          found.rawStatus === "SUCCESS_AWAITING_RECEIPT"
        )
          return found;
        if (row.encrypted && bundle.enabled && bundle.reviewed) {
          const bytes = store.unseal(
            row.encrypted,
            row.environment + ":" + row.tx_hash,
          );
          const tx = decodeEnvelope(bytes, bundle.networkPassphrase);
          const l = await server.getLatestLedger();
          // R07/R08: lookup precedes an exact resend, and expired attempts remain unknown.
          if (
            tx.timeBounds &&
            BigInt(tx.timeBounds.maxTime) >= BigInt(l.closeTime) &&
            tx.ledgerBounds &&
            tx.ledgerBounds.maxLedger > l.sequence
          ) {
            const sent = await server.sendTransaction(tx);
            return {
              ...found,
              state:
                sent.status === "PENDING" || sent.status === "DUPLICATE"
                  ? "pending"
                  : "unknown",
              rawStatus: sent.status,
            };
          }
        }
        return found;
      });
  } catch {
    /* Unavailability is an observation, never confirmed failure. */
    lookupFailed = true;
  }
  clearInterval(heartbeat);
  await store.update(row, observation, workerId);
  const outcome = lookupFailed
    ? "provider_unavailable"
    : classifyObservation(observation);
  reportReconciliation(reconcileOptions, {
    event: "reconciliation.attempt",
    outcome,
    financialFailure: outcome === "failed",
    durationMs: Math.max(0, Date.now() - startedAt),
    environment: row.environment,
    epoch: boundedEpoch(row.epoch),
  });
  return true;
}

/**
 * Looks a public hash up without claiming its row, writing to the database or
 * sending stored bytes.
 */
export async function observeOne(
  store: Pick<Store, "getAttempt">,
  providers: Providers,
  bundles: DeploymentBundle[],
  environment: Environment,
  hash: string,
) {
  const row = await store.getAttempt(environment, hash);
  const bundle = bundles.find(
    (b) => b.environment === environment && b.epoch === row?.epoch,
  );
  let observation: Observation = {
    state: "unknown",
    hash,
    observedAt: new Date().toISOString(),
  };
  if (row && bundle) {
    try {
      observation = await providers.run(environment, (server) =>
        decodeReceipt(server, bundle, hash),
      );
    } catch {
      /* Unavailability is an observation, never confirmed failure. */
    }
  }
  const now = Date.now();
  const lastAttemptAt = row?.observation?.observedAt ?? null;
  const lastAttemptTimestamp =
    lastAttemptAt === null ? null : Date.parse(lastAttemptAt);
  const admittedAt =
    row?.created_at instanceof Date
      ? row.created_at
      : row?.created_at
        ? new Date(row.created_at)
        : undefined;
  const createdAtMs = admittedAt?.getTime();
  const reconciliation =
    row && admittedAt && createdAtMs !== undefined && Number.isFinite(createdAtMs)
      ? {
          firstAdmittedAt: admittedAt!.toISOString(),
          lastAttemptAt,
          ageSinceAdmissionMs: Math.max(0, now - createdAtMs),
          ageSinceLastAttemptMs:
            lastAttemptTimestamp !== null &&
            Number.isFinite(lastAttemptTimestamp)
              ? Math.max(0, now - lastAttemptTimestamp)
              : null,
        }
      : null;
  return {
    environment,
    hash,
    tracked: !!row,
    storedState: row?.state ?? null,
    reconciliation,
    observed: {
      state: observation.state,
      rawStatus: observation.rawStatus ?? null,
      ledger: observation.ledger ?? null,
      observedAt: observation.observedAt,
    },
  };
}
