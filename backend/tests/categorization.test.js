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
import { compileSafeRegex } from "../src/utils/safeRegex.js";
import { normalizeMerchant } from "../src/utils/merchantNormalizer.js";
import {
  compareMatchedRules,
  evaluateTransactionCategorization,
} from "../src/services/categorizationEngine.js";

const runTag = crypto.randomUUID();
const shortTag = runTag.slice(0, 8);
const createdBatchIds = new Set();
const createdRuleIds = new Set();
const createdCategoryIds = new Set();
const createdTxnRefIds = new Set();
const createdFilesOnDisk = new Set();
let suiteAuth;
const api = createLazyAuthClient(app, () => suiteAuth?.accessToken);

async function uploadExtractNormalizeCsv(csvContent, filename) {
  const upRes = await api
    .post("/api/uploads")
    .attach("files", Buffer.from(csvContent, "utf8"), {
      filename,
      contentType: "text/csv",
    });
  assert.equal(upRes.status, 201, `Upload failed: ${JSON.stringify(upRes.body)}`);

  const batchId = upRes.body.data.batchId;
  createdBatchIds.add(batchId);
  const fileEntry = upRes.body.data.files[0];
  if (fileEntry?.statement?.storedFileName) {
    createdFilesOnDisk.add(path.resolve(env.uploadDir, fileEntry.statement.storedFileName));
  }
  const statementId = fileEntry.statement.id;

  const extRes = await api.post(`/api/statements/${statementId}/extract`).send({});
  assert.equal(extRes.status, 200);

  const normRes = await api.post(`/api/statements/${statementId}/normalize`).send({});
  assert.equal(normRes.status, 200);

  for (const txn of normRes.body.data.transactions) {
    createdTxnRefIds.add(txn.id);
  }

  return { batchId, statementId, transactions: normRes.body.data.transactions };
}

describe("Phase 6: Merchant Normalization & Rule Engine Unit Tests", () => {
  it("normalizes UPI, POS, NEFT, and payment gateway narrations separately from raw description and returns null when unreliable", () => {
    const upi = normalizeMerchant("UPI/DR/432198765432/SWIGGY/UTIB/swiggy@axisbank");
    assert.equal(upi.merchant, "Swiggy");
    assert.equal(upi.normalizedMerchant, "swiggy");

    const pos = normalizeMerchant("POS 45678901 ROASTERY COFFEE HOUSE 12/06/2026");
    assert.equal(pos.merchant, "Roastery Coffee House");
    assert.equal(pos.normalizedMerchant, "roastery_coffee_house");

    const neft = normalizeMerchant("NEFT-HDFC0001234-ACME CORP-INV102");
    assert.equal(neft.merchant, "Acme Corp");
    assert.equal(neft.normalizedMerchant, "acme_corp");

    const gateway = normalizeMerchant("RAZORPAY*BLUE TOKAI COFFEE");
    assert.equal(gateway.merchant, "Blue Tokai Coffee");
    assert.equal(gateway.normalizedMerchant, "blue_tokai_coffee");

    // Unreliable / non-merchant narrations must return null
    assert.equal(normalizeMerchant("ATM WITHDRAWAL").merchant, null);
    assert.equal(normalizeMerchant("REF 9876543210").merchant, null);
    assert.equal(normalizeMerchant("2026-12-01").merchant, null);
    assert.equal(normalizeMerchant("IMPS/412398765432/SBIN0001234/Transfer").merchant, null);
    assert.equal(normalizeMerchant("PAYMENT").merchant, null);
  });

  it("rejects unsafe ReDoS and oversized regex patterns safely", () => {
    assert.equal(compileSafeRegex("(a+)+").valid, false);
    assert.equal(compileSafeRegex("(\\w*)*").valid, false);
    assert.equal(compileSafeRegex("(foo|foobar)+").valid, false);
    assert.equal(compileSafeRegex("a".repeat(129)).valid, false);
    assert.equal(compileSafeRegex("^(?<=a)b").valid, false);
    assert.equal(compileSafeRegex("^ROASTERY\\s+COFFEE").valid, true);
  });

  it("enforces deterministic 6-level rule precedence across all tie-breakers", () => {
    // 1. CUSTOM / USER_LEARNED before SYSTEM even if SYSTEM has numerically lower priority
    const customRule = {
      id: "00000000-0000-4000-8000-000000000002",
      source: "CUSTOM",
      priority: 50,
      matchType: "CONTAINS",
      pattern: "swig",
      createdAt: "2026-12-06T10:00:00Z",
    };
    const systemRule = {
      id: "00000000-0000-4000-8000-000000000001",
      source: "SYSTEM",
      priority: 1,
      matchType: "EXACT",
      pattern: "swiggy",
      createdAt: "2026-12-05T10:00:00Z",
    };
    assert.ok(compareMatchedRules(customRule, systemRule) < 0);

    // 2. Priority ascending within same source tier
    const prioLow = { ...customRule, priority: 10 };
    const prioHigh = { ...customRule, priority: 30 };
    assert.ok(compareMatchedRules(prioLow, prioHigh) < 0);

    // 3. Match specificity (EXACT > STARTS_WITH > CONTAINS > REGEX)
    const exactR = { ...customRule, matchType: "EXACT", pattern: "ab" };
    const startsR = { ...customRule, matchType: "STARTS_WITH", pattern: "abcdefgh" };
    const containsR = { ...customRule, matchType: "CONTAINS", pattern: "abcdefgh" };
    const regexR = { ...customRule, matchType: "REGEX", pattern: "abcdefgh" };
    assert.ok(compareMatchedRules(exactR, startsR) < 0);
    assert.ok(compareMatchedRules(startsR, containsR) < 0);
    assert.ok(compareMatchedRules(containsR, regexR) < 0);

    // 4. Pattern length descending
    const longer = { ...customRule, pattern: "swiggy instamart" };
    const shorter = { ...customRule, pattern: "swiggy" };
    assert.ok(compareMatchedRules(longer, shorter) < 0);

    // 5. createdAt ascending
    const older = { ...customRule, createdAt: "2026-12-06T09:00:00Z" };
    const newer = { ...customRule, createdAt: "2026-12-06T10:00:00Z" };
    assert.ok(compareMatchedRules(older, newer) < 0);

    // 6. id ascending
    const idFirst = { ...customRule, id: "00000000-0000-4000-8000-000000000001" };
    const idSecond = { ...customRule, id: "00000000-0000-4000-8000-000000000009" };
    assert.ok(compareMatchedRules(idFirst, idSecond) < 0);
  });

  it("never classifies generic CREDIT, refund, or transfer into Income without explicit rules", () => {
    const othersCat = { id: "cat-others", name: "Others", slug: "others" };
    const transferCat = { id: "cat-transfers", name: "Transfers", slug: "transfers" };
    const incomeCat = { id: "cat-income", name: "Income", slug: "income" };
    const cats = new Map([
      ["others", othersCat],
      ["transfers", transferCat],
      ["income", incomeCat],
    ]);

    const salaryRule = {
      id: "rule-sal",
      categoryId: incomeCat.id,
      category: incomeCat,
      pattern: "SALARY",
      matchType: "CONTAINS",
      fieldTarget: "description",
      direction: "CREDIT",
      priority: 90,
      confidence: 0.92,
      source: "SYSTEM",
      isActive: true,
      createdAt: new Date("2026-12-06T00:00:00Z"),
    };
    const transferRule = {
      id: "rule-txf",
      categoryId: transferCat.id,
      category: transferCat,
      pattern: "SELF TRANSFER",
      matchType: "CONTAINS",
      fieldTarget: "description",
      direction: null,
      priority: 95,
      confidence: 0.92,
      source: "SYSTEM",
      isActive: true,
      createdAt: new Date("2026-12-06T00:00:00Z"),
    };

    const salaryRes = evaluateTransactionCategorization(
      { description: "ACME SALARY CREDIT DEC", direction: "CREDIT", transactionType: "CREDIT" },
      [salaryRule, transferRule],
      cats
    );
    assert.equal(salaryRes.categoryId, incomeCat.id);

    const genericCredit = evaluateTransactionCategorization(
      { description: "CUSTOMER REFUND ORDER 998", direction: "CREDIT", transactionType: "CREDIT" },
      [salaryRule, transferRule],
      cats
    );
    assert.equal(genericCredit.categoryId, othersCat.id);
    assert.equal(genericCredit.categorizationSource, "FALLBACK");

    const creditTransfer = evaluateTransactionCategorization(
      { description: "SELF TRANSFER FROM SAVINGS", direction: "CREDIT", transactionType: "CREDIT" },
      [salaryRule, transferRule],
      cats
    );
    assert.equal(creditTransfer.categoryId, transferCat.id);
  });
});

describe("Phase 6: Categorization APIs, Manual Overrides, Rules & PostgreSQL Audit Integration", () => {
  before(async () => {
    suiteAuth = await registerTestUser("cat");
  });

  after(async () => {
    if (createdBatchIds.size > 0) {
      await prisma.importBatch.deleteMany({
        where: { id: { in: [...createdBatchIds] } },
      });
    }
    if (createdTxnRefIds.size > 0) {
      await prisma.categorizationAuditLog.deleteMany({
        where: { transactionRefId: { in: [...createdTxnRefIds] } },
      });
    }
    if (createdRuleIds.size > 0) {
      await prisma.categorizationRule.deleteMany({
        where: { id: { in: [...createdRuleIds] } },
      });
    }
    if (createdCategoryIds.size > 0) {
      await prisma.category.deleteMany({
        where: { id: { in: [...createdCategoryIds] } },
      });
    }
    await cleanupTestUser(suiteAuth?.userId);
    for (const filePath of createdFilesOnDisk) {
      await fsp.unlink(filePath).catch(() => {});
    }
    await disconnectDatabase();
  });

  it("verifies seeded Income category and deterministic categorization preserving all financial & Phase 5 fields", async () => {
    const catRes = await api.get("/api/categories");
    assert.equal(catRes.status, 200);
    const categories = catRes.body.data.categories;
    const incomeCat = categories.find((c) => c.slug === "income");
    assert.ok(incomeCat);
    assert.equal(incomeCat.name, "Income");
    assert.equal(incomeCat.isExpense, false);

    const csv = [
      "Date,Description,Amount,Currency",
      "2026-12-01,UPI/DR/432198765432/SWIGGY/UTIB/swiggy@axisbank,-450.50,INR",
      "2026-12-02,ACME PAYROLL SALARY CREDIT,+50000.00,INR",
      "2026-12-03,MYSTERY CREDIT REFUND,+325.00,INR",
      "2026-12-04,POS 99887766 NETFLIX.COM,-649.00,INR",
    ].join("\n");

    const { statementId, transactions: beforeTxns } = await uploadExtractNormalizeCsv(
      csv,
      `phase6-basic-${shortTag}.csv`
    );

    const catRun1 = await api
      .post(`/api/statements/${statementId}/categorize`)
      .send({});
    assert.equal(catRun1.status, 200);
    assert.equal(catRun1.body.data.categorizedCount, 4);
    assert.equal(catRun1.body.data.auditLogsCreated, 4);

    const afterTxns = catRun1.body.data.transactions;
    const swiggy = afterTxns.find((t) => t.description.includes("SWIGGY"));
    const salary = afterTxns.find((t) => t.description.includes("SALARY"));
    const mysteryCredit = afterTxns.find((t) => t.description.includes("MYSTERY CREDIT REFUND"));
    const netflix = afterTxns.find((t) => t.description.includes("NETFLIX"));

    assert.equal(swiggy.merchant, "Swiggy");
    assert.equal(swiggy.normalizedMerchant, "swiggy");
    assert.equal(swiggy.category.slug, "food-and-dining");
    assert.equal(swiggy.categorizationSource, "RULE");

    assert.equal(salary.category.slug, "income");
    assert.equal(mysteryCredit.category.slug, "others");
    assert.equal(mysteryCredit.categorizationSource, "FALLBACK");
    assert.equal(netflix.category.slug, "subscriptions");

    // Verify 100% financial & Phase 5 normalization field immutability
    for (const before of beforeTxns) {
      const after = afterTxns.find((t) => t.id === before.id);
      assert.equal(after.description, before.description);
      assert.equal(after.amount, before.amount);
      assert.equal(after.signedAmount, before.signedAmount);
      assert.equal(after.currency, before.currency);
      assert.equal(after.direction, before.direction);
      assert.equal(after.transactionType, before.transactionType);
      assert.equal(after.transactionDate, before.transactionDate);
      assert.equal(after.rawDateText, before.rawDateText);
      assert.equal(after.confidenceScore, before.confidenceScore);
    }

    // Re-running categorization is strictly idempotent (zero new audit logs)
    const catRun2 = await api
      .post(`/api/statements/${statementId}/categorize`)
      .send({});
    assert.equal(catRun2.status, 200);
    assert.equal(catRun2.body.data.alreadyCategorizedCount, 4);
    assert.equal(catRun2.body.data.auditLogsCreated, 0);
  });

  it("enforces manual category lock, explicit override authorization, USER_LEARNED rule creation, and immutable audit history", async () => {
    const csv = [
      "Date,Description,Amount,Currency",
      "2026-12-01,RAZORPAY*BLUE TOKAI COFFEE,-320.00,INR",
    ].join("\n");

    const { statementId, transactions } = await uploadExtractNormalizeCsv(
      csv,
      `phase6-manual-${shortTag}.csv`
    );
    const txnId = transactions[0].id;

    await api.post(`/api/statements/${statementId}/categorize`).send({});

    const categories = (await api.get("/api/categories")).body.data.categories;
    const foodCat = categories.find((c) => c.slug === "food-and-dining");
    const shopCat = categories.find((c) => c.slug === "shopping");

    // Manual category assignment + explicit USER_LEARNED rule creation
    const manualRes = await api
      .patch(`/api/transactions/${txnId}/category`)
      .send({
        categoryId: foodCat.id,
        createRule: true,
        ruleMatchType: "EXACT",
        ruleFieldTarget: "merchant",
        note: "Specialty coffee shop",
      });

    assert.equal(manualRes.status, 200);
    assert.equal(manualRes.body.data.transaction.categoryId, foodCat.id);
    assert.equal(manualRes.body.data.transaction.isCategoryManual, true);
    assert.equal(manualRes.body.data.transaction.categorizationSource, "MANUAL");
    assert.equal(manualRes.body.data.transaction.categorizationConfidence, "1");
    assert.ok(manualRes.body.data.learnedRule);
    assert.equal(manualRes.body.data.learnedRule.source, "USER_LEARNED");
    createdRuleIds.add(manualRes.body.data.learnedRule.id);

    // Attempting manual change again WITHOUT allowManualOverride: true fails with 409 MANUAL_CATEGORY_LOCKED
    const lockedRes = await api
      .patch(`/api/transactions/${txnId}/category`)
      .send({ categoryId: shopCat.id });
    assert.equal(lockedRes.status, 409);
    assert.equal(lockedRes.body.error.code, "MANUAL_CATEGORY_LOCKED");

    // Explicit override with allowManualOverride: true succeeds and writes audit log
    const overrideRes = await api
      .patch(`/api/transactions/${txnId}/category`)
      .send({
        categoryId: shopCat.id,
        allowManualOverride: true,
        note: "Gift beans purchase",
      });
    assert.equal(overrideRes.status, 200);
    assert.equal(overrideRes.body.data.transaction.categoryId, shopCat.id);

    // Recategorization must NEVER overwrite manually assigned transaction
    const recatRes = await api
      .post(`/api/statements/${statementId}/categorize`)
      .send({ recategorize: true });
    assert.equal(recatRes.status, 200);
    assert.equal(recatRes.body.data.skippedManualCount, 1);
    const reloaded = await prisma.transaction.findUnique({ where: { id: txnId } });
    assert.equal(reloaded.categoryId, shopCat.id);

    // Verify full audit log history & confirm no audit update/delete endpoints exist
    const auditRes = await api.get(`/api/transactions/${txnId}/audit`);
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.body.data.auditLogs.length, 3); // auto FALLBACK -> manual_assignment -> manual_override
    assert.equal(auditRes.body.data.auditLogs[1].triggeredBy, "manual_assignment");
    assert.equal(auditRes.body.data.auditLogs[2].triggeredBy, "manual_override");

    const delAuditAttempt = await api.delete(`/api/transactions/${txnId}/audit`);
    assert.equal(delAuditAttempt.status, 404);

    // USER_LEARNED rule automatically categorizes future transactions for Blue Tokai
    const csvFuture = [
      "Date,Description,Amount,Currency",
      "2026-12-05,POS 112233 BLUE TOKAI COFFEE,-280.00,INR",
    ].join("\n");
    const future = await uploadExtractNormalizeCsv(csvFuture, `phase6-learned-${shortTag}.csv`);
    const futureCat = await api
      .post(`/api/statements/${future.statementId}/categorize`)
      .send({});
    assert.equal(futureCat.status, 200);
    assert.equal(futureCat.body.data.transactions[0].categoryId, foodCat.id);
    assert.equal(futureCat.body.data.transactions[0].appliedRuleId, manualRes.body.data.learnedRule.id);
  });

  it("enforces recategorization policy (STAGING/PENDING default, APPROVED opt-in, REJECTED never), rule CRUD, conflict scoring, and SetNull audit preservation", async () => {
    const customCatRes = await api
      .post("/api/categories")
      .send({ name: `Specialty Gear ${shortTag}`, isExpense: true });
    assert.equal(customCatRes.status, 201);
    const customCatId = customCatRes.body.data.category.id;
    createdCategoryIds.add(customCatId);

    // Create rule with ReDoS failure vs valid custom rule + competing equal-priority conflict rule
    const badRegex = await api.post("/api/rules").send({
      categoryId: customCatId,
      pattern: "(a+)+",
      matchType: "REGEX",
    });
    assert.equal(badRegex.status, 400);
    assert.equal(badRegex.body.error.code, "UNSAFE_REGEX_PATTERN");

    const categories = (await api.get("/api/categories")).body.data.categories;
    const shoppingCat = categories.find((c) => c.slug === "shopping");

    const rule1Res = await api.post("/api/rules").send({
      categoryId: customCatId,
      pattern: `TRAILCRAFT_${shortTag}`,
      matchType: "CONTAINS",
      fieldTarget: "description",
      priority: 15,
      confidence: 0.90,
    });
    assert.equal(rule1Res.status, 201);
    createdRuleIds.add(rule1Res.body.data.rule.id);

    // Create a competing equal-priority rule for Shopping
    const rule2Res = await api.post("/api/rules").send({
      categoryId: shoppingCat.id,
      pattern: `GEAR_${shortTag}`,
      matchType: "CONTAINS",
      fieldTarget: "description",
      priority: 15,
      confidence: 0.90,
    });
    assert.equal(rule2Res.status, 201);
    createdRuleIds.add(rule2Res.body.data.rule.id);

    const csv = [
      "Date,Description,Amount,Currency",
      `2026-12-01,POS 1111 TRAILCRAFT_${shortTag} STAGING,-100.00,INR`,
      `2026-12-02,POS 2222 TRAILCRAFT_${shortTag} APPROVED,-200.00,INR`,
      `2026-12-03,POS 3333 TRAILCRAFT_${shortTag} REJECTED,-300.00,INR`,
      `2026-12-04,POS 4444 TRAILCRAFT_${shortTag} GEAR_${shortTag},-400.00,INR`,
    ].join("\n");

    const { batchId, statementId, transactions } = await uploadExtractNormalizeCsv(
      csv,
      `phase6-policy-${shortTag}.csv`
    );

    const stagingTxn = transactions.find((t) => t.description.includes("STAGING"));
    const approvedTxn = transactions.find((t) => t.description.includes("APPROVED"));
    const rejectedTxn = transactions.find((t) => t.description.includes("REJECTED"));
    const conflictTxn = transactions.find((t) => t.description.includes("GEAR_"));

    await prisma.transaction.update({
      where: { id: approvedTxn.id },
      data: { reviewStatus: "APPROVED" },
    });
    await prisma.transaction.update({
      where: { id: rejectedTxn.id },
      data: { reviewStatus: "REJECTED" },
    });

    // Initial categorize without includeApproved skips APPROVED & REJECTED, hits conflict penalty on conflictTxn
    const initCat = await api
      .post(`/api/statements/${statementId}/categorize`)
      .send({});
    assert.equal(initCat.status, 200);
    assert.equal(initCat.body.data.skippedApprovedCount, 1);
    assert.equal(initCat.body.data.skippedRejectedCount, 1);

    const afterConflict = initCat.body.data.transactions.find((t) => t.id === conflictTxn.id);
    assert.equal(afterConflict.categoryId, customCatId); // longer pattern TRAILCRAFT_ vs GEAR_
    assert.equal(afterConflict.categorizationConfidence, "0.75"); // 0.90 - 0.15 competing penalty
    assert.ok(afterConflict.categorizationReason.includes("competing match"));

    // Update rule1 to target shoppingCat instead and trigger recategorize
    await api
      .patch(`/api/rules/${rule1Res.body.data.rule.id}`)
      .send({ categoryId: shoppingCat.id });

    // Dry-run preview changes nothing
    const dryRes = await api
      .post("/api/rules/recategorize")
      .send({ statementId, dryRun: true });
    assert.equal(dryRes.status, 200);
    assert.equal(dryRes.body.data.results[0].auditLogsCreated, 0);

    // Default recategorize updates STAGING & PENDING, leaves APPROVED untouched
    const recatDefault = await api
      .post("/api/rules/recategorize")
      .send({ statementId });
    assert.equal(recatDefault.status, 200);
    assert.equal(recatDefault.body.data.results[0].skippedApprovedCount, 1);
    assert.equal(recatDefault.body.data.results[0].skippedRejectedCount, 1);

    const checkStaging = await prisma.transaction.findUnique({ where: { id: stagingTxn.id } });
    assert.equal(checkStaging.categoryId, shoppingCat.id);
    const checkApproved = await prisma.transaction.findUnique({ where: { id: approvedTxn.id } });
    assert.equal(checkApproved.categoryId, null);

    // Explicit includeApproved: true categorizes APPROVED row while STILL never touching REJECTED
    const recatApproved = await api
      .post(`/api/statements/${statementId}/categorize`)
      .send({ recategorize: true, includeApproved: true });
    assert.equal(recatApproved.status, 200);
    assert.equal(recatApproved.body.data.skippedRejectedCount, 1);
    const checkApprovedAfter = await prisma.transaction.findUnique({ where: { id: approvedTxn.id } });
    assert.equal(checkApprovedAfter.categoryId, shoppingCat.id);
    const checkRejectedAfter = await prisma.transaction.findUnique({ where: { id: rejectedTxn.id } });
    assert.equal(checkRejectedAfter.categoryId, null);

    // Deleting a SYSTEM rule is forbidden (403)
    const sysRules = (await api.get("/api/rules?activeOnly=true")).body.data.rules;
    const anySysRule = sysRules.find((r) => r.source === "SYSTEM");
    const delSys = await api.delete(`/api/rules/${anySysRule.id}`);
    assert.equal(delSys.status, 403);
    assert.equal(delSys.body.error.code, "SYSTEM_RULE_DELETE_FORBIDDEN");

    // Audit log immutability (SetNull): deleting the Statement/ImportBatch must NOT erase CategorizationAuditLog rows!
    await prisma.importBatch.delete({ where: { id: batchId } });
    createdBatchIds.delete(batchId);

    const preservedAudit = await api.get(`/api/transactions/${stagingTxn.id}/audit`);
    assert.equal(preservedAudit.status, 200);
    assert.equal(preservedAudit.body.data.exists, false);
    assert.ok(preservedAudit.body.data.auditLogs.length >= 2);
    assert.equal(preservedAudit.body.data.auditLogs[0].transactionId, null);
    assert.equal(preservedAudit.body.data.auditLogs[0].transactionRefId, stagingTxn.id);
    assert.equal(preservedAudit.body.data.auditLogs[0].statementId, null);
  });

  it("batch categorize and PostgreSQL concurrency guards serialize safely and reject PROCESSING statements with 409", async () => {
    const csv = [
      "Date,Description,Amount,Currency",
      "2026-12-01,BATCH SWIGGY ORDER,-199.00,INR",
    ].join("\n");

    const { batchId, statementId } = await uploadExtractNormalizeCsv(
      csv,
      `phase6-conc-${shortTag}.csv`
    );

    await prisma.statement.update({
      where: { id: statementId },
      data: { status: "PROCESSING" },
    });

    const procRes = await api
      .post(`/api/statements/${statementId}/categorize`)
      .send({});
    assert.equal(procRes.status, 409);
    assert.equal(procRes.body.error.code, "STATEMENT_NOT_READY_FOR_CATEGORIZATION");

    await prisma.statement.update({
      where: { id: statementId },
      data: { status: "PREVIEW_READY" },
    });

    // Real pg FOR UPDATE lock blocks concurrent batch categorize until unlocked
    const pgClient = await pool.connect();
    await pgClient.query("BEGIN");
    await pgClient.query('SELECT id FROM "statements" WHERE id = $1::uuid FOR UPDATE', [statementId]);

    let finished = false;
    const batchPromise = api
      .post(`/api/uploads/${batchId}/categorize`)
      .send({})
      .then((res) => {
        finished = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(finished, false);

    await pgClient.query("COMMIT");
    pgClient.release();

    const batchRes = await batchPromise;
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.body.data.results[0].status, "ok");
    assert.equal(batchRes.body.data.results[0].categorizedCount, 1);
  });
});
