import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import app from "../src/app.js";
import prisma, { disconnectDatabase } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import {
  cleanupTestUser,
  createLazyAuthClient,
  registerTestUser,
} from "./helpers/testAuth.js";

const shortTag = crypto.randomUUID().slice(0, 8);
const createdBatchIds = new Set();
const createdAccountIds = new Set();
const createdFilesOnDisk = new Set();
let suiteAuth;
const api = createLazyAuthClient(app, () => suiteAuth?.accessToken);

describe("Phase 8B Step 0: Statement & Batch Listing Endpoints + Backward Compatibility", () => {
  before(async () => {
    suiteAuth = await registerTestUser("stmtlist");
  });

  after(async () => {
    if (createdBatchIds.size > 0) {
      await prisma.importBatch.deleteMany({
        where: { id: { in: [...createdBatchIds] } },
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

  it("preserves GET /api/uploads 400 MISSING_BATCH_ID and lists paginated batches & statements with metadata", async () => {
    // 1. Preserve Phase 3 contract: GET /api/uploads -> 400 MISSING_BATCH_ID
    const legacyMissing = await api.get("/api/uploads");
    assert.equal(legacyMissing.status, 400);
    assert.equal(legacyMissing.body.error.code, "MISSING_BATCH_ID");

    // 2. Upload 2 batches + link an Account to 1 statement
    const acctRes = await api.post("/api/accounts").send({
      name: `Listing Acct ${shortTag}`,
      accountType: "BANK_ACCOUNT",
      currency: "INR",
    });
    assert.equal(acctRes.status, 201);
    const accountId = acctRes.body.data.account.id;
    createdAccountIds.add(accountId);

    const up1 = await api
      .post("/api/uploads")
      .field("label", `Batch One ${shortTag}`)
      .attach("files", Buffer.from("Date,Description,Amount,Currency\n2026-12-01,LIST ONE,-10.00,INR", "utf8"), {
        filename: `p8b-list1-${shortTag}.csv`,
        contentType: "text/csv",
      });
    assert.equal(up1.status, 201);
    createdBatchIds.add(up1.body.data.batchId);
    createdFilesOnDisk.add(path.resolve(env.uploadDir, up1.body.data.files[0].statement.storedFileName));
    const stmt1Id = up1.body.data.files[0].statement.id;

    const up2 = await api
      .post("/api/uploads")
      .field("label", `Batch Two ${shortTag}`)
      .attach("files", Buffer.from("Date,Description,Amount,Currency\n2026-12-02,LIST TWO,-20.00,INR", "utf8"), {
        filename: `p8b-list2-${shortTag}.csv`,
        contentType: "text/csv",
      });
    assert.equal(up2.status, 201);
    createdBatchIds.add(up2.body.data.batchId);
    createdFilesOnDisk.add(path.resolve(env.uploadDir, up2.body.data.files[0].statement.storedFileName));
    const stmt2Id = up2.body.data.files[0].statement.id;

    await api.post(`/api/statements/${stmt1Id}/extract`).send({});
    await api.post(`/api/statements/${stmt1Id}/normalize`).send({});
    await api.post(`/api/accounts/${accountId}/assign-statement`).send({ statementId: stmt1Id });

    // 3. Test GET /api/uploads/batches pagination & metadata
    const batchesPage1 = await api.get("/api/uploads/batches?page=1&limit=1");
    assert.equal(batchesPage1.status, 200);
    assert.equal(batchesPage1.body.data.pagination.page, 1);
    assert.equal(batchesPage1.body.data.pagination.limit, 1);
    assert.equal(batchesPage1.body.data.pagination.total, 2);
    assert.equal(batchesPage1.body.data.pagination.totalPages, 2);
    assert.equal(batchesPage1.body.data.batches.length, 1);

    const batchesAll = await api.get("/api/uploads/batches?page=1&limit=10");
    assert.equal(batchesAll.status, 200);
    const b1 = batchesAll.body.data.batches.find((b) => b.id === up1.body.data.batchId);
    assert.ok(b1);
    assert.equal(b1.statements[0].account.id, accountId);

    // 4. Test GET /api/statements pagination, filters, importBatch & account metadata
    const stmtsAll = await api.get("/api/statements?page=1&limit=10");
    assert.equal(stmtsAll.status, 200);
    assert.equal(stmtsAll.body.data.pagination.total, 2);
    const s1 = stmtsAll.body.data.statements.find((s) => s.id === stmt1Id);
    const s2 = stmtsAll.body.data.statements.find((s) => s.id === stmt2Id);
    assert.equal(s1.account.name, `Listing Acct ${shortTag}`);
    assert.equal(s1.importBatch.label, `Batch One ${shortTag}`);
    assert.equal(s1.hasNormalized, true);
    assert.equal(s1.transactionCount, 1);
    assert.equal(s2.hasNormalized, false);

    const filteredStmts = await api.get(`/api/statements?accountId=${accountId}&status=PREVIEW_READY`);
    assert.equal(filteredStmts.status, 200);
    assert.equal(filteredStmts.body.data.statements.length, 1);
    assert.equal(filteredStmts.body.data.statements[0].id, stmt1Id);
  });
});
