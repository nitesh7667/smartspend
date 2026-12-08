import "dotenv/config";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client.ts";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is not defined.");
}

// Reuse a single pool and PrismaClient instance across the application process.
const globalForPrisma = globalThis;

const pool =
  globalForPrisma.__smartSpendPgPool ??
  new Pool({
    connectionString: process.env.DATABASE_URL,
  });

const adapter = new PrismaPg(pool);

const prisma =
  globalForPrisma.__smartSpendPrisma ??
  new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.__smartSpendPgPool = pool;
  globalForPrisma.__smartSpendPrisma = prisma;
}

/**
 * Verifies live connectivity to PostgreSQL using a lightweight SELECT 1 query.
 * @returns {Promise<{ connected: boolean, latencyMs: number, error?: string }>}
 */
export async function checkDatabaseHealth() {
  const startedAt = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    return {
      connected: true,
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      connected: false,
      latencyMs: Date.now() - startedAt,
      error: error?.code || error?.message || "Database connection failed",
    };
  }
}

/**
 * Gracefully closes Prisma Client and the underlying pg connection pool.
 */
export async function disconnectDatabase() {
  await prisma.$disconnect();
  await pool.end();
}

export { prisma, pool };
export default prisma;
