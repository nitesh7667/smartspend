import app from "./src/app.js";
import { env } from "./src/config/env.js";
import { disconnectDatabase } from "./src/config/db.js";

const server = app.listen(env.port, () => {
  console.log(`SmartSpend API running on port ${env.port}`);
});

let isShuttingDown = false;

// Graceful shutdown: stop accepting new connections, close idle keep-alive sockets,
// allow in-flight requests to drain, and close PostgreSQL pool connections cleanly.
async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`${signal} received. Closing server and database connections...`);

  const forceCloseTimer = setTimeout(() => {
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  }, 3000);
  forceCloseTimer.unref();

  server.close(async () => {
    clearTimeout(forceCloseTimer);
    try {
      await disconnectDatabase();
      process.exit(0);
    } catch (error) {
      console.error("Error during database disconnect:", error.message);
      process.exit(1);
    }
  });

  if (typeof server.closeIdleConnections === "function") {
    server.closeIdleConnections();
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
