import "dotenv/config";
import fs from "node:fs";
import { defineConfig } from "drizzle-kit";

const rawUrl = process.env.CONTROL_MIGRATION_URL;

if (!rawUrl) {
  throw new Error("CONTROL_MIGRATION_URL is missing in .env");
}

const parsed = new URL(rawUrl);

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/control/schema.ts",
  out: "./src/db/control/migrations",
  dbCredentials: {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: parsed.pathname.replace(/^\//, "") || "postgres",
    ssl: {
      ca: fs.readFileSync("./certs/prod-ca-2021.crt", "utf8"),
      rejectUnauthorized: true,
    },
  },
});
