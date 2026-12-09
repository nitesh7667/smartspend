import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import * as XLSX from "xlsx";
import app from "../src/app.js";
import prisma, { disconnectDatabase } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import { assignAccountToStatement } from "../src/services/account.service.js";
import {
  cleanupTestUser,
  createLazyAuthClient,
  registerTestUser,
} from "./helpers/testAuth.js";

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
  { accountId = null, statementType = undefined, approveAll = false } = {}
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

  if (approveAll) {
    await api.post(`/api/statements/${statementId}/commit`).send({});
  }

  return { batchId, statementId, transactions: normRes.body.data.transactions };
}

describe("Phase 8A: Analytics, Accounts, Transaction Tracker & Exact Export Tests", () => {
  before(async () => {
    suiteAuth = await registerTestUser("analytics");
  });

  after(async () => {
    if (createdBatchIds.size > 0) {
      await prisma.importBatch.deleteMany({
        where: { id: { in: [...createdBatchIds] } },
      });
    }
    if (createdTxnRefIds.size > 0) {
      await prisma.transactionEditAuditLog.deleteMany({
        where: { transactionRefId: { in: [...createdTxnRefIds] } },
      });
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

  it("A4: creates Accounts without forced currency default, assigns statements atomically, rejects conflicts unless overwritten, and audits changes", async () => {
    const acc1Res = await api.post("/api/accounts").send({
      name: `Checking ${shortTag}`,
      accountType: "BANK_ACCOUNT",
      institution: "HDFC",
      maskedIdentifier: "XXXX1111",
    });
    assert.equal(acc1Res.status, 201);
    assert.equal(acc1Res.body.data.account.currency, null);
    const acc1Id = acc1Res.body.data.account.id;
    createdAccountIds.add(acc1Id);

    const acc2Res = await api.post("/api/accounts").send({
      name: `Savings EUR ${shortTag}`,
      accountType: "BANK_ACCOUNT",
      currency: "EUR",
    });
    assert.equal(acc2Res.status, 201);
    const acc2Id = acc2Res.body.data.account.id;
    createdAccountIds.add(acc2Id);

    const csv = [
      "Date,Description,Amount,Currency",
      "2026-12-01,COFFEE ONE,-120.00,INR",
      "2026-12-02,UNKNOWN CUR,-50.00,",
    ].join("\n");
    const { batchId, statementId, transactions } = await uploadExtractNormalize(
      csv,
      `p8-acct-${shortTag}.csv`
    );

    // Assign acc1 cleanly
    const assign1 = await api
      .post(`/api/accounts/${acc1Id}/assign-statement`)
      .send({ statementId });
    assert.equal(assign1.status, 200);
    assert.equal(assign1.body.data.updatedTransactionCount, 2);
    assert.equal(assign1.body.data.overwrittenTransactionCount, 0);

    // Reassign to acc2 WITHOUT overwriteDifferentAccount fails 409 STATEMENT_ACCOUNT_CONFLICT
    const conflictRes = await api
      .post(`/api/accounts/${acc2Id}/assign-statement`)
      .send({ statementId });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.body.error.code, "STATEMENT_ACCOUNT_CONFLICT");

    // Reassign WITH overwriteDifferentAccount: true updates, returns explicit diff, logs audit, and NEVER changes Transaction.currency!
    const overwriteRes = await api
      .post(`/api/accounts/${acc2Id}/assign-statement`)
      .send({ statementId, overwriteDifferentAccount: true });
    assert.equal(overwriteRes.status, 200);
    assert.equal(overwriteRes.body.data.previousStatementAccountId, acc1Id);
    assert.equal(overwriteRes.body.data.updatedTransactionCount, 2);
    assert.equal(overwriteRes.body.data.overwrittenTransactionCount, 2);
    assert.equal(overwriteRes.body.data.affectedTransactions[0].previousAccountId, acc1Id);
    assert.equal(overwriteRes.body.data.affectedTransactions[0].newAccountId, acc2Id);

    // Verify existing transaction currencies (INR and null) were untouched despite acc2.currency === EUR!
    const dbTxns = await prisma.transaction.findMany({
      where: { statementId },
      orderBy: { id: "asc" },
    });
    const inrRow = dbTxns.find((t) => t.id === transactions[0].id);
    const nullRow = dbTxns.find((t) => t.id === transactions[1].id);
    assert.equal(inrRow.currency, "INR");
    assert.equal(nullRow.currency, null);

    // Audit history captured both assignment & overwrite
    const auditRes = await api.get(`/api/transactions/${inrRow.id}/audit-history`);
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.body.data.editAudits.length, 2);
    assert.equal(auditRes.body.data.editAudits[1].triggeredBy, "account_assignment_overwrite");

    await prisma.importBatch.delete({ where: { id: batchId } });
    createdBatchIds.delete(batchId);
  });

  it("A1, A2, A7 & A8: enforces null-category credits in otherCashInflows, once-counted transfer exclusion, refund-income separation, reviewScope & multi-currency safety", async () => {
    const bankA = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Bank A ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    const bankB = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Bank B ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    const ccAcct = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Card A ${shortTag}`, accountType: "CREDIT_CARD", currency: "INR" },
    });
    createdAccountIds.add(bankA.id);
    createdAccountIds.add(bankB.id);
    createdAccountIds.add(ccAcct.id);

    const bankCsv = [
      "Date,Description,Amount,Currency,Reference",
      "2026-12-01,ACME SALARY CREDIT,+50000.00,INR,SAL1",
      "2026-12-02,NEFT REIMBURSEMENT MISC,+5000.00,INR,MISC1",
      "2026-12-03,NEFT SELF TRANSFER OUT,-10000.00,INR,TXF999111",
      "2026-12-04,HDFC CREDIT CARD BILL PAYMENT,-6000.00,INR,CCPAY888",
      "2026-12-05,AMAZON PARTIAL ORDER,-2500.00,INR,AMZREF01",
      "2026-12-06,AMAZON REFUND PARTIAL,+750.00,INR,AMZREF01",
      "2026-12-07,NIKE FULL RETURN,-2000.00,INR,NKREF001",
      "2026-12-08,NIKE REFUND FULL,+2000.00,INR,NKREF001",
      "2026-12-09,CAFE ONE DUP,-450.00,INR,DUP111222",
      "2026-12-10,USD SOFTWARE,-50.00,USD,USD1",
      "2026-12-11,PENDING NO CURRENCY,-25.00,,PND1",
      "2026-12-12,STAGED NOT APPROVED,-300.00,INR,STG1",
      "2026-12-13,REJECTED NOISE,-9999.00,INR,REJ1",
    ].join("\n");

    const bankDupAndSavCsv = [
      "Date,Description,Amount,Currency,Reference",
      "2026-12-03,NEFT SELF TRANSFER IN,+10000.00,INR,TXF999111",
      "2026-12-09,CAFE ONE DUP,-450.00,INR,DUP111222",
    ].join("\n");

    const ccCsv = [
      "Date,Description,Amount,Currency,Reference",
      "2026-12-02,SWIGGY DINNER,-2000.00,INR,SW1",
      "2026-12-03,AIRTEL FIBER,-4000.00,INR,AR1",
      "2026-12-04,PAYMENT RECEIVED - THANK YOU,+6000.00,INR,CCPAY888",
    ].join("\n");

    const stBank = await uploadExtractNormalize(bankCsv, `p8-main-bank-${shortTag}.csv`, {
      accountId: bankA.id,
      statementType: "BANK_STATEMENT",
    });
    const stSav = await uploadExtractNormalize(bankDupAndSavCsv, `p8-main-sav-${shortTag}.csv`, {
      accountId: bankB.id,
      statementType: "BANK_STATEMENT",
    });
    const stCard = await uploadExtractNormalize(ccCsv, `p8-main-cc-${shortTag}.csv`, {
      accountId: ccAcct.id,
      statementType: "CREDIT_CARD_STATEMENT",
    });

    // Categorize all statements, then explicitly set MISC1 categoryId=null (null-category credit)
    // and set full-refund credit NIKE REFUND FULL manually to Income to prove A1 (refused from totalIncome!)
    await api.post(`/api/statements/${stBank.statementId}/categorize`).send({});
    await api.post(`/api/statements/${stSav.statementId}/categorize`).send({});
    await api.post(`/api/statements/${stCard.statementId}/categorize`).send({});

    const categories = (await api.get("/api/categories")).body.data.categories;
    const incomeCat = categories.find((c) => c.slug === "income");
    const shoppingCat = categories.find((c) => c.slug === "shopping");

    const miscTxn = stBank.transactions.find((t) => t.referenceNumber === "MISC1");
    const nikeRefundTxn = stBank.transactions.find((t) => t.description === "NIKE REFUND FULL");
    const amzPurchase = stBank.transactions.find((t) => t.description === "AMAZON PARTIAL ORDER");
    const amzPartialRefund = stBank.transactions.find((t) => t.description === "AMAZON REFUND PARTIAL");
    const stagedTxn = stBank.transactions.find((t) => t.referenceNumber === "STG1");
    const pendingNoCurTxn = stBank.transactions.find((t) => t.referenceNumber === "PND1");
    const rejectedTxn = stBank.transactions.find((t) => t.referenceNumber === "REJ1");
    const dupCopyTxn = stSav.transactions.find((t) => t.referenceNumber === "DUP111222");

    // Ensure PND1 genuinely tests null-currency PENDING handling (since bankA had currency='INR')
    await prisma.transaction.update({
      where: { id: pendingNoCurTxn.id },
      data: { currency: null, reviewStatus: "PENDING" },
    });
    pendingNoCurTxn.currency = null;

    // Link sav duplicate copy to bankA so exact cross-statement same-account auto-confirms
    await prisma.transaction.update({
      where: { id: dupCopyTxn.id },
      data: { accountId: bankA.id },
    });

    await prisma.transaction.update({
      where: { id: miscTxn.id },
      data: { categoryId: null, categorizationSource: null, categorizationReason: null },
    });
    await prisma.transaction.update({
      where: { id: nikeRefundTxn.id },
      data: { categoryId: incomeCat.id, isCategoryManual: true },
    });
    await prisma.transaction.update({
      where: { id: amzPurchase.id },
      data: { categoryId: shoppingCat.id },
    });
    await prisma.transaction.update({
      where: { id: rejectedTxn.id },
      data: { reviewStatus: "REJECTED" },
    });

    // Approve all except stagedTxn, pending no-currency row, and rejectedTxn
    const bankCommitIds = stBank.transactions
      .filter((t) => t.id !== stagedTxn.id && t.id !== rejectedTxn.id && t.currency !== null)
      .map((t) => t.id);
    await api
      .post(`/api/statements/${stBank.statementId}/commit`)
      .send({ transactionIds: bankCommitIds });
    await api.post(`/api/statements/${stSav.statementId}/commit`).send({});
    await api.post(`/api/statements/${stCard.statementId}/commit`).send({});

    // Reconcile (auto-confirms transfer, CC bill pay, full refund, duplicate; suggests partial refund)
    await api.post(`/api/statements/${stBank.statementId}/reconcile`).send({});
    const partialSuggestion = (
      await api.get(`/api/reconciliation/matches?matchType=REFUND&status=SUGGESTED`)
    ).body.data.matches.find((m) => m.secondaryTransactionId === amzPartialRefund.id);
    assert.ok(partialSuggestion);
    await api.post(`/api/reconciliation/matches/${partialSuggestion.id}/confirm`).send({});

    // Fetch Dashboard in default reviewScope=approved, refundMode=cash_month
    const dashCash = (await api.get("/api/analytics/dashboard")).body.data;
    assert.deepEqual(dashCash.currencies, ["INR", "USD"]); // Never mixes USD + INR

    const inr = dashCash.totalsByCurrency.INR;
    assert.equal(inr.totalIncome, "50000.00"); // Refund tagged Income was EXCLUDED!
    assert.equal(inr.otherCashInflows, "5000.00"); // Null-category 5000 credit INCLUDED!
    assert.equal(inr.unclassifiedCredits, "5000.00");
    assert.equal(inr.unclassifiedCreditsCount, 1);
    assert.equal(inr.refundInflows, "2750.00"); // 750 partial + 2000 full
    assert.equal(inr.cashOutflow, "10950.00"); // 2500 + 2000 + 450 + 6000
    assert.equal(inr.totalExpense, "8200.00"); // 1750 partial + 450 dup primary + 6000 card spend (CC bill pay 6000 & full refund 2000 excluded)
    assert.equal(inr.netCashFlow, "46800.00"); // 50000 + 5000 + 2750 - 10950

    // Transfer reported ONCE (10000.00), not 20000.00
    assert.equal(dashCash.excludedBreakdownByCurrency.INR.excludedTransferTotal, "10000.00");
    assert.equal(dashCash.excludedBreakdownByCurrency.INR.excludedBillPaymentTotal, "6000.00");
    assert.equal(dashCash.excludedBreakdownByCurrency.INR.excludedDuplicateTotal, "450.00");

    // USD kept strictly separate
    assert.equal(dashCash.totalsByCurrency.USD.totalExpense, "50.00");

    // STAGING (300) and PENDING (missing currency 25) appear under awaitingReview; REJECTED (9999) NEVER appears!
    assert.equal(dashCash.reviewSummary.awaitingReview.stagingCount, 1);
    assert.equal(dashCash.reviewSummary.awaitingReview.stagingAmountsByCurrency.INR, "300.00");
    assert.equal(dashCash.reviewSummary.awaitingReview.pendingCount, 1);
    assert.equal(dashCash.reviewSummary.awaitingReview.missingCurrencyCount, 1);

    // purchase_month matches netCashFlow across lifetime
    const dashPur = (
      await api.get("/api/analytics/dashboard?refundMode=purchase_month")
    ).body.data;
    assert.equal(dashPur.totalsByCurrency.INR.netCashFlow, "46800.00");

    // reviewScope=all includes STAGING (-300) -> 8500.00 expense, NEVER includes REJECTED (-9999)!
    const dashAll = (
      await api.get("/api/analytics/dashboard?reviewScope=all")
    ).body.data;
    assert.equal(dashAll.totalsByCurrency.INR.totalExpense, "8500.00");

    // Test dedicated trends & breakdown endpoints
    const shoppingRow = dashCash.categoryBreakdown.find((c) => c.categorySlug === "shopping");
    assert.equal(shoppingRow.grossSpend, "2500.00");
    assert.equal(shoppingRow.partialRefundOffset, "750.00");
    assert.equal(shoppingRow.netSpend, "1750.00");

    const trendsRes = await api.get("/api/analytics/trends?currency=INR");
    assert.equal(trendsRes.status, 200);
    assert.equal(trendsRes.body.data.monthlyTrends[0].month, "2026-12");

    const catBreakRes = await api.get("/api/analytics/breakdown?dimension=category&currency=INR");
    assert.equal(catBreakRes.status, 200);
    assert.ok(catBreakRes.body.data.items.length >= 1);

    await prisma.importBatch.deleteMany({
      where: { id: { in: [stBank.batchId, stSav.batchId, stCard.batchId] } },
    });
    createdBatchIds.delete(stBank.batchId);
    createdBatchIds.delete(stSav.batchId);
    createdBatchIds.delete(stCard.batchId);
  });

  it("A5: separates cross-month partial refund attribution between cash_month and purchase_month", async () => {
    const acct = await prisma.account.create({
      data: { userId: suiteAuth.userId, name: `Cross Month ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    createdAccountIds.add(acct.id);

    const csv = [
      "Date,Description,Amount,Currency",
      "2026-11-28,AMAZON WINTER COAT,-2500.00,INR",
      "2026-12-03,AMAZON REFUND PARTIAL,+750.00,INR",
    ].join("\n");

    const { batchId, statementId, transactions } = await uploadExtractNormalize(
      csv,
      `p8-cross-month-${shortTag}.csv`,
      { accountId: acct.id, approveAll: true }
    );
    await api.post(`/api/statements/${statementId}/categorize`).send({ includeApproved: true });
    await api.post(`/api/statements/${statementId}/reconcile`).send({});

    const refMatch = (await api.get(`/api/reconciliation/matches?statementId=${statementId}&status=SUGGESTED`)).body.data.matches[0];
    await api.post(`/api/reconciliation/matches/${refMatch.id}/confirm`).send({});

    // Filtering ONLY November under purchase_month attributes the Dec partial refund back to Nov!
    const novPur = (
      await api.get(
        `/api/analytics/dashboard?statementId=${statementId}&dateFrom=2026-11-01&dateTo=2026-11-30&refundMode=purchase_month`
      )
    ).body.data;
    assert.equal(novPur.totalsByCurrency.INR.grossExpense, "2500.00");
    assert.equal(novPur.totalsByCurrency.INR.partialRefundOffset, "750.00");
    assert.equal(novPur.totalsByCurrency.INR.totalExpense, "1750.00");

    // Filtering December under cash_month shows Dec refund inflow (+750.00) & netCashFlow (+750.00)!
    const decCash = (
      await api.get(
        `/api/analytics/dashboard?statementId=${statementId}&dateFrom=2026-12-01&dateTo=2026-12-31&refundMode=cash_month`
      )
    ).body.data;
    assert.equal(decCash.totalsByCurrency.INR.refundInflows, "750.00");
    assert.equal(decCash.totalsByCurrency.INR.cashOutflow, "0.00");
    assert.equal(decCash.totalsByCurrency.INR.netCashFlow, "750.00");

    // Check November cash_month too: -2500 outflow
    const novCash = (
      await api.get(
        `/api/analytics/dashboard?statementId=${statementId}&dateFrom=2026-11-01&dateTo=2026-11-30&refundMode=cash_month`
      )
    ).body.data;
    assert.equal(novCash.totalsByCurrency.INR.cashOutflow, "2500.00");
    assert.equal(novCash.totalsByCurrency.INR.netCashFlow, "-2500.00");

    assert.ok(transactions.length === 2);

    await prisma.importBatch.delete({ where: { id: batchId } });
    createdBatchIds.delete(batchId);
  });

  it("A3 & Tracker: supports transaction search, pagination, safe editing with TransactionEditAuditLog + SetNull retention, and bulk recategorize", async () => {
    const csv = [
      "Date,Description,Amount,Currency",
      "2026-12-01,SWIGGY LUNCH,-450.00,INR",
      "2026-12-02,UBER AIRPORT,-850.00,INR",
      "05/06/2026,PENDING UNKNOWN,-99.00,",
    ].join("\n");

    const { batchId, statementId, transactions } = await uploadExtractNormalize(
      csv,
      `p8-tracker-${shortTag}.csv`
    );
    await api.post(`/api/statements/${statementId}/categorize`).send({});

    const swiggy = transactions.find((t) => t.description === "SWIGGY LUNCH");
    const pendingRow = transactions.find((t) => t.description === "PENDING UNKNOWN");

    // Search & pagination
    const listRes = await api.get(
      `/api/transactions?statementId=${statementId}&search=SWIGGY&page=1&limit=10`
    );
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.data.pagination.total, 1);
    assert.equal(listRes.body.data.transactions[0].id, swiggy.id);

    // Detail endpoint includes rawRow traceability & statement info
    const detailRes = await api.get(`/api/transactions/${swiggy.id}`);
    assert.equal(detailRes.status, 200);
    assert.ok(detailRes.body.data.transaction.rawRow);

    // Attempting to mutate immutable financial field (amount) fails 400 strict Zod check
    const badPatch = await api
      .patch(`/api/transactions/${swiggy.id}`)
      .send({ amount: "999.00" });
    assert.equal(badPatch.status, 400);

    // Resolving PENDING row currency, date, notes & promoting to STAGING succeeds & audits
    const resolvePending = await api
      .patch(`/api/transactions/${pendingRow.id}`)
      .send({
        currency: "INR",
        transactionDate: "2026-06-05",
        merchant: "Local Shop",
        notes: "Resolved from receipt",
        reviewStatus: "STAGING",
      });
    assert.equal(resolvePending.status, 200);
    assert.equal(resolvePending.body.data.transaction.currency, "INR");
    assert.equal(resolvePending.body.data.auditLog.triggeredBy, "pending_resolution");

    // Trying to overwrite already-resolved currency returns 409 IMMUTABLE_CURRENCY_LOCKED
    const overwriteCurrency = await api
      .patch(`/api/transactions/${swiggy.id}`)
      .send({ currency: "USD" });
    assert.equal(overwriteCurrency.status, 409);
    assert.equal(overwriteCurrency.body.error.code, "IMMUTABLE_CURRENCY_LOCKED");

    // Bulk recategorize protects manual category unless allowManualOverride=true
    const categories = (await api.get("/api/categories")).body.data.categories;
    const shoppingCat = categories.find((c) => c.slug === "shopping");
    const diningCat = categories.find((c) => c.slug === "food-and-dining");

    await api
      .patch(`/api/transactions/${swiggy.id}/category`)
      .send({ categoryId: diningCat.id });

    const uber = transactions.find((t) => t.description === "UBER AIRPORT");
    const bulkRes = await api
      .post("/api/transactions/bulk-recategorize")
      .send({
        transactionIds: [swiggy.id, uber.id],
        mode: "manual",
        categoryId: shoppingCat.id,
        note: "Bulk update test",
      });
    assert.equal(bulkRes.status, 200);
    assert.equal(bulkRes.body.data.updatedCount, 1); // Only uber updated
    assert.deepEqual(bulkRes.body.data.skippedManualIds, [swiggy.id]);

    // No delete audit endpoint exposed & audit survives ImportBatch deletion (SetNull)
    assert.equal((await api.delete(`/api/transactions/${pendingRow.id}/audit-history`)).status, 404);
    await prisma.importBatch.delete({ where: { id: batchId } });
    createdBatchIds.delete(batchId);

    const preserved = await api.get(`/api/transactions/${pendingRow.id}/audit-history`);
    assert.equal(preserved.status, 200);
    assert.equal(preserved.body.data.exists, false);
    assert.equal(preserved.body.data.editAudits.length, 1);
    assert.equal(preserved.body.data.editAudits[0].transactionId, null);
    assert.equal(preserved.body.data.editAudits[0].transactionRefId, pendingRow.id);
  });

  it("A6: exports CSV and XLSX with exact Decimal precision and spreadsheet formula-injection neutralization", async () => {
    const csv = [
      "Date,Description,Amount,Currency",
      "2026-12-01,\"=SUM(A1:A2)\",-99.1234,USD",
      "2026-12-02,\"+CMD|'/C calc'!A0\",+12345678901234.5678,INR",
      "2026-12-03,\"-2+3 INJECTION\",-10.00,INR",
      "2026-12-04,\"@SUM(1,2)\",-20.00,INR",
    ].join("\n");

    const { batchId, statementId, transactions } = await uploadExtractNormalize(
      csv,
      `p8-export-${shortTag}.csv`,
      { approveAll: true }
    );

    const maliciousTxn = transactions[0];
    await api
      .patch(`/api/transactions/${maliciousTxn.id}`)
      .send({ merchant: "=HYPERLINK(\"http://evil\")", notes: "@NOTES_INJECT" });

    // 1. XLSX Export Verification
    const xlsxRes = await api
      .get(`/api/transactions/export?statementId=${statementId}&format=xlsx&reviewScope=all`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });

    assert.equal(xlsxRes.status, 200);
    assert.equal(xlsxRes.headers["x-export-row-count"], "4");

    const wb = XLSX.read(xlsxRes.body, { type: "buffer", cellFormula: true });
    assert.ok(wb.SheetNames.includes("Transactions"));
    assert.ok(wb.SheetNames.includes("Summary"));

    const ws = wb.Sheets.Transactions;
    const headerRow = XLSX.utils.sheet_to_json(ws, { header: 1 })[0];
    const amtColIdx = headerRow.indexOf("Amount");
    const signedColIdx = headerRow.indexOf("SignedAmount");
    const descColIdx = headerRow.indexOf("Description");
    const merchColIdx = headerRow.indexOf("Merchant");
    const notesColIdx = headerRow.indexOf("Notes");

    assert.ok(amtColIdx >= 0 && signedColIdx >= 0 && descColIdx >= 0);

    // Find row for USD 99.1234 & large 18-digit INR value and assert exact string cells (t === 's', no .f)
    const rowsAoA = XLSX.utils.sheet_to_json(ws, { header: 1 });
    const usdRowIdx = rowsAoA.findIndex((r) => r[amtColIdx] === "99.1234");
    const largeInrRowIdx = rowsAoA.findIndex((r) => r[amtColIdx] === "12345678901234.5678");
    assert.ok(usdRowIdx >= 1);
    assert.ok(largeInrRowIdx >= 1);

    const usdAmtCell = ws[XLSX.utils.encode_cell({ r: usdRowIdx, c: amtColIdx })];
    const usdSignedCell = ws[XLSX.utils.encode_cell({ r: usdRowIdx, c: signedColIdx })];
    const largeInrCell = ws[XLSX.utils.encode_cell({ r: largeInrRowIdx, c: amtColIdx })];
    const descCell = ws[XLSX.utils.encode_cell({ r: usdRowIdx, c: descColIdx })];
    const merchCell = ws[XLSX.utils.encode_cell({ r: usdRowIdx, c: merchColIdx })];
    const notesCell = ws[XLSX.utils.encode_cell({ r: usdRowIdx, c: notesColIdx })];

    assert.equal(usdAmtCell.t, "s");
    assert.equal(usdAmtCell.f, undefined);
    assert.equal(usdSignedCell.t, "s");
    assert.equal(usdSignedCell.v, "-99.1234");
    assert.equal(largeInrCell.t, "s");
    assert.equal(largeInrCell.v, "12345678901234.5678");

    assert.equal(descCell.f, undefined);
    assert.equal(descCell.v, "'=SUM(A1:A2)");
    assert.equal(merchCell.v, "'=HYPERLINK(\"http://evil\")");
    assert.equal(notesCell.v, "'@NOTES_INJECT");

    // 2. CSV Export Verification
    const csvRes = await api.get(
      `/api/transactions/export?statementId=${statementId}&format=csv&reviewScope=all`
    );
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.text.includes("99.1234"));
    assert.ok(csvRes.text.includes("-99.1234"));
    assert.ok(csvRes.text.includes("12345678901234.5678"));
    assert.ok(csvRes.text.includes("'=SUM(A1:A2)"));
    assert.ok(csvRes.text.includes("'+CMD|'/C calc'!A0"));
    assert.ok(csvRes.text.includes("'-2+3 INJECTION"));
    assert.ok(csvRes.text.includes("'@SUM(1,2)"));

    await prisma.importBatch.delete({ where: { id: batchId } });
    createdBatchIds.delete(batchId);
  });

  it("assigns and overwrites accounts on large statements (> 500 txns) atomically with exact TransactionEditAuditLog snapshots, tenant isolation, and rollback on failure", async () => {
    const otherUser = await registerTestUser(`acct-iso-${shortTag}`);
    let bulkBatchId = null;

    try {
      const acc1 = await prisma.account.create({
        data: { userId: suiteAuth.userId, name: `Bulk Acct 1 ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
      });
      const acc2 = await prisma.account.create({
        data: { userId: suiteAuth.userId, name: `Bulk Acct 2 EUR ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "EUR" },
      });
      const otherAcc = await prisma.account.create({
        data: { userId: otherUser.userId, name: `Other Acct ${shortTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
      });
      createdAccountIds.add(acc1.id);
      createdAccountIds.add(acc2.id);

      const batch = await prisma.importBatch.create({
        data: { userId: suiteAuth.userId, label: `Bulk Acct Batch ${shortTag}`, status: "PREVIEW_READY", totalFiles: 1, processedFiles: 1 },
      });
      bulkBatchId = batch.id;
      createdBatchIds.add(batch.id);

      const stmt = await prisma.statement.create({
        data: {
          userId: suiteAuth.userId,
          importBatchId: batch.id,
          originalFileName: `bulk-acct-${shortTag}.csv`,
          storedFilePath: `uploads/bulk-acct-${shortTag}.csv`,
          fileHash: crypto.createHash("sha256").update(`bulk-acct-${runTag}`).digest("hex"),
          fileSizeBytes: 4096,
          mimeType: "text/csv",
          fileFormat: "CSV",
          statementType: "BANK_STATEMENT",
          status: "PREVIEW_READY",
        },
      });

      // Seed 550 transactions (> CHUNK_SIZE 500) with mixed currencies (INR, USD, null)
      const totalTxns = 550;
      const rawRows = [];
      const txnRows = [];
      const txnIds = [];
      for (let i = 1; i <= totalTxns; i += 1) {
        const rawRowId = crypto.randomUUID();
        const txnId = crypto.randomUUID();
        txnIds.push(txnId);
        createdTxnRefIds.add(txnId);
        const cur = i % 3 === 0 ? null : i % 2 === 0 ? "USD" : "INR";
        rawRows.push({
          id: rawRowId,
          statementId: stmt.id,
          rowNumber: i,
          pageNumber: 1,
          sheetName: "",
          rawData: { row: i },
          rawText: `BULK ROW ${i}`,
          rowFingerprint: crypto.createHash("sha256").update(`ba-${runTag}-${i}`).digest("hex"),
          parseStatus: "VALID",
        });
        txnRows.push({
          id: txnId,
          userId: suiteAuth.userId,
          accountId: null,
          statementId: stmt.id,
          importBatchId: batch.id,
          rawRowId,
          transactionDate: new Date("2026-12-01T00:00:00.000Z"),
          description: `BULK ACCT TXN ${i}`,
          amount: "100.0000",
          signedAmount: "-100.0000",
          currency: cur,
          direction: "DEBIT",
          transactionType: "DEBIT",
          reviewStatus: "STAGING",
        });
      }
      await prisma.rawExtractedRow.createMany({ data: rawRows });
      await prisma.transaction.createMany({ data: txnRows });

      // 1. Bulk initial assignment (550 txns) within default 5000ms transaction timeout
      const startedAt = Date.now();
      const res1 = await assignAccountToStatement(acc1.id, {
        statementId: stmt.id,
        userId: suiteAuth.userId,
      });
      const elapsed1 = Date.now() - startedAt;
      assert.ok(elapsed1 < 4500, `Expected bulk account assignment < 4500ms, took ${elapsed1}ms`);
      assert.equal(res1.updatedTransactionCount, totalTxns);
      assert.equal(res1.overwrittenTransactionCount, 0);
      assert.equal(res1.affectedTransactions.length, totalTxns);

      const auditsAfter1 = await prisma.transactionEditAuditLog.findMany({
        where: { statementRefId: stmt.id },
      });
      assert.equal(auditsAfter1.length, totalTxns);
      for (const a of auditsAfter1) {
        assert.equal(a.userId, suiteAuth.userId);
        assert.equal(a.triggeredBy, "account_assignment");
        assert.deepEqual(a.changes, [
          { field: "accountId", previousValue: null, newValue: acc1.id },
        ]);
      }

      // 2. Bulk overwrite assignment -> acc2 (EUR) leaves all existing currencies untouched
      const res2 = await assignAccountToStatement(acc2.id, {
        statementId: stmt.id,
        overwriteDifferentAccount: true,
        userId: suiteAuth.userId,
      });
      assert.equal(res2.previousStatementAccountId, acc1.id);
      assert.equal(res2.updatedTransactionCount, totalTxns);
      assert.equal(res2.overwrittenTransactionCount, totalTxns);

      const dbTxnsAfter2 = await prisma.transaction.findMany({
        where: { statementId: stmt.id },
        orderBy: { sourceRow: "asc" },
      });
      assert.equal(dbTxnsAfter2.length, totalTxns);
      assert.ok(dbTxnsAfter2.every((t) => t.accountId === acc2.id));
      assert.equal(dbTxnsAfter2.filter((t) => t.currency === "INR").length, 183);
      assert.equal(dbTxnsAfter2.filter((t) => t.currency === "USD").length, 184);
      assert.equal(dbTxnsAfter2.filter((t) => t.currency === null).length, 183);

      const auditsAfter2 = await prisma.transactionEditAuditLog.findMany({
        where: { statementRefId: stmt.id, triggeredBy: "account_assignment_overwrite" },
      });
      assert.equal(auditsAfter2.length, totalTxns);
      for (const a of auditsAfter2) {
        assert.equal(a.userId, suiteAuth.userId);
        assert.deepEqual(a.changes, [
          { field: "accountId", previousValue: acc1.id, newValue: acc2.id },
        ]);
      }

      // 3. Tenant isolation checks
      await assert.rejects(
        () => assignAccountToStatement(otherAcc.id, { statementId: stmt.id, userId: otherUser.userId }),
        (err) => err.statusCode === 404 && err.code === "STATEMENT_NOT_FOUND"
      );
      await assert.rejects(
        () => assignAccountToStatement(otherAcc.id, { statementId: stmt.id, userId: suiteAuth.userId }),
        (err) => err.statusCode === 404 && err.code === "ACCOUNT_NOT_FOUND"
      );

      // 4. Rollback on updateMany affected-row count mismatch (throws and rolls back statement + txns + audits)
      const rollbackStmt = await prisma.statement.create({
        data: {
          userId: suiteAuth.userId,
          importBatchId: batch.id,
          originalFileName: `rb-acct-${shortTag}.csv`,
          storedFilePath: `uploads/rb-acct-${shortTag}.csv`,
          fileHash: crypto.createHash("sha256").update(`rb-acct-${runTag}`).digest("hex"),
          fileSizeBytes: 512,
          mimeType: "text/csv",
          fileFormat: "CSV",
          statementType: "BANK_STATEMENT",
          status: "PREVIEW_READY",
        },
      });
      const rbRaw1 = crypto.randomUUID();
      const rbRaw2 = crypto.randomUUID();
      const rbTxn1 = crypto.randomUUID();
      const rbTxn2 = crypto.randomUUID();
      createdTxnRefIds.add(rbTxn1);
      createdTxnRefIds.add(rbTxn2);

      await prisma.rawExtractedRow.createMany({
        data: [
          { id: rbRaw1, statementId: rollbackStmt.id, rowNumber: 1, rawData: {}, rowFingerprint: `rb1-${runTag}`, parseStatus: "VALID" },
          { id: rbRaw2, statementId: rollbackStmt.id, rowNumber: 2, rawData: {}, rowFingerprint: `rb2-${runTag}`, parseStatus: "VALID" },
        ],
      });
      await prisma.transaction.createMany({
        data: [
          { id: rbTxn1, userId: suiteAuth.userId, statementId: rollbackStmt.id, importBatchId: batch.id, rawRowId: rbRaw1, description: "RB 1", amount: "10.00", signedAmount: "-10.00", currency: "INR", direction: "DEBIT" },
          { id: rbTxn2, userId: suiteAuth.userId, statementId: rollbackStmt.id, importBatchId: batch.id, rawRowId: rbRaw2, description: "RB 2", amount: "20.00", signedAmount: "-20.00", currency: "INR", direction: "DEBIT" },
        ],
      });

      const originalTx = prisma.$transaction.bind(prisma);
      prisma.$transaction = async (fn, opts) => {
        return originalTx(async (tx) => {
          const proxiedTx = new Proxy(tx, {
            get(target, prop) {
              if (prop === "transaction") {
                return {
                  ...target.transaction,
                  updateMany: async () => ({ count: 1 }), // Mismatch vs 2 expected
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
          () => assignAccountToStatement(acc1.id, { statementId: rollbackStmt.id, userId: suiteAuth.userId }),
          (err) => err.statusCode === 409 && err.code === "ACCOUNT_ASSIGNMENT_ROW_MISMATCH"
        );
      } finally {
        prisma.$transaction = originalTx;
      }

      const rbStmtAfter = await prisma.statement.findUnique({ where: { id: rollbackStmt.id } });
      const rbTxnsAfter = await prisma.transaction.findMany({ where: { statementId: rollbackStmt.id } });
      const rbAuditsAfter = await prisma.transactionEditAuditLog.count({ where: { statementRefId: rollbackStmt.id } });
      assert.equal(rbStmtAfter.accountId, null);
      assert.ok(rbTxnsAfter.every((t) => t.accountId === null));
      assert.equal(rbAuditsAfter, 0);
    } finally {
      if (bulkBatchId) {
        await prisma.importBatch.delete({ where: { id: bulkBatchId } }).catch(() => {});
        createdBatchIds.delete(bulkBatchId);
      }
      await cleanupTestUser(otherUser?.userId);
    }
  });
});
