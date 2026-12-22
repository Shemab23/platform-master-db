import { randomUUID } from "node:crypto";
import * as p from "@clack/prompts";
import { Pool } from "pg";
import { env } from "../config/env.js";
import { controlPool, supabaseSsl } from "../db/control/client.js";
import { createTenant, listAvailableFlags } from "../services/tenants.js";

const RESERVED_SLUGS = new Set(["www", "api", "admin"]);
const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function abortIfCancelled<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    p.cancel("Tenant creation cancelled.");
    process.exit(0);
  }
  return value as Exclude<T, symbol>;
}

async function verifyDbConnection(dbUrl: string): Promise<void> {
  const probePool = new Pool({
    connectionString: dbUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    ssl: supabaseSsl,
  });

  try {
    await probePool.query("SELECT 1");
  } finally {
    await probePool.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  p.intro("Provision New Tenant");

  const name = abortIfCancelled(
    await p.text({
      message: "Tenant display name",
      placeholder: "anME Trading Group",
      validate(value = "") {
        if (!value.trim()) return "Name is required.";
      },
    }),
  );

  const suggestedSlug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  const slug = abortIfCancelled(
    await p.text({
      message: "Tenant slug (lowercase letters, numbers, hyphens only)",
      placeholder: suggestedSlug || "anme-trading",
      initialValue: suggestedSlug,
      validate(value = "") {
        const normalized = value.trim();
        if (!normalized) return "Slug is required.";
        if (!SLUG_REGEX.test(normalized)) {
          return "Use lowercase letters, numbers, and single hyphens only (e.g. anme-trading).";
        }
        if (RESERVED_SLUGS.has(normalized)) {
          return `The slug "${normalized}" is reserved (www, api, admin are blocked).`;
        }
      },
    }),
  );

  const tier = abortIfCancelled(
    await p.select<"POOL" | "SILO">({
      message: "Select plan tier",
      initialValue: "POOL",
      options: [
        {
          value: "POOL",
          label: "POOL (Shared Data Pool)",
          hint: "Uses POOL_DATABASE_URL ($0 Milestone 1 default)",
        },
        {
          value: "SILO",
          label: "SILO (Dedicated Database)",
          hint: "Requires a separate Postgres connection URL",
        },
      ],
    }),
  );

  let dbUrl = env.POOL_DATABASE_URL;

  if (tier === "SILO") {
    const siloUrl = abortIfCancelled(
      await p.password({
        message: "Dedicated Postgres Transaction URL (port 6543, input hidden)",
        validate(value = "") {
          const trimmed = value.trim();
          if (!trimmed) return "Database URL is required for SILO tier.";
          try {
            const parsed = new URL(trimmed);
            if (!parsed.protocol.startsWith("postgres")) {
              return "URL must start with postgresql:// or postgres://";
            }
          } catch {
            return "Enter a valid Postgres connection URL.";
          }
        },
      }),
    );
    dbUrl = siloUrl.trim();
  }

  const availableFlags = await listAvailableFlags();

  const selectedFlags = abortIfCancelled(
    await p.multiselect<string>({
      message:
        "Select enabled feature flags (Space to toggle, Enter to confirm)",
      options: availableFlags.map((flag) => ({
        value: flag.key,
        label: flag.label,
        hint: flag.description,
      })),
      required: false,
    }),
  );

  const featureFlags: Record<string, boolean> = {};
  for (const flag of availableFlags) {
    featureFlags[flag.key] = selectedFlags.includes(flag.key);
  }

  const spinner = p.spinner();
  spinner.start("Testing database connection with SELECT 1...");

  try {
    await verifyDbConnection(dbUrl);
    spinner.stop("Database connection verified.");
  } catch (err: unknown) {
    spinner.stop("Database connection failed.");
    const msg = err instanceof Error ? err.message : String(err);
    p.log.error(`Could not connect to target database: ${msg}`);
    process.exitCode = 1;
    return;
  }

  const tenantId = randomUUID();
  spinner.start("Encrypting connection string and saving tenant...");

  try {
    const created = await createTenant({
      id: tenantId,
      slug: slug.trim(),
      name: name.trim(),
      dbUrl,
      planTier: tier,
      featureFlags,
      actor: "cli:tenant-create",
    });

    spinner.stop("Tenant provisioned successfully.");
    p.note(
      [
        `ID:    ${created.id}`,
        `Name:  ${created.name}`,
        `Slug:  ${created.slug}`,
        `Tier:  ${created.planTier}`,
        `Flags: ${JSON.stringify(created.featureFlags)}`,
      ].join("\n"),
      "Tenant Summary",
    );
    p.outro(
      "Done! Remember to run `npm run cli:tenant:migrate` if this is a new database.",
    );
  } catch (err: unknown) {
    spinner.stop("Failed to save tenant.");
    const msg = err instanceof Error ? err.message : String(err);
    p.log.error(msg);
    process.exitCode = 1;
  }
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await controlPool.end();
  });
