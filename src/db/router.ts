import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { LRUCache } from "lru-cache";
import { Pool } from "pg";
import { decryptUrl } from "../crypto/vault.js";
import { controlDb, supabaseSsl } from "./control/client.js";
import { tenantConnections, tenants } from "./control/schema.js";

export interface CachedTenant {
  id: string;
  status: "ACTIVE" | "SUSPENDED";
  featureFlags: Record<string, boolean>;
  planTier: "SILO" | "POOL";
  urlFingerprint: string;
}

export class TenantRouterError extends Error {
  constructor(
    public readonly code: "NOT_FOUND" | "SUSPENDED",
    message: string,
  ) {
    super(message);
    this.name = "TenantRouterError";
  }
}

const tenantCache = new LRUCache<string, CachedTenant>({
  max: 500,
  ttl: 30_000, // 30s TTL so terminal suspensions propagate quickly
});

const poolCache = new LRUCache<string, Pool>({
  max: 20,
  dispose: (pool, fingerprint) => {
    pool.end().catch((err: unknown) => {
      console.error(
        `[router] Error closing evicted pool (${fingerprint}):`,
        err,
      );
    });
  },
});

export async function getTenantMeta(tenantId: string): Promise<CachedTenant> {
  const cached = tenantCache.get(tenantId);
  if (cached) {
    return cached;
  }

  const [row] = await controlDb
    .select({
      id: tenants.id,
      status: tenants.status,
      featureFlags: tenants.featureFlags,
      planTier: tenants.planTier,
      urlFingerprint: tenantConnections.urlFingerprint,
    })
    .from(tenants)
    .innerJoin(tenantConnections, eq(tenants.id, tenantConnections.tenantId))
    .where(eq(tenants.id, tenantId))
    .limit(1);

  if (!row) {
    throw new TenantRouterError("NOT_FOUND", `Tenant ${tenantId} not found`);
  }

  const meta: CachedTenant = {
    id: row.id,
    status: row.status,
    featureFlags: row.featureFlags,
    planTier: row.planTier,
    urlFingerprint: row.urlFingerprint,
  };

  tenantCache.set(tenantId, meta);
  return meta;
}

export async function getTenantDb(tenantId: string): Promise<NodePgDatabase> {
  // 1. Read tenant from cache or load from control plane
  const tenant = await getTenantMeta(tenantId);

  // 2. Enforce active status
  if (tenant.status === "SUSPENDED") {
    throw new TenantRouterError("SUSPENDED", `Tenant ${tenantId} is suspended`);
  }

  // 3. Look up pool by URL fingerprint
  const existingPool = poolCache.get(tenant.urlFingerprint);
  if (existingPool) {
    return drizzle(existingPool);
  }

  // 4. Load encrypted connection row and decrypt it
  const [conn] = await controlDb
    .select({
      encryptedDbUrl: tenantConnections.encryptedDbUrl,
      iv: tenantConnections.iv,
      authTag: tenantConnections.authTag,
    })
    .from(tenantConnections)
    .where(eq(tenantConnections.tenantId, tenantId))
    .limit(1);

  if (!conn) {
    throw new TenantRouterError(
      "NOT_FOUND",
      `Connection for tenant ${tenantId} not found`,
    );
  }

  const dbUrl = decryptUrl(
    {
      data: conn.encryptedDbUrl,
      iv: conn.iv,
      authTag: conn.authTag,
    },
    tenantId,
  );

  // 5. Double-check pool cache in case a concurrent request created it while decrypting
  const racePool = poolCache.get(tenant.urlFingerprint);
  if (racePool) {
    return drizzle(racePool);
  }

  // 6. Create pool, attach idle error listener, cache, and return Drizzle instance
  const pool = new Pool({
    connectionString: dbUrl,
    max: 3,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ssl: supabaseSsl,
  });

  pool.on("error", (err) => {
    console.error(
      `[router] Unexpected idle Postgres client error (${tenant.urlFingerprint}):`,
      err,
    );
  });

  poolCache.set(tenant.urlFingerprint, pool);
  return drizzle(pool);
}

export function invalidateTenantCache(tenantId: string): void {
  tenantCache.delete(tenantId);
}

export async function closeAllTenantPools(): Promise<void> {
  const pools = [...poolCache.values()];
  poolCache.clear();
  await Promise.allSettled(pools.map((pool) => pool.end()));
}

process.once("SIGTERM", () => {
  void closeAllTenantPools();
});
