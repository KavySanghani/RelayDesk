import { randomBytes } from "node:crypto";
import { buildApi } from "./app.js";
import { installIdentity } from "./auth/identity.js";
import { createPgPool, databaseUrl } from "./db/connection.js";
import { isDatabaseReady, readMigrations } from "./db/migrations.js";
import { createIntelligenceClient } from "./integrations/intelligence.js";
import { createRateLimiter } from "./integrations/redis-rate-limit.js";
import { installActionRoutes } from "./routes/actions.js";
import { installReviewerRoutes } from "./routes/reviewers.js";
import { installWorkspaceRoutes } from "./routes/workspaces.js";
import { installSyncRoutes } from "./routes/sync.js";
import { localSigningKey } from "./sync/local-signing-key.js";
import { createSyncTokens } from "./sync/tokens.js";

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";

try {
  const migrations = await readMigrations();
  const pool = createPgPool(databaseUrl());
  const intelligence = createIntelligenceClient({ url: process.env.INTELLIGENCE_URL, secret: process.env.INTELLIGENCE_SHARED_SECRET });
  const rateLimiter = createRateLimiter({ url: process.env.REDIS_URL, namespace: process.env.REDIS_NAMESPACE ?? "relaydesk:local" });
  const trustedProxy = process.env.TRUSTED_INGRESS_IP;
  const api = buildApi({
    checkReadiness: () => isDatabaseReady(pool, migrations), logDiagnostics: true,
    ...(trustedProxy && { trustedProxy }),
    async optionalServices() {
      const [redis, compute] = await Promise.all([rateLimiter.status(), intelligence.status()]);
      return { redis, intelligence: compute };
    },
  });
  api.addHook("onClose", () => pool.end());
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void api.close().catch(() => { process.exitCode = 1; });
    });
  }
  try {
    const allowInsecureLoopback = process.env.ALLOW_INSECURE_LOOPBACK === "true";
    const csrfSecret = process.env.AUTH_CSRF_SECRET ?? (allowInsecureLoopback ? randomBytes(32).toString("hex") : "");
    const localSigningFile = allowInsecureLoopback ? process.env.RELAYDESK_LOCAL_SIGNING_FILE : undefined;
    const syncKey = process.env.SYNC_SIGNING_SECRET
      ?? (localSigningFile ? await localSigningKey(localSigningFile) : process.env.AUTH_CSRF_SECRET);
    if (!syncKey) throw new Error("Configure durable synchronization signing for this API.");
    const identity = installIdentity(api, pool, {
      trustedOrigin: process.env.AUTH_ORIGIN ?? "",
      allowInsecureLoopback,
      csrfSecret,
      rateLimitSecret: syncKey,
      rateLimiter,
    });
    installWorkspaceRoutes(api, pool, identity, intelligence);
    installActionRoutes(api, pool, identity);
    installReviewerRoutes(api, pool, identity);
    installSyncRoutes(api, pool, identity, createSyncTokens(syncKey));
    await api.listen({ host, port });
  } catch (error) {
    await api.close();
    throw error;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "API startup failed");
  process.exitCode = 1;
}
