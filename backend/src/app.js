import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { env } from "./config/env.js";
import { checkDatabaseHealth } from "./config/db.js";
import authRoutes from "./routes/auth.routes.js";
import uploadRoutes from "./routes/upload.routes.js";
import statementRoutes from "./routes/statement.routes.js";
import categoryRoutes from "./routes/category.routes.js";
import ruleRoutes from "./routes/rule.routes.js";
import transactionRoutes from "./routes/transaction.routes.js";
import reconciliationRoutes from "./routes/reconciliation.routes.js";
import accountRoutes from "./routes/account.routes.js";
import analyticsRoutes from "./routes/analytics.routes.js";
import { AppError } from "./utils/AppError.js";
import { errorHandler, notFoundHandler } from "./middleware/error.middleware.js";

const app = express();
app.set("trust proxy", 1);

// Strict CORS allowlist with credentialed cookies
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const normalizedOrigin = origin.replace(/\/+$/, "");
      if (normalizedOrigin !== "*" && env.corsOrigins.includes(normalizedOrigin)) {
        return callback(null, true);
      }
      return callback(new AppError(403, "CORS_ORIGIN_DENIED", "Origin is not allowed by CORS policy."));
    },
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    exposedHeaders: ["X-Export-Row-Count", "Content-Disposition"],
  })
);
app.use(cookieParser());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));


app.get("/health", (_req, res) => {
  res.status(200).json({
    success: true,
    status: "ok",
    timestamp: new Date().toISOString(),
    message: "SmartSpend API is running",
  });
});

// Health Check API (verifies both Express API and PostgreSQL connectivity)
app.get("/api/health", async (_req, res) => {
  const dbHealth = await checkDatabaseHealth();
  const timestamp = new Date().toISOString();

  if (!dbHealth.connected) {
    return res.status(503).json({
      success: false,
      status: "degraded",
      message: "SmartSpend API is running, but database connection failed",
      database: {
        status: "disconnected",
        latencyMs: dbHealth.latencyMs,
        error: dbHealth.error,
      },
      timestamp,
    });
  }

  return res.status(200).json({
    success: true,
    status: "ok",
    message: "SmartSpend API is running",
    database: {
      status: "connected",
      latencyMs: dbHealth.latencyMs,
    },
    timestamp,
  });
});

// Feature routes
app.use("/api/auth", authRoutes);
app.use("/api/uploads", uploadRoutes);
app.use("/api/statements", statementRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/rules", ruleRoutes);
app.use("/api/transactions", transactionRoutes);
app.use("/api/reconciliation", reconciliationRoutes);
app.use("/api/accounts", accountRoutes);
app.use("/api/analytics", analyticsRoutes);

// 404 and centralized error handling
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
