import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { AppError } from "../utils/AppError.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import {
  computeDedupeFingerprint,
  deriveTransactionSummaryState,
  generateReconciliationProposals,
  toDecimal,
} from "./reconciliationEngine.js";

const MAX_LOCK_RETRIES = 3;

class LockSetExpandedError extends Error {
  constructor(nextStatementIds, nextTransactionIds) {
    super("Reconciliation lock set expanded concurrently.");
    this.nextStatementIds = [...new Set(nextStatementIds)].sort();
    this.nextTransactionIds = [...new Set(nextTransactionIds)].sort();
  }
}

/**
 * Executes a reconciliation DB operation inside an outer retry loop (max 3 attempts).
 * Each attempt uses a brand-new prisma.$transaction, locking statements (id ASC) then
 * transactions (id ASC). If post-lock re-reading reveals additional affected statements or
 * transactions, aborts the TX with zero writes and retries with the expanded lock set.
 */
async function executeWithLockedNeighborhood(
  { initialStatementIds = [], initialTransactionIds = [], userId },
  workFn
) {
  const tenantUserId = assertTenantUserId(userId);
  let targetStatementIds = [...new Set(initialStatementIds)].filter(Boolean).sort();
  let targetTransactionIds = [...new Set(initialTransactionIds)].filter(Boolean).sort();

  for (let attempt = 1; attempt <= MAX_LOCK_RETRIES; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        const lockedStmtSet = new Set();
        const lockedTxnSet = new Set();

        if (targetStatementIds.length > 0) {
          const lockedStmts = await tx.$queryRaw`
            SELECT "id", "status", "userId"
            FROM "statements"
            WHERE "id" = ANY(${targetStatementIds}::uuid[])
              AND "userId" = ${tenantUserId}::uuid
            ORDER BY "id" ASC
            FOR UPDATE
          `;

          if (lockedStmts.length !== targetStatementIds.length) {
            throw new AppError(404, "STATEMENT_NOT_FOUND", "One or more statements were not found.");
          }

          for (const st of lockedStmts) {
            if (st.status === "PENDING" || st.status === "PROCESSING" || st.status === "FAILED") {
              throw new AppError(
                409,
                "STATEMENT_NOT_READY_FOR_RECONCILIATION",
                `Statement '${st.id}' cannot be reconciled while in '${st.status}' status.`
              );
            }
            lockedStmtSet.add(st.id);
          }
        }

        if (targetTransactionIds.length > 0) {
          const lockedTxns = await tx.$queryRaw`
            SELECT "id", "statementId"
            FROM "transactions"
            WHERE "id" = ANY(${targetTransactionIds}::uuid[])
              AND "userId" = ${tenantUserId}::uuid
            ORDER BY "id" ASC
            FOR UPDATE
          `;

          if (lockedTxns.length !== targetTransactionIds.length) {
            throw new AppError(404, "TRANSACTION_NOT_FOUND", "One or more transactions were not found.");
          }

          for (const t of lockedTxns) {
            lockedTxnSet.add(t.id);
          }
        }

        return workFn(tx, {
          lockedStmtSet,
          lockedTxnSet,
          ensureClosure(neededStatementIds, neededTransactionIds) {
            const missingStmts = neededStatementIds.filter((id) => id && !lockedStmtSet.has(id));
            const missingTxns = neededTransactionIds.filter((id) => id && !lockedTxnSet.has(id));
            if (missingStmts.length > 0 || missingTxns.length > 0) {
              throw new LockSetExpandedError(
                [...lockedStmtSet, ...neededStatementIds],
                [...lockedTxnSet, ...neededTransactionIds]
              );
            }
          },
        });
      });
    } catch (err) {
      if (err instanceof LockSetExpandedError) {
        targetStatementIds = err.nextStatementIds;
        targetTransactionIds = err.nextTransactionIds;
        continue;
      }
      throw err;
    }
  }

  throw new AppError(
    409,
    "RECONCILIATION_CONCURRENCY_CONFLICT",
    "Concurrent updates kept expanding the reconciliation lock set; please retry."
  );
}

/**
 * Validates allocation capacity and mutual exclusion inside the locked DB transaction.
 */
function validateCandidateConfirmation(
  candidate,
  primaryTxn,
  secondaryTxn,
  existingConfirmedMatches
) {
  if (!primaryTxn || !secondaryTxn) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction pair no longer exists.");
  }
  if (!primaryTxn.userId || primaryTxn.userId !== secondaryTxn.userId) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transactions do not share tenant ownership.");
  }
  if (primaryTxn.id === secondaryTxn.id) {
    throw new AppError(400, "SELF_MATCH_FORBIDDEN", "A transaction cannot match itself.");
  }
  if (primaryTxn.reviewStatus === "REJECTED" || secondaryTxn.reviewStatus === "REJECTED") {
    throw new AppError(
      409,
      "CANNOT_CONFIRM_REJECTED_TRANSACTION",
      "Rejected transactions cannot participate in confirmed reconciliation."
    );
  }
  if (!primaryTxn.currency || !secondaryTxn.currency || primaryTxn.currency !== secondaryTxn.currency) {
    throw new AppError(
      400,
      "CURRENCY_MISMATCH",
      "Confirmed reconciliation requires matching non-null currencies."
    );
  }

  const matchedAmt = toDecimal(candidate.matchedAmount);
  const priAmt = toDecimal(primaryTxn.amount);
  const secAmt = toDecimal(secondaryTxn.amount);

  if (matchedAmt.lte(0) || matchedAmt.gt(priAmt) || matchedAmt.gt(secAmt)) {
    throw new AppError(
      409,
      "ALLOCATION_LIMIT_EXCEEDED",
      "Matched amount must be positive and cannot exceed either transaction amount."
    );
  }

  const matchesOnPri = existingConfirmedMatches.filter(
    (m) =>
      m.id !== candidate.id &&
      (m.primaryTransactionId === primaryTxn.id || m.secondaryTransactionId === primaryTxn.id)
  );
  const matchesOnSec = existingConfirmedMatches.filter(
    (m) =>
      m.id !== candidate.id &&
      (m.primaryTransactionId === secondaryTxn.id || m.secondaryTransactionId === secondaryTxn.id)
  );

  // Secondary duplicate copies cannot hold any other confirmed role; primary cannot be a duplicate secondary
  if (matchesOnPri.some((m) => m.matchType === "DUPLICATE" && m.secondaryTransactionId === primaryTxn.id)) {
    throw new AppError(
      409,
      "INCOMPATIBLE_CONFIRMED_ROLE",
      "Transaction is already excluded as a confirmed duplicate copy."
    );
  }
  if (matchesOnSec.some((m) => m.matchType === "DUPLICATE" && m.secondaryTransactionId === secondaryTxn.id)) {
    throw new AppError(
      409,
      "INCOMPATIBLE_CONFIRMED_ROLE",
      "Transaction is already excluded as a confirmed duplicate copy."
    );
  }

  if (candidate.matchType === "DUPLICATE") {
    if (matchesOnPri.length > 0 && matchesOnPri.some((m) => m.matchType !== "DUPLICATE")) {
      throw new AppError(409, "INCOMPATIBLE_CONFIRMED_ROLE", "Primary already has non-duplicate confirmed role.");
    }
    if (matchesOnSec.length > 0) {
      throw new AppError(
        409,
        "DUPLICATE_CHAIN_OR_CONFLICT",
        "Secondary duplicate cannot already have confirmed matches or be primary of another duplicate."
      );
    }
    return;
  }

  if (candidate.matchType === "TRANSFER") {
    if (matchesOnPri.length > 0 || matchesOnSec.length > 0) {
      throw new AppError(409, "INCOMPATIBLE_CONFIRMED_ROLE", "One or both legs already hold a confirmed match.");
    }
    return;
  }

  if (candidate.matchType === "BILL_PAYMENT") {
    const priBad = matchesOnPri.some((m) => m.matchType !== "BILL_PAYMENT");
    const secBad = matchesOnSec.some((m) => m.matchType !== "BILL_PAYMENT");
    if (priBad || secBad) {
      throw new AppError(409, "INCOMPATIBLE_CONFIRMED_ROLE", "Bill payment leg holds an incompatible confirmed match.");
    }

    const priAllocated = matchesOnPri.reduce(
      (acc, m) => acc.add(toDecimal(m.matchedAmount)),
      new Prisma.Decimal("0")
    );
    const secAllocated = matchesOnSec.reduce(
      (acc, m) => acc.add(toDecimal(m.matchedAmount)),
      new Prisma.Decimal("0")
    );

    if (priAllocated.add(matchedAmt).gt(priAmt) || secAllocated.add(matchedAmt).gt(secAmt)) {
      throw new AppError(
        409,
        "ALLOCATION_LIMIT_EXCEEDED",
        "Confirmed bill payment allocations cannot exceed bill or payment transaction amount."
      );
    }
    return;
  }

  if (candidate.matchType === "REFUND") {
    const priBad = matchesOnPri.some((m) => m.matchType !== "REFUND");
    const secBad = matchesOnSec.some((m) => m.matchType !== "REFUND");
    if (priBad || secBad) {
      throw new AppError(409, "INCOMPATIBLE_CONFIRMED_ROLE", "Refund leg holds an incompatible confirmed role.");
    }

    const priAllocated = matchesOnPri.reduce(
      (acc, m) => acc.add(toDecimal(m.matchedAmount)),
      new Prisma.Decimal("0")
    );
    const secAllocated = matchesOnSec.reduce(
      (acc, m) => acc.add(toDecimal(m.matchedAmount)),
      new Prisma.Decimal("0")
    );

    if (priAllocated.add(matchedAmt).gt(priAmt) || secAllocated.add(matchedAmt).gt(secAmt)) {
      throw new AppError(
        409,
        "ALLOCATION_LIMIT_EXCEEDED",
        "Aggregate confirmed refunds exceed purchase or refund transaction amount."
      );
    }
  }
}

async function recomputeAndAuditTransactions(
  tx,
  transactionIds,
  { matchId = null, matchType, previousMatchState = null, newMatchState = null, matchedAmount = null, confidence = null, reason = null, triggeredBy, counterpartMap = new Map() }
) {
  const uniqueIds = [...new Set(transactionIds)].sort();
  if (uniqueIds.length === 0) return;

  const [txns, allMatches] = await Promise.all([
    tx.transaction.findMany({
      where: { id: { in: uniqueIds } },
      orderBy: { id: "asc" },
    }),
    tx.reconciliationMatch.findMany({
      where: {
        OR: [
          { primaryTransactionId: { in: uniqueIds } },
          { secondaryTransactionId: { in: uniqueIds } },
        ],
      },
      orderBy: { id: "asc" },
    }),
  ]);

  for (const txn of txns) {
    const relevantMatches = allMatches.filter(
      (m) => m.primaryTransactionId === txn.id || m.secondaryTransactionId === txn.id
    );
    const derived = deriveTransactionSummaryState(txn, relevantMatches);
    const fingerprint = computeDedupeFingerprint(txn);

    const prevScore = txn.reconciliationScore ? toDecimal(txn.reconciliationScore).toFixed(2) : null;
    const nextScore = derived.reconciliationScore
      ? toDecimal(derived.reconciliationScore).toFixed(2)
      : null;

    const summaryChanged =
      txn.reconciliationStatus !== derived.reconciliationStatus ||
      txn.isExcludedFromSpend !== derived.isExcludedFromSpend ||
      txn.exclusionReason !== derived.exclusionReason ||
      txn.reconciliationReason !== derived.reconciliationReason ||
      prevScore !== nextScore;

    if (summaryChanged || txn.dedupeFingerprint !== fingerprint) {
      await tx.transaction.update({
        where: { id: txn.id },
        data: {
          dedupeFingerprint: fingerprint,
          reconciliationStatus: derived.reconciliationStatus,
          reconciliationScore: derived.reconciliationScore,
          reconciliationReason: derived.reconciliationReason,
          isExcludedFromSpend: derived.isExcludedFromSpend,
          exclusionReason: derived.exclusionReason,
        },
      });
    }

    if (summaryChanged || previousMatchState !== newMatchState) {
      const relatedId = counterpartMap.get(txn.id) || null;
      await tx.reconciliationAuditLog.create({
        data: {
          userId: txn.userId,
          matchId,
          matchRefId: matchId,
          transactionId: txn.id,
          transactionRefId: txn.id,
          relatedTransactionId: relatedId,
          relatedTransactionRefId: relatedId,
          statementId: txn.statementId,
          statementRefId: txn.statementId,
          matchType,
          previousMatchState,
          newMatchState,
          previousTxnStatus: txn.reconciliationStatus,
          newTxnStatus: derived.reconciliationStatus,
          previousExcluded: txn.isExcludedFromSpend,
          newExcluded: derived.isExcludedFromSpend,
          matchedAmount: matchedAmount ? toDecimal(matchedAmount) : toDecimal(txn.amount),
          confidence: confidence ? toDecimal(confidence) : derived.reconciliationScore,
          reason: reason || derived.reconciliationReason,
          triggeredBy,
        },
      });
    }
  }
}

/**
 * Runs deterministic cross-statement reconciliation within the caller's userId tenant boundary.
 */
export async function runReconciliation({
  statementIds = null,
  batchId = null,
  userId,
  autoConfirm = true,
  dryRun = false,
} = {}) {
  const tenantUserId = assertTenantUserId(userId);
  // 1. Discover initial scope (target statements + candidate pool across all ready statements in userId scope)
  let scopedTargetStatementIds = [];

  if (Array.isArray(statementIds) && statementIds.length > 0) {
    const uniqueStmtIds = [...new Set(statementIds)];
    const stmts = await prisma.statement.findMany({
      where: { id: { in: uniqueStmtIds }, userId: tenantUserId },
      select: { id: true, status: true, userId: true },
    });
    if (stmts.length !== uniqueStmtIds.length) {
      throw new AppError(404, "STATEMENT_NOT_FOUND", "One or more statements were not found.");
    }
    for (const s of stmts) {
      if (s.status === "PENDING" || s.status === "PROCESSING" || s.status === "FAILED") {
        throw new AppError(
          409,
          "STATEMENT_NOT_READY_FOR_RECONCILIATION",
          `Statement '${s.id}' cannot be reconciled while in '${s.status}' status.`
        );
      }
    }
    scopedTargetStatementIds = stmts.map((s) => s.id);
  } else if (batchId) {
    const batch = await prisma.importBatch.findFirst({
      where: { id: batchId, userId: tenantUserId },
      include: {
        statements: {
          where: { userId: tenantUserId },
          select: { id: true, status: true, userId: true },
        },
      },
    });
    if (!batch) throw new AppError(404, "BATCH_NOT_FOUND", "Import batch not found.");
    const ready = batch.statements.filter(
      (s) => s.status === "PREVIEW_READY" || s.status === "COMMITTED"
    );
    if (batch.statements.length > 0 && ready.length === 0) {
      throw new AppError(
        409,
        "STATEMENT_NOT_READY_FOR_RECONCILIATION",
        "No statements in this batch are ready for reconciliation."
      );
    }
    scopedTargetStatementIds = ready.map((s) => s.id);
  } else {
    const allReady = await prisma.statement.findMany({
      where: {
        userId: tenantUserId,
        status: { in: ["PREVIEW_READY", "COMMITTED"] },
      },
      select: { id: true },
    });
    scopedTargetStatementIds = allReady.map((s) => s.id);
  }

  if (scopedTargetStatementIds.length === 0) {
    return {
      dryRun,
      autoConfirm,
      targetStatementIds: [],
      createdMatches: 0,
      autoConfirmedCount: 0,
      suggestedCount: 0,
      skippedDismissedCount: 0,
      skippedConflictsCount: 0,
      matches: [],
    };
  }

  const candidatePoolStatements = await prisma.statement.findMany({
    where: {
      userId: tenantUserId,
      status: { in: ["PREVIEW_READY", "COMMITTED"] },
    },
    select: { id: true },
  });
  const candidatePoolTxns = await prisma.transaction.findMany({
    where: {
      userId: tenantUserId,
      statementId: { in: candidatePoolStatements.map((s) => s.id) },
      reviewStatus: { not: "REJECTED" },
    },
    select: { id: true, statementId: true },
  });

  const initialStatementIds = candidatePoolStatements.map((s) => s.id);
  const initialTransactionIds = candidatePoolTxns.map((t) => t.id);

  return executeWithLockedNeighborhood(
    { initialStatementIds, initialTransactionIds, userId: tenantUserId },
    async (tx, { ensureClosure }) => {
      // Re-read ready statements and eligible transactions INSIDE the lock
      const liveReadyStatements = await tx.statement.findMany({
        where: {
          userId: tenantUserId,
          status: { in: ["PREVIEW_READY", "COMMITTED"] },
        },
        select: { id: true },
      });
      const liveStatementIds = liveReadyStatements.map((s) => s.id);

      const eligibleTxns = await tx.transaction.findMany({
        where: {
          userId: tenantUserId,
          statementId: { in: liveStatementIds },
          reviewStatus: { not: "REJECTED" },
        },
        include: {
          statement: { select: { id: true, statementType: true, userId: true } },
          category: { select: { id: true, slug: true, name: true } },
        },
        orderBy: { id: "asc" },
      });

      const eligibleIds = eligibleTxns.map((t) => t.id);
      const existingMatches = await tx.reconciliationMatch.findMany({
        where: {
          userId: tenantUserId,
          OR: [
            { primaryTransactionId: { in: eligibleIds } },
            { secondaryTransactionId: { in: eligibleIds } },
          ],
        },
        orderBy: { id: "asc" },
      });

      const neededTxnIds = new Set(eligibleIds);
      for (const m of existingMatches) {
        neededTxnIds.add(m.primaryTransactionId);
        neededTxnIds.add(m.secondaryTransactionId);
      }

      // Ensure lock closure before writing anything
      ensureClosure(liveStatementIds, [...neededTxnIds]);

      // Populate base dedupeFingerprint cleanly if not dryRun
      if (!dryRun) {
        for (const t of eligibleTxns) {
          const fp = computeDedupeFingerprint(t);
          if (t.dedupeFingerprint !== fp) {
            await tx.transaction.update({
              where: { id: t.id },
              data: { dedupeFingerprint: fp },
            });
            t.dedupeFingerprint = fp;
          }
        }
      }

      const targetTxnIds = eligibleTxns
        .filter((t) => scopedTargetStatementIds.includes(t.statementId))
        .map((t) => t.id);

      const proposals = generateReconciliationProposals(eligibleTxns, targetTxnIds, existingMatches);
      const txnById = new Map(eligibleTxns.map((t) => [t.id, t]));
      const existingByKey = new Map(
        existingMatches.map((m) => [
          `${m.primaryTransactionId}|${m.secondaryTransactionId}|${m.matchType}`,
          m,
        ])
      );

      // Track live confirmed pool inside transaction so sequential proposals validate live capacities
      const liveConfirmed = existingMatches.filter((m) => m.status === "CONFIRMED");

      const stats = {
        dryRun,
        autoConfirm,
        targetStatementIds: scopedTargetStatementIds,
        evaluatedProposals: proposals.length,
        createdMatches: 0,
        autoConfirmedCount: 0,
        suggestedCount: 0,
        skippedDismissedCount: 0,
        skippedConflictsCount: 0,
      };

      const touchedTxnIds = new Set();
      const recordedMatches = [];

      for (const p of proposals) {
        const key = `${p.primaryTransaction.id}|${p.secondaryTransaction.id}|${p.matchType}`;
        const existing = existingByKey.get(key);

        if (existing?.status === "DISMISSED" || existing?.status === "CONFIRMED") {
          if (existing.status === "DISMISSED") stats.skippedDismissedCount += 1;
          recordedMatches.push(existing);
          continue;
        }

        let desiredState = "SUGGESTED";
        if (autoConfirm && p.autoConfirmEligible) {
          try {
            validateCandidateConfirmation(
              {
                id: existing?.id || null,
                matchType: p.matchType,
                primaryTransactionId: p.primaryTransaction.id,
                secondaryTransactionId: p.secondaryTransaction.id,
                matchedAmount: p.matchedAmount,
              },
              p.primaryTransaction,
              p.secondaryTransaction,
              liveConfirmed
            );
            desiredState = "CONFIRMED";
          } catch {
            // Do not auto-confirm if allocation/compatibility fails inside locked transaction
            desiredState = "SUGGESTED";
            stats.skippedConflictsCount += 1;
          }
        }

        if (dryRun) {
          recordedMatches.push({
            matchType: p.matchType,
            status: desiredState,
            primaryTransactionId: p.primaryTransaction.id,
            secondaryTransactionId: p.secondaryTransaction.id,
            matchedAmount: p.matchedAmount,
            currency: p.currency,
            confidence: p.confidence,
            reason: p.reason,
          });
          if (desiredState === "CONFIRMED") stats.autoConfirmedCount += 1;
          else stats.suggestedCount += 1;
          continue;
        }

        let savedMatch;
        if (!existing) {
          savedMatch = await tx.reconciliationMatch.create({
            data: {
              userId: tenantUserId,
              matchType: p.matchType,
              status: desiredState,
              primaryTransactionId: p.primaryTransaction.id,
              secondaryTransactionId: p.secondaryTransaction.id,
              matchedAmount: p.matchedAmount,
              currency: p.currency,
              confidence: p.confidence,
              reason: p.reason,
              metadata: p.metadata || null,
              resolvedBy: desiredState === "CONFIRMED" ? "auto" : null,
              resolvedAt: desiredState === "CONFIRMED" ? new Date() : null,
            },
          });
          stats.createdMatches += 1;
        } else {
          const scoreChanged =
            toDecimal(existing.confidence).toFixed(2) !== toDecimal(p.confidence).toFixed(2);
          if (existing.status !== desiredState || scoreChanged || existing.reason !== p.reason) {
            savedMatch = await tx.reconciliationMatch.update({
              where: { id: existing.id },
              data: {
                status: desiredState,
                matchedAmount: p.matchedAmount,
                confidence: p.confidence,
                reason: p.reason,
                metadata: p.metadata || null,
                resolvedBy: desiredState === "CONFIRMED" ? "auto" : existing.resolvedBy,
                resolvedAt: desiredState === "CONFIRMED" ? new Date() : existing.resolvedAt,
              },
            });
          } else {
            savedMatch = existing;
          }
        }

        if (desiredState === "CONFIRMED") {
          stats.autoConfirmedCount += 1;
          liveConfirmed.push(savedMatch);
        } else {
          stats.suggestedCount += 1;
        }

        recordedMatches.push(savedMatch);
        touchedTxnIds.add(p.primaryTransaction.id);
        touchedTxnIds.add(p.secondaryTransaction.id);

        if (!existing || existing.status !== desiredState) {
          const counterpartMap = new Map([
            [p.primaryTransaction.id, p.secondaryTransaction.id],
            [p.secondaryTransaction.id, p.primaryTransaction.id],
          ]);
          await recomputeAndAuditTransactions(
            tx,
            [p.primaryTransaction.id, p.secondaryTransaction.id],
            {
              matchId: savedMatch.id,
              matchType: savedMatch.matchType,
              previousMatchState: existing?.status || null,
              newMatchState: savedMatch.status,
              matchedAmount: savedMatch.matchedAmount,
              confidence: savedMatch.confidence,
              reason: savedMatch.reason,
              triggeredBy: "auto_reconcile",
              counterpartMap,
            }
          );
        }
      }

      return { ...stats, matches: recordedMatches };
    }
  );
}

/**
 * Discovers closed neighborhood (transactions + statements) around a matchId for safe locking.
 */
async function discoverMatchNeighborhood(matchId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const match = await prisma.reconciliationMatch.findFirst({
    where: { id: matchId, userId: tenantUserId },
    include: {
      primaryTransaction: { select: { id: true, statementId: true, userId: true } },
      secondaryTransaction: { select: { id: true, statementId: true, userId: true } },
    },
  });

  if (
    !match ||
    match.primaryTransaction?.userId !== tenantUserId ||
    match.secondaryTransaction?.userId !== tenantUserId
  ) {
    throw new AppError(404, "RECONCILIATION_MATCH_NOT_FOUND", "Reconciliation match not found.");
  }

  const endpointIds = [match.primaryTransactionId, match.secondaryTransactionId];
  const neighborMatches = await prisma.reconciliationMatch.findMany({
    where: {
      userId: tenantUserId,
      OR: [
        { primaryTransactionId: { in: endpointIds } },
        { secondaryTransactionId: { in: endpointIds } },
      ],
    },
    include: {
      primaryTransaction: { select: { id: true, statementId: true } },
      secondaryTransaction: { select: { id: true, statementId: true } },
    },
  });

  const txnIds = new Set(endpointIds);
  const stmtIds = new Set([
    match.primaryTransaction.statementId,
    match.secondaryTransaction.statementId,
  ]);
  for (const nm of neighborMatches) {
    txnIds.add(nm.primaryTransactionId);
    txnIds.add(nm.secondaryTransactionId);
    stmtIds.add(nm.primaryTransaction.statementId);
    stmtIds.add(nm.secondaryTransaction.statementId);
  }

  return { statementIds: [...stmtIds], transactionIds: [...txnIds] };
}

async function loadMatchNeighborhoodInsideLock(tx, matchId, userId, ensureClosure) {
  const tenantUserId = assertTenantUserId(userId);
  const match = await tx.reconciliationMatch.findFirst({
    where: { id: matchId, userId: tenantUserId },
  });
  if (!match) {
    throw new AppError(404, "RECONCILIATION_MATCH_NOT_FOUND", "Reconciliation match not found.");
  }

  const endpointIds = [match.primaryTransactionId, match.secondaryTransactionId];
  const neighborMatches = await tx.reconciliationMatch.findMany({
    where: {
      userId: tenantUserId,
      OR: [
        { primaryTransactionId: { in: endpointIds } },
        { secondaryTransactionId: { in: endpointIds } },
      ],
    },
  });

  const neededTxnIds = new Set(endpointIds);
  for (const nm of neighborMatches) {
    neededTxnIds.add(nm.primaryTransactionId);
    neededTxnIds.add(nm.secondaryTransactionId);
  }

  const neededTxns = await tx.transaction.findMany({
    where: { id: { in: [...neededTxnIds] }, userId: tenantUserId },
    orderBy: { id: "asc" },
  });

  const neededStmtIds = [...new Set(neededTxns.map((t) => t.statementId))];
  ensureClosure(neededStmtIds, neededTxns.map((t) => t.id));

  const txnMap = new Map(neededTxns.map((t) => [t.id, t]));
  return { match, neighborMatches, txnMap };
}

export async function confirmReconciliationMatch(matchId, { note = null, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const initial = await discoverMatchNeighborhood(matchId, tenantUserId);

  return executeWithLockedNeighborhood(
    {
      initialStatementIds: initial.statementIds,
      initialTransactionIds: initial.transactionIds,
      userId: tenantUserId,
    },
    async (tx, { ensureClosure }) => {
      const { match, neighborMatches, txnMap } = await loadMatchNeighborhoodInsideLock(
        tx,
        matchId,
        tenantUserId,
        ensureClosure
      );

      if (match.status === "CONFIRMED") {
        return { idempotent: true, match };
      }

      if (match.status === "DISMISSED") {
        throw new AppError(
          409,
          "MATCH_ALREADY_DISMISSED",
          "Dismissed match cannot be confirmed directly. Create a manual link instead."
        );
      }

      const priTxn = txnMap.get(match.primaryTransactionId);
      const secTxn = txnMap.get(match.secondaryTransactionId);
      const confirmedNeighbors = neighborMatches.filter((m) => m.status === "CONFIRMED");

      validateCandidateConfirmation(match, priTxn, secTxn, confirmedNeighbors);

      const finalReason = note ? `${match.reason} (Confirmed: ${note})` : match.reason;
      const updatedMatch = await tx.reconciliationMatch.update({
        where: { id: match.id },
        data: {
          status: "CONFIRMED",
          reason: finalReason,
          resolvedBy: "manual",
          resolvedAt: new Date(),
        },
      });

      const counterpartMap = new Map([
        [priTxn.id, secTxn.id],
        [secTxn.id, priTxn.id],
      ]);
      await recomputeAndAuditTransactions(tx, [priTxn.id, secTxn.id], {
        matchId: updatedMatch.id,
        matchType: updatedMatch.matchType,
        previousMatchState: match.status,
        newMatchState: "CONFIRMED",
        matchedAmount: updatedMatch.matchedAmount,
        confidence: updatedMatch.confidence,
        reason: finalReason,
        triggeredBy: "manual_confirm",
        counterpartMap,
      });

      return { idempotent: false, match: updatedMatch };
    }
  );
}

export async function dismissReconciliationMatch(matchId, { note = null, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const initial = await discoverMatchNeighborhood(matchId, tenantUserId);

  return executeWithLockedNeighborhood(
    {
      initialStatementIds: initial.statementIds,
      initialTransactionIds: initial.transactionIds,
      userId: tenantUserId,
    },
    async (tx, { ensureClosure }) => {
      const { match, txnMap } = await loadMatchNeighborhoodInsideLock(
        tx,
        matchId,
        tenantUserId,
        ensureClosure
      );

      if (match.status === "DISMISSED") {
        return { idempotent: true, match };
      }
      if (match.status === "CONFIRMED") {
        throw new AppError(
          409,
          "MATCH_ALREADY_CONFIRMED",
          "Confirmed match must be unlinked via /unlink rather than dismissed."
        );
      }

      const priTxn = txnMap.get(match.primaryTransactionId);
      const secTxn = txnMap.get(match.secondaryTransactionId);
      const finalReason = note ? `Dismissed: ${note}` : "Suggested reconciliation match dismissed by user";

      const updatedMatch = await tx.reconciliationMatch.update({
        where: { id: match.id },
        data: {
          status: "DISMISSED",
          reason: finalReason,
          resolvedBy: "manual",
          resolvedAt: new Date(),
        },
      });

      const counterpartMap = new Map([
        [priTxn.id, secTxn.id],
        [secTxn.id, priTxn.id],
      ]);
      await recomputeAndAuditTransactions(tx, [priTxn.id, secTxn.id], {
        matchId: updatedMatch.id,
        matchType: updatedMatch.matchType,
        previousMatchState: match.status,
        newMatchState: "DISMISSED",
        matchedAmount: updatedMatch.matchedAmount,
        confidence: updatedMatch.confidence,
        reason: finalReason,
        triggeredBy: "manual_dismiss",
        counterpartMap,
      });

      return { idempotent: false, match: updatedMatch };
    }
  );
}

export async function unlinkReconciliationMatch(matchId, { note = null, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const initial = await discoverMatchNeighborhood(matchId, tenantUserId);

  return executeWithLockedNeighborhood(
    {
      initialStatementIds: initial.statementIds,
      initialTransactionIds: initial.transactionIds,
      userId: tenantUserId,
    },
    async (tx, { ensureClosure }) => {
      const { match, txnMap } = await loadMatchNeighborhoodInsideLock(
        tx,
        matchId,
        tenantUserId,
        ensureClosure
      );

      if (match.status !== "CONFIRMED") {
        throw new AppError(
          409,
          "MATCH_NOT_CONFIRMED",
          `Only CONFIRMED matches can be unlinked (current state: '${match.status}').`
        );
      }

      const priTxn = txnMap.get(match.primaryTransactionId);
      const secTxn = txnMap.get(match.secondaryTransactionId);
      const finalReason = note ? `Unlinked: ${note}` : "Confirmed reconciliation link manually unlinked";

      const updatedMatch = await tx.reconciliationMatch.update({
        where: { id: match.id },
        data: {
          status: "DISMISSED",
          reason: finalReason,
          resolvedBy: "manual",
          resolvedAt: new Date(),
        },
      });

      // Recompute from ALL remaining active matches (never blindly clears exclusion when another match remains)
      const counterpartMap = new Map([
        [priTxn.id, secTxn.id],
        [secTxn.id, priTxn.id],
      ]);
      await recomputeAndAuditTransactions(tx, [priTxn.id, secTxn.id], {
        matchId: updatedMatch.id,
        matchType: updatedMatch.matchType,
        previousMatchState: "CONFIRMED",
        newMatchState: "DISMISSED",
        matchedAmount: updatedMatch.matchedAmount,
        confidence: updatedMatch.confidence,
        reason: finalReason,
        triggeredBy: "manual_unlink",
        counterpartMap,
      });

      return { idempotent: false, match: updatedMatch };
    }
  );
}

export async function createManualReconciliationMatch({
  primaryTransactionId,
  secondaryTransactionId,
  matchType,
  matchedAmount = null,
  note = null,
  userId,
}) {
  const tenantUserId = assertTenantUserId(userId);
  if (primaryTransactionId === secondaryTransactionId) {
    throw new AppError(400, "SELF_MATCH_FORBIDDEN", "A transaction cannot match itself.");
  }

  const endpoints = await prisma.transaction.findMany({
    where: {
      id: { in: [primaryTransactionId, secondaryTransactionId] },
      userId: tenantUserId,
    },
    select: { id: true, statementId: true },
  });
  if (endpoints.length !== 2) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "One or both transactions were not found.");
  }

  const neighborMatches = await prisma.reconciliationMatch.findMany({
    where: {
      userId: tenantUserId,
      OR: [
        { primaryTransactionId: { in: [primaryTransactionId, secondaryTransactionId] } },
        { secondaryTransactionId: { in: [primaryTransactionId, secondaryTransactionId] } },
      ],
    },
    include: {
      primaryTransaction: { select: { id: true, statementId: true } },
      secondaryTransaction: { select: { id: true, statementId: true } },
    },
  });

  const initStmts = new Set(endpoints.map((e) => e.statementId));
  const initTxns = new Set([primaryTransactionId, secondaryTransactionId]);
  for (const m of neighborMatches) {
    initTxns.add(m.primaryTransactionId);
    initTxns.add(m.secondaryTransactionId);
    initStmts.add(m.primaryTransaction.statementId);
    initStmts.add(m.secondaryTransaction.statementId);
  }

  return executeWithLockedNeighborhood(
    {
      initialStatementIds: [...initStmts],
      initialTransactionIds: [...initTxns],
      userId: tenantUserId,
    },
    async (tx, { ensureClosure }) => {
      const liveNeighbors = await tx.reconciliationMatch.findMany({
        where: {
          userId: tenantUserId,
          OR: [
            { primaryTransactionId: { in: [primaryTransactionId, secondaryTransactionId] } },
            { secondaryTransactionId: { in: [primaryTransactionId, secondaryTransactionId] } },
          ],
        },
      });

      const neededTxnIds = new Set([primaryTransactionId, secondaryTransactionId]);
      for (const m of liveNeighbors) {
        neededTxnIds.add(m.primaryTransactionId);
        neededTxnIds.add(m.secondaryTransactionId);
      }

      const neededTxns = await tx.transaction.findMany({
        where: { id: { in: [...neededTxnIds] }, userId: tenantUserId },
        orderBy: { id: "asc" },
      });
      ensureClosure(
        [...new Set(neededTxns.map((t) => t.statementId))],
        neededTxns.map((t) => t.id)
      );

      const txnMap = new Map(neededTxns.map((t) => [t.id, t]));
      const priTxn = txnMap.get(primaryTransactionId);
      const secTxn = txnMap.get(secondaryTransactionId);

      // Direction sanity by matchType
      if (matchType === "TRANSFER" || matchType === "BILL_PAYMENT" || matchType === "REFUND") {
        if (matchType === "TRANSFER" && !(priTxn.direction === "DEBIT" && secTxn.direction === "CREDIT")) {
          throw new AppError(400, "INVALID_PAIR_DIRECTION", "TRANSFER requires primary=DEBIT and secondary=CREDIT.");
        }
        if (matchType === "BILL_PAYMENT" && !(priTxn.direction === "CREDIT" && secTxn.direction === "DEBIT")) {
          throw new AppError(400, "INVALID_PAIR_DIRECTION", "BILL_PAYMENT requires primary=CREDIT (card) and secondary=DEBIT (bank).");
        }
        if (matchType === "REFUND" && !(priTxn.direction === "DEBIT" && secTxn.direction === "CREDIT")) {
          throw new AppError(400, "INVALID_PAIR_DIRECTION", "REFUND requires primary=DEBIT (purchase) and secondary=CREDIT (refund).");
        }
      } else if (matchType === "DUPLICATE" && priTxn.direction !== secTxn.direction) {
        throw new AppError(400, "INVALID_PAIR_DIRECTION", "DUPLICATE requires both transactions to share direction.");
      }

      const effectiveMatchedAmt = matchedAmount
        ? toDecimal(matchedAmount)
        : toDecimal(secTxn.amount);

      const existing = liveNeighbors.find(
        (m) =>
          m.primaryTransactionId === primaryTransactionId &&
          m.secondaryTransactionId === secondaryTransactionId &&
          m.matchType === matchType
      );

      const confirmedNeighbors = liveNeighbors.filter((m) => m.status === "CONFIRMED");
      validateCandidateConfirmation(
        {
          id: existing?.id || null,
          matchType,
          primaryTransactionId,
          secondaryTransactionId,
          matchedAmount: effectiveMatchedAmt,
        },
        priTxn,
        secTxn,
        confirmedNeighbors
      );

      const reason = note ? `Manual link: ${note}` : `Manual ${matchType} reconciliation link`;
      const confidence = new Prisma.Decimal("1.00");

      const savedMatch = existing
        ? await tx.reconciliationMatch.update({
            where: { id: existing.id },
            data: {
              status: "CONFIRMED",
              matchedAmount: effectiveMatchedAmt,
              confidence,
              reason,
              resolvedBy: "manual",
              resolvedAt: new Date(),
            },
          })
        : await tx.reconciliationMatch.create({
            data: {
              userId: priTxn.userId,
              matchType,
              status: "CONFIRMED",
              primaryTransactionId,
              secondaryTransactionId,
              matchedAmount: effectiveMatchedAmt,
              currency: priTxn.currency,
              confidence,
              reason,
              resolvedBy: "manual",
              resolvedAt: new Date(),
            },
          });

      const counterpartMap = new Map([
        [priTxn.id, secTxn.id],
        [secTxn.id, priTxn.id],
      ]);
      await recomputeAndAuditTransactions(tx, [priTxn.id, secTxn.id], {
        matchId: savedMatch.id,
        matchType,
        previousMatchState: existing?.status || null,
        newMatchState: "CONFIRMED",
        matchedAmount: savedMatch.matchedAmount,
        confidence: savedMatch.confidence,
        reason,
        triggeredBy: "manual_link",
        counterpartMap,
      });

      return { match: savedMatch };
    }
  );
}

export async function listReconciliationMatches({ status, matchType, statementId, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const where = {
    userId: tenantUserId,
    ...(status ? { status } : {}),
    ...(matchType ? { matchType } : {}),
    ...(statementId
      ? {
          OR: [
            { primaryTransaction: { statementId, userId: tenantUserId } },
            { secondaryTransaction: { statementId, userId: tenantUserId } },
          ],
        }
      : {}),
  };

  return prisma.reconciliationMatch.findMany({
    where,
    include: {
      primaryTransaction: {
        select: {
          id: true,
          statementId: true,
          description: true,
          merchant: true,
          amount: true,
          currency: true,
          direction: true,
          transactionDate: true,
          reconciliationStatus: true,
          isExcludedFromSpend: true,
        },
      },
      secondaryTransaction: {
        select: {
          id: true,
          statementId: true,
          description: true,
          merchant: true,
          amount: true,
          currency: true,
          direction: true,
          transactionDate: true,
          reconciliationStatus: true,
          isExcludedFromSpend: true,
        },
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
}

export async function getTransactionReconciliationAudit(transactionId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const txn = await prisma.transaction.findFirst({
    where: { id: transactionId, userId: tenantUserId },
    select: {
      id: true,
      description: true,
      reconciliationStatus: true,
      isExcludedFromSpend: true,
    },
  });

  const auditLogs = await prisma.reconciliationAuditLog.findMany({
    where: {
      userId: tenantUserId,
      OR: [{ transactionId }, { transactionRefId: transactionId }],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  if (!txn && auditLogs.length === 0) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
  }

  return {
    transactionId,
    exists: Boolean(txn),
    transaction: txn,
    auditLogs,
  };
}

/**
 * Exact Prisma.Decimal analytics spend summary preventing duplicate, transfer,
 * CC bill payment, and full/partial refund double-counting.
 */
export async function getReconciledSpendSummary({ statementId, batchId, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const txns = await prisma.transaction.findMany({
    where: {
      userId: tenantUserId,
      ...(statementId ? { statementId } : {}),
      ...(batchId ? { importBatchId: batchId } : {}),
      reviewStatus: { not: "REJECTED" },
      statement: {
        userId: tenantUserId,
        status: { in: ["PREVIEW_READY", "COMMITTED"] },
      },
    },
    include: {
      category: { select: { slug: true } },
    },
  });

  const txnIds = txns.map((t) => t.id);
  const confirmedMatches =
    txnIds.length > 0
      ? await prisma.reconciliationMatch.findMany({
          where: {
            userId: tenantUserId,
            status: "CONFIRMED",
            OR: [
              { primaryTransactionId: { in: txnIds } },
              { secondaryTransactionId: { in: txnIds } },
            ],
          },
        })
      : [];

  let grossSpend = new Prisma.Decimal("0");
  let verifiedIncome = new Prisma.Decimal("0");
  let excludedDuplicateTotal = new Prisma.Decimal("0");
  let excludedTransferTotal = new Prisma.Decimal("0");
  let excludedBillPaymentTotal = new Prisma.Decimal("0");
  let excludedFullRefundDebitTotal = new Prisma.Decimal("0");

  for (const t of txns) {
    const amt = toDecimal(t.amount);
    if (t.direction === "DEBIT") {
      if (!t.isExcludedFromSpend) {
        grossSpend = grossSpend.add(amt);
      } else if (t.reconciliationStatus === "CONFIRMED_DUPLICATE") {
        excludedDuplicateTotal = excludedDuplicateTotal.add(amt);
      } else if (t.reconciliationStatus === "CONFIRMED_TRANSFER") {
        excludedTransferTotal = excludedTransferTotal.add(amt);
      } else if (t.reconciliationStatus === "CONFIRMED_BILL_PAYMENT") {
        excludedBillPaymentTotal = excludedBillPaymentTotal.add(amt);
      } else if (t.reconciliationStatus === "CONFIRMED_REFUND_LINK") {
        excludedFullRefundDebitTotal = excludedFullRefundDebitTotal.add(amt);
      }
    } else if (t.direction === "CREDIT") {
      if (!t.isExcludedFromSpend && t.category?.slug === "income") {
        verifiedIncome = verifiedIncome.add(amt);
      }
    }
  }

  // Partial refund offsets: confirmed REFUND matches whose purchase remains non-excluded
  const txnById = new Map(txns.map((t) => [t.id, t]));
  let partialRefundOffset = new Prisma.Decimal("0");
  const countedMatchIds = new Set();

  for (const m of confirmedMatches) {
    if (m.matchType !== "REFUND" || countedMatchIds.has(m.id)) continue;
    countedMatchIds.add(m.id);
    const purchase = txnById.get(m.primaryTransactionId);
    if (purchase && !purchase.isExcludedFromSpend) {
      partialRefundOffset = partialRefundOffset.add(toDecimal(m.matchedAmount));
    }
  }

  const netSpend = grossSpend.sub(partialRefundOffset);

  return {
    transactionCount: txns.length,
    grossSpend: grossSpend.toFixed(2),
    partialRefundOffset: partialRefundOffset.toFixed(2),
    netSpend: netSpend.toFixed(2),
    verifiedIncome: verifiedIncome.toFixed(2),
    excludedDuplicateTotal: excludedDuplicateTotal.toFixed(2),
    excludedTransferTotal: excludedTransferTotal.toFixed(2),
    excludedBillPaymentTotal: excludedBillPaymentTotal.toFixed(2),
    excludedFullRefundDebitTotal: excludedFullRefundDebitTotal.toFixed(2),
  };
}
