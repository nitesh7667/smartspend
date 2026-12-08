import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import jwt from "jsonwebtoken";
import request from "supertest";
import * as XLSX from "xlsx";
import app from "../src/app.js";
import prisma, { disconnectDatabase } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import { assertTenantUserId } from "../src/utils/tenantScope.js";
import { getDashboardAnalytics } from "../src/services/analytics.service.js";
import { listAccounts } from "../src/services/account.service.js";
import {
  cleanupTestUser,
  createLazyAuthClient,
  registerTestUser,
} from "./helpers/testAuth.js";

const runTag = crypto.randomUUID().slice(0, 8);
const createdFilesOnDisk = new Set();
const legacyBatchIds = new Set();
const legacyAccountIds = new Set();
const legacyCategoryIds = new Set();

let userA;
let userB;
let apiA;
let apiB;

function buildCsv(rows) {
  return Buffer.from(
    ["Date,Description,Amount,Currency,Reference", ...rows].join("\n"),
    "utf8"
  );
}

async function uploadAndPrepare(api, csvBuf, filename, { accountId = null, approveAll = false } = {}) {
  const upRes = await api
    .post("/api/uploads")
    .field("label", `Tenant Batch ${filename}`)
    .attach("files", csvBuf, { filename, contentType: "text/csv" });
  assert.equal(upRes.status, 201, `Upload failed: ${JSON.stringify(upRes.body)}`);

  const batchId = upRes.body.data.batchId;
  const stmt = upRes.body.data.files[0].statement;
  if (stmt?.storedFileName) {
    createdFilesOnDisk.add(path.resolve(env.uploadDir, stmt.storedFileName));
  }

  if (accountId) {
    const assignRes = await api
      .post(`/api/accounts/${accountId}/assign-statement`)
      .send({ statementId: stmt.id });
    assert.equal(assignRes.status, 200);
  }

  const extRes = await api.post(`/api/statements/${stmt.id}/extract`).send({});
  assert.equal(extRes.status, 200);

  const normRes = await api.post(`/api/statements/${stmt.id}/normalize`).send({});
  assert.equal(normRes.status, 200);

  const catRes = await api.post(`/api/statements/${stmt.id}/categorize`).send({});
  assert.equal(catRes.status, 200);

  if (approveAll) {
    const comRes = await api.post(`/api/statements/${stmt.id}/commit`).send({});
    assert.equal(comRes.status, 200);
  }

  return {
    batchId,
    statementId: stmt.id,
    transactions: catRes.body.data.transactions,
  };
}

describe("Phase C: Authentication Enforcement & Multi-Tenant Isolation", () => {
  before(async () => {
    await fsp.mkdir(env.uploadDir, { recursive: true });
    userA = await registerTestUser(`tenantA-${runTag}`);
    userB = await registerTestUser(`tenantB-${runTag}`);
    apiA = createLazyAuthClient(app, () => userA.accessToken);
    apiB = createLazyAuthClient(app, () => userB.accessToken);
  });

  after(async () => {
    if (legacyBatchIds.size > 0) {
      await prisma.importBatch.deleteMany({ where: { id: { in: [...legacyBatchIds] } } });
    }
    if (legacyAccountIds.size > 0) {
      await prisma.account.deleteMany({ where: { id: { in: [...legacyAccountIds] } } });
    }
    if (legacyCategoryIds.size > 0) {
      await prisma.category.deleteMany({ where: { id: { in: [...legacyCategoryIds] } } });
    }
    await cleanupTestUser(userA?.userId);
    await cleanupTestUser(userB?.userId);
    for (const filePath of createdFilesOnDisk) {
      await fsp.unlink(filePath).catch(() => {});
    }
    await disconnectDatabase();
  });

  it("1. fails closed on missing, null, or invalid userId in assertTenantUserId and direct services", async () => {
    for (const bad of [undefined, null, "", "not-a-uuid", 12345]) {
      assert.throws(
        () => assertTenantUserId(bad),
        (err) => err.statusCode === 401 && err.code === "UNAUTHORIZED"
      );
    }

    await assert.rejects(
      () => listAccounts(undefined),
      (err) => err.statusCode === 401 && err.code === "UNAUTHORIZED"
    );
    await assert.rejects(
      () => getDashboardAnalytics({}),
      (err) => err.statusCode === 401 && err.code === "UNAUTHORIZED"
    );
  });

  it("2. rejects unauthenticated, malformed, and expired tokens across all financial routes and writes zero uploaded files", async () => {
    const dummyId = crypto.randomUUID();
    const expiredToken = jwt.sign(
      { sub: userA.userId, email: userA.email, type: "access" },
      env.auth.jwtAccessSecret,
      { expiresIn: -10 }
    );

    const routesToCheck = [
      ["get", "/api/uploads"],
      ["get", "/api/uploads/batches"],
      ["get", `/api/uploads/${dummyId}`],
      ["get", `/api/uploads/${dummyId}/files`],
      ["post", `/api/uploads/${dummyId}/extract`],
      ["post", `/api/uploads/${dummyId}/normalize`],
      ["post", `/api/uploads/${dummyId}/categorize`],
      ["post", `/api/uploads/${dummyId}/reconcile`],
      ["get", "/api/statements"],
      ["get", `/api/statements/${dummyId}`],
      ["get", `/api/statements/${dummyId}/raw-rows`],
      ["get", `/api/statements/${dummyId}/preview`],
      ["post", `/api/statements/${dummyId}/extract`],
      ["post", `/api/statements/${dummyId}/normalize`],
      ["post", `/api/statements/${dummyId}/commit`],
      ["post", `/api/statements/${dummyId}/categorize`],
      ["post", `/api/statements/${dummyId}/reconcile`],
      ["get", "/api/accounts"],
      ["post", "/api/accounts"],
      ["patch", `/api/accounts/${dummyId}`],
      ["post", `/api/accounts/${dummyId}/assign-statement`],
      ["get", "/api/transactions"],
      ["get", "/api/transactions/export?format=csv"],
      ["post", "/api/transactions/bulk-recategorize"],
      ["get", `/api/transactions/${dummyId}`],
      ["patch", `/api/transactions/${dummyId}`],
      ["patch", `/api/transactions/${dummyId}/category`],
      ["get", `/api/transactions/${dummyId}/audit`],
      ["get", `/api/transactions/${dummyId}/reconciliation-audit`],
      ["get", `/api/transactions/${dummyId}/audit-history`],
      ["get", "/api/categories"],
      ["post", "/api/categories"],
      ["get", "/api/rules"],
      ["post", "/api/rules"],
      ["post", "/api/rules/recategorize"],
      ["patch", `/api/rules/${dummyId}`],
      ["delete", `/api/rules/${dummyId}`],
      ["post", "/api/reconciliation/run"],
      ["get", "/api/reconciliation/matches"],
      ["post", "/api/reconciliation/matches/manual"],
      ["post", `/api/reconciliation/matches/${dummyId}/confirm`],
      ["post", `/api/reconciliation/matches/${dummyId}/dismiss`],
      ["post", `/api/reconciliation/matches/${dummyId}/unlink`],
      ["get", "/api/reconciliation/summary"],
      ["get", "/api/analytics/dashboard"],
      ["get", "/api/analytics/trends"],
      ["get", "/api/analytics/breakdown"],
      ["get", "/api/analytics/review-queue"],
    ];

    for (const [method, url] of routesToCheck) {
      const noAuth = await request(app)[method](url).send({});
      assert.equal(noAuth.status, 401, `Expected 401 on unauthenticated ${method.toUpperCase()} ${url}`);

      const badJwt = await request(app)[method](url).set("Authorization", "Bearer invalid.jwt.token").send({});
      assert.equal(badJwt.status, 401, `Expected 401 on invalid JWT ${method.toUpperCase()} ${url}`);
    }

    const expRes = await request(app)
      .get("/api/transactions")
      .set("Authorization", `Bearer ${expiredToken}`);
    assert.equal(expRes.status, 401);
    assert.equal(expRes.body.error.code, "TOKEN_EXPIRED");

    // Unauthenticated file upload must fail BEFORE Multer writes any file to disk
    const beforeFiles = new Set(await fsp.readdir(env.uploadDir));
    const unauthUpload = await request(app)
      .post("/api/uploads")
      .attach("files", buildCsv([`2026-12-01,UNAUTH TEST ${runTag},-100.00,INR,U1`]), {
        filename: `unauth-${runTag}.csv`,
        contentType: "text/csv",
      });
    assert.equal(unauthUpload.status, 401);
    const afterFiles = new Set(await fsp.readdir(env.uploadDir));
    assert.equal(afterFiles.size, beforeFiles.size);

    // Public health endpoint remains accessible
    const health = await request(app).get("/api/health");
    assert.equal(health.status, 200);
  });

  it("3. isolates identical-hash uploads, statements, batches, accounts, categories, rules, transactions, bulk actions, exports, reconciliation, analytics & audits across User A vs User B", async () => {
    // Same account name across User A & User B succeeds via userId-scoped uniqueness
    const accARes = await apiA.post("/api/accounts").send({
      name: `Main Checking ${runTag}`,
      accountType: "BANK_ACCOUNT",
      currency: "INR",
    });
    assert.equal(accARes.status, 201);
    const accA = accARes.body.data.account;

    const accBRes = await apiB.post("/api/accounts").send({
      name: `Main Checking ${runTag}`,
      accountType: "BANK_ACCOUNT",
      currency: "INR",
    });
    assert.equal(accBRes.status, 201);
    const accB = accBRes.body.data.account;

    // Cross-user account update blocked cleanly with 404
    const patchForeignAcc = await apiB.patch(`/api/accounts/${accA.id}`).send({ name: "Hijacked" });
    assert.equal(patchForeignAcc.status, 404);

    // Identical file bytes uploaded by User A and User B must succeed independently without collision or leakage
    const sharedCsv = buildCsv([
      `2026-12-01,SWIGGY TENANT ORDER ${runTag},-450.00,INR,REF1`,
      `2026-12-02,ACME SALARY ${runTag},+20000.00,INR,SAL1`,
    ]);

    const dataA = await uploadAndPrepare(apiA, sharedCsv, `shared-${runTag}.csv`, {
      accountId: accA.id,
      approveAll: true,
    });
    const dataB = await uploadAndPrepare(apiB, sharedCsv, `shared-${runTag}.csv`, {
      accountId: accB.id,
      approveAll: true,
    });

    assert.notEqual(dataA.batchId, dataB.batchId);
    assert.notEqual(dataA.statementId, dataB.statementId);

    // Upload an extra User A duplicate-cluster statement for User A reconciliation isolation tests
    const dupCsvA = buildCsv([
      `2026-12-01,SWIGGY TENANT ORDER ${runTag},-450.00,INR,REF1`,
      `2026-12-03,TENANT A UNIQUE ITEM ${runTag},-999.00,INR,UNQ1`,
    ]);
    const extraA = await uploadAndPrepare(apiA, dupCsvA, `extraA-${runTag}.csv`, {
      accountId: accA.id,
      approveAll: true,
    });
    const recARes = await apiA.post("/api/reconciliation/run").send({ autoConfirm: false });
    assert.equal(recARes.status, 200);
    assert.ok(recARes.body.data.matches.length >= 1);
    const matchAId = recARes.body.data.matches[0].id;

    const txnA = dataA.transactions[0];
    const txnA2 = extraA.transactions[1];
    const txnB = dataB.transactions[0];

    // Preserves GET /api/uploads 400 MISSING_BATCH_ID when authenticated
    const missingBatch = await apiB.get("/api/uploads");
    assert.equal(missingBatch.status, 400);
    assert.equal(missingBatch.body.error.code, "MISSING_BATCH_ID");

    // Cross-user batch & statement IDOR endpoints all return 404
    for (const [method, url] of [
      ["get", `/api/uploads/${dataA.batchId}`],
      ["get", `/api/uploads/${dataA.batchId}/files`],
      ["post", `/api/uploads/${dataA.batchId}/extract`],
      ["post", `/api/uploads/${dataA.batchId}/normalize`],
      ["post", `/api/uploads/${dataA.batchId}/categorize`],
      ["post", `/api/uploads/${dataA.batchId}/reconcile`],
      ["get", `/api/statements/${dataA.statementId}`],
      ["get", `/api/statements/${dataA.statementId}/raw-rows`],
      ["get", `/api/statements/${dataA.statementId}/preview`],
      ["post", `/api/statements/${dataA.statementId}/extract`],
      ["post", `/api/statements/${dataA.statementId}/normalize`],
      ["post", `/api/statements/${dataA.statementId}/commit`],
      ["post", `/api/statements/${dataA.statementId}/categorize`],
      ["post", `/api/statements/${dataA.statementId}/reconcile`],
    ]) {
      const res = await apiB[method](url).send({});
      assert.equal(res.status, 404, `Expected 404 on IDOR ${method.toUpperCase()} ${url}`);
    }

    // Account assignment cross-tenant rejection
    assert.equal(
      (await apiB.post(`/api/accounts/${accB.id}/assign-statement`).send({ statementId: dataA.statementId })).status,
      404
    );
    assert.equal(
      (await apiB.post(`/api/accounts/${accA.id}/assign-statement`).send({ statementId: dataB.statementId })).status,
      404
    );

    // Listing endpoints isolate batches, statements & accounts
    const listBatchesB = await apiB.get("/api/uploads/batches");
    assert.equal(listBatchesB.status, 200);
    assert.equal(listBatchesB.body.data.batches.some((b) => b.id === dataA.batchId), false);

    const listStmtsB = await apiB.get(`/api/statements?accountId=${accA.id}`);
    assert.equal(listStmtsB.status, 200);
    assert.equal(listStmtsB.body.data.statements.length, 0);

    const listAcctsB = await apiB.get("/api/accounts");
    assert.equal(listAcctsB.body.data.accounts.some((a) => a.id === accA.id), false);

    // Shared SYSTEM rules remain readable & usable, but immutable to users (403)
    const rulesB = (await apiB.get("/api/rules?activeOnly=true")).body.data.rules;
    const sysRule = rulesB.find((r) => r.source === "SYSTEM");
    assert.ok(sysRule);

    const patchSys = await apiB.patch(`/api/rules/${sysRule.id}`).send({ isActive: false });
    assert.equal(patchSys.status, 403);
    assert.equal(patchSys.body.error.code, "SYSTEM_RULE_MODIFY_FORBIDDEN");

    const delSys = await apiB.delete(`/api/rules/${sysRule.id}`);
    assert.equal(delSys.status, 403);
    assert.equal(delSys.body.error.code, "SYSTEM_RULE_DELETE_FORBIDDEN");

    // Custom categories & rules isolated across tenants
    const catARes = await apiA.post("/api/categories").send({ name: `Private Cat A ${runTag}` });
    assert.equal(catARes.status, 201);
    const catA = catARes.body.data.category;

    const listCatsB = (await apiB.get("/api/categories")).body.data.categories;
    assert.equal(listCatsB.some((c) => c.id === catA.id), false);

    const ruleARes = await apiA.post("/api/rules").send({
      categoryId: catA.id,
      pattern: `TENANT_A_ONLY_${runTag}`,
      matchType: "CONTAINS",
    });
    assert.equal(ruleARes.status, 201);
    const ruleA = ruleARes.body.data.rule;

    assert.equal((await apiB.get("/api/rules")).body.data.rules.some((r) => r.id === ruleA.id), false);
    assert.equal((await apiB.patch(`/api/rules/${ruleA.id}`).send({ priority: 10 })).status, 404);
    assert.equal((await apiB.delete(`/api/rules/${ruleA.id}`)).status, 404);
    assert.equal(
      (await apiB.post("/api/rules").send({ categoryId: catA.id, pattern: "HIJACK" })).status,
      404
    );

    // Transaction read, edit, manual category, audit history & commit enumeration guards
    assert.equal((await apiB.get(`/api/transactions/${txnA.id}`)).status, 404);
    assert.equal((await apiB.patch(`/api/transactions/${txnA.id}`).send({ notes: "hijack" })).status, 404);
    assert.equal((await apiB.get(`/api/transactions/${txnA.id}/audit`)).status, 404);
    assert.equal((await apiB.get(`/api/transactions/${txnA.id}/reconciliation-audit`)).status, 404);
    assert.equal((await apiB.get(`/api/transactions/${txnA.id}/audit-history`)).status, 404);

    // User B cannot assign User A's private categoryId to User B's transaction
    assert.equal(
      (await apiB.patch(`/api/transactions/${txnB.id}/category`).send({ categoryId: catA.id, allowManualOverride: true })).status,
      404
    );

    // Foreign ID passed into statement commit must return TRANSACTION_IDS_NOT_FOUND (no existence leak)
    const commitEnum = await apiB
      .post(`/api/statements/${dataB.statementId}/commit`)
      .send({ transactionIds: [txnA.id] });
    assert.equal(commitEnum.status, 400);
    assert.equal(commitEnum.body.error.code, "TRANSACTION_IDS_NOT_FOUND");

    // Atomic bulk recategorize rollback when mixed [ownId, foreignId] is passed
    const txnBBefore = await prisma.transaction.findUnique({ where: { id: txnB.id } });
    const bulkMix = await apiB.post("/api/transactions/bulk-recategorize").send({
      transactionIds: [txnB.id, txnA.id],
      mode: "manual",
      categoryId: listCatsB[0].id,
      allowManualOverride: true,
    });
    assert.equal(bulkMix.status, 404);
    const txnBAfter = await prisma.transaction.findUnique({ where: { id: txnB.id } });
    assert.equal(txnBAfter.categoryId, txnBBefore.categoryId);
    assert.equal(txnBAfter.isCategoryManual, txnBBefore.isCategoryManual);

    // Tracker & CSV/XLSX exports show ONLY the caller's transactions
    const trackerB = await apiB.get("/api/transactions");
    assert.equal(trackerB.status, 200);
    assert.equal(trackerB.body.data.transactions.length, 2);
    assert.equal(
      trackerB.body.data.transactions.some((t) => t.id === txnA2.id || t.id === txnA.id),
      false
    );

    const csvExportB = await apiB.get("/api/transactions/export?format=csv");
    assert.equal(csvExportB.status, 200);
    assert.equal(csvExportB.headers["x-export-row-count"], "2");
    assert.equal(csvExportB.text.includes("TENANT A UNIQUE ITEM"), false);

    const xlsxExportB = await apiB
      .get("/api/transactions/export?format=xlsx")
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    assert.equal(xlsxExportB.status, 200);
    const wbB = XLSX.read(xlsxExportB.body, { type: "buffer" });
    const rowsB = XLSX.utils.sheet_to_json(wbB.Sheets.Transactions);
    assert.equal(rowsB.length, 2);
    assert.equal(rowsB.some((r) => String(r.Description).includes("TENANT A UNIQUE ITEM")), false);

    // Reconciliation isolation: User B cannot view, confirm, dismiss, unlink, manual-link, or run User A's matches/statements
    assert.equal((await apiB.get("/api/reconciliation/matches")).body.data.matches.length, 0);
    assert.equal((await apiB.post(`/api/reconciliation/matches/${matchAId}/confirm`).send({})).status, 404);
    assert.equal((await apiB.post(`/api/reconciliation/matches/${matchAId}/dismiss`).send({})).status, 404);
    assert.equal((await apiB.post(`/api/reconciliation/matches/${matchAId}/unlink`).send({})).status, 404);
    assert.equal(
      (await apiB.post("/api/reconciliation/run").send({ statementIds: [dataA.statementId] })).status,
      404
    );
    assert.equal(
      (await apiB.post("/api/reconciliation/run").send({ batchId: dataA.batchId })).status,
      404
    );
    assert.equal(
      (await apiB.post("/api/reconciliation/matches/manual").send({
        primaryTransactionId: txnB.id,
        secondaryTransactionId: txnA2.id,
        matchType: "DUPLICATE",
      })).status,
      404
    );

    // Analytics & reconciliation summary isolate User A's 999.00 expense from User B
    const dashA = (await apiA.get("/api/analytics/dashboard")).body.data;
    const dashB = (await apiB.get("/api/analytics/dashboard")).body.data;
    assert.equal(dashA.primarySummary.totalExpense, "1899.00");
    assert.equal(dashB.primarySummary.totalExpense, "450.00");

    const sumB = (await apiB.get("/api/reconciliation/summary")).body.data;
    assert.equal(sumB.grossSpend, "450.00");
  });

  it("4. keeps unclaimed legacy userId IS NULL records invisible to all registered users", async () => {
    const legacyAcc = await prisma.account.create({
      data: { name: `Legacy Hidden ${runTag}`, accountType: "BANK_ACCOUNT", currency: "INR" },
    });
    legacyAccountIds.add(legacyAcc.id);

    const legacyBatch = await prisma.importBatch.create({
      data: { label: `Legacy Batch ${runTag}`, status: "COMMITTED", totalFiles: 1, processedFiles: 1 },
    });
    legacyBatchIds.add(legacyBatch.id);

    const legacyStmt = await prisma.statement.create({
      data: {
        importBatchId: legacyBatch.id,
        accountId: legacyAcc.id,
        originalFileName: `legacy-${runTag}.csv`,
        storedFilePath: `uploads/legacy-${runTag}.csv`,
        fileHash: crypto.randomUUID().replaceAll("-", "").padEnd(64, "0").slice(0, 64),
        fileSizeBytes: 120,
        mimeType: "text/csv",
        fileFormat: "CSV",
        status: "COMMITTED",
      },
    });

    const legacyCat = await prisma.category.create({
      data: { name: `Legacy Custom ${runTag}`, slug: `legacy-custom-${runTag}`, isSystem: false },
    });
    legacyCategoryIds.add(legacyCat.id);

    const legacyRawRow = await prisma.rawExtractedRow.create({
      data: {
        statementId: legacyStmt.id,
        rowNumber: 1,
        pageNumber: 1,
        sheetName: "",
        rawData: { Description: `LEGACY SECRET TXN ${runTag}` },
        rawText: `LEGACY SECRET TXN ${runTag}`,
        rowFingerprint: crypto.randomUUID().replaceAll("-", "").padEnd(64, "0").slice(0, 64),
        parseStatus: "VALID",
      },
    });

    const legacyTxn = await prisma.transaction.create({
      data: {
        accountId: legacyAcc.id,
        statementId: legacyStmt.id,
        importBatchId: legacyBatch.id,
        rawRowId: legacyRawRow.id,
        transactionDate: new Date("2026-12-01T00:00:00.000Z"),
        description: `LEGACY SECRET TXN ${runTag}`,
        amount: "7777.00",
        signedAmount: "-7777.00",
        currency: "INR",
        direction: "DEBIT",
        transactionType: "DEBIT",
        reviewStatus: "APPROVED",
      },
    });

    for (const api of [apiA, apiB]) {
      const accts = (await api.get("/api/accounts")).body.data.accounts;
      assert.equal(accts.some((a) => a.id === legacyAcc.id), false);

      const cats = (await api.get("/api/categories")).body.data.categories;
      assert.equal(cats.some((c) => c.id === legacyCat.id), false);

      const txns = (await api.get("/api/transactions")).body.data.transactions;
      assert.equal(txns.some((t) => t.id === legacyTxn.id), false);

      assert.equal((await api.get(`/api/transactions/${legacyTxn.id}`)).status, 404);
      assert.equal((await api.get(`/api/statements/${legacyStmt.id}`)).status, 404);
      assert.equal((await api.get(`/api/uploads/${legacyBatch.id}`)).status, 404);
    }
  });
});
