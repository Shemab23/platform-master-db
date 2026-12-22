import { count, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { decryptUrl, fingerprint } from "../crypto/vault.js";
import { controlDb, controlPool, supabaseSsl } from "../db/control/client.js";
import {
  platformAuditLogs,
  tenantConnections,
  tenants,
} from "../db/control/schema.js";
import { projects } from "../db/data/schema.js";
import z from "zod";

const keepaliveEnv = z
  .object({
    ENCRYPTION_KEY: z.string().min(1),
    CONTROL_DATABASE_URL: z.string().url(),
    POOL_DATABASE_URL: z.string().url(),
  })
  .parse(process.env);

interface TargetDatabase {
  label: string;
  dbUrl: string;
  urlFingerprint: string;
}

async function pingDataDatabase(target: TargetDatabase): Promise<void> {
  const pool = new Pool({
    connectionString: target.dbUrl,
    max: 1,
    connectionTimeoutMillis: 10_000,
    ssl: supabaseSsl,
  });

  try {
    const db = drizzle(pool);

    // Run real queries (table read + system catalog check), not just SELECT 1
    const [projectCount] = await db.select({ total: count() }).from(projects);
    await db.execute(
      sql`SELECT count(*)::int AS table_count FROM information_schema.tables WHERE table_schema = 'public'`,
    );

    console.log(
      `✅ [${target.label}] Alive (projects rows: ${projectCount?.total ?? 0})`,
    );
  } finally {
    await pool.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  let hasError = false;

  // 1. Query real tables in platform-control-plane
  try {
    const [tenantCount] = await controlDb
      .select({ total: count() })
      .from(tenants);
    const [auditCount] = await controlDb
      .select({ total: count() })
      .from(platformAuditLogs);

    console.log(
      `✅ [control-plane] Alive (tenants: ${tenantCount?.total ?? 0}, audit_logs: ${auditCount?.total ?? 0})`,
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`❌ [control-plane] Keepalive failed: ${msg}`);
    hasError = true;
  }

  // 2. Build unique database targets, always including POOL_DATABASE_URL first
  const targetsByFingerprint = new Map<string, TargetDatabase>();

  const defaultPoolFp = fingerprint(keepaliveEnv.POOL_DATABASE_URL);
  targetsByFingerprint.set(defaultPoolFp, {
    label: "platform-data-pool (default)",
    dbUrl: keepaliveEnv.POOL_DATABASE_URL,
    urlFingerprint: defaultPoolFp,
  });

  // 3. Load all active tenant connections and add any distinct databases (e.g. SILO)
  try {
    const activeTenants = await controlDb
      .select({
        id: tenants.id,
        slug: tenants.slug,
        encryptedDbUrl: tenantConnections.encryptedDbUrl,
        iv: tenantConnections.iv,
        authTag: tenantConnections.authTag,
        urlFingerprint: tenantConnections.urlFingerprint,
      })
      .from(tenants)
      .innerJoin(tenantConnections, eq(tenants.id, tenantConnections.tenantId))
      .where(eq(tenants.status, "ACTIVE"));

    for (const row of activeTenants) {
      if (targetsByFingerprint.has(row.urlFingerprint)) {
        continue;
      }

      const decryptedUrl = decryptUrl(
        {
          data: row.encryptedDbUrl,
          iv: row.iv,
          authTag: row.authTag,
        },
        row.id,
      );

      targetsByFingerprint.set(row.urlFingerprint, {
        label: `tenant:${row.slug}`,
        dbUrl: decryptedUrl,
        urlFingerprint: row.urlFingerprint,
      });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `❌ [tenant-discovery] Failed to load tenant connections: ${msg}`,
    );
    hasError = true;
  }

  // 4. Ping every unique database target
  for (const target of targetsByFingerprint.values()) {
    try {
      await pingDataDatabase(target);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`❌ [${target.label}] Keepalive failed: ${msg}`);
      hasError = true;
    }
  }

  if (hasError) {
    process.exitCode = 1;
  }
}

main()
  .catch((err: unknown) => {
    console.error("❌ Fatal keepalive error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await controlPool.end();
  });
