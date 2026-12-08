import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import prisma from "../config/db.js";
import { env } from "../config/env.js";
import { AppError } from "../utils/AppError.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import { parserRegistry } from "../parsers/parser.registry.js";
import { sanitizePostgresNulBytes } from "../parsers/columnDetector.js";
import { identifyDocument } from "./documentIdentification.service.js";

function computeRowFingerprint(statementId, row) {
  const payload = JSON.stringify({
    statementId,
    sheetName: row.sheetName || "",
    pageNumber: row.pageNumber ?? 1,
    rowNumber: row.rowNumber,
    rawData: row.rawData,
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

/**
 * Derives clear user-facing extraction status from the database ImportBatchStatus
 * and statement errorSummary metadata without altering the existing schema enum.
 */
export function deriveProcessingStatus(statement) {
  if (statement.status === "PENDING") return "PENDING";
  if (statement.status === "PROCESSING") return "PROCESSING";
  if (statement.status === "FAILED") return "FAILED";

  if (statement.status === "PREVIEW_READY" || statement.status === "COMMITTED") {
    const warnings = statement.errorSummary?.warnings || [];
    if (statement.errorRows > 0 || warnings.length > 0) {
      return "COMPLETED_WITH_WARNINGS";
    }
    return "COMPLETED";
  }

  return statement.status;
}

export function formatStatementExtractionSummary(statement) {
  return {
    id: statement.id,
    importBatchId: statement.importBatchId,
    originalFileName: statement.originalFileName,
    storedFileName: path.basename(statement.storedFilePath),
    fileFormat: statement.fileFormat,
    statementType: statement.statementType,
    detectedProfile: statement.detectedProfile,
    dbStatus: statement.status,
    processingStatus: deriveProcessingStatus(statement),
    totalRows: statement.totalRows,
    parsedRows: statement.parsedRows,
    skippedRows: statement.skippedRows,
    errorRows: statement.errorRows,
    extractionMeta: statement.errorSummary || null,
    processedAt: statement.processedAt,
    createdAt: statement.createdAt,
  };
}

/**
 * Recomputes parent ImportBatch aggregates from its child Statement records.
 */
async function syncImportBatchProgress(tx, importBatchId) {
  const statements = await tx.statement.findMany({
    where: { importBatchId },
    select: {
      status: true,
      totalRows: true,
      parsedRows: true,
      errorRows: true,
    },
  });

  const totalFiles = statements.length;
  let processedFiles = 0;
  let totalRows = 0;
  let validRows = 0;
  let errorRows = 0;
  let hasProcessing = false;
  let hasPending = false;
  let failedCount = 0;

  for (const s of statements) {
    totalRows += s.totalRows;
    validRows += s.parsedRows;
    errorRows += s.errorRows;
    if (s.status === "PROCESSING") hasProcessing = true;
    else if (s.status === "PENDING") hasPending = true;
    else {
      processedFiles += 1;
      if (s.status === "FAILED") failedCount += 1;
    }
  }

  let batchStatus = "PENDING";
  if (hasProcessing) {
    batchStatus = "PROCESSING";
  } else if (hasPending && processedFiles > 0) {
    batchStatus = "PROCESSING";
  } else if (!hasPending && totalFiles > 0) {
    batchStatus = failedCount === totalFiles ? "FAILED" : "PREVIEW_READY";
  }

  const isFinished = batchStatus === "PREVIEW_READY" || batchStatus === "FAILED";

  await tx.importBatch.update({
    where: { id: importBatchId },
    data: {
      processedFiles,
      totalRows,
      validRows,
      errorRows,
      status: batchStatus,
      ...(isFinished ? { completedAt: new Date() } : {}),
    },
  });
}

/**
 * Identifies document type and extracts raw rows for a single Statement.
 * Idempotent: if raw rows were already extracted (PREVIEW_READY / COMMITTED),
 * returns existing immutable results without re-inserting or modifying rows.
 */
export async function extractStatement(statementId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const statement = await prisma.statement.findFirst({
    where: { id: statementId, userId: tenantUserId },
  });

  if (!statement) {
    throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
  }

  // Idempotency guard: preserve immutable RawExtractedRows on repeated extraction calls
  if (statement.status === "PREVIEW_READY" || statement.status === "COMMITTED") {
    const existingRowCount = await prisma.rawExtractedRow.count({
      where: { statementId: statement.id },
    });

    if (existingRowCount > 0 || statement.totalRows === 0) {
      return {
        idempotent: true,
        statement: formatStatementExtractionSummary(statement),
      };
    }
  }

  // Ensure a parser is enabled for this file format before mutating status
  const parser = parserRegistry.getParser(statement.fileFormat);

  const absoluteFilePath = path.resolve(env.backendRoot, statement.storedFilePath);

  // Atomic claim so concurrent extraction requests cannot parse the same statement twice
  const claimed = await prisma.$transaction(async (tx) => {
    const claimResult = await tx.statement.updateMany({
      where: {
        id: statement.id,
        userId: tenantUserId,
        status: { in: ["PENDING", "FAILED"] },
      },
      data: { status: "PROCESSING" },
    });

    if (claimResult.count === 0) {
      return false;
    }

    await tx.importBatch.updateMany({
      where: { id: statement.importBatchId, userId: tenantUserId, startedAt: null },
      data: { startedAt: new Date() },
    });
    await tx.importBatch.updateMany({
      where: { id: statement.importBatchId, userId: tenantUserId },
      data: { status: "PROCESSING", completedAt: null },
    });
    return true;
  });

  if (!claimed) {
    const current = await prisma.statement.findFirst({
      where: { id: statement.id, userId: tenantUserId },
    });
    if (current && (current.status === "PREVIEW_READY" || current.status === "COMMITTED")) {
      return {
        idempotent: true,
        statement: formatStatementExtractionSummary(current),
      };
    }
    throw new AppError(
      409,
      "EXTRACTION_IN_PROGRESS",
      "Statement extraction is already in progress."
    );
  }

  try {
    await fsp.access(absoluteFilePath);
  } catch {
    const failedSummary = {
      extractionStatus: "FAILED",
      error: {
        code: "SOURCE_FILE_MISSING",
        message: "Original uploaded statement file could not be found on disk.",
      },
    };
    const failedStatement = await prisma.$transaction(async (tx) => {
      const updated = await tx.statement.update({
        where: { id: statement.id },
        data: {
          status: "FAILED",
          errorSummary: failedSummary,
          processedAt: new Date(),
        },
      });
      await syncImportBatchProgress(tx, statement.importBatchId);
      return updated;
    });

    throw new AppError(500, "SOURCE_FILE_MISSING", failedSummary.error.message, {
      statement: formatStatementExtractionSummary(failedStatement),
    });
  }

  let extraction;
  try {
    extraction = await parser.parse({
      filePath: absoluteFilePath,
      originalFileName: statement.originalFileName,
      fileFormat: statement.fileFormat,
      statementType: statement.statementType,
    });
  } catch (err) {
    const errorCode = err instanceof AppError ? err.code : "EXTRACTION_FAILED";
    const errorMessage = err instanceof AppError ? err.message : "Failed to extract statement rows.";
    const errorDetails = err instanceof AppError ? err.details : undefined;

    const failedSummary = {
      extractionStatus: "FAILED",
      parserName: parser.name,
      error: {
        code: errorCode,
        message: errorMessage,
        ...(errorDetails ? { details: errorDetails } : {}),
      },
    };

    const failedStatement = await prisma.$transaction(async (tx) => {
      const updated = await tx.statement.update({
        where: { id: statement.id },
        data: {
          status: "FAILED",
          errorSummary: failedSummary,
          processedAt: new Date(),
        },
      });
      await syncImportBatchProgress(tx, statement.importBatchId);
      return updated;
    });

    if (err instanceof AppError) {
      throw new AppError(err.statusCode, err.code, err.message, {
        ...(err.details || {}),
        statement: formatStatementExtractionSummary(failedStatement),
      });
    }
    throw err;
  }

  const identification = identifyDocument({
    originalFileName: statement.originalFileName,
    fileFormat: statement.fileFormat,
    existingStatementType: statement.statementType,
    detectedHeaders: extraction.detectedHeaders,
    columnMapping: extraction.columnMapping,
    metadataLines: extraction.metadataLines,
    sampleRows: extraction.rows,
  });

  const parsedRows = extraction.stats.validRows + extraction.stats.warningRows;
  const skippedRows = extraction.stats.skippedSummaryRows;
  const errorRows = extraction.stats.errorRows;
  const totalRows = extraction.stats.totalRows;

  const extractionStatus =
    errorRows > 0 || extraction.warnings.length > 0 ? "COMPLETED_WITH_WARNINGS" : "COMPLETED";

  const { error: _previousError, ...existingMeta } =
    statement.errorSummary && typeof statement.errorSummary === "object"
      ? statement.errorSummary
      : {};

  const errorSummaryPayload = {
    ...existingMeta,
    extractionStatus,
    parserName: extraction.parserName,
    headerRowNumber: extraction.headerRowNumber,
    detectedHeaders: extraction.detectedHeaders,
    columnMapping: extraction.columnMapping,
    ...(extraction.sheets ? { sheets: extraction.sheets } : {}),
    ...(extraction.pdfMeta ? { pdfMeta: extraction.pdfMeta } : {}),
    warnings: extraction.warnings,
    identification: {
      autoDetectedType: identification.autoDetectedType,
      confidence: identification.confidence,
      signals: identification.signals,
    },
    stats: extraction.stats,
  };

  const safeErrorSummaryPayload = sanitizePostgresNulBytes(errorSummaryPayload);

  let updatedStatement;
  try {
    updatedStatement = await prisma.$transaction(async (tx) => {
      if (extraction.rows.length > 0) {
        const rowsToInsert = extraction.rows.map((row) => {
          const safeRawData = sanitizePostgresNulBytes(row.rawData);
          const safeRawText = sanitizePostgresNulBytes(row.rawText);
          const safeIssues = sanitizePostgresNulBytes(row.validationIssues);
          return {
            statementId: statement.id,
            rowNumber: row.rowNumber,
            pageNumber: row.pageNumber ?? 1,
            sheetName: sanitizePostgresNulBytes(row.sheetName || ""),
            rawData: safeRawData,
            rawText: safeRawText,
            rowFingerprint: computeRowFingerprint(statement.id, {
              ...row,
              rawData: safeRawData,
            }),
            parseStatus: row.parseStatus,
            validationIssues: safeIssues,
          };
        });

        await tx.rawExtractedRow.createMany({
          data: rowsToInsert,
          skipDuplicates: true,
        });
      }

      const updated = await tx.statement.update({
        where: { id: statement.id },
        data: {
          statementType: identification.statementType,
          detectedProfile: identification.detectedProfile,
          status: "PREVIEW_READY",
          totalRows,
          parsedRows,
          skippedRows,
          errorRows,
          errorSummary: safeErrorSummaryPayload,
          processedAt: new Date(),
        },
      });

      await syncImportBatchProgress(tx, statement.importBatchId);
      return updated;
    });
  } catch (persistError) {
    console.error(
      "Database persistence failed during statement extraction:",
      persistError?.code || "",
      persistError?.message || persistError
    );

    // Best-effort status recovery so Statement and ImportBatch never stay stuck in PROCESSING
    try {
      await prisma.$transaction(async (tx) => {
        await tx.statement.update({
          where: { id: statement.id },
          data: {
            status: "FAILED",
            errorSummary: {
              extractionStatus: "FAILED",
              parserName: parser.name,
              error: {
                code: "PERSISTENCE_FAILED",
                message: "Failed to persist extracted statement rows.",
              },
            },
            processedAt: new Date(),
          },
        });
        await syncImportBatchProgress(tx, statement.importBatchId);
      });
    } catch (recoveryError) {
      console.error(
        "Failed to mark statement FAILED after persistence error:",
        recoveryError?.message || recoveryError
      );
    }

    if (persistError instanceof AppError) {
      throw persistError;
    }
    throw new AppError(500, "PERSISTENCE_FAILED", "Failed to persist extracted statement rows.");
  }

  return {
    idempotent: false,
    statement: formatStatementExtractionSummary(updatedStatement),
  };
}

/**
 * Triggers extraction for all statements belonging to an ImportBatch.
 */
export async function extractBatchStatements(batchId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const batch = await prisma.importBatch.findFirst({
    where: { id: batchId, userId: tenantUserId },
    include: {
      statements: {
        where: { userId: tenantUserId },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (!batch) {
    throw new AppError(404, "BATCH_NOT_FOUND", "Import batch not found.");
  }

  const results = [];
  for (const stmt of batch.statements) {
    try {
      const extracted = await extractStatement(stmt.id, tenantUserId);
      results.push({
        statementId: stmt.id,
        originalFileName: stmt.originalFileName,
        fileFormat: stmt.fileFormat,
        idempotent: extracted.idempotent,
        processingStatus: extracted.statement.processingStatus,
        statement: extracted.statement,
      });
    } catch (err) {
      results.push({
        statementId: stmt.id,
        originalFileName: stmt.originalFileName,
        fileFormat: stmt.fileFormat,
        processingStatus: err?.code === "PARSER_NOT_IMPLEMENTED" ? "PENDING" : "FAILED",
        error: {
          code: err?.code || "EXTRACTION_FAILED",
          message: err?.message || "Statement extraction failed.",
        },
      });
    }
  }

  const updatedBatch = await prisma.importBatch.findFirst({
    where: { id: batchId, userId: tenantUserId },
  });

  return {
    batch: updatedBatch,
    results,
  };
}

/**
 * Fetches extraction status and metadata for a single Statement.
 */
export async function getStatementDetails(statementId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const statement = await prisma.statement.findFirst({
    where: { id: statementId, userId: tenantUserId },
  });

  if (!statement) {
    throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
  }

  return formatStatementExtractionSummary(statement);
}

/**
 * Lists immutable RawExtractedRow records for a Statement with optional status filtering.
 */
export async function getStatementRawRows(statementId, { status, page = 1, limit = 50, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const statement = await prisma.statement.findFirst({
    where: { id: statementId, userId: tenantUserId },
    select: {
      id: true,
      originalFileName: true,
      fileFormat: true,
      statementType: true,
      detectedProfile: true,
      status: true,
      errorRows: true,
      errorSummary: true,
    },
  });

  if (!statement) {
    throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
  }

  const where = {
    statementId,
    statement: { userId: tenantUserId },
    ...(status ? { parseStatus: status } : {}),
  };

  const skip = (page - 1) * limit;

  const [total, rows] = await Promise.all([
    prisma.rawExtractedRow.count({ where }),
    prisma.rawExtractedRow.findMany({
      where,
      orderBy: [{ sheetName: "asc" }, { pageNumber: "asc" }, { rowNumber: "asc" }],
      skip,
      take: limit,
    }),
  ]);

  return {
    statement: {
      id: statement.id,
      originalFileName: statement.originalFileName,
      fileFormat: statement.fileFormat,
      statementType: statement.statementType,
      detectedProfile: statement.detectedProfile,
      processingStatus: deriveProcessingStatus(statement),
    },
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
    rows,
  };
}

/**
 * Lists Statements with ImportBatch & Account metadata (paginated).
 */
export async function listStatements({
  status,
  fileFormat,
  statementType,
  accountId,
  batchId,
  page = 1,
  limit = 25,
  userId,
} = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const where = {
    userId: tenantUserId,
    ...(status ? { status } : {}),
    ...(fileFormat ? { fileFormat } : {}),
    ...(statementType ? { statementType } : {}),
    ...(accountId ? { accountId } : {}),
    ...(batchId ? { importBatchId: batchId } : {}),
  };

  const skip = (page - 1) * limit;

  const [total, statements] = await Promise.all([
    prisma.statement.count({ where }),
    prisma.statement.findMany({
      where,
      include: {
        importBatch: {
          select: {
            id: true,
            label: true,
            status: true,
            createdAt: true,
            completedAt: true,
          },
        },
        account: {
          select: {
            id: true,
            name: true,
            accountType: true,
            maskedIdentifier: true,
            currency: true,
          },
        },
        _count: {
          select: { rawRows: true, transactions: true },
        },
      },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
  ]);

  return {
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
    statements: statements.map((s) => ({
      ...formatStatementExtractionSummary(s),
      accountId: s.accountId,
      account: s.account || null,
      importBatch: s.importBatch || null,
      rawRowCount: s._count.rawRows,
      transactionCount: s._count.transactions,
      hasNormalized: Boolean(s.errorSummary?.normalizationMeta?.normalizedAt),
    })),
  };
}
