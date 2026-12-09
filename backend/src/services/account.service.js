import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { AppError } from "../utils/AppError.js";
import { assertTenantUserId } from "../utils/tenantScope.js";

export async function listAccounts(userId) {
  const tenantUserId = assertTenantUserId(userId);
  return prisma.account.findMany({
    where: { userId: tenantUserId },
    include: {
      _count: {
        select: { statements: true, transactions: true },
      },
    },
    orderBy: [{ name: "asc" }, { createdAt: "asc" }],
  });
}

export async function createAccount({
  name,
  accountType = "BANK_ACCOUNT",
  institution = null,
  maskedIdentifier = null,
  currency = null,
  userId,
}) {
  const tenantUserId = assertTenantUserId(userId);
  try {
    return await prisma.account.create({
      data: {
        userId: tenantUserId,
        name: name.trim(),
        accountType,
        institution: institution?.trim() || null,
        maskedIdentifier: maskedIdentifier?.trim() || null,
        currency: currency ? currency.trim().toUpperCase() : null,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "ACCOUNT_ALREADY_EXISTS", `An account named '${name.trim()}' already exists.`);
    }
    throw err;
  }
}

export async function updateAccount(accountId, { userId, ...patch } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const existing = await prisma.account.findFirst({
    where: { id: accountId, userId: tenantUserId },
  });
  if (!existing) {
    throw new AppError(404, "ACCOUNT_NOT_FOUND", "Account not found.");
  }

  try {
    return await prisma.account.update({
      where: { id: accountId },
      data: {
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.accountType !== undefined ? { accountType: patch.accountType } : {}),
        ...(patch.institution !== undefined
          ? { institution: patch.institution?.trim() || null }
          : {}),
        ...(patch.maskedIdentifier !== undefined
          ? { maskedIdentifier: patch.maskedIdentifier?.trim() || null }
          : {}),
        ...(patch.currency !== undefined
          ? { currency: patch.currency ? patch.currency.trim().toUpperCase() : null }
          : {}),
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "ACCOUNT_ALREADY_EXISTS", "Another account with that name already exists.");
    }
    throw err;
  }
}

/**
 * Atomically links an Account to a Statement and propagates accountId to eligible
 * child Transactions under consistent Statement -> Transaction (id ASC) FOR UPDATE locks.
 * Never silently overwrites differing account assignments and never alters Transaction.currency.
 */
export async function assignAccountToStatement(
  accountId,
  { statementId, overwriteDifferentAccount = false, userId } = {}
) {
  const tenantUserId = assertTenantUserId(userId);
  return prisma.$transaction(async (tx) => {
    const lockedStmts = await tx.$queryRaw`
      SELECT "id", "status", "accountId", "userId"
      FROM "statements"
      WHERE "id" = ${statementId}::uuid
        AND "userId" = ${tenantUserId}::uuid
      FOR UPDATE
    `;

    if (lockedStmts.length === 0) {
      throw new AppError(404, "STATEMENT_NOT_FOUND", "Statement not found.");
    }

    const statement = lockedStmts[0];
    if (statement.status === "PROCESSING") {
      throw new AppError(
        409,
        "STATEMENT_PROCESSING",
        "Cannot assign account while statement is currently PROCESSING."
      );
    }

    const account = await tx.account.findFirst({
      where: { id: accountId, userId: tenantUserId },
    });
    if (!account) {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Account not found.");
    }

    if (account.userId !== tenantUserId || statement.userId !== tenantUserId) {
      throw new AppError(
        409,
        "USER_SCOPE_MISMATCH",
        "Account and statement belong to different user scopes."
      );
    }

    const previousStatementAccountId = statement.accountId || null;
    if (
      previousStatementAccountId !== null &&
      previousStatementAccountId !== accountId &&
      !overwriteDifferentAccount
    ) {
      throw new AppError(
        409,
        "STATEMENT_ACCOUNT_CONFLICT",
        "Statement is already assigned to a different account. Set overwriteDifferentAccount: true to reassign explicitly.",
        {
          statementId,
          existingAccountId: previousStatementAccountId,
          requestedAccountId: accountId,
        }
      );
    }

    // Lock all child transactions in ascending UUID order
    const lockedTxns = await tx.$queryRaw`
      SELECT "id", "accountId"
      FROM "transactions"
      WHERE "statementId" = ${statementId}::uuid
        AND "userId" = ${tenantUserId}::uuid
      ORDER BY "id" ASC
      FOR UPDATE
    `;

    const conflictingTxns = lockedTxns.filter(
      (t) =>
        t.accountId !== null &&
        t.accountId !== accountId &&
        t.accountId !== previousStatementAccountId
    );

    if (conflictingTxns.length > 0 && !overwriteDifferentAccount) {
      throw new AppError(
        409,
        "TRANSACTION_ACCOUNT_CONFLICT",
        "One or more transactions already have an explicitly assigned different account. Set overwriteDifferentAccount: true to overwrite.",
        {
          conflictingTransactionIds: conflictingTxns.map((t) => t.id),
        }
      );
    }

    await tx.statement.update({
      where: { id: statementId },
      data: { accountId },
    });

    const transactionsToUpdate = [];
    const affectedTransactions = [];
    const auditLogsToCreate = [];
    let overwrittenTransactionCount = 0;

    for (const t of lockedTxns) {
      if (t.accountId === accountId) continue;

      const wasDifferentExplicit = t.accountId !== null;
      if (wasDifferentExplicit) {
        overwrittenTransactionCount += 1;
      }

      transactionsToUpdate.push(t.id);
      auditLogsToCreate.push({
        userId: tenantUserId,
        transactionId: t.id,
        transactionRefId: t.id,
        statementId,
        statementRefId: statementId,
        changes: [
          {
            field: "accountId",
            previousValue: t.accountId,
            newValue: accountId,
          },
        ],
        reason: wasDifferentExplicit
          ? "Explicit statement account assignment overwrite"
          : "Statement account assignment",
        triggeredBy: wasDifferentExplicit
          ? "account_assignment_overwrite"
          : "account_assignment",
      });

      affectedTransactions.push({
        transactionId: t.id,
        previousAccountId: t.accountId,
        newAccountId: accountId,
      });
    }

    if (transactionsToUpdate.length > 0) {
      const CHUNK_SIZE = 500;
      let totalUpdatedCount = 0;

      for (let i = 0; i < transactionsToUpdate.length; i += CHUNK_SIZE) {
        const idChunk = transactionsToUpdate.slice(i, i + CHUNK_SIZE);
        const updateResult = await tx.transaction.updateMany({
          where: {
            id: { in: idChunk },
            statementId,
            userId: tenantUserId,
          },
          data: { accountId },
        });

        if (updateResult.count !== idChunk.length) {
          throw new AppError(
            409,
            "ACCOUNT_ASSIGNMENT_ROW_MISMATCH",
            `Expected ${idChunk.length} transaction updates during account assignment, but updated ${updateResult.count}.`
          );
        }

        totalUpdatedCount += updateResult.count;
      }

      if (totalUpdatedCount !== transactionsToUpdate.length) {
        throw new AppError(
          409,
          "ACCOUNT_ASSIGNMENT_ROW_MISMATCH",
          `Expected ${transactionsToUpdate.length} total transaction updates during account assignment, but updated ${totalUpdatedCount}.`
        );
      }

      for (let i = 0; i < auditLogsToCreate.length; i += CHUNK_SIZE) {
        const auditChunk = auditLogsToCreate.slice(i, i + CHUNK_SIZE);
        await tx.transactionEditAuditLog.createMany({
          data: auditChunk,
        });
      }
    }

    return {
      statementId,
      accountId,
      previousStatementAccountId,
      updatedTransactionCount: affectedTransactions.length,
      overwrittenTransactionCount,
      affectedTransactions,
    };
  });
}
