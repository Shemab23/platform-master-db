import path from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { decryptUrl } from "../crypto/vault.js";
import { controlDb, controlPool, supabaseSsl } from "../db/control/client.js";
import { tenantConnections, tenants } from "../db/control/schema.js";

interface ParsedArgs {
  tenantSlug?: string;
  includeAll: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  let tenantSlug: string | undefined;
  let includeAll = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--all") {
      includeAll = true;
    } else if (arg === "--tenant") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --tenant <slug>");
      }
      tenantSlug = next.trim().toLowerCase();
      i++;
    } else if (arg?.startsWith("--tenant=")) {
      tenantSlug = arg.slice("--tenant=".length).trim().toLowerCase();
    }
  }

  return {
    ...(tenantSlug ? { tenantSlug } : {}),
    includeAll,
  };
}

function toSessionPoolerUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.port === "6543") {
    parsed.port = "5432";
  }
  return parsed.toString();
}

async function main(): Promise<void> {
  const { tenantSlug, includeAll } = parseArgs(process.argv.slice(2));
  const migrationsFolder = path.resolve(
    process.cwd(),
    "src/db/data/migrations",
  );

  const query = controlDb
    .select({
      id: tenants.id,
      slug: tenants.slug,
      status: tenants.status,
      encryptedDbUrl: tenantConnections.encryptedDbUrl,
      iv: tenantConnections.iv,
      authTag: tenantConnections.authTag,
      urlFingerprint: tenantConnections.urlFingerprint,
    })
    .from(tenants)
    .innerJoin(tenantConnections, eq(tenants.id, tenantConnections.tenantId));

  const rows = tenantSlug
    ? await query.where(eq(tenants.slug, tenantSlug))
    : includeAll
      ? await query
      : await query.where(eq(tenants.status, "ACTIVE"));

  if (rows.length === 0) {
    console.log(
      tenantSlug
        ? `No tenant found with slug "${tenantSlug}".`
        : "No matching tenants found to migrate.",
    );
    return;
  }

  const migratedFingerprints = new Set<string>();
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of rows) {
    if (migratedFingerprints.has(row.urlFingerprint)) {
      console.log(
        `⏭️  [${row.slug}] Skipped (shared database already migrated in this run)`,
      );
      skipped++;
      continue;
    }

    let pool: Pool | null = null;
    try {
      const transactionUrl = decryptUrl(
        {
          data: row.encryptedDbUrl,
          iv: row.iv,
          authTag: row.authTag,
        },
        row.id,
      );

      const sessionUrl = toSessionPoolerUrl(transactionUrl);

      pool = new Pool({
        connectionString: sessionUrl,
        max: 1,
        connectionTimeoutMillis: 10_000,
        ssl: supabaseSsl,
      });

      const db = drizzle(pool);
      await migrate(db, { migrationsFolder });

      migratedFingerprints.add(row.urlFingerprint);
      console.log(`✅ [${row.slug}] Migrations applied`);
      succeeded++;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`❌ [${row.slug}] Migration failed: ${msg}`);
      failed++;
    } finally {
      if (pool) {
        await pool.end().catch(() => {});
      }
    }
  }

  console.log("\n--- Migration Summary ---");
  console.log(
    `Succeeded: ${succeeded} | Skipped (shared pool): ${skipped} | Failed: ${failed}`,
  );

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((err: unknown) => {
    console.error("❌ Fatal migration error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await controlPool.end();
  });
