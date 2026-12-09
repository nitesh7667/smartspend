import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { AppError } from "../utils/AppError.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import { evaluateTransactionCategorization } from "./categorizationEngine.js";
import { toDecimal } from "./reconciliationEngine.js";

function parseDateBoundary(value, endOfDay = false) {
  if (!value) return null;
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [y, m, d] = text.split("-").map((n) => Number.parseInt(n, 10));
    return endOfDay
      ? new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999))
      : new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function buildTrackerWhereClause(filters = {}) {
  const tenantUserId = assertTenantUserId(filters.userId);
  const where = {
    userId: tenantUserId,
    statement: {
      status: { in: ["PREVIEW_READY", "COMMITTED"] },
      userId: tenantUserId,
    },
  };

  if (filters.statementId) where.statementId = filters.statementId;
  if (filters.batchId) where.importBatchId = filters.batchId;
  if (filters.accountId) where.accountId = filters.accountId;
  if (filters.accountName) where.accountName = { contains: filters.accountName, mode: "insensitive" };
  if (filters.paymentMethod) where.paymentMethod = filters.paymentMethod;
  if (filters.transactionType) where.transactionType = filters.transactionType;
  if (filters.direction) where.direction = filters.direction;
  if (filters.reconciliationStatus) where.reconciliationStatus = filters.reconciliationStatus;
  if (filters.currency) where.currency = filters.currency.toUpperCase();

  if (filters.isExcludedFromSpend !== undefined) {
    where.isExcludedFromSpend = filters.isExcludedFromSpend;
  }

  if (filters.uncategorizedOnly) {
    where.categoryId = null;
  } else if (filters.categoryId) {
    where.categoryId = filters.categoryId;
  }

  if (filters.reviewStatus) {
    where.reviewStatus = filters.reviewStatus;
  } else if (filters.reviewScope === "approved") {
    where.reviewStatus = "APPROVED";
  } else if (filters.reviewScope === "staged_and_approved") {
    where.reviewStatus = { in: ["APPROVED", "STAGING"] };
  } else {
    // Default tracker view shows non-REJECTED unless REJECTED explicitly filtered
    where.reviewStatus = { not: "REJECTED" };
  }

  if (filters.needsReview) {
    where.OR = [{ reviewStatus: "PENDING" }, { categoryId: null }];
  }

  const dateFrom = parseDateBoundary(filters.dateFrom, false);
  const dateTo = parseDateBoundary(filters.dateTo, true);
  if (dateFrom || dateTo) {
    where.transactionDate = {
      ...(dateFrom ? { gte: dateFrom } : {}),
      ...(dateTo ? { lte: dateTo } : {}),
    };
  }

  if (filters.search && filters.search.trim()) {
    const q = filters.search.trim();
    const searchOr = [
      { description: { contains: q, mode: "insensitive" } },
      { merchant: { contains: q, mode: "insensitive" } },
      { normalizedMerchant: { contains: q, mode: "insensitive" } },
      { referenceNumber: { contains: q, mode: "insensitive" } },
    ];
    where.AND = [...(where.AND || []), { OR: searchOr }];
  }

  return where;
}

export async function listTrackedTransactions(query = {}) {
  const page = Number(query.page || 1);
  const limit = Number(query.limit || 25);
  const skip = (page - 1) * limit;
  const sortBy = query.sortBy || "transactionDate";
  const sortOrder = query.sortOrder || "desc";

  const where = buildTrackerWhereClause(query);

  const orderBy =
    sortBy === "amount"
      ? [{ amount: sortOrder }, { id: "asc" }]
      : sortBy === "merchant"
        ? [{ merchant: sortOrder }, { id: "asc" }]
        : sortBy === "createdAt"
          ? [{ createdAt: sortOrder }, { id: "asc" }]
          : [{ transactionDate: sortOrder }, { createdAt: sortOrder }, { id: "asc" }];

  const [total, transactions, summaryRows] = await Promise.all([
    prisma.transaction.count({ where }),
    prisma.transaction.findMany({
      where,
      include: {
        category: { select: { id: true, name: true, slug: true, isExpense: true } },
        account: { select: { id: true, name: true, accountType: true, maskedIdentifier: true } },
        statement: {
          select: { id: true, originalFileName: true, fileFormat: true, statementType: true },
        },
        rawRow: {
          select: { id: true, pageNumber: true, sheetName: true, rowNumber: true },
        },
      },
      orderBy,
      skip,
      take: limit,
    }),
    prisma.transaction.findMany({
      where,
      select: { amount: true, currency: true, direction: true, isExcludedFromSpend: true },
    }),
  ]);

  const totalsMap = new Map();
  for (const r of summaryRows) {
    if (!r.currency) continue;
    if (!totalsMap.has(r.currency)) {
      totalsMap.set(r.currency, {
        debitTotal: new Prisma.Decimal("0"),
        creditTotal: new Prisma.Decimal("0"),
        excludedCount: 0,
      });
    }
    const bucket = totalsMap.get(r.currency);
    const amt = toDecimal(r.amount);
    if (r.direction === "DEBIT") bucket.debitTotal = bucket.debitTotal.add(amt);
    else bucket.creditTotal = bucket.creditTotal.add(amt);
    if (r.isExcludedFromSpend) bucket.excludedCount += 1;
  }

  const totalsByCurrency = {};
  for (const [c, b] of [...totalsMap.entries()].sort(([a], [z]) => a.localeCompare(z))) {
    totalsByCurrency[c] = {
      debitTotal: b.debitTotal.toFixed(2),
      creditTotal: b.creditTotal.toFixed(2),
      excludedCount: b.excludedCount,
    };
  }

  return {
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
    totalsByCurrency,
    transactions,
  };
}

export async function getTransactionDetail(transactionId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const txn = await prisma.transaction.findFirst({
    where: { id: transactionId, userId: tenantUserId },
    include: {
      category: true,
      appliedRule: true,
      account: true,
      statement: {
        select: {
          id: true,
          importBatchId: true,
          originalFileName: true,
          fileFormat: true,
          statementType: true,
          status: true,
        },
      },
      rawRow: true,
      reconciliationPrimary: true,
      reconciliationSecond: true,
    },
  });

  if (!txn) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
  }

  const [categorizationAudits, reconciliationAudits, editAudits] = await Promise.all([
    prisma.categorizationAuditLog.findMany({
      where: { userId: tenantUserId, OR: [{ transactionId }, { transactionRefId: transactionId }] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.reconciliationAuditLog.findMany({
      where: { userId: tenantUserId, OR: [{ transactionId }, { transactionRefId: transactionId }] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.transactionEditAuditLog.findMany({
      where: { userId: tenantUserId, OR: [{ transactionId }, { transactionRefId: transactionId }] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
  ]);

  return {
    transaction: txn,
    audits: {
      categorizationAudits,
      reconciliationAudits,
      editAudits,
    },
  };
}

export async function getTransactionAllAudits(transactionId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const [txn, categorizationAudits, reconciliationAudits, editAudits] = await Promise.all([
    prisma.transaction.findFirst({
      where: { id: transactionId, userId: tenantUserId },
      select: { id: true },
    }),
    prisma.categorizationAuditLog.findMany({
      where: { userId: tenantUserId, OR: [{ transactionId }, { transactionRefId: transactionId }] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.reconciliationAuditLog.findMany({
      where: { userId: tenantUserId, OR: [{ transactionId }, { transactionRefId: transactionId }] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.transactionEditAuditLog.findMany({
      where: { userId: tenantUserId, OR: [{ transactionId }, { transactionRefId: transactionId }] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
  ]);

  if (
    !txn &&
    categorizationAudits.length === 0 &&
    reconciliationAudits.length === 0 &&
    editAudits.length === 0
  ) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
  }

  return {
    transactionId,
    exists: Boolean(txn),
    categorizationAudits,
    reconciliationAudits,
    editAudits,
  };
}

/**
 * Edits safe user metadata (merchant, notes, PENDING currency/date resolution, reviewStatus)
 * under Statement -> Transaction FOR UPDATE locking, preserving financial & raw source facts
 * and writing an append-only TransactionEditAuditLog entry.
 */
export async function editTransactionDetails(
  transactionId,
  { merchant, notes, currency, transactionDate, reviewStatus, reason = null, userId } = {}
) {
  const tenantUserId = assertTenantUserId(userId);
  return prisma.$transaction(async (tx) => {
    const lookup = await tx.transaction.findFirst({
      where: { id: transactionId, userId: tenantUserId },
      select: { id: true, statementId: true },
    });
    if (!lookup) {
      throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
    }

    const lockedStmts = await tx.$queryRaw`
      SELECT "id", "status"
      FROM "statements"
      WHERE "id" = ${lookup.statementId}::uuid
        AND "userId" = ${tenantUserId}::uuid
      FOR UPDATE
    `;
    if (lockedStmts.length === 0) {
      throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
    }
    if (lockedStmts[0]?.status === "PROCESSING") {
      throw new AppError(
        409,
        "STATEMENT_PROCESSING",
        "Cannot edit transaction while parent statement is PROCESSING."
      );
    }

    await tx.$queryRaw`
      SELECT "id" FROM "transactions" WHERE "id" = ${transactionId}::uuid AND "userId" = ${tenantUserId}::uuid FOR UPDATE
    `;

    const existing = await tx.transaction.findFirst({
      where: { id: transactionId, userId: tenantUserId },
      include: { category: true, account: true },
    });

    const changes = [];
    const updateData = {};

    if (merchant !== undefined) {
      const cleaned = String(merchant ?? "").trim() || null;
      const nextSlug = cleaned
        ? cleaned.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || null
        : null;
      if (cleaned !== existing.merchant) {
        changes.push({ field: "merchant", previousValue: existing.merchant, newValue: cleaned });
        updateData.merchant = cleaned;
        updateData.normalizedMerchant = nextSlug;
      }
    }

    if (notes !== undefined) {
      const cleanedNotes = String(notes ?? "").trim() || null;
      if (cleanedNotes !== existing.notes) {
        changes.push({ field: "notes", previousValue: existing.notes, newValue: cleanedNotes });
        updateData.notes = cleanedNotes;
      }
    }

    let resolvedPendingField = false;

    if (currency !== undefined) {
      const nextCurrency = currency ? currency.trim().toUpperCase() : null;
      if (existing.currency !== null && existing.currency !== nextCurrency) {
        throw new AppError(
          409,
          "IMMUTABLE_CURRENCY_LOCKED",
          `Existing verified currency '${existing.currency}' cannot be overwritten.`
        );
      }
      if (existing.currency === null && nextCurrency !== null) {
        changes.push({ field: "currency", previousValue: null, newValue: nextCurrency });
        updateData.currency = nextCurrency;
        resolvedPendingField = true;
      }
    }

    if (transactionDate !== undefined && transactionDate !== null) {
      const parsedDate = parseDateBoundary(transactionDate, false);
      if (!parsedDate) {
        throw new AppError(400, "INVALID_DATE", "transactionDate must be a valid YYYY-MM-DD date.");
      }
      if (existing.transactionDate !== null) {
        const prevIso = existing.transactionDate.toISOString().slice(0, 10);
        const nextIso = parsedDate.toISOString().slice(0, 10);
        if (prevIso !== nextIso) {
          throw new AppError(
            409,
            "IMMUTABLE_DATE_LOCKED",
            "Existing resolved transactionDate cannot be overwritten."
          );
        }
      } else {
        changes.push({
          field: "transactionDate",
          previousValue: null,
          newValue: parsedDate.toISOString().slice(0, 10),
        });
        updateData.transactionDate = parsedDate;
        resolvedPendingField = true;
      }
    }

    const effectiveCurrency = updateData.currency ?? existing.currency;
    const effectiveDate = updateData.transactionDate ?? existing.transactionDate;

    if (reviewStatus !== undefined && reviewStatus !== existing.reviewStatus) {
      if (reviewStatus === "APPROVED" && (!effectiveCurrency || !effectiveDate)) {
        throw new AppError(
          409,
          "PENDING_FIELDS_UNRESOLVED",
          "Cannot approve transaction until currency and transactionDate are resolved."
        );
      }
      changes.push({
        field: "reviewStatus",
        previousValue: existing.reviewStatus,
        newValue: reviewStatus,
      });
      updateData.reviewStatus = reviewStatus;
    }

    if (changes.length === 0) {
      return { idempotent: true, transaction: existing, auditLog: null };
    }

    const updated = await tx.transaction.update({
      where: { id: existing.id },
      data: updateData,
      include: { category: true, account: true },
    });

    const triggeredBy = resolvedPendingField
      ? "pending_resolution"
      : updateData.reviewStatus
        ? "review_update"
        : "manual_edit";

    const auditLog = await tx.transactionEditAuditLog.create({
      data: {
        userId: tenantUserId,
        transactionId: existing.id,
        transactionRefId: existing.id,
        statementId: existing.statementId,
        statementRefId: existing.statementId,
        changes,
        reason: reason?.trim() || null,
        triggeredBy,
      },
    });

    return { idempotent: false, transaction: updated, auditLog };
  });
}

/**
 * Bulk recategorizes selected transactions safely using Statement (id ASC) -> Transaction (id ASC) locks.
 */
export async function bulkRecategorizeTransactions({
  transactionIds,
  mode = "manual",
  categoryId = null,
  allowManualOverride = false,
  note = null,
  userId,
}) {
  const tenantUserId = assertTenantUserId(userId);
  const uniqueIds = [...new Set(transactionIds)].sort();
  if (mode === "manual" && !categoryId) {
    throw new AppError(400, "CATEGORY_REQUIRED", "categoryId is required when mode is 'manual'.");
  }

  const lookup = await prisma.transaction.findMany({
    where: { id: { in: uniqueIds }, userId: tenantUserId },
    select: { id: true, statementId: true },
  });
  if (lookup.length !== uniqueIds.length) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "One or more transactionIds were not found.");
  }

  const stmtIds = [...new Set(lookup.map((t) => t.statementId))].sort();

  return prisma.$transaction(async (tx) => {
    const lockedStmts = await tx.$queryRaw`
      SELECT "id", "status"
      FROM "statements"
      WHERE "id" = ANY(${stmtIds}::uuid[])
        AND "userId" = ${tenantUserId}::uuid
      ORDER BY "id" ASC
      FOR UPDATE
    `;

    if (lockedStmts.length !== stmtIds.length) {
      throw new AppError(404, "TRANSACTION_NOT_FOUND", "One or more statements were not found.");
    }

    for (const st of lockedStmts) {
      if (st.status === "PROCESSING") {
        throw new AppError(
          409,
          "STATEMENT_PROCESSING",
          "Cannot bulk recategorize while a parent statement is PROCESSING."
        );
      }
    }

    const lockedTxns = await tx.$queryRaw`
      SELECT "id"
      FROM "transactions"
      WHERE "id" = ANY(${uniqueIds}::uuid[])
        AND "userId" = ${tenantUserId}::uuid
      ORDER BY "id" ASC
      FOR UPDATE
    `;

    if (lockedTxns.length !== uniqueIds.length) {
      throw new AppError(404, "TRANSACTION_NOT_FOUND", "One or more transactionIds were not found.");
    }

    const txns = await tx.transaction.findMany({
      where: { id: { in: uniqueIds }, userId: tenantUserId },
      include: { category: true },
      orderBy: { id: "asc" },
    });

    let targetCategory = null;
    if (mode === "manual") {
      targetCategory = await tx.category.findFirst({
        where: {
          id: categoryId,
          OR: [{ userId: null, isSystem: true }, { userId: tenantUserId }],
        },
      });
      if (!targetCategory) {
        throw new AppError(404, "CATEGORY_NOT_FOUND", "Target category not found.");
      }
    }

    const categories = await tx.category.findMany({
      where: { OR: [{ userId: null, isSystem: true }, { userId: tenantUserId }] },
    });
    const categoriesBySlug = new Map(categories.map((c) => [c.slug, c]));
    const activeRules =
      mode === "rule_rescan"
        ? await tx.categorizationRule.findMany({
            where: {
              isActive: true,
              OR: [{ userId: null, source: "SYSTEM" }, { userId: tenantUserId }],
            },
            include: { category: true },
            orderBy: [{ priority: "asc" }, { createdAt: "asc" }, { id: "asc" }],
          })
        : [];
    const activeRulesById = new Map(activeRules.map((r) => [r.id, r]));

    const updatedIds = [];
    const skippedManualIds = [];
    const skippedRejectedIds = [];
    const hitIncrements = new Map();
    const now = new Date();

    for (const txn of txns) {
      if (txn.reviewStatus === "REJECTED") {
        skippedRejectedIds.push(txn.id);
        continue;
      }

      if (txn.isCategoryManual && (mode === "rule_rescan" || !allowManualOverride)) {
        skippedManualIds.push(txn.id);
        continue;
      }

      if (mode === "manual") {
        const reasonText = note ? `Bulk manual assignment: ${note}` : "Bulk manual assignment";
        await tx.transaction.update({
          where: { id: txn.id },
          data: {
            categoryId: targetCategory.id,
            appliedRuleId: null,
            categorizationSource: "MANUAL",
            categorizationConfidence: new Prisma.Decimal("1.00"),
            categorizationReason: reasonText,
            isCategoryManual: true,
            categorizedAt: now,
          },
        });

        await tx.categorizationAuditLog.create({
          data: {
            userId: tenantUserId,
            transactionId: txn.id,
            transactionRefId: txn.id,
            statementId: txn.statementId,
            statementRefId: txn.statementId,
            previousCategoryId: txn.categoryId,
            newCategoryId: targetCategory.id,
            previousCategoryName: txn.category?.name || null,
            newCategoryName: targetCategory.name,
            previousMerchant: txn.merchant,
            newMerchant: txn.merchant,
            previousRuleId: txn.appliedRuleId,
            appliedRuleId: null,
            appliedRulePattern: null,
            source: "MANUAL",
            confidence: new Prisma.Decimal("1.00"),
            reason: reasonText,
            triggeredBy: txn.isCategoryManual ? "bulk_manual_override" : "bulk_manual_assignment",
          },
        });

        updatedIds.push(txn.id);
      } else {
        const evaluation = evaluateTransactionCategorization(txn, activeRules, categoriesBySlug);
        const changed =
          txn.categoryId !== evaluation.categoryId ||
          txn.appliedRuleId !== evaluation.appliedRuleId ||
          txn.merchant !== evaluation.merchant;

        if (!changed) continue;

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
            statementId: txn.statementId,
            statementRefId: txn.statementId,
            previousCategoryId: txn.categoryId,
            newCategoryId: evaluation.categoryId,
            previousCategoryName: txn.category?.name || null,
            newCategoryName: evaluation.categoryName,
            previousMerchant: txn.merchant,
            newMerchant: evaluation.merchant,
            previousRuleId: txn.appliedRuleId,
            appliedRuleId: evaluation.appliedRuleId,
            appliedRulePattern: evaluation.appliedRulePattern,
            source: evaluation.categorizationSource,
            confidence: evaluation.categorizationConfidence,
            reason: evaluation.categorizationReason,
            triggeredBy: "bulk_recategorize",
          },
        });

        if (evaluation.appliedRuleId) {
          hitIncrements.set(
            evaluation.appliedRuleId,
            (hitIncrements.get(evaluation.appliedRuleId) || 0) + 1
          );
        }
        updatedIds.push(txn.id);
      }
    }

    if (hitIncrements.size > 0) {
      const orderedHits = [...hitIncrements.entries()].sort(([a], [b]) => a.localeCompare(b));
      for (const [ruleId, inc] of orderedHits) {
        const applied = activeRulesById.get(ruleId);
        if (applied && applied.userId === tenantUserId) {
          await tx.categorizationRule.updateMany({
            where: { id: ruleId, userId: tenantUserId },
            data: { hitCount: { increment: inc } },
          });
        }
      }
    }

    return {
      mode,
      requestedCount: uniqueIds.length,
      updatedCount: updatedIds.length,
      updatedIds,
      skippedManualIds,
      skippedRejectedIds,
    };
  }, { timeout: 30000 });
}
