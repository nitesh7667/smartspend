import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Prisma } from "../generated/prisma/client.ts";
import prisma, { disconnectDatabase } from "../src/config/db.js";
import { claimLegacyData } from "../scripts/claim-legacy-data.mjs";

const runTag = crypto.randomUUID().slice(0, 8);
const createdUserIds = [];

async function createSeededFixtureData() {
  const userA = await prisma.user.create({
    data: {
      email: `claim-owner-${runTag}-${Math.random().toString(16).slice(2)}@example.com`,
      name: "Target Owner",
    },
  });
  const userB = await prisma.user.create({
    data: {
      email: `other-user-${runTag}-${Math.random().toString(16).slice(2)}@example.com`,
      name: "Other User",
    },
  });
  createdUserIds.push(userA.id, userB.id);

  // Target user's unowned legacy data (userId = null)
  const accNull = await prisma.account.create({
    data: { userId: null, name: `Legacy Checking ${runTag}-${crypto.randomUUID().slice(0, 4)}` },
  });
  const batchNull = await prisma.importBatch.create({
    data: { userId: null, label: "Legacy Batch" },
  });
  const stmtNull = await prisma.statement.create({
    data: {
      userId: null,
      importBatchId: batchNull.id,
      accountId: accNull.id,
      originalFileName: "legacy.csv",
      storedFilePath: "uploads/legacy.csv",
      fileHash: crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex"),
      fileSizeBytes: 120,
      mimeType: "text/csv",
      fileFormat: "CSV",
    },
  });
  const rawNull = await prisma.rawExtractedRow.create({
    data: {
      statementId: stmtNull.id,
      rowNumber: 1,
      rawData: { desc: "Coffee" },
      rowFingerprint: crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex"),
    },
  });
  const catCustomNull = await prisma.category.create({
    data: {
      userId: null,
      name: `Legacy Cat ${crypto.randomUUID().slice(0, 6)}`,
      slug: `legacy-cat-${crypto.randomUUID().slice(0, 6)}`,
      isSystem: false,
    },
  });
  const ruleCustomNull = await prisma.categorizationRule.create({
    data: {
      userId: null,
      categoryId: catCustomNull.id,
      pattern: `COFFEE_${crypto.randomUUID().slice(0, 6)}`,
      matchType: "CONTAINS",
      source: "CUSTOM",
    },
  });
  const txnNull = await prisma.transaction.create({
    data: {
      userId: null,
      accountId: accNull.id,
      statementId: stmtNull.id,
      importBatchId: batchNull.id,
      rawRowId: rawNull.id,
      categoryId: catCustomNull.id,
      appliedRuleId: ruleCustomNull.id,
      description: "Legacy Coffee",
      amount: new Prisma.Decimal("150.0000"),
      signedAmount: new Prisma.Decimal("-150.0000"),
      currency: "INR",
      direction: "DEBIT",
    },
  });

  // Other user's owned data (must NEVER be touched or overwritten)
  const accB = await prisma.account.create({
    data: { userId: userB.id, name: `UserB Account ${crypto.randomUUID().slice(0, 6)}` },
  });
  const batchB = await prisma.importBatch.create({
    data: { userId: userB.id, label: "UserB Batch" },
  });
  const stmtB = await prisma.statement.create({
    data: {
      userId: userB.id,
      importBatchId: batchB.id,
      accountId: accB.id,
      originalFileName: "userb.csv",
      storedFilePath: "uploads/userb.csv",
      fileHash: crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex"),
      fileSizeBytes: 120,
      mimeType: "text/csv",
      fileFormat: "CSV",
    },
  });
  const rawB = await prisma.rawExtractedRow.create({
    data: {
      statementId: stmtB.id,
      rowNumber: 1,
      rawData: { desc: "UserB Expense" },
      rowFingerprint: crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex"),
    },
  });
  const txnB = await prisma.transaction.create({
    data: {
      userId: userB.id,
      accountId: accB.id,
      statementId: stmtB.id,
      importBatchId: batchB.id,
      rawRowId: rawB.id,
      description: "UserB Expense",
      amount: new Prisma.Decimal("500.0000"),
      signedAmount: new Prisma.Decimal("-500.0000"),
      currency: "INR",
      direction: "DEBIT",
    },
  });

  // Audit logs:
  // 1. Audit linked to legacy transaction (should be claimed for userA)
  const editAuditLegacy = await prisma.transactionEditAuditLog.create({
    data: {
      userId: null,
      transactionId: txnNull.id,
      transactionRefId: txnNull.id,
      statementId: stmtNull.id,
      statementRefId: stmtNull.id,
      changes: [{ field: "notes", previousValue: null, newValue: "legacy" }],
      triggeredBy: "manual_edit",
    },
  });

  // 2. Audit with userId = null linked to User B's transaction (must NOT be claimed!)
  const catAuditForeign = await prisma.categorizationAuditLog.create({
    data: {
      userId: null,
      transactionId: txnB.id,
      transactionRefId: txnB.id,
      statementId: stmtB.id,
      statementRefId: stmtB.id,
      source: "MANUAL",
      triggeredBy: "manual_assignment",
    },
  });

  // 3. Orphaned audit log (both transactionId and statementId are NULL)
  const orphanEditAudit = await prisma.transactionEditAuditLog.create({
    data: {
      userId: null,
      transactionId: null,
      transactionRefId: crypto.randomUUID(),
      statementId: null,
      statementRefId: crypto.randomUUID(),
      changes: [{ field: "notes", previousValue: null, newValue: "orphan" }],
      triggeredBy: "manual_edit",
    },
  });

  return {
    userA,
    userB,
    accNull,
    batchNull,
    stmtNull,
    txnNull,
    catCustomNull,
    ruleCustomNull,
    accB,
    batchB,
    stmtB,
    txnB,
    editAuditLegacy,
    catAuditForeign,
    orphanEditAudit,
  };
}

describe("Phase B Corrective Tests (H1, M1, M2): Safe Legacy Claim & DB Email Uniqueness", () => {
  before(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  after(async () => {
    // Cleanup synthetic test records cleanly
    await prisma.transactionEditAuditLog.deleteMany({
      where: {
        OR: [{ userId: { in: createdUserIds } }, { triggeredBy: "manual_edit", userId: null }],
      },
    });
    await prisma.categorizationAuditLog.deleteMany({
      where: { userId: { in: createdUserIds } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: createdUserIds } },
    });
    await disconnectDatabase();
  });

  it("enforces case-insensitive email uniqueness at the PostgreSQL database level (M2)", async () => {
    const emailBase = `CaseCheck-${runTag}@Example.COM`;
    const u1 = await prisma.user.create({
      data: { email: emailBase.toLowerCase(), name: "Lowercase User" },
    });
    createdUserIds.push(u1.id);

    // Direct raw SQL insert bypassing app normalization must STILL fail on users_email_lower_key
    await assert.rejects(
      () =>
        prisma.$executeRaw`
          INSERT INTO "users" ("id", "email", "defaultCurrency", "createdAt", "updatedAt")
          VALUES (${crypto.randomUUID()}::uuid, ${`  ${emailBase} `}, 'INR', NOW(), NOW())
        `,
      (err) => err?.code === "23505" || /users_email_lower_key|unique/i.test(String(err?.message))
    );
  });

  it("claims target user's legacy records, preserves SYSTEM/other users, keeps orphans unclaimed by default, and supports --include-orphaned-audits (H1)", async () => {
    const fix = await createSeededFixtureData();

    // Dry-run performs zero writes
    const dryRes = await claimLegacyData(prisma, {
      email: fix.userA.email,
      confirm: false,
    });
    assert.equal(dryRes.dryRun, true);
    const txnStillNull = await prisma.transaction.findUnique({ where: { id: fix.txnNull.id } });
    assert.equal(txnStillNull.userId, null);

    // Confirm WITHOUT --include-orphaned-audits
    const claimRes = await claimLegacyData(prisma, {
      email: fix.userA.email,
      confirm: true,
      includeOrphanedAudits: false,
    });
    assert.equal(claimRes.dryRun, false);
    assert.equal(claimRes.claimed.transactions, 1);
    assert.equal(claimRes.claimed.editAuditsLinked, 1);
    assert.equal(claimRes.claimed.orphanedEditAuditsClaimed, 0);

    // Verify target user's audit & records claimed
    const claimedEdit = await prisma.transactionEditAuditLog.findUnique({
      where: { id: fix.editAuditLegacy.id },
    });
    assert.equal(claimedEdit.userId, fix.userA.id);

    // Verify foreign-parent audit log (linked to User B's txn) stays untouched (NULL, not User A!)
    const foreignAudit = await prisma.categorizationAuditLog.findUnique({
      where: { id: fix.catAuditForeign.id },
    });
    assert.equal(foreignAudit.userId, null);

    // Verify User B's non-null records were NEVER overwritten
    const userBTxn = await prisma.transaction.findUnique({ where: { id: fix.txnB.id } });
    assert.equal(userBTxn.userId, fix.userB.id);

    // Verify shared SYSTEM categories & rules remain userId: null
    const sysCat = await prisma.category.findFirst({ where: { isSystem: true } });
    if (sysCat) assert.equal(sysCat.userId, null);
    const sysRule = await prisma.categorizationRule.findFirst({ where: { source: "SYSTEM" } });
    if (sysRule) assert.equal(sysRule.userId, null);

    // Verify orphaned audit log remained unclaimed by default
    const orphanAfterDefault = await prisma.transactionEditAuditLog.findUnique({
      where: { id: fix.orphanEditAudit.id },
    });
    assert.equal(orphanAfterDefault.userId, null);

    // Explicit --include-orphaned-audits claims ONLY orphaned rows while still sparing foreign-linked audits
    const orphanClaimRes = await claimLegacyData(prisma, {
      email: fix.userA.email,
      confirm: true,
      includeOrphanedAudits: true,
    });
    assert.ok(orphanClaimRes.claimed.orphanedEditAuditsClaimed >= 1);

    const orphanAfterExplicit = await prisma.transactionEditAuditLog.findUnique({
      where: { id: fix.orphanEditAudit.id },
    });
    assert.equal(orphanAfterExplicit.userId, fix.userA.id);

    const foreignAuditStillUntouched = await prisma.categorizationAuditLog.findUnique({
      where: { id: fix.catAuditForeign.id },
    });
    assert.equal(foreignAuditStillUntouched.userId, null);
  });

  it("aborts the entire atomic transaction cleanly when a cross-tenant parent conflict exists (M1)", async () => {
    const owner = await prisma.user.create({
      data: { email: `atomic-owner-${runTag}@example.com` },
    });
    const foreign = await prisma.user.create({
      data: { email: `atomic-foreign-${runTag}@example.com` },
    });
    createdUserIds.push(owner.id, foreign.id);

    const cleanAcc = await prisma.account.create({
      data: { userId: null, name: `Clean Account ${runTag}` },
    });
    const foreignBatch = await prisma.importBatch.create({
      data: { userId: foreign.id, label: "Foreign Batch" },
    });
    // Cross-tenant anomaly: unowned statement pointing to foreign's importBatch!
    const conflictedStmt = await prisma.statement.create({
      data: {
        userId: null,
        importBatchId: foreignBatch.id,
        originalFileName: "conflict.csv",
        storedFilePath: "uploads/conflict.csv",
        fileHash: crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex"),
        fileSizeBytes: 50,
        mimeType: "text/csv",
        fileFormat: "CSV",
      },
    });

    await assert.rejects(
      () =>
        claimLegacyData(prisma, {
          email: owner.email,
          confirm: true,
        }),
      (err) => /Cross-tenant conflict/.test(err.message)
    );

    // Verify cleanAcc was rolled back atomically and remains userId: null!
    const accAfterAbort = await prisma.account.findUnique({ where: { id: cleanAcc.id } });
    assert.equal(accAfterAbort.userId, null);
    const stmtAfterAbort = await prisma.statement.findUnique({ where: { id: conflictedStmt.id } });
    assert.equal(stmtAfterAbort.userId, null);

    // Clean up test rows before next suite
    await prisma.statement.delete({ where: { id: conflictedStmt.id } });
    await prisma.account.delete({ where: { id: cleanAcc.id } });
  });
});
