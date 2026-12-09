import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import app from "../src/app.js";
import prisma, { disconnectDatabase, pool } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import {
  cleanupTestUser,
  createLazyAuthClient,
  registerTestUser,
} from "./helpers/testAuth.js";
import {
  computeDedupeFingerprint,
  generateReconciliationProposals,
} from "../src/services/reconciliationEngine.js";
import {
  confirmReconciliationMatch,
  runReconciliation,
} from "../src/services/reconciliation.service.js";

const runTag = crypto.randomUUID();
const shortTag = runTag.slice(0, 8);
const createdBatchIds = new Set();
const createdAccountIds = new Set();
const createdTxnRefIds = new Set();
const createdFilesOnDisk = new Set();
let suiteAuth;
const api = createLazyAuthClient(app, () => suiteAuth?.accessToken);

async function uploadExtractNormalize(
  csvContent,
  filename,
  { accountId = null, statementType = undefined } = {}
) {
  let reqBuilder = api
    .post("/api/uploads")
    .attach("files", Buffer.from(csvContent, "utf8"), {
      filename,
      contentType: "text/csv",
    });

  if (statementType) {
    reqBuilder = reqBuilder.field("statementType", statementType);
  }

  const upRes = await reqBuilder;
  assert.equal(upRes.status, 201, `Upload failed: ${JSON.stringify(upRes.body)}`);

  const batchId = upRes.body.data.batchId;
  createdBatchIds.add(batchId);
  const fileEntry = upRes.body.data.files[0];
  if (fileEntry?.statement?.storedFileName) {
    createdFilesOnDisk.add(path.resolve(env.uploadDir, fileEntry.statement.storedFileName));
  }
  const statementId = fileEntry.statement.id;

  if (accountId) {
    await prisma.statement.update({
      where: { id: statementId },
      data: { accountId },
    });
  }

  const extRes = await api.post(`/api/statements/${statementId}/extract`).send({});
  assert.equal(extRes.status, 200);

  if (statementType) {
    await prisma.statement.update({
      where: { id: statementId },
      data: { statementType },
    });
  }

  const normRes = await api.post(`/api/statements/${statementId}/normalize`).send({});
  assert.equal(normRes.status, 200);

  for (const txn of normRes.body.data.transactions) {
    createdTxnRefIds.add(txn.id);
  }

  return { batchId, statementId, transactions: normRes.body.data.transactions };
}

describe("Phase 7: Reconciliation Engine Unit Tests (T1, T2, T4 & Transfer Identity)", () => {
  it("T1 & T2: keeps base dedupeFingerprint reference-agnostic, aligns UTR/account gates with 0.95 threshold, and enforces null accountId safety", () => {
    const baseA = {
      id: "00000000-0000-4000-8000-000000000001",
      userId: null,
      accountId: null,
      statementId: "10000000-0000-4000-8000-000000000001",
      paymentMethod: "bank_account",
      transactionDate: new Date("2026-12-01T00:00:00.000Z"),
      direction: "DEBIT",
      amount: "450.50",
      currency: "INR",
      description: "UPI/DR/SWIGGY",
      normalizedMerchant: "swiggy",
      referenceNumber: "UTR99887766",
      reviewStatus: "STAGING",
      isCategoryManual: false,
      createdAt: new Date("2026-12-01T01:00:00Z"),
    };
    const baseBNoRef = {
      ...baseA,
      id: "00000000-0000-4000-8000-000000000002",
      statementId: "10000000-0000-4000-8000-000000000002",
      referenceNumber: null,
    };

    // Fingerprint ignores presence/absence of referenceNumber & accountId
    const fpA = computeDedupeFingerprint(baseA);
    const fpB = computeDedupeFingerprint(baseBNoRef);
    assert.ok(fpA);
    assert.equal(fpA, fpB);

    // Null currency or date never hashes into dedupeFingerprint
    assert.equal(computeDedupeFingerprint({ ...baseA, currency: null }), null);
    assert.equal(computeDedupeFingerprint({ ...baseA, transactionDate: null }), null);

    // Unverified accountId=null & one missing ref -> score 0.80 -> SUGGESTED_DUPLICATE
    const unverifiedProposals = generateReconciliationProposals([baseA, baseBNoRef], [baseA.id]);
    assert.equal(unverifiedProposals.length, 1);
    assert.equal(unverifiedProposals[0].confidence.toFixed(2), "0.80");
    assert.equal(unverifiedProposals[0].autoConfirmEligible, false);

    // Exact matching UTR with accountId=null -> 70 + 10 + 15 = 95 (0.95) -> auto-confirm eligible!
    const withSameUtr = { ...baseBNoRef, referenceNumber: "UTR99887766" };
    const utrProposals = generateReconciliationProposals([baseA, withSameUtr], [baseA.id]);
    assert.equal(utrProposals.length, 1);
    assert.equal(utrProposals[0].confidence.toFixed(2), "0.95");
    assert.equal(utrProposals[0].autoConfirmEligible, true);

    // Verified same accountId + same UTR -> capped at 1.00
    const acctId = "20000000-0000-4000-8000-000000000001";
    const bothVerified = generateReconciliationProposals(
      [{ ...baseA, accountId: acctId }, { ...withSameUtr, accountId: acctId }],
      [baseA.id]
    );
    assert.equal(bothVerified[0].confidence.toFixed(2), "1.00");
    assert.equal(bothVerified[0].autoConfirmEligible, true);

    // Conflicting non-empty UTRs never match as duplicate
    const conflictUtr = { ...baseBNoRef, referenceNumber: "UTR11112222" };
    assert.equal(generateReconciliationProposals([baseA, conflictUtr], [baseA.id]).length, 0);
  });

  it("enforces mandatory distinct non-null accountIds for automatic TRANSFER confirmation", () => {
    const deb = {
      id: "00000000-0000-4000-8000-000000000010",
      userId: null,
      accountId: null,
      statementId: "10000000-0000-4000-8000-000000000010",
      paymentMethod: "bank_account",
      transactionDate: new Date("2026-12-01T00:00:00.000Z"),
      direction: "DEBIT",
      amount: "10000.00",
      currency: "INR",
      description: "NEFT SELF TRANSFER TO SAVINGS",
      referenceNumber: "NEFT55443322",
      statement: { statementType: "BANK_STATEMENT" },
      category: { slug: "transfers" },
    };
    const cred = {
      ...deb,
      id: "00000000-0000-4000-8000-000000000011",
      statementId: "10000000-0000-4000-8000-000000000011",
      direction: "CREDIT",
    };

    // Missing accountId -> even with matching UTR + transfer keyword + same day, capped at <= 0.85, autoConfirm = false
    const nullAcctTransfer = generateReconciliationProposals([deb, cred], [deb.id]);
    assert.equal(nullAcctTransfer.length, 1);
    assert.equal(nullAcctTransfer[0].matchType, "TRANSFER");
    assert.equal(nullAcctTransfer[0].confidence.toFixed(2), "0.85");
    assert.equal(nullAcctTransfer[0].autoConfirmEligible, false);

    // With verified distinct non-null accountIds -> score = 1.00, autoConfirm = true
    const verifiedTransfer = generateReconciliationProposals(
      [
        { ...deb, accountId: "30000000-0000-4000-8000-000000000001" },
        { ...cred, accountId: "30000000-0000-4000-8000-000000000002" },
      ],
      [deb.id]
    );
    assert.equal(verifiedTransfer[0].confidence.toFixed(2), "1.00");
    assert.equal(verifiedTransfer[0].autoConfirmEligible, true);
  });

  it("T4: applies competing-candidate penalties and partial caps cleanly on BILL_PAYMENT and REFUND", () => {
    const pur1 = {
      id: "00000000-0000-4000-8000-000000000020",
      userId: null,
      accountId: "30000000-0000-4000-8000-000000000001",
      statementId: "10000000-0000-4000-8000-000000000020",
      paymentMethod: "credit_card",
      transactionDate: new Date("2026-12-01T00:00:00.000Z"),
      direction: "DEBIT",
      amount: "500.00",
      currency: "INR",
      description: "AMAZON PURCHASE",
      normalizedMerchant: "amazon",
      referenceNumber: null,
    };
    const pur2 = { ...pur1, id: "00000000-0000-4000-8000-000000000021" };
    const refund = {
      ...pur1,
      id: "00000000-0000-4000-8000-000000000022",
      transactionDate: new Date("2026-12-02T00:00:00.000Z"),
      direction: "CREDIT",
      description: "AMAZON REFUND",
    };

    // Competing purchases -> -15 pt penalty, capped <= 0.80, autoConfirmEligible = false
    const ambiguousRefunds = generateReconciliationProposals([pur1, pur2, refund], [refund.id]);
    assert.equal(ambiguousRefunds.length, 2);
    assert.ok(ambiguousRefunds.every((p) => Number(p.confidence.toString()) <= 0.8));
    assert.ok(ambiguousRefunds.every((p) => p.autoConfirmEligible === false));
  });
});

describe("Phase 7: PostgreSQL Reconciliation Integration Tests", () => {
  before(async () => {
    suiteAuth = await registerTestUser("recon");
  });

  after(async () => {
    if (createdBatchIds.size > 0) {
      await prisma.importBatch.deleteMany({
        where: { id: { in: [...createdBatchIds] } },
      });
    }
    if (createdTxnRefIds.size > 0) {
      await prisma.reconciliationAuditLog.deleteMany({
        where: { transactionRefId: { in: [...createdTxnRefIds] } },
      });
      await prisma.categorizationAuditLog.deleteMany({
        where: { transactionRefId: { in: [...createdTxnRefIds] } },
      });
    }
    if (createdAccountIds.size > 0) {
      await prisma.account.deleteMany({
        where: { id: { in: [...createdAccountIds] } },
      });
    }
    await cleanupTestUser(suiteAuth?.userId);
    for (const filePath of createdFilesOnDisk) {
      await fsp.unlink(filePath).catch(() => {});
    }
    await disconnectDatabase();
  });

  it("T3: handles 3-copy duplicate star clusters keeping canonical primary NONE/in-spend and excluding copies safely when unlinked", async () => {
    const account = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Dup Cluster Acct ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    createdAccountIds.add(account.id);

    const csv1 = "Date,Description,Amount,Currency\n2026-12-01,CLUSTER CAFE ONE,-450.00,INR";
    const csv2 = "Date,Description,Amount,Currency\n2026-12-01,CLUSTER CAFE ONE,-450.00,INR\n2026-12-02,OTHER PURCHASE,-100.00,INR";
    const csv3 = "Date,Description,Amount,Currency\n2026-12-01,CLUSTER CAFE ONE,-450.00,INR\n2026-12-03,THIRD ITEM,-50.00,INR";

    const s1 = await uploadExtractNormalize(csv1, `p7-dup1-${shortTag}.csv`, { accountId: account.id });
    const s2 = await uploadExtractNormalize(csv2, `p7-dup2-${shortTag}.csv`, { accountId: account.id });
    const s3 = await uploadExtractNormalize(csv3, `p7-dup3-${shortTag}.csv`, { accountId: account.id });

    // Mark s2's duplicate row as APPROVED so it deterministically becomes canonical cluster primary
    const s2DupId = s2.transactions.find((t) => t.description === "CLUSTER CAFE ONE").id;
    await prisma.transaction.update({
      where: { id: s2DupId },
      data: { reviewStatus: "APPROVED" },
    });

    const recRes = await api
      .post("/api/reconciliation/run")
      .send({ statementIds: [s1.statementId, s2.statementId, s3.statementId] });

    assert.equal(recRes.status, 200);
    assert.equal(recRes.body.data.autoConfirmedCount, 2);

    const primaryTxn = await prisma.transaction.findUnique({ where: { id: s2DupId } });
    assert.equal(primaryTxn.reconciliationStatus, "NONE");
    assert.equal(primaryTxn.isExcludedFromSpend, false);

    const s1DupId = s1.transactions[0].id;
    const s3DupId = s3.transactions.find((t) => t.description === "CLUSTER CAFE ONE").id;
    const copy1 = await prisma.transaction.findUnique({ where: { id: s1DupId } });
    const copy3 = await prisma.transaction.findUnique({ where: { id: s3DupId } });
    assert.equal(copy1.reconciliationStatus, "CONFIRMED_DUPLICATE");
    assert.equal(copy1.isExcludedFromSpend, true);
    assert.equal(copy3.reconciliationStatus, "CONFIRMED_DUPLICATE");
    assert.equal(copy3.isExcludedFromSpend, true);

    // Spend summary across s1, s2, s3 counts 450 + 100 + 50 = 600.00 (no triple counting!)
    const summaryRes = await api.get("/api/reconciliation/summary");
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.body.data.netSpend, "600.00");
    assert.equal(summaryRes.body.data.excludedDuplicateTotal, "900.00");

    // Unlink copy1 match -> copy1 re-enters spend while primary & copy3 stay valid
    const matchToUnlink = recRes.body.data.matches.find((m) => m.secondaryTransactionId === s1DupId);
    const unlinkRes = await api
      .post(`/api/reconciliation/matches/${matchToUnlink.id}/unlink`)
      .send({ note: "Separate morning visit" });
    assert.equal(unlinkRes.status, 200);

    const copy1After = await prisma.transaction.findUnique({ where: { id: s1DupId } });
    const copy3After = await prisma.transaction.findUnique({ where: { id: s3DupId } });
    assert.equal(copy1After.isExcludedFromSpend, false);
    assert.equal(copy1After.reconciliationStatus, "DISMISSED");
    assert.equal(copy3After.isExcludedFromSpend, true);
    assert.equal(copy3After.reconciliationStatus, "CONFIRMED_DUPLICATE");

    // Clean up test batches right away so later tests see isolated spend summary
    await prisma.importBatch.deleteMany({
      where: { id: { in: [s1.batchId, s2.batchId, s3.batchId] } },
    });
    createdBatchIds.delete(s1.batchId);
    createdBatchIds.delete(s2.batchId);
    createdBatchIds.delete(s3.batchId);
  });

  it("matches internal transfers across distinct linked accounts (excluding spend/income), keeps null accountId transfers SUGGESTED, and excludes confirmed CC bill payments", async () => {
    const bankA = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Bank Checking ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    const bankB = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Bank Savings ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    const ccAcct = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Card Account ${shortTag}`, accountType: "CREDIT_CARD", currency: "INR" },
    });
    createdAccountIds.add(bankA.id);
    createdAccountIds.add(bankB.id);
    createdAccountIds.add(ccAcct.id);

    const bankCsv = [
      "Date,Description,Amount,Currency,Reference",
      "2026-12-01,ACME SALARY CREDIT,+50000.00,INR,SAL001",
      "2026-12-02,NEFT SELF TRANSFER TO SAVINGS,-10000.00,INR,UTR88776655",
      "2026-12-05,HDFC CREDIT CARD BILL PAYMENT,-18450.00,INR,CCPAY112233",
    ].join("\n");

    const savingsCsv = [
      "Date,Description,Amount,Currency,Reference",
      "2026-12-02,NEFT SELF TRANSFER FROM CHECKING,+10000.00,INR,UTR88776655",
    ].join("\n");

    const ccCsv = [
      "Date,Description,Amount,Currency,Reference",
      "2026-12-01,AMAZON PURCHASE,-12000.00,INR,AMZ01",
      "2026-12-03,SWIGGY ORDER,-6450.00,INR,SWG01",
      "2026-12-05,PAYMENT RECEIVED - THANK YOU,+18450.00,INR,CCPAY112233",
    ].join("\n");

    const stBank = await uploadExtractNormalize(bankCsv, `p7-bank-${shortTag}.csv`, {
      accountId: bankA.id,
      statementType: "BANK_STATEMENT",
    });
    const stSav = await uploadExtractNormalize(savingsCsv, `p7-sav-${shortTag}.csv`, {
      accountId: bankB.id,
      statementType: "BANK_STATEMENT",
    });
    const stCard = await uploadExtractNormalize(ccCsv, `p7-cc-${shortTag}.csv`, {
      accountId: ccAcct.id,
      statementType: "CREDIT_CARD_STATEMENT",
    });

    // Categorize so Salary -> Income (and verify manual category stays preserved!)
    await api.post(`/api/statements/${stBank.statementId}/categorize`).send({});
    await api.post(`/api/statements/${stCard.statementId}/categorize`).send({});

    const recBatchRes = await api
      .post(`/api/statements/${stBank.statementId}/reconcile`)
      .send({});
    assert.equal(recBatchRes.status, 200);
    assert.equal(recBatchRes.body.data.autoConfirmedCount, 2); // Transfer + CC Bill Payment

    const summary = (await api.get("/api/reconciliation/summary")).body.data;
    assert.equal(summary.grossSpend, "18450.00"); // Only underlying card purchases (12000 + 6450)
    assert.equal(summary.netSpend, "18450.00");
    assert.equal(summary.verifiedIncome, "50000.00"); // Salary credit preserved as Income
    assert.equal(summary.excludedTransferTotal, "10000.00");
    assert.equal(summary.excludedBillPaymentTotal, "18450.00");

    // Idempotent second run creates zero duplicate matches
    const recAgain = await api
      .post(`/api/statements/${stBank.statementId}/reconcile`)
      .send({});
    assert.equal(recAgain.status, 200);
    assert.equal(recAgain.body.data.createdMatches, 0);

    await prisma.importBatch.deleteMany({
      where: { id: { in: [stBank.batchId, stSav.batchId, stCard.batchId] } },
    });
    createdBatchIds.delete(stBank.batchId);
    createdBatchIds.delete(stSav.batchId);
    createdBatchIds.delete(stCard.batchId);

    // Null accountId transfer stays SUGGESTED_TRANSFER even with matching UTR & transfer cue
    const unlinkedOut = await uploadExtractNormalize(
      "Date,Description,Amount,Currency,Reference\n2026-12-06,NEFT SELF TRANSFER OUT,-7777.00,INR,UTR77770001",
      `p7-unlinked-deb-${shortTag}.csv`
    );
    const unlinkedIn = await uploadExtractNormalize(
      "Date,Description,Amount,Currency,Reference\n2026-12-06,NEFT SELF TRANSFER IN,+7777.00,INR,UTR77770001",
      `p7-unlinked-cred-${shortTag}.csv`
    );
    const unlinkedRec = await api
      .post(`/api/statements/${unlinkedOut.statementId}/reconcile`)
      .send({});
    assert.equal(unlinkedRec.status, 200);
    assert.equal(unlinkedRec.body.data.autoConfirmedCount, 0);
    assert.equal(unlinkedRec.body.data.suggestedCount, 1);
    assert.equal(unlinkedRec.body.data.matches[0].status, "SUGGESTED");

    // Manual confirmation resolves it cleanly
    const manConf = await api
      .post(`/api/reconciliation/matches/${unlinkedRec.body.data.matches[0].id}/confirm`)
      .send({});
    assert.equal(manConf.status, 200);
    assert.equal(manConf.body.data.match.status, "CONFIRMED");

    await prisma.importBatch.deleteMany({
      where: { id: { in: [unlinkedOut.batchId, unlinkedIn.batchId] } },
    });
    createdBatchIds.delete(unlinkedOut.batchId);
    createdBatchIds.delete(unlinkedIn.batchId);
  });

  it("T5: handles multiple partial refunds aggregate cap (409 on overflow) & recomputes purchase exclusion on unlink, preserving SetNull audit logs", async () => {
    const acct = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Refund Acct ${shortTag}`, accountType: "CREDIT_CARD", currency: "INR" },
    });
    createdAccountIds.add(acct.id);

    const csv = [
      "Date,Description,Amount,Currency",
      "2026-12-01,AMAZON ELECTRONICS ORDER,-2500.00,INR",
      "2026-12-03,AMAZON REFUND ITEM 1,+500.00,INR",
      "2026-12-04,AMAZON REFUND ITEM 2,+750.00,INR",
      "2026-12-05,AMAZON REFUND ITEM 3,+1250.00,INR",
      "2026-12-06,AMAZON REFUND EXTRA,+100.00,INR",
    ].join("\n");

    const { batchId, statementId, transactions } = await uploadExtractNormalize(
      csv,
      `p7-partial-ref-${shortTag}.csv`,
      { accountId: acct.id }
    );
    await api.post(`/api/statements/${statementId}/categorize`).send({});

    const purchase = transactions.find((t) => t.amount === "2500");
    const r1 = transactions.find((t) => t.amount === "500");
    const r2 = transactions.find((t) => t.amount === "750");
    const r3 = transactions.find((t) => t.amount === "1250");
    const rExtra = transactions.find((t) => t.amount === "100");

    // Reconcile generates SUGGESTED_REFUND_LINK (partial + 1-to-N)
    const recRes = await api
      .post(`/api/statements/${statementId}/reconcile`)
      .send({});
    assert.equal(recRes.status, 200);
    assert.equal(recRes.body.data.autoConfirmedCount, 0);

    const m1 = recRes.body.data.matches.find((m) => m.secondaryTransactionId === r1.id);
    const m2 = recRes.body.data.matches.find((m) => m.secondaryTransactionId === r2.id);
    const m3 = recRes.body.data.matches.find((m) => m.secondaryTransactionId === r3.id);
    const mExtra = recRes.body.data.matches.find((m) => m.secondaryTransactionId === rExtra.id);

    // Confirm #1 (500) and #2 (750) -> aggregate 1250 < 2500 -> purchase still in spend!
    assert.equal((await api.post(`/api/reconciliation/matches/${m1.id}/confirm`).send({})).status, 200);
    assert.equal((await api.post(`/api/reconciliation/matches/${m2.id}/confirm`).send({})).status, 200);

    let purState = await prisma.transaction.findUnique({ where: { id: purchase.id } });
    assert.equal(purState.isExcludedFromSpend, false);
    assert.equal(purState.reconciliationStatus, "CONFIRMED_REFUND_LINK");

    let summary = (await api.get(`/api/reconciliation/summary?statementId=${statementId}`)).body.data;
    assert.equal(summary.grossSpend, "2500.00");
    assert.equal(summary.partialRefundOffset, "1250.00");
    assert.equal(summary.netSpend, "1250.00");

    // Confirm #3 (1250) -> aggregate 2500 === 2500 -> purchase becomes 100% excluded!
    assert.equal((await api.post(`/api/reconciliation/matches/${m3.id}/confirm`).send({})).status, 200);
    purState = await prisma.transaction.findUnique({ where: { id: purchase.id } });
    assert.equal(purState.isExcludedFromSpend, true);

    summary = (await api.get(`/api/reconciliation/summary?statementId=${statementId}`)).body.data;
    assert.equal(summary.netSpend, "0.00");

    // Attempting to confirm #4 (+100 -> 2600 > 2500) rejects 409 ALLOCATION_LIMIT_EXCEEDED!
    const overflowRes = await api
      .post(`/api/reconciliation/matches/${mExtra.id}/confirm`)
      .send({});
    assert.equal(overflowRes.status, 409);
    assert.equal(overflowRes.body.error.code, "ALLOCATION_LIMIT_EXCEEDED");

    // Unlink #3 -> recomputes purchase cleanly back to in-spend (1250 net), while #1 & #2 stay CONFIRMED!
    assert.equal((await api.post(`/api/reconciliation/matches/${m3.id}/unlink`).send({})).status, 200);
    purState = await prisma.transaction.findUnique({ where: { id: purchase.id } });
    assert.equal(purState.isExcludedFromSpend, false);
    assert.equal(purState.reconciliationStatus, "CONFIRMED_REFUND_LINK");
    summary = (await api.get(`/api/reconciliation/summary?statementId=${statementId}`)).body.data;
    assert.equal(summary.netSpend, "1250.00");

    // Dismiss #4 and confirm re-run skips dismissed pair
    assert.equal((await api.post(`/api/reconciliation/matches/${mExtra.id}/dismiss`).send({})).status, 200);
    const reRun = await api.post(`/api/statements/${statementId}/reconcile`).send({});
    assert.equal(reRun.status, 200);
    assert.ok(reRun.body.data.skippedDismissedCount >= 1);

    // Delete batch & verify ReconciliationAuditLog survives with SetNull!
    await prisma.importBatch.delete({ where: { id: batchId } });
    createdBatchIds.delete(batchId);

    const auditRes = await api.get(`/api/transactions/${purchase.id}/reconciliation-audit`);
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.body.data.exists, false);
    assert.ok(auditRes.body.data.auditLogs.length >= 4);
    assert.equal(auditRes.body.data.auditLogs[0].transactionId, null);
    assert.equal(auditRes.body.data.auditLogs[0].transactionRefId, purchase.id);
    assert.equal((await api.delete(`/api/transactions/${purchase.id}/reconciliation-audit`)).status, 404);
  });

  it("T6 & T7: outer-loop retries cleanly on lock-set expansion and avoids deadlocks under concurrent confirm & cross-phase ops", async () => {
    const acct = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Lock Retry Acct ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    createdAccountIds.add(acct.id);

    const csv1 = "Date,Description,Amount,Currency\n2026-12-01,ORDER RET,-1000.00,INR";
    const csv2 = "Date,Description,Amount,Currency\n2026-12-03,ORDER RET REFUND,+500.00,INR";
    const csv3 = "Date,Description,Amount,Currency\n2026-12-04,ORDER RET REFUND,+500.00,INR";

    const s1 = await uploadExtractNormalize(csv1, `p7-l1-${shortTag}.csv`, { accountId: acct.id });
    const s2 = await uploadExtractNormalize(csv2, `p7-l2-${shortTag}.csv`, { accountId: acct.id });
    const s3 = await uploadExtractNormalize(csv3, `p7-l3-${shortTag}.csv`, { accountId: acct.id });

    const pId = s1.transactions[0].id;
    const r2Id = s2.transactions[0].id;
    const r3Id = s3.transactions[0].id;

    // Create SUGGESTED match m12 (p <-> r2) directly via SQL/Prisma
    const m12 = await prisma.reconciliationMatch.create({
      data: {
        userId: suiteAuth.userId,
        matchType: "REFUND",
        status: "SUGGESTED",
        primaryTransactionId: pId,
        secondaryTransactionId: r2Id,
        matchedAmount: "500.00",
        currency: "INR",
        confidence: "0.80",
        reason: "Partial refund 1",
      },
    });

    // Simulate concurrent neighbor injection right before TX #1 acquires locks on confirmReconciliationMatch(m12):
    // Inject m13 (p <-> r3 in s3) right before attempt #1's $transaction enters -> post-lock closure sees s3 & r3 missing -> rolls back & retries with [s1, s2, s3]!
    const originalTx = prisma.$transaction.bind(prisma);
    let injected = false;
    prisma.$transaction = async (fn, opts) => {
      if (!injected) {
        injected = true;
        await prisma.reconciliationMatch.create({
          data: {
            userId: suiteAuth.userId,
            matchType: "REFUND",
            status: "SUGGESTED",
            primaryTransactionId: pId,
            secondaryTransactionId: r3Id,
            matchedAmount: "500.00",
            currency: "INR",
            confidence: "0.80",
            reason: "Concurrent neighbor partial refund 2",
          },
        });
      }
      return originalTx(fn, opts);
    };

    let confirmM12Res;
    try {
      confirmM12Res = await confirmReconciliationMatch(m12.id, { userId: suiteAuth.userId });
    } finally {
      prisma.$transaction = originalTx;
    }
    assert.equal(confirmM12Res.match.status, "CONFIRMED");

    // Verify concurrent confirm vs Phase 5 commit vs Phase 6 categorize run cleanly without deadlocks
    const m13 = await prisma.reconciliationMatch.findFirst({
      where: { secondaryTransactionId: r3Id },
    });
    assert.ok(m13);

    const [cM13, commitS1, catS1] = await Promise.all([
      api.post(`/api/reconciliation/matches/${m13.id}/confirm`).send({}),
      api.post(`/api/statements/${s1.statementId}/commit`).send({}),
      api.post(`/api/statements/${s1.statementId}/categorize`).send({}),
    ]);

    assert.equal(cM13.status, 200);
    assert.equal(commitS1.status, 200);
    assert.equal(catS1.status, 200);

    // Reject PROCESSING statement cleanly with 409
    await prisma.statement.update({
      where: { id: s2.statementId },
      data: { status: "PROCESSING" },
    });
    const procReconcile = await api
      .post(`/api/statements/${s2.statementId}/reconcile`)
      .send({});
    assert.equal(procReconcile.status, 409);
    assert.equal(procReconcile.body.error.code, "STATEMENT_NOT_READY_FOR_RECONCILIATION");

    await prisma.statement.update({
      where: { id: s2.statementId },
      data: { status: "PREVIEW_READY" },
    });

    // Exhaustion of MAX_LOCK_RETRIES (3) returns 409 RECONCILIATION_CONCURRENCY_CONFLICT cleanly
    const csv4 = "Date,Description,Amount,Currency\n2026-12-05,ORDER RET EXHAUST,+100.00,INR";
    const csv5 = "Date,Description,Amount,Currency\n2026-12-06,ORDER RET EXHAUST,+100.00,INR";
    const s4 = await uploadExtractNormalize(csv4, `p7-ex4-${shortTag}.csv`, { accountId: acct.id });
    const s5 = await uploadExtractNormalize(csv5, `p7-ex5-${shortTag}.csv`, { accountId: acct.id });

    const manualLinkRes = await api
      .post("/api/reconciliation/matches/manual")
      .send({
        primaryTransactionId: pId,
        secondaryTransactionId: s4.transactions[0].id,
        matchType: "REFUND",
        matchedAmount: "10.00",
      });
    // Wait: pId is already 1000 offset by 500 + 500! Verify manual allocation check rejects 409
    assert.equal(manualLinkRes.status, 409);

    const pFreshCsv = "Date,Description,Amount,Currency\n2026-12-01,FRESH PUR,-1000.00,INR";
    const sFresh = await uploadExtractNormalize(pFreshCsv, `p7-fresh-${shortTag}.csv`, { accountId: acct.id });
    const mFresh = await prisma.reconciliationMatch.create({
      data: {
        userId: suiteAuth.userId,
        matchType: "REFUND",
        status: "SUGGESTED",
        primaryTransactionId: sFresh.transactions[0].id,
        secondaryTransactionId: s4.transactions[0].id,
        matchedAmount: "100.00",
        currency: "INR",
        confidence: "0.80",
        reason: "Retry exhaustion test 1",
      },
    });

    const extraTxns = [s5.transactions[0].id];
    const csv6 = "Date,Description,Amount,Currency\n2026-12-07,ORDER RET EXHAUST,+100.00,INR";
    const csv7 = "Date,Description,Amount,Currency\n2026-12-08,ORDER RET EXHAUST,+100.00,INR";
    const s6 = await uploadExtractNormalize(csv6, `p7-ex6-${shortTag}.csv`, { accountId: acct.id });
    const s7 = await uploadExtractNormalize(csv7, `p7-ex7-${shortTag}.csv`, { accountId: acct.id });
    extraTxns.push(s6.transactions[0].id, s7.transactions[0].id);

    let expansionCount = 0;
    prisma.$transaction = async (fn, opts) => {
      if (expansionCount < 3) {
        const idx = expansionCount;
        expansionCount += 1;
        await prisma.reconciliationMatch.create({
          data: {
            userId: suiteAuth.userId,
            matchType: "REFUND",
            status: "SUGGESTED",
            primaryTransactionId: sFresh.transactions[0].id,
            secondaryTransactionId: extraTxns[idx],
            matchedAmount: "100.00",
            currency: "INR",
            confidence: "0.80",
            reason: `Concurrent neighbor ${idx + 1}`,
          },
        });
      }
      return originalTx(fn, opts);
    };

    try {
      await assert.rejects(
        () => confirmReconciliationMatch(mFresh.id, { userId: suiteAuth.userId }),
        (err) => err.statusCode === 409 && err.code === "RECONCILIATION_CONCURRENCY_CONFLICT"
      );
    } finally {
      prisma.$transaction = originalTx;
    }

    const mFreshAfter = await prisma.reconciliationMatch.findUnique({ where: { id: mFresh.id } });
    assert.equal(mFreshAfter.status, "SUGGESTED");
  });

  it("handles large reconciliation batches (> 500 txns) with duplicates, transfers, full/partial refunds, exact audit snapshots, tenant isolation, and idempotency", async () => {
    const bulkUser = await registerTestUser(`recon-bulk-${shortTag}`);
    const otherUser = await registerTestUser(`recon-iso-${shortTag}`);
    const bulkApi = createLazyAuthClient(app, () => bulkUser.accessToken);
    const bulkTxnIds = [];

    try {
      const bankA = await prisma.account.create({
        data: { userId: bulkUser.userId, name: `Bulk Bank A ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
      });
      const bankB = await prisma.account.create({
        data: { userId: bulkUser.userId, name: `Bulk Bank B ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
      });
      const ccAcct = await prisma.account.create({
        data: { userId: bulkUser.userId, name: `Bulk Card ${shortTag}`, accountType: "CREDIT_CARD", currency: "INR" },
      });

      const batch = await prisma.importBatch.create({
        data: { userId: bulkUser.userId, label: `Bulk Recon Batch ${shortTag}`, status: "PREVIEW_READY", totalFiles: 4, processedFiles: 4 },
      });

      const [stmtBankA, stmtBankB, stmtCard, stmtBankADup] = await Promise.all([
        prisma.statement.create({
          data: {
            userId: bulkUser.userId,
            importBatchId: batch.id,
            accountId: bankA.id,
            originalFileName: `bulk-a-${shortTag}.csv`,
            storedFilePath: `uploads/bulk-a-${shortTag}.csv`,
            fileHash: crypto.createHash("sha256").update(`bulk-a-${runTag}`).digest("hex"),
            fileSizeBytes: 1024,
            mimeType: "text/csv",
            fileFormat: "CSV",
            statementType: "BANK_STATEMENT",
            status: "PREVIEW_READY",
          },
        }),
        prisma.statement.create({
          data: {
            userId: bulkUser.userId,
            importBatchId: batch.id,
            accountId: bankB.id,
            originalFileName: `bulk-b-${shortTag}.csv`,
            storedFilePath: `uploads/bulk-b-${shortTag}.csv`,
            fileHash: crypto.createHash("sha256").update(`bulk-b-${runTag}`).digest("hex"),
            fileSizeBytes: 1024,
            mimeType: "text/csv",
            fileFormat: "CSV",
            statementType: "BANK_STATEMENT",
            status: "PREVIEW_READY",
          },
        }),
        prisma.statement.create({
          data: {
            userId: bulkUser.userId,
            importBatchId: batch.id,
            accountId: ccAcct.id,
            originalFileName: `bulk-cc-${shortTag}.csv`,
            storedFilePath: `uploads/bulk-cc-${shortTag}.csv`,
            fileHash: crypto.createHash("sha256").update(`bulk-cc-${runTag}`).digest("hex"),
            fileSizeBytes: 1024,
            mimeType: "text/csv",
            fileFormat: "CSV",
            statementType: "CREDIT_CARD_STATEMENT",
            status: "PREVIEW_READY",
          },
        }),
        prisma.statement.create({
          data: {
            userId: bulkUser.userId,
            importBatchId: batch.id,
            accountId: bankA.id,
            originalFileName: `bulk-a-dup-${shortTag}.csv`,
            storedFilePath: `uploads/bulk-a-dup-${shortTag}.csv`,
            fileHash: crypto.createHash("sha256").update(`bulk-a-dup-${runTag}`).digest("hex"),
            fileSizeBytes: 1024,
            mimeType: "text/csv",
            fileFormat: "CSV",
            statementType: "BANK_STATEMENT",
            status: "PREVIEW_READY",
          },
        }),
      ]);

      // Seed 549 transactions (> BULK_BATCH_SIZE 500) to exercise chunked fingerprint & audit writes
      const rawRowsData = [];
      const txnsData = [];
      const addTxn = ({
        id = crypto.randomUUID(),
        statementId,
        accountId,
        rowNumber,
        date = new Date("2026-12-01T00:00:00.000Z"),
        description,
        merchant = null,
        normalizedMerchant = null,
        amount,
        direction,
        currency = "INR",
        referenceNumber = null,
        paymentMethod = "bank_account",
      }) => {
        const rawRowId = crypto.randomUUID();
        bulkTxnIds.push(id);
        rawRowsData.push({
          id: rawRowId,
          statementId,
          rowNumber,
          pageNumber: 1,
          sheetName: "",
          rawData: { description, amount },
          rawText: description,
          rowFingerprint: crypto.createHash("sha256").update(`${statementId}-${rowNumber}-${id}`).digest("hex"),
          parseStatus: "VALID",
        });
        txnsData.push({
          id,
          userId: bulkUser.userId,
          accountId,
          statementId,
          importBatchId: batch.id,
          rawRowId,
          transactionDate: date,
          description,
          merchant,
          normalizedMerchant,
          amount,
          signedAmount: direction === "DEBIT" ? `-${amount}` : amount,
          currency,
          direction,
          transactionType: direction,
          paymentMethod,
          referenceNumber,
          reviewStatus: "STAGING",
        });
        return id;
      };

      // 540 distinct baseline debits with unique amounts (10.01..15.40 = 6860.70 total) on stmtBankA
      for (let i = 1; i <= 540; i += 1) {
        const day = ((i - 1) % 28) + 1;
        const dd = String(day).padStart(2, "0");
        const amt = (10 + i * 0.01).toFixed(4);
        addTxn({
          statementId: stmtBankA.id,
          accountId: bankA.id,
          rowNumber: i,
          date: new Date(`2026-11-${dd}T00:00:00.000Z`),
          description: `BASELINE VENDOR ${i}`,
          normalizedMerchant: `baseline_vendor_${i}`,
          amount: amt,
          direction: "DEBIT",
        });
      }

      // 1 null-currency row to ensure nullable dedupeFingerprint is handled safely in bulk unnest
      const nullCurId = addTxn({
        statementId: stmtBankA.id,
        accountId: bankA.id,
        rowNumber: 541,
        description: "PENDING CURRENCY ITEM",
        amount: "25.0000",
        direction: "DEBIT",
        currency: null,
      });

      // Duplicate pair across stmtBankA & stmtBankADup (same bankA account + same UTR) -> 500.00
      const dupPrimaryId = addTxn({
        statementId: stmtBankA.id,
        accountId: bankA.id,
        rowNumber: 542,
        date: new Date("2026-12-02T00:00:00.000Z"),
        description: "DUP CAFE PURCHASE",
        normalizedMerchant: "dup_cafe",
        amount: "500.0000",
        direction: "DEBIT",
        referenceNumber: "UTRDUP5566",
      });
      const dupSecondaryId = addTxn({
        statementId: stmtBankADup.id,
        accountId: bankA.id,
        rowNumber: 1,
        date: new Date("2026-12-02T00:00:00.000Z"),
        description: "DUP CAFE PURCHASE",
        normalizedMerchant: "dup_cafe",
        amount: "500.0000",
        direction: "DEBIT",
        referenceNumber: "UTRDUP5566",
      });

      // Transfer pair across bankA -> bankB -> 2000.00
      const trDebId = addTxn({
        statementId: stmtBankA.id,
        accountId: bankA.id,
        rowNumber: 543,
        date: new Date("2026-12-03T00:00:00.000Z"),
        description: "NEFT SELF TRANSFER TO B",
        amount: "2000.0000",
        direction: "DEBIT",
        referenceNumber: "UTRTR8899",
      });
      const trCredId = addTxn({
        statementId: stmtBankB.id,
        accountId: bankB.id,
        rowNumber: 1,
        date: new Date("2026-12-03T00:00:00.000Z"),
        description: "NEFT SELF TRANSFER FROM A",
        amount: "2000.0000",
        direction: "CREDIT",
        referenceNumber: "UTRTR8899",
      });

      // Full refund pair on ccAcct -> 1200.00
      const fullPurId = addTxn({
        statementId: stmtCard.id,
        accountId: ccAcct.id,
        rowNumber: 1,
        date: new Date("2026-12-04T00:00:00.000Z"),
        description: "FLIPKART FULL ORDER",
        normalizedMerchant: "flipkart",
        amount: "1200.0000",
        direction: "DEBIT",
        paymentMethod: "credit_card",
      });
      const fullRefId = addTxn({
        statementId: stmtCard.id,
        accountId: ccAcct.id,
        rowNumber: 2,
        date: new Date("2026-12-06T00:00:00.000Z"),
        description: "FLIPKART FULL REFUND",
        normalizedMerchant: "flipkart",
        amount: "1200.0000",
        direction: "CREDIT",
        paymentMethod: "credit_card",
      });

      // Partial refund pair on ccAcct -> purchase 1500.00, refund 600.00 (SUGGESTED)
      const partPurId = addTxn({
        statementId: stmtCard.id,
        accountId: ccAcct.id,
        rowNumber: 3,
        date: new Date("2026-12-05T00:00:00.000Z"),
        description: "MYNTRA PARTIAL ORDER",
        normalizedMerchant: "myntra",
        amount: "1500.0000",
        direction: "DEBIT",
        paymentMethod: "credit_card",
      });
      const partRefId = addTxn({
        statementId: stmtCard.id,
        accountId: ccAcct.id,
        rowNumber: 4,
        date: new Date("2026-12-07T00:00:00.000Z"),
        description: "MYNTRA PARTIAL REFUND",
        normalizedMerchant: "myntra",
        amount: "600.0000",
        direction: "CREDIT",
        paymentMethod: "credit_card",
      });

      await prisma.rawExtractedRow.createMany({ data: rawRowsData });
      await prisma.transaction.createMany({ data: txnsData });

      // Seed another tenant's matching pair to verify strict tenant isolation
      const otherBatch = await prisma.importBatch.create({
        data: { userId: otherUser.userId, label: "Other Tenant Batch", status: "PREVIEW_READY", totalFiles: 1, processedFiles: 1 },
      });
      const otherStmt = await prisma.statement.create({
        data: {
          userId: otherUser.userId,
          importBatchId: otherBatch.id,
          originalFileName: `other-${shortTag}.csv`,
          storedFilePath: `uploads/other-${shortTag}.csv`,
          fileHash: crypto.createHash("sha256").update(`other-${runTag}`).digest("hex"),
          fileSizeBytes: 512,
          mimeType: "text/csv",
          fileFormat: "CSV",
          statementType: "BANK_STATEMENT",
          status: "PREVIEW_READY",
        },
      });
      const otherRawId = crypto.randomUUID();
      await prisma.rawExtractedRow.create({
        data: {
          id: otherRawId,
          statementId: otherStmt.id,
          rowNumber: 1,
          rawData: {},
          rowFingerprint: crypto.createHash("sha256").update(`other-r-${runTag}`).digest("hex"),
          parseStatus: "VALID",
        },
      });
      const otherTxn = await prisma.transaction.create({
        data: {
          userId: otherUser.userId,
          statementId: otherStmt.id,
          importBatchId: otherBatch.id,
          rawRowId: otherRawId,
          transactionDate: new Date("2026-12-02T00:00:00.000Z"),
          description: "DUP CAFE PURCHASE",
          normalizedMerchant: "dup_cafe",
          amount: "500.0000",
          signedAmount: "-500.0000",
          currency: "INR",
          direction: "DEBIT",
          referenceNumber: "UTRDUP5566",
          reviewStatus: "STAGING",
        },
      });

      const startedAt = Date.now();
      const result = await runReconciliation({ userId: bulkUser.userId, autoConfirm: true });
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 4500, `Expected bulk reconciliation well below 5000ms, took ${elapsedMs}ms`);

      assert.equal(result.createdMatches, 4);
      assert.equal(result.autoConfirmedCount, 3); // Duplicate, Transfer, Full Refund
      assert.equal(result.suggestedCount, 1); // Partial Refund

      // Verify dedupeFingerprint populated on valid rows and preserved null on null-currency row
      const nullCurRow = await prisma.transaction.findUnique({ where: { id: nullCurId } });
      assert.equal(nullCurRow.dedupeFingerprint, null);

      const dbDupPri = await prisma.transaction.findUnique({ where: { id: dupPrimaryId } });
      const dbDupSec = await prisma.transaction.findUnique({ where: { id: dupSecondaryId } });
      assert.ok(dbDupPri.dedupeFingerprint && dbDupPri.dedupeFingerprint === dbDupSec.dedupeFingerprint);

      // Duplicate canonical primary stays NONE & in-spend; copy is CONFIRMED_DUPLICATE & excluded
      const dupStates = [dbDupPri, dbDupSec];
      const confirmedDup = dupStates.find((t) => t.reconciliationStatus === "CONFIRMED_DUPLICATE");
      const canonicalDup = dupStates.find((t) => t.reconciliationStatus === "NONE");
      assert.ok(confirmedDup && canonicalDup);
      assert.equal(confirmedDup.isExcludedFromSpend, true);
      assert.equal(canonicalDup.isExcludedFromSpend, false);

      // Transfer & full refund excluded; partial refund stays SUGGESTED & not excluded
      const [dbTrDeb, dbTrCred, dbFullPur, dbFullRef, dbPartPur, dbPartRef] = await Promise.all([
        prisma.transaction.findUnique({ where: { id: trDebId } }),
        prisma.transaction.findUnique({ where: { id: trCredId } }),
        prisma.transaction.findUnique({ where: { id: fullPurId } }),
        prisma.transaction.findUnique({ where: { id: fullRefId } }),
        prisma.transaction.findUnique({ where: { id: partPurId } }),
        prisma.transaction.findUnique({ where: { id: partRefId } }),
      ]);
      assert.equal(dbTrDeb.reconciliationStatus, "CONFIRMED_TRANSFER");
      assert.equal(dbTrDeb.isExcludedFromSpend, true);
      assert.equal(dbTrCred.reconciliationStatus, "CONFIRMED_TRANSFER");
      assert.equal(dbTrCred.isExcludedFromSpend, true);

      assert.equal(dbFullPur.reconciliationStatus, "CONFIRMED_REFUND_LINK");
      assert.equal(dbFullPur.isExcludedFromSpend, true);
      assert.equal(dbFullRef.reconciliationStatus, "CONFIRMED_REFUND_LINK");
      assert.equal(dbFullRef.isExcludedFromSpend, true);

      assert.equal(dbPartPur.reconciliationStatus, "SUGGESTED_REFUND_LINK");
      assert.equal(dbPartPur.isExcludedFromSpend, false);
      assert.equal(dbPartRef.reconciliationStatus, "SUGGESTED_REFUND_LINK");
      assert.equal(dbPartRef.isExcludedFromSpend, false);

      // Verify ReconciliationAuditLog count (2 per created match = 8) & snapshots
      const auditRows = await prisma.reconciliationAuditLog.findMany({
        where: { transactionRefId: { in: bulkTxnIds } },
      });
      assert.equal(auditRows.length, 8);
      for (const a of auditRows) {
        assert.equal(a.userId, bulkUser.userId);
        assert.equal(a.previousMatchState, null);
        assert.equal(a.previousTxnStatus, "NONE");
        assert.equal(a.previousExcluded, false);
        assert.equal(a.triggeredBy, "auto_reconcile");
      }

      // Confirm partial refund manually and verify exact Decimal spend summary
      const partMatch = result.matches.find((m) => m.matchType === "REFUND" && m.status === "SUGGESTED");
      assert.ok(partMatch);
      await confirmReconciliationMatch(partMatch.id, { userId: bulkUser.userId });

      const summaryRes = await bulkApi.get(`/api/reconciliation/summary?batchId=${batch.id}`);
      assert.equal(summaryRes.status, 200);
      // Gross non-excluded debits: 6860.70 (baseline) + 25.00 (null cur) + 500.00 (dup primary) + 1500.00 (partial purchase) = 8885.70
      // Partial refund offset: 600.00 -> netSpend: 8285.70
      assert.equal(summaryRes.body.data.grossSpend, "8885.70");
      assert.equal(summaryRes.body.data.partialRefundOffset, "600.00");
      assert.equal(summaryRes.body.data.netSpend, "8285.70");
      assert.equal(summaryRes.body.data.excludedDuplicateTotal, "500.00");
      assert.equal(summaryRes.body.data.excludedTransferTotal, "2000.00");
      assert.equal(summaryRes.body.data.excludedFullRefundDebitTotal, "1200.00");

      // Idempotent second run produces zero new matches and zero duplicate audit rows
      const rerun = await runReconciliation({ userId: bulkUser.userId, autoConfirm: true });
      assert.equal(rerun.createdMatches, 0);
      const auditRowsAfterRerun = await prisma.reconciliationAuditLog.findMany({
        where: { transactionRefId: { in: bulkTxnIds } },
      });
      // 8 from initial run + 2 from manual confirm of partial refund = 10
      assert.equal(auditRowsAfterRerun.length, 10);

      // Verify other tenant's transaction remained completely untouched
      const otherTxnAfter = await prisma.transaction.findUnique({ where: { id: otherTxn.id } });
      assert.equal(otherTxnAfter.dedupeFingerprint, null);
      assert.equal(otherTxnAfter.reconciliationStatus, "NONE");
    } finally {
      await cleanupTestUser(bulkUser?.userId);
      await cleanupTestUser(otherUser?.userId);
    }
  });

  it("rolls back runReconciliation atomically on mid-transaction failure without partial fingerprint, match, or audit writes", async () => {
    const acct = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Rollback Recon Acct ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    createdAccountIds.add(acct.id);

    const s1 = await uploadExtractNormalize(
      "Date,Description,Amount,Currency,Reference\n2026-12-10,ROLLBACK CAFE,-300.00,INR,RBUTR1",
      `p7-rb1-${shortTag}.csv`,
      { accountId: acct.id }
    );
    const s2 = await uploadExtractNormalize(
      "Date,Description,Amount,Currency,Reference\n2026-12-10,ROLLBACK CAFE,-300.00,INR,RBUTR1\n2026-12-11,OTHER ROLLBACK ITEM,-15.00,INR,RBUTR2",
      `p7-rb2-${shortTag}.csv`,
      { accountId: acct.id }
    );

    const txnIds = [...s1.transactions.map((t) => t.id), ...s2.transactions.map((t) => t.id)];
    const originalTx = prisma.$transaction.bind(prisma);
    prisma.$transaction = async (fn, opts) => {
      return originalTx(async (tx) => {
        const proxiedTx = new Proxy(tx, {
          get(target, prop) {
            if (prop === "reconciliationAuditLog") {
              return {
                ...target.reconciliationAuditLog,
                createMany: async () => {
                  throw new Error("Simulated audit batch failure");
                },
              };
            }
            const val = target[prop];
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        return fn(proxiedTx);
      }, opts);
    };

    try {
      await assert.rejects(
        () => runReconciliation({ statementIds: [s1.statementId, s2.statementId], userId: suiteAuth.userId }),
        /Simulated audit batch failure/
      );
    } finally {
      prisma.$transaction = originalTx;
    }

    // Verify zero partial commits
    const dbTxns = await prisma.transaction.findMany({ where: { id: { in: txnIds } } });
    for (const t of dbTxns) {
      assert.equal(t.dedupeFingerprint, null);
      assert.equal(t.reconciliationStatus, "NONE");
      assert.equal(t.isExcludedFromSpend, false);
    }
    const matchCount = await prisma.reconciliationMatch.count({
      where: { OR: [{ primaryTransactionId: { in: txnIds } }, { secondaryTransactionId: { in: txnIds } }] },
    });
    const auditCount = await prisma.reconciliationAuditLog.count({
      where: { transactionRefId: { in: txnIds } },
    });
    assert.equal(matchCount, 0);
    assert.equal(auditCount, 0);

    await prisma.importBatch.deleteMany({ where: { id: { in: [s1.batchId, s2.batchId] } } });
    createdBatchIds.delete(s1.batchId);
    createdBatchIds.delete(s2.batchId);
  });
});
