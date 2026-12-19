import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { bundleSchema } from "@mierkhat/sdk";
import { createApp } from "./app.js";
import { Store } from "./store.js";
import { Providers } from "./providers.js";
import { logProviderEvent } from "./provider-report.js";
import { Keypair } from "@stellar/stellar-sdk";
import { SetupService } from "./setup.js";
import { startupSummary } from "./startup-summary.js";
import { WatchService } from "./watches.js";
import { reconcileOne } from "./worker.js";
import {
  createJobRunner,
  logJobCycle,
  registerScheduledJobs,
} from "./jobs.js";
import { closePool, trackPool } from "./close-pool.js";
import { createShutdown } from "./shutdown.js";
import { parseStartupConfig } from "./config.js";
const config = parseStartupConfig(process.env);
const hosted = config.hosted;
const databaseUrl = config.databaseUrl;
const payloadKey = config.payloadKey;
const bundles = (
  JSON.parse(
    await readFile(
      config.deploymentRegistry ??
        new URL("../sdk/deployments/index.json", import.meta.url),
      "utf8",
    ),
  ) as unknown[]
).map((v) => bundleSchema.parse(v));
const endpoints: Record<string, string[]> = {
  testnet: config.testnetRpcUrls,
  local: config.localRpcUrls,
};
const networks = Object.fromEntries(
  bundles.map((b) => [b.environment, b.networkPassphrase]),
);
export const pool = trackPool(new Pool({
  connectionString: databaseUrl,
  max: hosted ? 3 : 10,
  connectionTimeoutMillis: config.pgConnectionTimeoutMs,
  statement_timeout: config.pgStatementTimeoutMs,
}));
// Idle connection errors must not crash the service or print the client/config.
pool.on("error", (error) => {
  const value = "code" in error ? error.code : undefined;
  const code = typeof value === "string" && /^[A-Z0-9_]{1,40}$/.test(value) ? value : "UNKNOWN";
  console.error("PostgreSQL idle connection error:", code);
});
const store = new Store(pool, Buffer.from(payloadKey, "hex"));
await store.migrate();
const providers = new Providers(endpoints, networks, logProviderEvent);
let issuer: Keypair | undefined;
if (config.testnetFaucetSecret) {
  issuer = Keypair.fromSecret(config.testnetFaucetSecret);
} else if (config.testnetFaucetKeyFile) {
  const keys = JSON.parse(
    await readFile(config.testnetFaucetKeyFile, "utf8"),
  );
  issuer = Keypair.fromSecret(keys.admin);
}
const liveBundle = bundles.find(
  (b) => b.environment === "testnet" && b.enabled,
);
const setup = liveBundle
  ? new SetupService(
      store,
      providers,
      bundles.filter((b) => b.environment === "testnet" && b.enabled),
      issuer,
    )
  : undefined;
const watches = new WatchService(
  pool,
  providers,
  bundles.filter((b) => b.enabled),
);
export const app = await createApp({
  setup,
  store,
  providers,
  bundles,
  origins: config.allowedOrigins,
  trustProxy: hosted,
});
let stopping = false;
export const jobs = createJobRunner(
  [
    {
      name: "reconcile",
      run: () => reconcileOne(store, providers, bundles),
    },
    {
      name: "setup",
      run: () => setup?.reconcile() ?? Promise.resolve(),
    },
    { name: "watches", run: () => watches.run() },
  ],
  () => !stopping && config.workersEnabled,
  { report: logJobCycle },
);
registerScheduledJobs(app, config.cronSecret, async () => {
  await jobs.runWindow();
  await store.prune();
  await watches.prune();
});
console.log(JSON.stringify(startupSummary(config, bundles)));
const timer = hosted
  ? undefined
  : setInterval(() => {
      void jobs.runOnce().catch(() => {});
    }, config.workerIntervalMs);
const prune = hosted
  ? undefined
  : setInterval(() => {
      void store.prune().catch(() => {});
      void watches.prune().catch(() => {});
    }, config.pruneIntervalMs);
if (!hosted)
  await app.listen({
    host: config.host,
    port: config.port,
  });
export const shutdown = createShutdown({
  stop: () => {
    stopping = true;
    jobs.stop();
    clearInterval(timer);
    clearInterval(prune);
  },
  settle: jobs.settle,
  closeApp: () => app.close(),
  closePool: () => closePool(pool),
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => { void shutdown().catch(() => { console.error("API shutdown failed"); process.exitCode = 1; }); });
