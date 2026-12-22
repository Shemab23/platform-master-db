import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/data/schema.ts",
  out: "./src/db/data/migrations",
});
