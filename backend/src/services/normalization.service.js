import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { AppError } from "../utils/AppError.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import {
  inferDocumentNumberStyle,
  inferStatementDateFormat,
  parseDeterministicDate,
  resolveAmountAndDirection,
  resolveCurrency,
} from "../utils/financialParsers.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function mapPaymentMethod(statementType) {
  if (statementType === "BANK_STATEMENT") return "bank_account";
  if (statementType === "CREDIT_CARD_STATEMENT") return "credit_card";
  if (statementType === "PAYMENT_EXPORT") return "payment_gateway";
  return null;
}

/**
 * Resolves the active columnMapping and detectedHeaders for a given RawExtractedRow,
 * supporting per-worksheet Excel mappings as well as CSV and PDF single mappings.
 */
function resolveRowColumnContext(statement, rawRow) {
  const meta = statement.errorSummary || {};
  if (rawRow.sheetName && Array.isArray(meta.sheets)) {
    const sheetMeta = meta.sheets.find((s) => s.sheetName === rawRow.sheetName);
    if (sheetMeta && sheetMeta.columnMapping) {
      return {
        columnMapping: sheetMeta.columnMapping,
        detectedHeaders: sheetMeta.detectedHeaders || meta.detectedHeaders || [],
      };
    }
  }
  return {
    columnMapping: meta.columnMapping || {},
    detectedHeaders: meta.detectedHeaders || [],
  };
}

/**
 * Extracts raw text for an Excel/CSV/PDF cell, preserving exact numeric precision
 * from Excel _rawCellValues when Excel formatted/rounded display text differs.
 */
function extractMoneyText(rawData, columnName) {
  if (!columnName) return "";
  const displayVal = rawData[columnName];
  const rawCell = rawData._rawCellValues?.[columnName];
  if (rawCell?.type === "number" && rawCell.rawValue !== undefined && rawCell.rawValue !== null) {
    return String(rawCell.rawValue);
  }
  return String(displayVal ?? "").trim();
}

function extractDateText(rawData, columnName) {
  if (!columnName) return "";
  const displayVal = String(rawData[columnName] ?? "").trim();
  if (displayVal) return displayVal;
  const rawCell = rawData._rawCellValues?.[columnName];
  if (rawCell?.type === "date" && rawCell.rawValue) {
    return String(rawCell.rawValue);
  }
  return "";
}

async function computeStatementReviewCounts(tx, statementId, userId) {
  const [grouped, unnormalizedErrorCount] = await Promise.all([
    tx.transaction.groupBy({
      by: ["reviewStatus"],
      where: { statementId, userId },
      _count: { _all: true },
    }),
    tx.rawExtractedRow.count({
      where: {
        statementId,
        parseStatus: "ERROR",
        transaction: { is: null },
      },
    }),
  ]);

  const counts = {
    STAGING: 0,
    PENDING: 0,
    APPROVED: 0,
    REJECTED: 0,
  };
  for (const row of grouped) {
    counts[row.reviewStatus] = row._count._all;
  }

  // Count eligible VALID/WARNING rows that could not be normalized (missing amount/direction)
  const unnormalizedWarningOrValidCount = await tx.rawExtractedRow.count({
    where: {
      statementId,
      parseStatus: { in: ["VALID", "WARNING"] },
      transaction: { is: null },
    },
  });

  const unresolvedTotal =
    counts.STAGING +
    counts.PENDING +
    unnormalizedErrorCount +
    unnormalizedWarningOrValidCount;

  return {
    counts,
    unnormalizedErrorCount: unnormalizedErrorCount + unnormalizedWarningOrValidCount,
    unresolvedTotal,
  };
}

async function syncImportBatchCommitStatus(tx, importBatchId) {
  const [batch, statements] = await Promise.all([
    tx.importBatch.findUnique({
      where: { id: importBatchId },
      select: { status: true, completedAt: true },
    }),
    tx.statement.findMany({
      where: { importBatchId },
      select: { status: true },
    }),
  ]);
  if (!batch || statements.length === 0) return;

  const allCommitted = statements.every((s) => s.status === "COMMITTED");
  const anyProcessing = statements.some((s) => s.status === "PROCESSING");
  const allPending = statements.every((s) => s.status === "PENDING");
  const anyPending = statements.some((s) => s.status === "PENDING");
  const allFailed = statements.every((s) => s.status === "FAILED");

  let nextStatus = "PREVIEW_READY";
  if (anyProcessing) nextStatus = "PROCESSING";
  else if (allPending) nextStatus = "PENDING";
  else if (anyPending) nextStatus = "PROCESSING";
  else if (allCommitted) nextStatus = "COMMITTED";
  else if (allFailed) nextStatus = "FAILED";

  let nextCompletedAt = null;
  if (nextStatus === "COMMITTED" || nextStatus === "FAILED") {
    nextCompletedAt =
      batch.status === nextStatus && batch.completedAt ? batch.completedAt : new Date();
  }

  await tx.importBatch.update({
    where: { id: importBatchId },
    data: {
      status: nextStatus,
      completedAt: nextCompletedAt,
    },
  });
}

/**
 * Normalizes eligible RawExtractedRow records for a Statement into canonical
 * Transaction rows inside a database transaction.
 *
 * - Idempotent: existing transactions (including edited/approved/rejected) are never overwritten.
 * - Atomic claim: prevents concurrent normalization races.
 * - Never invents missing amounts, directions, currencies, or ambiguous dates.
 */
export async function normalizeStatement(
  statementId,
  { dateFormatHint = null, defaultCurrency = null, userId } = {}
) {
  const tenantUserId = assertTenantUserId(userId);
  const statement = await prisma.statement.findFirst({
    where: { id: statementId, userId: tenantUserId },
    include: {
      account: {
        select: { id: true, name: true, maskedIdentifier: true, currency: true },
      },
    },
  });

  if (!statement) {
    throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
  }

  if (statement.status === "PENDING" || statement.status === "FAILED") {
    throw new AppError(
      409,
      "STATEMENT_NOT_READY_FOR_NORMALIZATION",
      `Statement cannot be normalized while in '${statement.status}' status. Extract rows first.`
    );
  }

  // If already COMMITTED, return idempotent summary without modifying existing transactions
  if (statement.status === "COMMITTED") {
    const existing = await buildNormalizationSummary(statement.id, tenantUserId, true);
    return existing;
  }

  // Atomic per-statement claim under row lock (Statement -> ImportBatch lock order prevents deadlocks)
  const claim = await prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw`
      SELECT "id", "status", "importBatchId"
      FROM "statements"
      WHERE "id" = ${statementId}::uuid
        AND "userId" = ${tenantUserId}::uuid
      FOR UPDATE
    `;

    if (lockedRows.length === 0) {
      return { outcome: "NOT_FOUND" };
    }

    const lockedStmt = lockedRows[0];
    if (lockedStmt.status === "PENDING" || lockedStmt.status === "FAILED") {
      return { outcome: "NOT_READY", status: lockedStmt.status };
    }
    if (lockedStmt.status === "COMMITTED") {
      return { outcome: "COMMITTED" };
    }
    if (lockedStmt.status === "PROCESSING") {
      return { outcome: "IN_PROGRESS" };
    }

    await tx.statement.update({
      where: { id: statementId },
      data: { status: "PROCESSING" },
    });
    await syncImportBatchCommitStatus(tx, lockedStmt.importBatchId);
    return { outcome: "CLAIMED" };
  });

  if (claim.outcome === "NOT_FOUND") {
    throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
  }
  if (claim.outcome === "NOT_READY") {
    throw new AppError(
      409,
      "STATEMENT_NOT_READY_FOR_NORMALIZATION",
      `Statement cannot be normalized while in '${claim.status}' status. Extract rows first.`
    );
  }
  if (claim.outcome === "COMMITTED") {
    return buildNormalizationSummary(statement.id, tenantUserId, true);
  }
  if (claim.outcome === "IN_PROGRESS") {
    throw new AppError(
      409,
      "NORMALIZATION_IN_PROGRESS",
      "Statement normalization is already in progress."
    );
  }

  try {
    const rawRows = await prisma.rawExtractedRow.findMany({
      where: { statementId: statement.id, statement: { userId: tenantUserId } },
      include: {
        transaction: { select: { id: true } },
      },
      orderBy: [{ sheetName: "asc" }, { pageNumber: "asc" }, { rowNumber: "asc" }],
    });

    const eligibleRows = rawRows.filter(
      (r) => (r.parseStatus === "VALID" || r.parseStatus === "WARNING") && !r.transaction
    );
    const alreadyNormalizedCount = rawRows.filter((r) => Boolean(r.transaction)).length;

    // If all normalizable rows already have Transaction records, restore PREVIEW_READY atomically and return
    if (eligibleRows.length === 0 && alreadyNormalizedCount > 0) {
      await prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw`
          SELECT "id", "status", "importBatchId"
          FROM "statements"
          WHERE "id" = ${statement.id}::uuid
            AND "userId" = ${tenantUserId}::uuid
          FOR UPDATE
        `;
        const lockedStmt = lockedRows[0];
        if (lockedStmt && lockedStmt.status === "PROCESSING") {
          await tx.statement.update({
            where: { id: statement.id },
            data: { status: "PREVIEW_READY" },
          });
          await syncImportBatchCommitStatus(tx, lockedStmt.importBatchId);
        }
      });
      return buildNormalizationSummary(statement.id, tenantUserId, true);
    }

    // Gather statement-wide date & number-style evidence across eligible rows
    const allDateTexts = [];
    const allAmountTexts = [];
    for (const row of eligibleRows) {
      const { columnMapping } = resolveRowColumnContext(statement, row);
      const rawData = row.rawData || {};
      if (columnMapping.date) allDateTexts.push(extractDateText(rawData, columnMapping.date));
      if (columnMapping.postingDate) {
        allDateTexts.push(extractDateText(rawData, columnMapping.postingDate));
      }
      for (const col of [columnMapping.amount, columnMapping.debit, columnMapping.credit]) {
        if (col) {
          const val = String(rawData[col] ?? "").trim();
          if (val) allAmountTexts.push(val);
        }
      }
    }

    const dateFormatContext = inferStatementDateFormat(allDateTexts, dateFormatHint);
    const numberStyle = inferDocumentNumberStyle(allAmountTexts);
    const effectiveDefaultCurrency = defaultCurrency || statement.account?.currency || null;

    const transactionsToCreate = [];
    const skippedUnnormalizableRows = [];
    const failedRawRowUpdates = [];

    for (const rawRow of eligibleRows) {
      const { columnMapping, detectedHeaders } = resolveRowColumnContext(statement, rawRow);
      const rawData = rawRow.rawData || {};
      const issues = [];

      // Carry forward Phase 4 extraction warnings
      if (Array.isArray(rawRow.validationIssues)) {
        for (const issue of rawRow.validationIssues) {
          issues.push({ ...issue, stage: "extraction" });
        }
      }

      // 1. Resolve currency without silently inventing INR
      const rawCurrencyCell = columnMapping.currency ? rawData[columnMapping.currency] : "";
      const rawMoneyDisplayTexts = [
        columnMapping.amount ? rawData[columnMapping.amount] : "",
        columnMapping.debit ? rawData[columnMapping.debit] : "",
        columnMapping.credit ? rawData[columnMapping.credit] : "",
      ]
        .map((v) => String(v ?? "").trim())
        .filter(Boolean);

      const headerTexts = [
        columnMapping.amount,
        columnMapping.debit,
        columnMapping.credit,
        columnMapping.currency,
        ...detectedHeaders,
      ].filter(Boolean);

      const currencyResult = resolveCurrency({
        rawCurrencyCell,
        rawAmountTexts: rawMoneyDisplayTexts,
        headerTexts,
        defaultCurrency: effectiveDefaultCurrency,
      });
      if (currencyResult.issues.length > 0) {
        for (const cIssue of currencyResult.issues) {
          issues.push({ ...cIssue, stage: "normalization" });
        }
      }

      // 2. Resolve exact Prisma.Decimal amount and DEBIT/CREDIT direction
      const hasSplitColumns = Boolean(columnMapping.debit || columnMapping.credit);
      const amountResult = resolveAmountAndDirection({
        rawDebitText: extractMoneyText(rawData, columnMapping.debit),
        rawCreditText: extractMoneyText(rawData, columnMapping.credit),
        rawAmountText: extractMoneyText(rawData, columnMapping.amount),
        rawDirectionText: columnMapping.direction ? rawData[columnMapping.direction] : "",
        hasSplitColumns,
        currency: currencyResult.currency,
        numberStyle,
      });

      if (!amountResult.ok) {
        const failureIssue = {
          code: amountResult.code,
          message: amountResult.message,
          stage: "normalization",
        };
        skippedUnnormalizableRows.push({
          rawRowId: rawRow.id,
          pageNumber: rawRow.pageNumber,
          sheetName: rawRow.sheetName,
          rowNumber: rawRow.rowNumber,
          rawData: rawRow.rawData,
          issue: failureIssue,
        });
        failedRawRowUpdates.push({ rawRowId: rawRow.id, issue: failureIssue });
        continue;
      }

      if (amountResult.issues.length > 0) {
        for (const aIssue of amountResult.issues) {
          issues.push({ ...aIssue, stage: "normalization" });
        }
      }

      // 3. Deterministic date parsing (UTC date-only; null when ambiguous)
      const rawDateText = columnMapping.date ? extractDateText(rawData, columnMapping.date) : "";
      const rawPostingDateText = columnMapping.postingDate
        ? extractDateText(rawData, columnMapping.postingDate)
        : null;

      let transactionDate = null;
      let dateAmbiguousOrInvalid = false;

      if (!rawDateText) {
        dateAmbiguousOrInvalid = true;
        issues.push({
          code: "MISSING_DATE",
          message: "Transaction date is missing; preserved null for review.",
          stage: "normalization",
        });
      } else {
        const dateResult = parseDeterministicDate(rawDateText, dateFormatContext);
        if (!dateResult.ok) {
          dateAmbiguousOrInvalid = true;
          issues.push({
            code: dateResult.code,
            message: dateResult.message,
            stage: "normalization",
          });
        } else if (dateResult.ambiguous) {
          dateAmbiguousOrInvalid = true;
          issues.push({
            code: dateResult.code,
            message: dateResult.message,
            stage: "normalization",
          });
        } else {
          transactionDate = dateResult.date;
          if (dateResult.inferenceReason) {
            issues.push({
              code: "DATE_FORMAT_INFERRED",
              message: dateResult.inferenceReason,
              stage: "normalization",
              severity: "info",
            });
          }
        }
      }

      let postingDate = null;
      if (rawPostingDateText) {
        const postDateResult = parseDeterministicDate(rawPostingDateText, dateFormatContext);
        if (postDateResult.ok && !postDateResult.ambiguous) {
          postingDate = postDateResult.date;
        } else {
          issues.push({
            code: postDateResult.code || "AMBIGUOUS_POSTING_DATE",
            message: postDateResult.message || `Posting date '${rawPostingDateText}' could not be resolved.`,
            stage: "normalization",
          });
        }
      }

      // 4. Description, reference, and account metadata
      const rawDescription = columnMapping.description
        ? String(rawData[columnMapping.description] ?? "").trim()
        : "";
      if (!rawDescription) {
        issues.push({
          code: "EMPTY_DESCRIPTION",
          message: "Transaction description is empty; flagged for review.",
          stage: "normalization",
        });
      }

      const referenceNumber = columnMapping.reference
        ? String(rawData[columnMapping.reference] ?? "").trim() || null
        : null;

      const accountName =
        statement.account?.maskedIdentifier ||
        statement.account?.name ||
        (columnMapping.account ? String(rawData[columnMapping.account] ?? "").trim() || null : null);

      const actionableIssues = issues.filter((i) => i.severity !== "info");
      const requiresReview =
        rawRow.parseStatus === "WARNING" ||
        dateAmbiguousOrInvalid ||
        currencyResult.needsReview ||
        amountResult.issues.length > 0 ||
        !rawDescription ||
        actionableIssues.length > 0;

      const reviewStatus = requiresReview ? "PENDING" : "STAGING";
      let confidenceScore = new Prisma.Decimal("1.00");
      if (requiresReview) {
        confidenceScore =
          actionableIssues.length >= 2 || rawData._pdfMeta?.uncertainColumnAlignment
            ? new Prisma.Decimal("0.55")
            : new Prisma.Decimal("0.75");
      }

      transactionsToCreate.push({
        userId: statement.userId,
        accountId: statement.accountId,
        statementId: statement.id,
        importBatchId: statement.importBatchId,
        rawRowId: rawRow.id,
        transactionDate,
        rawDateText: rawDateText || null,
        postingDate,
        rawPostingDateText: rawPostingDateText || null,
        description: rawDescription,
        merchant: null,
        amount: amountResult.amount,
        signedAmount: amountResult.signedAmount,
        currency: currencyResult.currency,
        direction: amountResult.direction,
        transactionType: amountResult.direction, // Explicitly DEBIT or CREDIT
        paymentMethod: mapPaymentMethod(statement.statementType),
        accountName,
        referenceNumber,
        sourcePage: rawRow.pageNumber,
        sourceRow: rawRow.rowNumber,
        confidenceScore,
        reviewStatus,
        normalizationIssues: issues.length > 0 ? issues : null,
      });
    }

    // 5. Persist normalized transactions atomically while verifying PROCESSING lock & fresh metadata
    await prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw`
        SELECT "id", "status", "importBatchId", "errorSummary"
        FROM "statements"
        WHERE "id" = ${statement.id}::uuid
          AND "userId" = ${tenantUserId}::uuid
        FOR UPDATE
      `;
      const lockedStmt = lockedRows[0];
      if (!lockedStmt || lockedStmt.status !== "PROCESSING") {
        throw new AppError(
          409,
          "NORMALIZATION_STATE_CONFLICT",
          `Statement state changed concurrently to '${lockedStmt?.status || "UNKNOWN"}' during normalization.`
        );
      }

      if (transactionsToCreate.length > 0) {
        await tx.transaction.createMany({
          data: transactionsToCreate,
          skipDuplicates: true,
        });
      }

      const freshMeta =
        lockedStmt.errorSummary && typeof lockedStmt.errorSummary === "object"
          ? lockedStmt.errorSummary
          : {};

      const updatedCount = await tx.statement.updateMany({
        where: { id: statement.id, userId: tenantUserId, status: "PROCESSING" },
        data: {
          status: "PREVIEW_READY",
          errorSummary: {
            ...freshMeta,
            normalizationMeta: {
              normalizedAt: new Date().toISOString(),
              dateFormatResolution: dateFormatContext,
              numberStyle,
              createdCount: transactionsToCreate.length,
              unnormalizableCount: skippedUnnormalizableRows.length,
              unnormalizableErrors: failedRawRowUpdates,
            },
          },
        },
      });

      if (updatedCount.count === 0) {
        throw new AppError(
          409,
          "NORMALIZATION_STATE_CONFLICT",
          "Statement left PROCESSING state before normalization could finish."
        );
      }

      await syncImportBatchCommitStatus(tx, lockedStmt.importBatchId);
    });

    return buildNormalizationSummary(statement.id, tenantUserId, false, skippedUnnormalizableRows);
  } catch (err) {
    // Recover Statement back to PREVIEW_READY & sync ImportBatch so neither remains stuck in PROCESSING
    try {
      await prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw`
          SELECT "id", "status", "importBatchId"
          FROM "statements"
          WHERE "id" = ${statement.id}::uuid
            AND "userId" = ${tenantUserId}::uuid
          FOR UPDATE
        `;
        const lockedStmt = lockedRows[0];
        if (lockedStmt && lockedStmt.status === "PROCESSING") {
          await tx.statement.update({
            where: { id: statement.id },
            data: { status: "PREVIEW_READY" },
          });
          await syncImportBatchCommitStatus(tx, lockedStmt.importBatchId);
        }
      });
    } catch (recoveryErr) {
      console.error("Failed to restore Statement status after normalization error:", recoveryErr.message);
    }
    throw err;
  }
}

async function buildNormalizationSummary(
  statementId,
  userId,
  idempotent,
  unnormalizableFromRun = null
) {
  const tenantUserId = assertTenantUserId(userId);
  const [statement, transactions, rawRows] = await Promise.all([
    prisma.statement.findFirst({ where: { id: statementId, userId: tenantUserId } }),
    prisma.transaction.findMany({
      where: { statementId, userId: tenantUserId },
      include: {
        rawRow: {
          select: {
            id: true,
            pageNumber: true,
            sheetName: true,
            rowNumber: true,
            rawText: true,
            parseStatus: true,
            validationIssues: true,
          },
        },
      },
      orderBy: [{ sourcePage: "asc" }, { sourceRow: "asc" }, { createdAt: "asc" }],
    }),
    prisma.rawExtractedRow.findMany({
      where: { statementId, statement: { userId: tenantUserId } },
      include: { transaction: { select: { id: true } } },
      orderBy: [{ sheetName: "asc" }, { pageNumber: "asc" }, { rowNumber: "asc" }],
    }),
  ]);
  if (!statement) {
    throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
  }

  const counts = { STAGING: 0, PENDING: 0, APPROVED: 0, REJECTED: 0 };
  for (const t of transactions) {
    counts[t.reviewStatus] = (counts[t.reviewStatus] || 0) + 1;
  }

  const normalizationMeta = statement.errorSummary?.normalizationMeta || null;
  const hasNormalizedOnce =
    Boolean(normalizationMeta?.normalizedAt) || transactions.length > 0;

  const skippedSummaryCount = rawRows.filter((r) => r.parseStatus === "SKIPPED_SUMMARY").length;
  const persistedErrors = Array.isArray(normalizationMeta?.unnormalizableErrors)
    ? normalizationMeta.unnormalizableErrors
    : [];
  const runErrors = unnormalizableFromRun || persistedErrors;

  const awaitingNormalizationRows = [];
  const unnormalizableErrorRows = [];
  let parserErrorCount = 0;
  let normalizationErrorCount = 0;

  for (const r of rawRows) {
    if (r.parseStatus === "SKIPPED_SUMMARY" || r.transaction) {
      continue;
    }

    if (r.parseStatus === "ERROR") {
      parserErrorCount += 1;
      unnormalizableErrorRows.push({
        rawRowId: r.id,
        pageNumber: r.pageNumber,
        sheetName: r.sheetName,
        rowNumber: r.rowNumber,
        parseStatus: r.parseStatus,
        errorCategory: "parser",
        rawData: r.rawData,
        rawText: r.rawText,
        parserErrors: r.validationIssues || null,
        normalizationError: null,
      });
      continue;
    }

    // Eligible VALID or WARNING row without a Transaction
    if (!hasNormalizedOnce) {
      awaitingNormalizationRows.push({
        rawRowId: r.id,
        pageNumber: r.pageNumber,
        sheetName: r.sheetName,
        rowNumber: r.rowNumber,
        parseStatus: r.parseStatus,
        rawData: r.rawData,
        rawText: r.rawText,
        parserErrors: r.validationIssues || null,
      });
    } else {
      normalizationErrorCount += 1;
      const match = runErrors.find((u) => u.rawRowId === r.id);
      unnormalizableErrorRows.push({
        rawRowId: r.id,
        pageNumber: r.pageNumber,
        sheetName: r.sheetName,
        rowNumber: r.rowNumber,
        parseStatus: r.parseStatus,
        errorCategory: "normalization",
        rawData: r.rawData,
        rawText: r.rawText,
        parserErrors: r.validationIssues || null,
        normalizationError: match?.issue || null,
      });
    }
  }

  return {
    idempotent,
    statementId: statement.id,
    importBatchId: statement.importBatchId,
    statementStatus: statement.status,
    normalizationStatus: hasNormalizedOnce ? "COMPLETED" : "NOT_STARTED",
    counts: {
      rawRowTotal: rawRows.length,
      totalNormalized: transactions.length,
      awaitingNormalizationCount: awaitingNormalizationRows.length,
      ...counts,
      skippedSummaryCount,
      parserErrorCount,
      normalizationErrorCount,
      unnormalizableErrorCount: unnormalizableErrorRows.length,
    },
    normalizationMeta,
    transactions,
    awaitingNormalizationRows,
    unnormalizableErrorRows,
  };
}

/**
 * Normalizes all PREVIEW_READY statements in an ImportBatch.
 */
export async function normalizeBatchStatements(batchId, { userId, ...options } = {}) {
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
      const normalized = await normalizeStatement(stmt.id, { ...options, userId: tenantUserId });
      results.push({
        statementId: stmt.id,
        originalFileName: stmt.originalFileName,
        status: "ok",
        ...normalized,
      });
    } catch (err) {
      results.push({
        statementId: stmt.id,
        originalFileName: stmt.originalFileName,
        status: "error",
        error: {
          code: err?.code || "NORMALIZATION_FAILED",
          message: err?.message || "Statement normalization failed.",
        },
      });
    }
  }

  return {
    batchId: batch.id,
    results,
  };
}

/**
 * Returns normalized preview transactions alongside full source rawRow traceability
 * and any un-normalizable raw rows requiring attention before commit.
 */
export async function getStatementPreview(statementId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const statement = await prisma.statement.findFirst({
    where: { id: statementId, userId: tenantUserId },
  });

  if (!statement) {
    throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
  }

  if (statement.status === "PENDING" || statement.status === "PROCESSING") {
    throw new AppError(
      409,
      "STATEMENT_NOT_READY_FOR_PREVIEW",
      `Statement is currently '${statement.status}' and has not finished extraction.`
    );
  }

  return buildNormalizationSummary(statementId, tenantUserId, true);
}

/**
 * Commits STAGING transactions for a statement to APPROVED.
 * - Respects optional `transactionIds` selection.
 * - Never auto-approves PENDING rows.
 * - Preserves APPROVED and REJECTED rows untouched.
 * - Sets Statement.status = COMMITTED only when zero unresolved rows remain.
 */
export async function commitStatementTransactions(statementId, { transactionIds, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const hasExplicitSelection = transactionIds !== undefined && transactionIds !== null;

  if (hasExplicitSelection) {
    if (!Array.isArray(transactionIds) || transactionIds.length === 0) {
      throw new AppError(
        400,
        "EMPTY_TRANSACTION_SELECTION",
        "transactionIds cannot be empty when supplied. Omit transactionIds to commit all STAGING transactions."
      );
    }

    const invalidIds = transactionIds.filter(
      (id) => typeof id !== "string" || !UUID_REGEX.test(id)
    );
    if (invalidIds.length > 0) {
      throw new AppError(
        400,
        "INVALID_TRANSACTION_IDS",
        "One or more transactionIds are not valid UUIDs.",
        { invalidIds }
      );
    }
  }

  const outcome = await prisma.$transaction(async (tx) => {
    // Lock Statement row FIRST (Statement -> Transaction -> ImportBatch) so concurrent
    // commits & normalizations serialize without deadlocks or stale status checks.
    const lockedRows = await tx.$queryRaw`
      SELECT "id", "status", "importBatchId"
      FROM "statements"
      WHERE "id" = ${statementId}::uuid
        AND "userId" = ${tenantUserId}::uuid
      FOR UPDATE
    `;

    if (lockedRows.length === 0) {
      throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
    }

    const statement = lockedRows[0];

    if (statement.status === "PROCESSING") {
      throw new AppError(
        409,
        "NORMALIZATION_IN_PROGRESS",
        "Statement cannot be committed while extraction or normalization is PROCESSING."
      );
    }

    if (statement.status !== "PREVIEW_READY" && statement.status !== "COMMITTED") {
      throw new AppError(
        409,
        "STATEMENT_NOT_READY_FOR_COMMIT",
        `Statement in '${statement.status}' status cannot be committed.`
      );
    }

    let skippedPendingIds = [];

    if (hasExplicitSelection) {
      const requestedIds = [...new Set(transactionIds)];
      const selected = await tx.transaction.findMany({
        where: {
          statementId,
          userId: tenantUserId,
          id: { in: requestedIds },
        },
        select: { id: true, reviewStatus: true },
      });

      const foundInStatement = new Set(selected.map((t) => t.id));
      const missingIds = requestedIds.filter((id) => !foundInStatement.has(id));

      if (missingIds.length > 0) {
        const foreignRows = await tx.transaction.findMany({
          where: { id: { in: missingIds }, userId: tenantUserId },
          select: { id: true },
        });
        const foreignSet = new Set(foreignRows.map((r) => r.id));
        const foreignIds = missingIds.filter((id) => foreignSet.has(id));
        const nonexistentIds = missingIds.filter((id) => !foreignSet.has(id));

        throw new AppError(
          400,
          foreignIds.length > 0 ? "FOREIGN_TRANSACTION_IDS" : "TRANSACTION_IDS_NOT_FOUND",
          foreignIds.length > 0
            ? "One or more transactionIds belong to a different statement."
            : "One or more transactionIds were not found.",
          { foreignIds, nonexistentIds }
        );
      }

      skippedPendingIds = selected
        .filter((t) => t.reviewStatus === "PENDING")
        .map((t) => t.id);

      const stagingIds = selected
        .filter((t) => t.reviewStatus === "STAGING")
        .map((t) => t.id);

      if (stagingIds.length > 0) {
        await tx.transaction.updateMany({
          where: {
            statementId,
            userId: tenantUserId,
            id: { in: stagingIds },
            reviewStatus: "STAGING",
          },
          data: { reviewStatus: "APPROVED" },
        });
      }
    } else {
      // Explicit full-commit branch when transactionIds is omitted
      await tx.transaction.updateMany({
        where: {
          statementId,
          userId: tenantUserId,
          reviewStatus: "STAGING",
        },
        data: { reviewStatus: "APPROVED" },
      });
    }

    const { counts, unnormalizedErrorCount, unresolvedTotal } = await computeStatementReviewCounts(
      tx,
      statementId,
      tenantUserId
    );

    const nextStatementStatus = unresolvedTotal === 0 ? "COMMITTED" : "PREVIEW_READY";

    const updatedStatement = await tx.statement.update({
      where: { id: statementId },
      data: { status: nextStatementStatus },
    });

    await syncImportBatchCommitStatus(tx, statement.importBatchId);

    return {
      statementId: updatedStatement.id,
      statementStatus: updatedStatement.status,
      skippedPendingIds,
      counts: {
        ...counts,
        unnormalizedErrorCount,
        unresolvedTotal,
      },
    };
  });

  return outcome;
}
