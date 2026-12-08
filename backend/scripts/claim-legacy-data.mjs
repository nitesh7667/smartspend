#!/usr/bin/env node
/**
 * SmartSpend Legacy Null-User Data Ownership Claim Script
 *
 * Safely assigns unowned (`userId IS NULL`) historical records to an explicitly
 * specified registered User account inside a single PostgreSQL transaction.
 *
 * Safety & Integrity Guarantees (H1 & M1):
 * - Dry-run preview by default; requires explicit `--confirm` to write.
 * - Never overwrites any existing non-null `userId`.
 * - Never claims shared system categories (`isSystem = true`) or `SYSTEM` rules (`source = 'SYSTEM'`).
 * - Executes sequentially in parent -> child order inside one atomic transaction:
 *   1. Accounts -> 2. Import batches -> 3. Statements -> 4. Transactions ->
 *   5. Reconciliation matches -> 6. Non-system categories -> 7. Non-system rules ->
 *   8. Parent-linked audit logs.
 * - Aborts the entire transaction if any child record references a parent owned by a different user.
 * - Claims audit logs strictly via demonstrably owned parents (`transactionId`, `statementId`, `matchId`,
 *   or `relatedTransactionId`), leaving orphaned audit logs (`NULL` parents) unclaimed unless
 *   `--include-orphaned-audits` is explicitly supplied.
 *
 * Usage (from c:\Users\nites\Desktop\smartSpend\smartspend\backend):
 *   node scripts/claim-legacy-data.mjs --email owner@example.com
 *   node scripts/claim-legacy-data.mjs --email owner@example.com --confirm
 *   node scripts/claim-legacy-data.mjs --email owner@example.com --confirm --include-orphaned-audits
 */

import { pathToFileURL } from "node:url";
import defaultPrisma, { disconnectDatabase } from "../src/config/db.js";
import { normalizeEmail } from "../src/utils/authCrypto.js";

export function parseClaimArgs(argv) {
  let email = "";
  let confirm = false;
  let includeOrphanedAudits = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--email" && argv[i + 1]) {
      email = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--confirm") {
      confirm = true;
    } else if (argv[i] === "--include-orphaned-audits") {
      includeOrphanedAudits = true;
    }
  }
  return { email: normalizeEmail(email), confirm, includeOrphanedAudits };
}

function isParentSafe(parentRow, targetUserId) {
  if (!parentRow) return true;
  return parentRow.userId === null || parentRow.userId === targetUserId;
}

/**
 * Claims unowned (`userId IS NULL`) legacy records safely for an existing user.
 *
 * @param {import("../generated/prisma/client.ts").PrismaClient} prismaClient
 * @param {{ email: string, confirm?: boolean, includeOrphanedAudits?: boolean }} options
 */
export async function claimLegacyData(
  prismaClient,
  { email, confirm = false, includeOrphanedAudits = false }
) {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    throw new Error("Missing --email <user_email> argument.");
  }

  const user = await prismaClient.user.findUnique({
    where: { email: normalized },
    select: { id: true, email: true, name: true },
  });
  if (!user) {
    throw new Error(`Registered user not found for email '${normalized}'.`);
  }

  const targetUserId = user.id;

  const previewCounts = {
    accounts: await prismaClient.account.count({ where: { userId: null } }),
    importBatches: await prismaClient.importBatch.count({ where: { userId: null } }),
    statements: await prismaClient.statement.count({ where: { userId: null } }),
    transactions: await prismaClient.transaction.count({ where: { userId: null } }),
    reconciliationMatches: await prismaClient.reconciliationMatch.count({
      where: { userId: null },
    }),
    customCategories: await prismaClient.category.count({
      where: { userId: null, isSystem: false },
    }),
    customRules: await prismaClient.categorizationRule.count({
      where: { userId: null, source: { not: "SYSTEM" } },
    }),
    orphanedCategorizationAudits: await prismaClient.categorizationAuditLog.count({
      where: { userId: null, transactionId: null, statementId: null },
    }),
    orphanedReconciliationAudits: await prismaClient.reconciliationAuditLog.count({
      where: {
        userId: null,
        matchId: null,
        transactionId: null,
        relatedTransactionId: null,
        statementId: null,
      },
    }),
    orphanedEditAudits: await prismaClient.transactionEditAuditLog.count({
      where: { userId: null, transactionId: null, statementId: null },
    }),
  };

  if (!confirm) {
    return {
      dryRun: true,
      targetUser: user,
      includeOrphanedAudits,
      previewCounts,
      claimed: null,
    };
  }

  const claimed = await prismaClient.$transaction(async (tx) => {
    // 1. Accounts (top-level tenant entity; never overwrite non-null userId)
    const accountsRes = await tx.account.updateMany({
      where: { userId: null },
      data: { userId: targetUserId },
    });

    // 2. Import batches (top-level tenant entity)
    const importBatchesRes = await tx.importBatch.updateMany({
      where: { userId: null },
      data: { userId: targetUserId },
    });

    // 3. Statements (verify parent importBatch & optional account are owned or claimed in this tx)
    const unownedStatements = await tx.statement.findMany({
      where: { userId: null },
      select: {
        id: true,
        importBatch: { select: { id: true, userId: true } },
        account: { select: { id: true, userId: true } },
      },
    });
    for (const stmt of unownedStatements) {
      if (!isParentSafe(stmt.importBatch, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned statement ${stmt.id} belongs to foreign importBatch ${stmt.importBatch.id}.`
        );
      }
      if (!isParentSafe(stmt.account, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned statement ${stmt.id} references foreign account ${stmt.account.id}.`
        );
      }
    }
    const statementsRes = await tx.statement.updateMany({
      where: { userId: null },
      data: { userId: targetUserId },
    });

    // 4. Transactions (verify statement, importBatch, account, category, appliedRule, relatedTransaction)
    const unownedTxns = await tx.transaction.findMany({
      where: { userId: null },
      select: {
        id: true,
        statement: { select: { id: true, userId: true } },
        importBatch: { select: { id: true, userId: true } },
        account: { select: { id: true, userId: true } },
        category: { select: { id: true, userId: true } },
        appliedRule: { select: { id: true, userId: true } },
        relatedTransaction: { select: { id: true, userId: true } },
      },
    });
    for (const txn of unownedTxns) {
      if (!isParentSafe(txn.statement, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned transaction ${txn.id} references foreign statement ${txn.statement.id}.`
        );
      }
      if (!isParentSafe(txn.importBatch, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned transaction ${txn.id} references foreign importBatch ${txn.importBatch.id}.`
        );
      }
      if (!isParentSafe(txn.account, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned transaction ${txn.id} references foreign account ${txn.account.id}.`
        );
      }
      if (!isParentSafe(txn.category, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned transaction ${txn.id} references foreign category ${txn.category.id}.`
        );
      }
      if (!isParentSafe(txn.appliedRule, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned transaction ${txn.id} references foreign rule ${txn.appliedRule.id}.`
        );
      }
      if (!isParentSafe(txn.relatedTransaction, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned transaction ${txn.id} references foreign relatedTransaction ${txn.relatedTransaction.id}.`
        );
      }
    }
    const transactionsRes = await tx.transaction.updateMany({
      where: { userId: null },
      data: { userId: targetUserId },
    });

    // 5. Reconciliation matches (verify both primary and secondary transactions belong to targetUserId)
    const unownedMatches = await tx.reconciliationMatch.findMany({
      where: { userId: null },
      select: {
        id: true,
        primaryTransaction: { select: { id: true, userId: true } },
        secondaryTransaction: { select: { id: true, userId: true } },
      },
    });
    for (const match of unownedMatches) {
      if (!isParentSafe(match.primaryTransaction, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned reconciliation match ${match.id} references foreign primaryTransaction ${match.primaryTransaction.id}.`
        );
      }
      if (!isParentSafe(match.secondaryTransaction, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned reconciliation match ${match.id} references foreign secondaryTransaction ${match.secondaryTransaction.id}.`
        );
      }
    }
    const matchesRes = await tx.reconciliationMatch.updateMany({
      where: { userId: null },
      data: { userId: targetUserId },
    });

    // 6. Non-system custom categories (preserve shared system categories as userId = null)
    const categoriesRes = await tx.category.updateMany({
      where: { userId: null, isSystem: false },
      data: { userId: targetUserId },
    });

    // 7. Non-system categorization rules (verify target category is system or targetUserId; preserve SYSTEM rules)
    const unownedRules = await tx.categorizationRule.findMany({
      where: { userId: null, source: { not: "SYSTEM" } },
      select: {
        id: true,
        category: { select: { id: true, userId: true } },
      },
    });
    for (const rule of unownedRules) {
      if (!isParentSafe(rule.category, targetUserId)) {
        throw new Error(
          `Cross-tenant conflict: unowned rule ${rule.id} references foreign category ${rule.category.id}.`
        );
      }
    }
    const rulesRes = await tx.categorizationRule.updateMany({
      where: { userId: null, source: { not: "SYSTEM" } },
      data: { userId: targetUserId },
    });

    // 8. Parent-linked audit logs (STRICT parent ownership check; never claim foreign-parent audits)
    const catAuditsCount = await tx.$executeRaw`
      UPDATE "categorization_audit_logs" AS c
      SET "userId" = ${targetUserId}::uuid
      FROM (
        SELECT c_inner."id",
               t."userId" AS txn_user,
               s."userId" AS stmt_user
        FROM "categorization_audit_logs" c_inner
        LEFT JOIN "transactions" t ON t."id" = c_inner."transactionId"
        LEFT JOIN "statements" s ON s."id" = c_inner."statementId"
        WHERE c_inner."userId" IS NULL
          AND (c_inner."transactionId" IS NOT NULL OR c_inner."statementId" IS NOT NULL)
      ) AS linked
      WHERE c."id" = linked."id"
        AND (linked.txn_user = ${targetUserId}::uuid OR linked.stmt_user = ${targetUserId}::uuid)
        AND (linked.txn_user IS NULL OR linked.txn_user = ${targetUserId}::uuid)
        AND (linked.stmt_user IS NULL OR linked.stmt_user = ${targetUserId}::uuid)
    `;

    const recAuditsCount = await tx.$executeRaw`
      UPDATE "reconciliation_audit_logs" AS r
      SET "userId" = ${targetUserId}::uuid
      FROM (
        SELECT r_inner."id",
               m."userId" AS match_user,
               t."userId" AS txn_user,
               rt."userId" AS rel_txn_user,
               s."userId" AS stmt_user
        FROM "reconciliation_audit_logs" r_inner
        LEFT JOIN "reconciliation_matches" m ON m."id" = r_inner."matchId"
        LEFT JOIN "transactions" t ON t."id" = r_inner."transactionId"
        LEFT JOIN "transactions" rt ON rt."id" = r_inner."relatedTransactionId"
        LEFT JOIN "statements" s ON s."id" = r_inner."statementId"
        WHERE r_inner."userId" IS NULL
          AND (
            r_inner."matchId" IS NOT NULL OR
            r_inner."transactionId" IS NOT NULL OR
            r_inner."relatedTransactionId" IS NOT NULL OR
            r_inner."statementId" IS NOT NULL
          )
      ) AS linked
      WHERE r."id" = linked."id"
        AND (
          linked.match_user = ${targetUserId}::uuid OR
          linked.txn_user = ${targetUserId}::uuid OR
          linked.rel_txn_user = ${targetUserId}::uuid OR
          linked.stmt_user = ${targetUserId}::uuid
        )
        AND (linked.match_user IS NULL OR linked.match_user = ${targetUserId}::uuid)
        AND (linked.txn_user IS NULL OR linked.txn_user = ${targetUserId}::uuid)
        AND (linked.rel_txn_user IS NULL OR linked.rel_txn_user = ${targetUserId}::uuid)
        AND (linked.stmt_user IS NULL OR linked.stmt_user = ${targetUserId}::uuid)
    `;

    const editAuditsCount = await tx.$executeRaw`
      UPDATE "transaction_edit_audit_logs" AS e
      SET "userId" = ${targetUserId}::uuid
      FROM (
        SELECT e_inner."id",
               t."userId" AS txn_user,
               s."userId" AS stmt_user
        FROM "transaction_edit_audit_logs" e_inner
        LEFT JOIN "transactions" t ON t."id" = e_inner."transactionId"
        LEFT JOIN "statements" s ON s."id" = e_inner."statementId"
        WHERE e_inner."userId" IS NULL
          AND (e_inner."transactionId" IS NOT NULL OR e_inner."statementId" IS NOT NULL)
      ) AS linked
      WHERE e."id" = linked."id"
        AND (linked.txn_user = ${targetUserId}::uuid OR linked.stmt_user = ${targetUserId}::uuid)
        AND (linked.txn_user IS NULL OR linked.txn_user = ${targetUserId}::uuid)
        AND (linked.stmt_user IS NULL OR linked.stmt_user = ${targetUserId}::uuid)
    `;

    let orphanedCatClaimed = 0;
    let orphanedRecClaimed = 0;
    let orphanedEditClaimed = 0;

    if (includeOrphanedAudits) {
      orphanedCatClaimed = (
        await tx.categorizationAuditLog.updateMany({
          where: { userId: null, transactionId: null, statementId: null },
          data: { userId: targetUserId },
        })
      ).count;

      orphanedRecClaimed = (
        await tx.reconciliationAuditLog.updateMany({
          where: {
            userId: null,
            matchId: null,
            transactionId: null,
            relatedTransactionId: null,
            statementId: null,
          },
          data: { userId: targetUserId },
        })
      ).count;

      orphanedEditClaimed = (
        await tx.transactionEditAuditLog.updateMany({
          where: { userId: null, transactionId: null, statementId: null },
          data: { userId: targetUserId },
        })
      ).count;
    }

    return {
      accounts: accountsRes.count,
      importBatches: importBatchesRes.count,
      statements: statementsRes.count,
      transactions: transactionsRes.count,
      reconciliationMatches: matchesRes.count,
      customCategories: categoriesRes.count,
      customRules: rulesRes.count,
      categorizationAuditsLinked: Number(catAuditsCount),
      reconciliationAuditsLinked: Number(recAuditsCount),
      editAuditsLinked: Number(editAuditsCount),
      orphanedCategorizationAuditsClaimed: orphanedCatClaimed,
      orphanedReconciliationAuditsClaimed: orphanedRecClaimed,
      orphanedEditAuditsClaimed: orphanedEditClaimed,
    };
  });

  return {
    dryRun: false,
    targetUser: user,
    includeOrphanedAudits,
    previewCounts,
    claimed,
  };
}

async function main() {
  const args = parseClaimArgs(process.argv.slice(2));
  const result = await claimLegacyData(defaultPrisma, args);
  console.log(`Target User: ${result.targetUser.email} (${result.targetUser.id})`);
  console.log("Legacy unowned summary:", result.previewCounts);
  if (result.dryRun) {
    console.log(
      "\nDry-run mode only (no database changes made). Re-run with `--confirm` to apply."
    );
  } else {
    console.log("\nLegacy ownership claim committed:", result.claimed);
  }
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main()
    .catch((err) => {
      console.error("Error:", err.message);
      process.exitCode = 1;
    })
    .finally(async () => {
      await disconnectDatabase();
    });
}
