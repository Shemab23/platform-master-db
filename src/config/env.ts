import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),

  PORT: z.coerce.number().int().positive().default(3000),

  ROOT_DOMAIN: z.string().min(1).default("localhost"),

  ALLOW_TENANT_HEADER: z
    .enum(["true", "false"])
    .default("false")
    .transform((val) => val === "true"),

  ENCRYPTION_KEY: z
    .string()
    .min(1, "ENCRYPTION_KEY is required")
    .refine((val) => {
      const trimmed = val.trim();
      const isHex = /^[0-9a-fA-F]{64}$/.test(trimmed);
      const buf = Buffer.from(trimmed, isHex ? "hex" : "base64");
      return buf.length === 32;
    }, "ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars or 44-char base64)"),

  JWT_SECRET: z
    .string()
    .min(32, "JWT_SECRET must be at least 32 characters long"),

  CONTROL_DATABASE_URL: z.url(
    "CONTROL_DATABASE_URL must be a valid Postgres connection URL",
  ),

  CONTROL_MIGRATION_URL: z.url(
    "CONTROL_MIGRATION_URL must be a valid Postgres connection URL",
  ),

  POOL_DATABASE_URL: z.url(
    "POOL_DATABASE_URL must be a valid Postgres connection URL",
  ),

  POOL_MIGRATION_URL: z.url(
    "POOL_MIGRATION_URL must be a valid Postgres connection URL",
  ),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment variables:");
  console.error(JSON.stringify(z.treeifyError(parsed.error), null, 2));
  process.exit(1);
}

export const env = parsed.data;
export type Env = z.infer<typeof envSchema>;
