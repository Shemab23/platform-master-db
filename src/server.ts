import { app } from "./app.js";
import { env } from "./config/env.js";
import { controlPool } from "./db/control/client.js";
import { closeAllTenantPools } from "./db/router.js";

const server = app.listen(env.PORT, () => {
  console.log(
    `🚀 Server listening on http://localhost:${env.PORT} (${env.NODE_ENV})`,
  );
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`\n🛑 Received ${signal}, shutting down gracefully...`);

  server.close(async () => {
    try {
      await closeAllTenantPools();
      await controlPool.end();
      console.log("✅ All database pools closed. Exiting.");
      process.exit(0);
    } catch (err) {
      console.error("❌ Error during shutdown:", err);
      process.exit(1);
    }
  });

  // Force exit if connections hang past 10 seconds
  setTimeout(() => {
    console.error("⚠️ Forced exit after shutdown timeout");
    process.exit(1);
  }, 10_000).unref();
}

process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
