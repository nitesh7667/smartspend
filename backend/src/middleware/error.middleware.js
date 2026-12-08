import multer from "multer";
import { ZodError } from "zod";
import { AppError } from "../utils/AppError.js";
import { env } from "../config/env.js";

/**
 * Handles requests to unknown routes with a consistent JSON 404 response.
 */
export function notFoundHandler(req, res) {
  return res.status(404).json({
    success: false,
    error: {
      code: "NOT_FOUND",
      message: `Route ${req.method} ${req.originalUrl} not found.`,
    },
  });
}

/**
 * Maps operational errors, Multer upload errors, Zod validation errors,
 * and Prisma database errors into safe HTTP responses without leaking internals.
 */
export function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    });
  }

  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        success: false,
        error: {
          code: "FILE_SIZE_EXCEEDED",
          message: `File exceeds the maximum allowed size of ${Math.round(env.maxFileSizeBytes / (1024 * 1024))} MB.`,
        },
      });
    }
    if (err.code === "LIMIT_FILE_COUNT") {
      return res.status(400).json({
        success: false,
        error: {
          code: "TOO_MANY_FILES",
          message: `Too many files uploaded. Maximum allowed per request is ${env.maxFilesPerRequest}.`,
        },
      });
    }
    if (err.code === "LIMIT_UNEXPECTED_FILE") {
      return res.status(400).json({
        success: false,
        error: {
          code: "UNEXPECTED_FILE_FIELD",
          message: "Unexpected upload field name. Use the 'files' field for statement uploads.",
        },
      });
    }
    return res.status(400).json({
      success: false,
      error: {
        code: "UPLOAD_ERROR",
        message: "Failed to process multipart file upload.",
      },
    });
  }

  if (err instanceof ZodError) {
    return res.status(400).json({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed.",
        details: err.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    });
  }

  // Handle Prisma known request errors safely (without leaking SQL or credentials)
  if (err?.code === "P2002") {
    return res.status(409).json({
      success: false,
      error: {
        code: "UNIQUE_CONSTRAINT_VIOLATION",
        message: "A record with the same unique identifier already exists.",
      },
    });
  }

  if (err?.code === "P2025") {
    return res.status(404).json({
      success: false,
      error: {
        code: "RECORD_NOT_FOUND",
        message: "Requested resource was not found.",
      },
    });
  }

  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({
      success: false,
      error: {
        code: "INVALID_JSON",
        message: "Malformed JSON request body.",
      },
    });
  }

  // Log server-side error summary without sending stack traces or paths to client
  console.error("Unhandled server error:", err?.name || "Error", err?.code || "", err?.message || err);

  return res.status(500).json({
    success: false,
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "An unexpected server error occurred.",
    },
  });
}
