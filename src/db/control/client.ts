import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import type { ConnectionOptions } from "node:tls";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { env } from "../../config/env.js";
import * as schema from "./schema.js";

const controlUrl = process.env.CONTROL_DATABASE_URL;
if (!controlUrl) {
  throw new Error("CONTROL_DATABASE_URL is required");
}

export const supabaseSsl: ConnectionOptions = {
  ca: fs.readFileSync(
    path.resolve(process.cwd(), "certs/prod-ca-2021.crt"),
    "utf8",
  ),
  rejectUnauthorized: true,
};

export const controlPool = new Pool({
  connectionString: env.CONTROL_DATABASE_URL,
  max: 5,
  ssl: supabaseSsl,
});

export const controlDb = drizzle(controlPool, { schema });
