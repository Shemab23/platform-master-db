import { desc, eq } from "drizzle-orm";
import { Pool } from "pg";
import { decryptUrl, encryptUrl, fingerprint } from "../crypto/vault.js";
import { controlDb, supabaseSsl } from "../db/control/client.js";
import {
  featureFlagsCatalog,
  platformAuditLogs,
  tenantConnections,
  tenants,
  type FeatureFlagDefinition,
  type Tenant,
} from "../db/control/schema.js";
import { invalidateTenantCache } from "../db/router.js";

export const DEFAULT_FEATURE_FLAGS = [
  {
    key: "billing",
    label: "Billing",
    description: "Invoicing & subscription management",
  },
  {
    key: "inventory",
    label: "Inventory Tracking",
    description: "Stock levels & transfers",
  },
  {
    key: "time_tracking",
    label: "Time Tracking",
    description: "Staff clock-in & shifts",
  },
  {
    key: "multi_branch",
    label: "Multi-Branch",
    description: "Multiple store locations",
  },
  {
    key: "ai_summary",
    label: "AI Summarizer",
    description: "Automated daily insights",
  },
] as const;

const FLAG_KEY_REGEX = /^[a-z][a-z0-9_]{1,49}$/;

export interface TenantReport {
  generatedAt: string;
  tenant: {
    id: string;
    slug: string;
    name: string;
    status: "ACTIVE" | "SUSPENDED";
    planTier: "POOL" | "SILO";
    featureFlags: Record<string, boolean>;
    createdAt: string;
    updatedAt: string;
  };
  connectionHealth: {
    ok: boolean;
    latencyMs: number;
    error?: string;
  };
  recentAuditActions: Array<{
    action: string;
    actor: string;
    details: Record<string, unknown>;
    createdAt: string;
  }>;
}

export interface CreateTenantInput {
  id?: string;
  slug: string;
  name: string;
  dbUrl: string;
  planTier?: "POOL" | "SILO";
  featureFlags?: Record<string, boolean>;
  actor?: string;
}

export interface TenantSummary extends Tenant {
  urlFingerprint: string | null;
  keyVersion: number | null;
}

export interface ConnectionCheckResult {
  tenantId: string;
  slug: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export async function listAvailableFlags(): Promise<FeatureFlagDefinition[]> {
  await controlDb
    .insert(featureFlagsCatalog)
    .values([...DEFAULT_FEATURE_FLAGS])
    .onConflictDoNothing();

  return await controlDb
    .select()
    .from(featureFlagsCatalog)
    .orderBy(featureFlagsCatalog.createdAt);
}

export async function registerFeatureFlag(
  input: { key: string; label: string; description?: string },
  actor = "system",
): Promise<FeatureFlagDefinition> {
  const key = input.key.trim().toLowerCase();
  const label = input.label.trim();
  const description = (input.description ?? "").trim();

  if (!FLAG_KEY_REGEX.test(key)) {
    throw new Error(
      `Invalid flag key "${key}". Use lowercase letters, numbers, and underscores (e.g. pos_offline).`,
    );
  }
  if (!label) {
    throw new Error("Flag label is required.");
  }

  return await controlDb.transaction(async (tx) => {
    const [created] = await tx
      .insert(featureFlagsCatalog)
      .values({ key, label, description })
      .returning();

    if (!created) {
      throw new Error(`Flag "${key}" already exists.`);
    }

    await tx.insert(platformAuditLogs).values({
      actor,
      action: "FEATURE_FLAG_REGISTERED",
      tenantId: null,
      details: { key, label, description },
    });

    return created;
  });
}

export async function removeFeatureFlag(
  keyInput: string,
  actor = "system",
): Promise<{ removedKey: string; affectedTenants: number }> {
  const key = keyInput.trim().toLowerCase();

  const result = await controlDb.transaction(async (tx) => {
    const [deleted] = await tx
      .delete(featureFlagsCatalog)
      .where(eq(featureFlagsCatalog.key, key))
      .returning();

    if (!deleted) {
      throw new Error(`Feature flag "${key}" does not exist.`);
    }

    const allTenants = await tx
      .select({
        id: tenants.id,
        featureFlags: tenants.featureFlags,
      })
      .from(tenants);

    const affectedIds: string[] = [];

    for (const tenant of allTenants) {
      if (key in tenant.featureFlags) {
        const nextFlags = { ...tenant.featureFlags };
        delete nextFlags[key];

        await tx
          .update(tenants)
          .set({ featureFlags: nextFlags })
          .where(eq(tenants.id, tenant.id));

        affectedIds.push(tenant.id);
      }
    }

    await tx.insert(platformAuditLogs).values({
      actor,
      action: "FEATURE_FLAG_REMOVED",
      tenantId: null,
      details: {
        key,
        affectedTenants: affectedIds.length,
      },
    });

    return {
      removedKey: key,
      affectedTenants: affectedIds.length,
      affectedIds,
    };
  });

  for (const id of result.affectedIds) {
    invalidateTenantCache(id);
  }

  return {
    removedKey: result.removedKey,
    affectedTenants: result.affectedTenants,
  };
}

export async function createTenant(input: CreateTenantInput): Promise<Tenant> {
  const slug = input.slug.trim().toLowerCase();
  const name = input.name.trim();
  const dbUrl = input.dbUrl.trim();
  const planTier = input.planTier ?? "POOL";
  const featureFlags = input.featureFlags ?? {};
  const actor = input.actor ?? "system";

  return await controlDb.transaction(async (tx) => {
    const [created] = await tx
      .insert(tenants)
      .values({
        ...(input.id ? { id: input.id } : {}),
        slug,
        name,
        planTier,
        featureFlags,
      })
      .returning();

    if (!created) {
      throw new Error(`Failed to insert tenant ${slug}`);
    }

    const encrypted = encryptUrl(dbUrl, created.id);
    const urlFp = fingerprint(dbUrl);

    await tx.insert(tenantConnections).values({
      tenantId: created.id,
      encryptedDbUrl: encrypted.data,
      iv: encrypted.iv,
      authTag: encrypted.authTag,
      urlFingerprint: urlFp,
      keyVersion: 1,
    });

    await tx.insert(platformAuditLogs).values({
      actor,
      action: "TENANT_CREATED",
      tenantId: created.id,
      details: {
        slug: created.slug,
        name: created.name,
        planTier: created.planTier,
        featureFlags: created.featureFlags,
      },
    });

    return created;
  });
}

export async function listTenants(): Promise<TenantSummary[]> {
  const rows = await controlDb
    .select({
      id: tenants.id,
      slug: tenants.slug,
      name: tenants.name,
      status: tenants.status,
      planTier: tenants.planTier,
      featureFlags: tenants.featureFlags,
      createdAt: tenants.createdAt,
      updatedAt: tenants.updatedAt,
      urlFingerprint: tenantConnections.urlFingerprint,
      keyVersion: tenantConnections.keyVersion,
    })
    .from(tenants)
    .leftJoin(tenantConnections, eq(tenants.id, tenantConnections.tenantId))
    .orderBy(desc(tenants.createdAt));

  return rows;
}

export async function setStatus(
  tenantId: string,
  status: "ACTIVE" | "SUSPENDED",
  actor = "system",
): Promise<Tenant> {
  const updated = await controlDb.transaction(async (tx) => {
    const [row] = await tx
      .update(tenants)
      .set({ status })
      .where(eq(tenants.id, tenantId))
      .returning();

    if (!row) {
      throw new Error(`Tenant ${tenantId} not found`);
    }

    await tx.insert(platformAuditLogs).values({
      actor,
      action: "TENANT_STATUS_CHANGED",
      tenantId: row.id,
      details: {
        slug: row.slug,
        status,
      },
    });

    return row;
  });

  invalidateTenantCache(tenantId);
  return updated;
}

export async function setFlag(
  tenantId: string,
  flag: string,
  enabled: boolean,
  actor = "system",
): Promise<Tenant> {
  const available = await listAvailableFlags();
  if (!available.some((f) => f.key === flag)) {
    throw new Error(
      `Invalid feature flag "${flag}". Allowed flags: ${available.map((f) => f.key).join(", ")}`,
    );
  }

  const updated = await controlDb.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        id: tenants.id,
        slug: tenants.slug,
        featureFlags: tenants.featureFlags,
      })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);

    if (!existing) {
      throw new Error(`Tenant ${tenantId} not found`);
    }

    const nextFlags: Record<string, boolean> = {
      ...existing.featureFlags,
      [flag]: enabled,
    };

    const [row] = await tx
      .update(tenants)
      .set({ featureFlags: nextFlags })
      .where(eq(tenants.id, tenantId))
      .returning();

    if (!row) {
      throw new Error(`Failed to update flags for tenant ${tenantId}`);
    }

    await tx.insert(platformAuditLogs).values({
      actor,
      action: "TENANT_FLAG_UPDATED",
      tenantId: row.id,
      details: {
        slug: row.slug,
        flag,
        enabled,
      },
    });

    return row;
  });

  invalidateTenantCache(tenantId);
  return updated;
}

export async function checkConnection(
  tenantId: string,
  actor = "system",
): Promise<ConnectionCheckResult> {
  const [row] = await controlDb
    .select({
      id: tenants.id,
      slug: tenants.slug,
      encryptedDbUrl: tenantConnections.encryptedDbUrl,
      iv: tenantConnections.iv,
      authTag: tenantConnections.authTag,
    })
    .from(tenants)
    .innerJoin(tenantConnections, eq(tenants.id, tenantConnections.tenantId))
    .where(eq(tenants.id, tenantId))
    .limit(1);

  if (!row) {
    throw new Error(`Tenant or connection for ${tenantId} not found`);
  }

  const start = Date.now();
  let ok = false;
  let errorMessage: string | undefined;
  let tempPool: Pool | null = null;

  try {
    const dbUrl = decryptUrl(
      {
        data: row.encryptedDbUrl,
        iv: row.iv,
        authTag: row.authTag,
      },
      row.id,
    );

    tempPool = new Pool({
      connectionString: dbUrl,
      max: 1,
      connectionTimeoutMillis: 5_000,
      ssl: supabaseSsl,
    });

    await tempPool.query("SELECT 1");
    ok = true;
  } catch (err: unknown) {
    errorMessage = err instanceof Error ? err.message : String(err);
  } finally {
    if (tempPool) {
      await tempPool.end().catch(() => {});
    }
  }

  const latencyMs = Date.now() - start;

  await controlDb.insert(platformAuditLogs).values({
    actor,
    action: "TENANT_CONNECTION_CHECKED",
    tenantId: row.id,
    details: {
      slug: row.slug,
      ok,
      latencyMs,
      ...(errorMessage ? { error: errorMessage } : {}),
    },
  });

  return {
    tenantId: row.id,
    slug: row.slug,
    ok,
    latencyMs,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

export async function buildTenantReport(
  tenantId: string,
  actor = "system:report",
): Promise<TenantReport> {
  const [tenant] = await controlDb
    .select({
      id: tenants.id,
      slug: tenants.slug,
      name: tenants.name,
      status: tenants.status,
      planTier: tenants.planTier,
      featureFlags: tenants.featureFlags,
      createdAt: tenants.createdAt,
      updatedAt: tenants.updatedAt,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  if (!tenant) {
    throw new Error(`Tenant ${tenantId} not found`);
  }

  const health = await checkConnection(tenant.id, actor);

  const logs = await controlDb
    .select({
      action: platformAuditLogs.action,
      actor: platformAuditLogs.actor,
      details: platformAuditLogs.details,
      createdAt: platformAuditLogs.createdAt,
    })
    .from(platformAuditLogs)
    .where(eq(platformAuditLogs.tenantId, tenant.id))
    .orderBy(desc(platformAuditLogs.createdAt))
    .limit(10);

  return {
    generatedAt: new Date().toISOString(),
    tenant: {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      status: tenant.status,
      planTier: tenant.planTier,
      featureFlags: tenant.featureFlags,
      createdAt: tenant.createdAt.toISOString(),
      updatedAt: tenant.updatedAt.toISOString(),
    },
    connectionHealth: {
      ok: health.ok,
      latencyMs: health.latencyMs,
      ...(health.error ? { error: health.error } : {}),
    },
    recentAuditActions: logs.map((log) => ({
      action: log.action,
      actor: log.actor,
      details: log.details,
      createdAt: log.createdAt.toISOString(),
    })),
  };
}
