import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { AppError } from "../utils/AppError.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import { normalizeMerchant } from "../utils/merchantNormalizer.js";
import { compileSafeRegex } from "../utils/safeRegex.js";
import { evaluateTransactionCategorization } from "./categorizationEngine.js";

function toSlug(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function loadCategoriesAndActiveRules(tx, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const [categories, activeRules] = await Promise.all([
    tx.category.findMany({
      where: { OR: [{ userId: null, isSystem: true }, { userId: tenantUserId }] },
      orderBy: [{ isSystem: "desc" }, { name: "asc" }],
    }),
    tx.categorizationRule.findMany({
      where: {
        isActive: true,
        OR: [{ userId: null, source: "SYSTEM" }, { userId: tenantUserId }],
      },
      include: { category: true },
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    }),
  ]);

  const categoriesBySlug = new Map(categories.map((c) => [c.slug, c]));
  const categoriesById = new Map(categories.map((c) => [c.id, c]));
  return { categories, activeRules, categoriesBySlug, categoriesById };
}

/**
 * Categorizes normalized transactions for a single Statement deterministically.
 *
 * Safeguards:
 * - Acquires Statement row lock (Statement -> Transaction) to prevent races with Phase 5 commit/normalize.
 * - Rejects PENDING, PROCESSING, and FAILED statements (409).
 * - Never overwrites `isCategoryManual === true` or `reviewStatus === "REJECTED"`.
 * - Default recategorization only targets `STAGING` and `PENDING`; `APPROVED` requires `includeApproved: true`.
 * - Never modifies financial fields (`amount`, `signedAmount`, `currency`, `direction`, `transactionType`, dates, `description`, `confidenceScore`).
 * - Writes append-only `CategorizationAuditLog` entries only when assignment changes (idempotent).
 */
export async function categorizeStatement(
  statementId,
  { recategorize = false, includeApproved = false, dryRun = false, userId } = {}
) {
  const tenantUserId = assertTenantUserId(userId);
  return prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw`
      SELECT "id", "status", "userId", "importBatchId"
      FROM "statements"
      WHERE "id" = ${statementId}::uuid
        AND "userId" = ${tenantUserId}::uuid
      FOR UPDATE
    `;

    if (lockedRows.length === 0) {
      throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
    }

    const statement = lockedRows[0];
    if (
      statement.status === "PENDING" ||
      statement.status === "PROCESSING" ||
      statement.status === "FAILED"
    ) {
      throw new AppError(
        409,
        "STATEMENT_NOT_READY_FOR_CATEGORIZATION",
        `Statement cannot be categorized while in '${statement.status}' status.`
      );
    }

    const { activeRules, categoriesBySlug, categoriesById } = await loadCategoriesAndActiveRules(
      tx,
      tenantUserId
    );
    const activeRulesById = new Map(activeRules.map((r) => [r.id, r]));

    // Lock statement's transactions in deterministic order
    const transactions = await tx.transaction.findMany({
      where: { statementId, userId: tenantUserId },
      include: { category: true },
      orderBy: [{ sourcePage: "asc" }, { sourceRow: "asc" }, { id: "asc" }],
    });

    const summary = {
      statementId,
      importBatchId: statement.importBatchId,
      dryRun,
      recategorize,
      includeApproved,
      totalTransactions: transactions.length,
      categorizedCount: 0,
      updatedCount: 0,
      unchangedCount: 0,
      alreadyCategorizedCount: 0,
      skippedManualCount: 0,
      skippedApprovedCount: 0,
      skippedRejectedCount: 0,
      auditLogsCreated: 0,
    };

    const previewChanges = [];
    const hitIncrements = new Map();
    const now = new Date();

    for (const txn of transactions) {
      if (txn.reviewStatus === "REJECTED") {
        summary.skippedRejectedCount += 1;
        continue;
      }

      if (txn.isCategoryManual) {
        summary.skippedManualCount += 1;
        continue;
      }

      if (txn.reviewStatus === "APPROVED" && !includeApproved) {
        summary.skippedApprovedCount += 1;
        continue;
      }

      if (!recategorize && txn.categoryId !== null) {
        summary.alreadyCategorizedCount += 1;
        continue;
      }

      const evaluation = evaluateTransactionCategorization(txn, activeRules, categoriesBySlug);

      const nextConfidenceStr = evaluation.categorizationConfidence
        ? evaluation.categorizationConfidence.toFixed(2)
        : null;
      const prevConfidenceStr = txn.categorizationConfidence
        ? new Prisma.Decimal(txn.categorizationConfidence.toString()).toFixed(2)
        : null;

      const hasChanged =
        txn.categoryId !== evaluation.categoryId ||
        txn.merchant !== evaluation.merchant ||
        txn.normalizedMerchant !== evaluation.normalizedMerchant ||
        txn.appliedRuleId !== evaluation.appliedRuleId ||
        txn.categorizationSource !== evaluation.categorizationSource ||
        txn.categorizationReason !== evaluation.categorizationReason ||
        prevConfidenceStr !== nextConfidenceStr;

      if (!hasChanged) {
        summary.unchangedCount += 1;
        continue;
      }

      if (txn.categoryId === null && evaluation.categoryId !== null) {
        summary.categorizedCount += 1;
      } else {
        summary.updatedCount += 1;
      }

      previewChanges.push({
        transactionId: txn.id,
        description: txn.description,
        previousCategoryId: txn.categoryId,
        previousCategoryName: txn.category?.name || null,
        newCategoryId: evaluation.categoryId,
        newCategoryName: evaluation.categoryName,
        previousMerchant: txn.merchant,
        newMerchant: evaluation.merchant,
        normalizedMerchant: evaluation.normalizedMerchant,
        appliedRuleId: evaluation.appliedRuleId,
        source: evaluation.categorizationSource,
        confidence: nextConfidenceStr,
        reason: evaluation.categorizationReason,
      });

      if (!dryRun) {
        await tx.transaction.update({
          where: { id: txn.id },
          data: {
            merchant: evaluation.merchant,
            normalizedMerchant: evaluation.normalizedMerchant,
            categoryId: evaluation.categoryId,
            appliedRuleId: evaluation.appliedRuleId,
            categorizationSource: evaluation.categorizationSource,
            categorizationConfidence: evaluation.categorizationConfidence,
            categorizationReason: evaluation.categorizationReason,
            categorizedAt: now,
          },
        });

        await tx.categorizationAuditLog.create({
          data: {
            userId: tenantUserId,
            transactionId: txn.id,
            transactionRefId: txn.id,
            statementId: statement.id,
            statementRefId: statement.id,
            previousCategoryId: txn.categoryId,
            newCategoryId: evaluation.categoryId,
            previousCategoryName:
              txn.category?.name || (txn.categoryId ? categoriesById.get(txn.categoryId)?.name : null) || null,
            newCategoryName: evaluation.categoryName,
            previousMerchant: txn.merchant,
            newMerchant: evaluation.merchant,
            previousRuleId: txn.appliedRuleId,
            appliedRuleId: evaluation.appliedRuleId,
            appliedRulePattern: evaluation.appliedRulePattern,
            source: evaluation.categorizationSource,
            confidence: evaluation.categorizationConfidence,
            reason: evaluation.categorizationReason,
            triggeredBy: recategorize ? "recategorize" : "auto_categorize",
          },
        });

        summary.auditLogsCreated += 1;

        if (evaluation.appliedRuleId) {
          hitIncrements.set(
            evaluation.appliedRuleId,
            (hitIncrements.get(evaluation.appliedRuleId) || 0) + 1
          );
        }
      }
    }

    if (!dryRun && hitIncrements.size > 0) {
      // Deterministic ascending ruleId order prevents cross-statement rule-row deadlocks.
      // Only increment caller-owned rules; never mutate shared SYSTEM (userId: null) rows.
      const orderedRuleHits = [...hitIncrements.entries()].sort(([idA], [idB]) =>
        idA.localeCompare(idB)
      );
      for (const [ruleId, inc] of orderedRuleHits) {
        const applied = activeRulesById.get(ruleId);
        if (applied && applied.userId === tenantUserId) {
          await tx.categorizationRule.updateMany({
            where: { id: ruleId, userId: tenantUserId },
            data: { hitCount: { increment: inc } },
          });
        }
      }
    }

    const updatedTransactions = dryRun
      ? []
      : await tx.transaction.findMany({
          where: { statementId, userId: tenantUserId },
          include: { category: true, appliedRule: true },
          orderBy: [{ sourcePage: "asc" }, { sourceRow: "asc" }, { id: "asc" }],
        });

    return {
      ...summary,
      changes: previewChanges,
      transactions: updatedTransactions,
    };
  }, { timeout: 30000 });
}

/**
 * Categorizes all ready statements inside an ImportBatch.
 */
export async function categorizeBatchStatements(batchId, { userId, ...options } = {}) {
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
      const categorized = await categorizeStatement(stmt.id, { ...options, userId: tenantUserId });
      results.push({
        statementId: stmt.id,
        originalFileName: stmt.originalFileName,
        status: "ok",
        ...categorized,
      });
    } catch (err) {
      results.push({
        statementId: stmt.id,
        originalFileName: stmt.originalFileName,
        status: "error",
        error: {
          code: err?.code || "CATEGORIZATION_FAILED",
          message: err?.message || "Statement categorization failed.",
        },
      });
    }
  }

  return { batchId: batch.id, results };
}

/**
 * Manually assigns (or overrides) a Transaction category and optionally creates
 * an explicit USER_LEARNED rule, writing an immutable CategorizationAuditLog row.
 */
export async function assignTransactionCategoryManual(
  transactionId,
  {
    categoryId,
    merchant,
    allowManualOverride = false,
    note = null,
    createRule = false,
    rulePattern,
    ruleMatchType = "EXACT",
    ruleFieldTarget = "merchant",
    ruleDirection = null,
    rulePriority = 20,
    userId,
  }
) {
  const tenantUserId = assertTenantUserId(userId);
  return prisma.$transaction(async (tx) => {
    const preLookup = await tx.transaction.findFirst({
      where: { id: transactionId, userId: tenantUserId },
      select: { id: true, statementId: true },
    });

    if (!preLookup) {
      throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
    }

    // Lock parent Statement FIRST (consistent Statement -> Transaction lock hierarchy)
    const lockedStmts = await tx.$queryRaw`
      SELECT "id", "status"
      FROM "statements"
      WHERE "id" = ${preLookup.statementId}::uuid
        AND "userId" = ${tenantUserId}::uuid
      FOR UPDATE
    `;

    const statement = lockedStmts[0];
    if (statement?.status === "PROCESSING") {
      throw new AppError(
        409,
        "NORMALIZATION_IN_PROGRESS",
        "Cannot modify transaction category while statement is PROCESSING."
      );
    }

    const lockedTxns = await tx.$queryRaw`
      SELECT "id"
      FROM "transactions"
      WHERE "id" = ${transactionId}::uuid
        AND "userId" = ${tenantUserId}::uuid
      FOR UPDATE
    `;
    if (lockedTxns.length === 0) {
      throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
    }

    const existing = await tx.transaction.findFirst({
      where: { id: transactionId, userId: tenantUserId },
      include: { category: true, appliedRule: true },
    });

    const targetCategory = await tx.category.findFirst({
      where: {
        id: categoryId,
        OR: [{ userId: null, isSystem: true }, { userId: tenantUserId }],
      },
    });
    if (!targetCategory) {
      throw new AppError(404, "CATEGORY_NOT_FOUND", "Target category not found.");
    }

    // Explicit authorization check when overriding an already manual category assignment
    if (existing.isCategoryManual && !allowManualOverride) {
      throw new AppError(
        409,
        "MANUAL_CATEGORY_LOCKED",
        "Transaction category was manually assigned. Provide allowManualOverride: true to explicitly override it."
      );
    }

    // Derive merchant without ever changing original description
    const derivedMerchant = normalizeMerchant(existing.description);
    let nextMerchant = existing.merchant;
    let nextNormalizedMerchant = existing.normalizedMerchant;

    if (merchant !== undefined) {
      const cleaned = String(merchant ?? "").trim();
      nextMerchant = cleaned || null;
      nextNormalizedMerchant = cleaned
        ? cleaned.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || null
        : null;
    } else if (!existing.merchant && derivedMerchant.merchant) {
      nextMerchant = derivedMerchant.merchant;
      nextNormalizedMerchant = derivedMerchant.normalizedMerchant;
    }

    // Optional explicit USER_LEARNED rule creation
    let learnedRule = null;
    if (createRule) {
      const rawPattern =
        rulePattern?.trim() ||
        nextNormalizedMerchant ||
        nextMerchant ||
        existing.description.trim();

      if (!rawPattern) {
        throw new AppError(
          400,
          "INVALID_RULE_PATTERN",
          "Unable to derive a non-empty pattern for USER_LEARNED rule creation."
        );
      }

      if (ruleMatchType === "CONTAINS" && rawPattern.length < 2) {
        throw new AppError(
          400,
          "INVALID_RULE_PATTERN",
          "CONTAINS rule pattern must be at least 2 characters."
        );
      }

      if (ruleMatchType === "REGEX") {
        const compiled = compileSafeRegex(rawPattern);
        if (!compiled.valid) {
          throw new AppError(400, "UNSAFE_REGEX_PATTERN", compiled.error);
        }
      }

      const existingLearned = await tx.categorizationRule.findFirst({
        where: {
          userId: tenantUserId,
          pattern: rawPattern,
          matchType: ruleMatchType,
          categoryId: targetCategory.id,
        },
      });
      learnedRule = existingLearned
        ? await tx.categorizationRule.update({
            where: { id: existingLearned.id },
            data: {
              isActive: true,
              fieldTarget: ruleFieldTarget,
              direction: ruleDirection,
              priority: rulePriority,
              source: "USER_LEARNED",
              confidence: new Prisma.Decimal("0.96"),
            },
          })
        : await tx.categorizationRule.create({
            data: {
              userId: tenantUserId,
              categoryId: targetCategory.id,
              pattern: rawPattern,
              matchType: ruleMatchType,
              fieldTarget: ruleFieldTarget,
              direction: ruleDirection,
              priority: rulePriority,
              confidence: new Prisma.Decimal("0.96"),
              source: "USER_LEARNED",
              isActive: true,
            },
          });
    }

    const reasonText = note
      ? `Manual category assignment: ${note}`
      : existing.isCategoryManual
        ? "Explicit manual category override"
        : "Manual category assignment";

    const updatedTransaction = await tx.transaction.update({
      where: { id: existing.id },
      data: {
        categoryId: targetCategory.id,
        appliedRuleId: learnedRule ? learnedRule.id : null,
        merchant: nextMerchant,
        normalizedMerchant: nextNormalizedMerchant,
        categorizationSource: "MANUAL",
        categorizationConfidence: new Prisma.Decimal("1.00"),
        categorizationReason: reasonText,
        isCategoryManual: true,
        categorizedAt: new Date(),
      },
      include: { category: true, appliedRule: true },
    });

    const auditLog = await tx.categorizationAuditLog.create({
      data: {
        userId: tenantUserId,
        transactionId: existing.id,
        transactionRefId: existing.id,
        statementId: existing.statementId,
        statementRefId: existing.statementId,
        previousCategoryId: existing.categoryId,
        newCategoryId: targetCategory.id,
        previousCategoryName: existing.category?.name || null,
        newCategoryName: targetCategory.name,
        previousMerchant: existing.merchant,
        newMerchant: nextMerchant,
        previousRuleId: existing.appliedRuleId,
        appliedRuleId: learnedRule ? learnedRule.id : null,
        appliedRulePattern: learnedRule ? learnedRule.pattern : null,
        source: "MANUAL",
        confidence: new Prisma.Decimal("1.00"),
        reason: reasonText,
        triggeredBy: existing.isCategoryManual ? "manual_override" : "manual_assignment",
      },
    });

    return {
      transaction: updatedTransaction,
      learnedRule,
      auditLog,
    };
  });
}

/**
 * Returns immutable chronological categorization audit history for a transaction.
 */
export async function getTransactionAuditHistory(transactionId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const txn = await prisma.transaction.findFirst({
    where: { id: transactionId, userId: tenantUserId },
    select: { id: true, description: true, categoryId: true, isCategoryManual: true },
  });

  const logs = await prisma.categorizationAuditLog.findMany({
    where: {
      userId: tenantUserId,
      OR: [{ transactionId }, { transactionRefId: transactionId }],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  if (!txn && logs.length === 0) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
  }

  return {
    transactionId,
    exists: Boolean(txn),
    transaction: txn,
    auditLogs: logs,
  };
}

export async function listCategories(userId) {
  const tenantUserId = assertTenantUserId(userId);
  return prisma.category.findMany({
    where: { OR: [{ userId: null, isSystem: true }, { userId: tenantUserId }] },
    orderBy: [{ isSystem: "desc" }, { name: "asc" }],
  });
}

export async function createCategory({ name, description = null, isExpense = true, userId }) {
  const tenantUserId = assertTenantUserId(userId);
  const cleanName = name.trim();
  const slug = toSlug(cleanName);
  if (!slug) {
    throw new AppError(400, "INVALID_CATEGORY_NAME", "Category name must contain alphanumeric characters.");
  }

  try {
    return await prisma.category.create({
      data: {
        userId: tenantUserId,
        name: cleanName,
        slug,
        description: description?.trim() || null,
        isSystem: false,
        isExpense,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "CATEGORY_ALREADY_EXISTS", `Category '${cleanName}' already exists.`);
    }
    throw err;
  }
}
