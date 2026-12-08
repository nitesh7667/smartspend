import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import app from "../src/app.js";
import prisma, { disconnectDatabase } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import {
  cleanupTestUser,
  createLazyAuthClient,
  registerTestUser,
} from "./helpers/testAuth.js";

const runTag = crypto.randomUUID();
const createdBatchIds = new Set();
const createdFilesOnDisk = new Set();
let suiteAuth;
const api = createLazyAuthClient(app, () => suiteAuth?.accessToken);

async function uploadCsv(csvBufferOrString, filename, extraFields = {}) {
  const buf = Buffer.isBuffer(csvBufferOrString)
    ? csvBufferOrString
    : Buffer.from(csvBufferOrString, "utf8");

  let req = api.post("/api/uploads");
  for (const [k, v] of Object.entries(extraFields)) {
    req = req.field(k, v);
  }
  req = req.attach("files", buf, { filename, contentType: "text/csv" });

  const res = await req;
  if (res.status === 201 && res.body?.data?.batchId) {
    createdBatchIds.add(res.body.data.batchId);
    for (const item of res.body.data.files || []) {
      if (item.statement?.storedFileName) {
        createdFilesOnDisk.add(path.join(env.uploadDir, item.statement.storedFileName));
      }
    }
  }
  return res;
}

describe("Phase 4 — CSV Statement Identification & Extraction", () => {
  before(async () => {
    await fsp.mkdir(env.uploadDir, { recursive: true });
    suiteAuth = await registerTestUser("csv");
  });

  after(async () => {
    if (createdBatchIds.size > 0) {
      await prisma.importBatch.deleteMany({
        where: { id: { in: [...createdBatchIds] } },
      });
    }
    await cleanupTestUser(suiteAuth?.userId);
    for (const filePath of createdFilesOnDisk) {
      try {
        await fsp.unlink(filePath);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
    await disconnectDatabase();
  });

  it("1. extracts a standard bank CSV, identifies BANK_STATEMENT, and persists immutable RawExtractedRow records", async () => {
    const csv = [
      "Date,Description,Withdrawal,Deposit,Balance",
      `01/12/2026,UPI SWIGGY ORDER ${runTag},450.00,,19550.00`,
      `02/12/2026,NEFT SALARY CREDIT ${runTag},,50000.00,69550.00`,
    ].join("\n");

    const upRes = await uploadCsv(csv, "axis_bank_dec.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.success, true);
    assert.equal(extRes.body.data.idempotent, false);

    const stmt = extRes.body.data.statement;
    assert.equal(stmt.statementType, "BANK_STATEMENT");
    assert.equal(stmt.detectedProfile, "bank_csv_split_debit_credit");
    assert.equal(stmt.dbStatus, "PREVIEW_READY");
    assert.equal(stmt.processingStatus, "COMPLETED");
    assert.equal(stmt.totalRows, 2);
    assert.equal(stmt.parsedRows, 2);
    assert.equal(stmt.errorRows, 0);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    assert.equal(rowsRes.status, 200);
    assert.equal(rowsRes.body.data.rows.length, 2);
    assert.equal(rowsRes.body.data.rows[0].rowNumber, 2);
    assert.equal(rowsRes.body.data.rows[0].rawData.Date, "01/12/2026");
    assert.equal(rowsRes.body.data.rows[0].rawData.Withdrawal, "450.00");
    assert.equal(rowsRes.body.data.rows[0].parseStatus, "VALID");
  });

  it("2. extracts a credit card CSV and identifies CREDIT_CARD_STATEMENT", async () => {
    const csv = [
      "Txn Date,Card Number,Particulars,Amount,Dr/Cr,Reference",
      `2026-12-03,XXXX-XXXX-XXXX-4321,NETFLIX SUBSCRIPTION ${runTag},649.00,Dr,REF9001`,
      `2026-12-04,XXXX-XXXX-XXXX-4321,CREDIT CARD PAYMENT ${runTag},15000.00,Cr,REF9002`,
    ].join("\n");

    const upRes = await uploadCsv(csv, "sbi_credit_card.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.statementType, "CREDIT_CARD_STATEMENT");
    assert.equal(extRes.body.data.statement.detectedProfile, "credit_card_csv_amount_with_direction");
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED");
  });

  it("3. extracts a payment gateway CSV and identifies PAYMENT_EXPORT", async () => {
    const csv = [
      "Created At,Payment ID,Merchant,Gross Amount,Fee,Currency,Status",
      `2026-12-05T10:15:00Z,pay_rzp_${runTag},RAZORPAY MERCHANT,1200.00,24.00,INR,captured`,
    ].join("\n");

    const upRes = await uploadCsv(csv, "gateway_settlement.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.statementType, "PAYMENT_EXPORT");
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED");
  });

  it("4. extracts UTF-8 BOM CSV without polluting the first header name", async () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const body = Buffer.from(
      `Date,Narration,Debit Amount,Credit Amount\n05-Dec-2026,AMAZON PAY ${runTag},₹1299.00,\n`,
      "utf8"
    );

    const upRes = await uploadCsv(Buffer.concat([bom, body]), "bom_statement.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.deepEqual(extRes.body.data.statement.extractionMeta.detectedHeaders, [
      "Date",
      "Narration",
      "Debit Amount",
      "Credit Amount",
    ]);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    assert.equal(rowsRes.body.data.rows[0].rawData.Date, "05-Dec-2026");
    assert.equal(rowsRes.body.data.rows[0].rawData["Debit Amount"], "₹1299.00");
  });

  it("5. preserves quoted descriptions containing commas and escaped quotes", async () => {
    const csv = [
      "Transaction Date,Narration,Amount,Dr/Cr",
      `2026-12-01,"UBER TRIP, BANGALORE ""AIRPORT"" ${runTag}",540.50,Dr`,
    ].join("\n");

    const upRes = await uploadCsv(csv, "quoted_commas.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    assert.equal(
      rowsRes.body.data.rows[0].rawData.Narration,
      `UBER TRIP, BANGALORE "AIRPORT" ${runTag}`
    );
  });

  it("6. preserves multiline quoted descriptions intact in rawData", async () => {
    const csv = [
      "Date,Description,Debit,Credit",
      `01/12/2026,"NEFT TRANSFER\nTO LANDLORD\nRENT ${runTag}",25000.00,`,
      `02/12/2026,COFFEE SHOP ${runTag},180.00,`,
    ].join("\n");

    const upRes = await uploadCsv(csv, "multiline_desc.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.totalRows, 2);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    assert.equal(
      rowsRes.body.data.rows[0].rawData.Description,
      `NEFT TRANSFER\nTO LANDLORD\nRENT ${runTag}`
    );
    assert.equal(rowsRes.body.data.rows[1].rawData.Description, `COFFEE SHOP ${runTag}`);
  });

  it("7. handles missing optional description column with WARNING status rather than discarding row", async () => {
    const csv = [
      "Date,Amount,Dr/Cr",
      `2026-12-02,999.00,Dr`,
      `2026-12-03,250.00,Dr`,
    ].join("\n");

    // Make content unique per test run using a comment/header line above
    const uniqueCsv = `Account Ref: ${runTag}\n${csv}`;
    const upRes = await uploadCsv(uniqueCsv, "missing_optional.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");

    const rowsRes = await api.get(
      `/api/statements/${statementId}/raw-rows?status=WARNING`
    );
    assert.equal(rowsRes.body.data.rows.length, 2);
    assert.equal(rowsRes.body.data.rows[0].validationIssues[0].code, "MISSING_DESCRIPTION_COLUMN");
  });

  it("8. flags missing required transaction info as ERROR while preserving raw data", async () => {
    const csv = [
      "Date,Description,Debit,Credit",
      `01/12/2026,VALID PURCHASE ${runTag},500.00,`,
      `,MISSING DATE ROW ${runTag},300.00,`,
      `03/12/2026,BAD AMOUNT ROW ${runTag},NOT_A_NUMBER,`,
    ].join("\n");

    const upRes = await uploadCsv(csv, "missing_required.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");
    assert.equal(extRes.body.data.statement.parsedRows, 1);
    assert.equal(extRes.body.data.statement.errorRows, 2);

    const errRowsRes = await api.get(
      `/api/statements/${statementId}/raw-rows?status=ERROR`
    );
    assert.equal(errRowsRes.body.data.rows.length, 2);
    assert.equal(errRowsRes.body.data.rows[0].rawData.Description, `MISSING DATE ROW ${runTag}`);
    assert.equal(errRowsRes.body.data.rows[1].rawData.Debit, "NOT_A_NUMBER");
  });

  it("9. handles header-only CSV with warning and empty CSV file on disk as FAILED", async () => {
    const headerOnlyCsv = `Date,Description,Amount\n`;
    // Add a unique pre-header metadata line so SHA-256 is unique per run while 0 transaction rows exist
    const uniqueHeaderOnly = `Statement Ref: ${runTag}\nDate,Description,Amount\n`;
    const upRes = await uploadCsv(uniqueHeaderOnly, "header_only.csv");
    assert.equal(upRes.status, 201);
    const headerOnlyId = upRes.body.data.files[0].statement.id;

    const extHeaderOnly = await api.post(`/api/statements/${headerOnlyId}/extract`);
    assert.equal(extHeaderOnly.status, 200);
    assert.equal(extHeaderOnly.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");
    assert.equal(extHeaderOnly.body.data.statement.parsedRows, 0);

    // Also verify true empty CSV file reaches FAILED state cleanly
    const validForUpload = `Date,Description,Amount\n2026-12-01,TEMP ${runTag},10\n`;
    const upEmptyRes = await uploadCsv(validForUpload, "empty_target.csv");
    assert.equal(upEmptyRes.status, 201);
    const emptyStmt = upEmptyRes.body.data.files[0].statement;
    await fsp.writeFile(path.join(env.uploadDir, emptyStmt.storedFileName), "", "utf8");

    const extEmptyRes = await api.post(`/api/statements/${emptyStmt.id}/extract`);
    assert.equal(extEmptyRes.status, 422);
    assert.equal(extEmptyRes.body.error.code, "EMPTY_CSV");

    const statusRes = await api.get(`/api/statements/${emptyStmt.id}`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.processingStatus, "FAILED");
  });

  it("10. fails gracefully on malformed CSV (unclosed quote) and sets status to FAILED", async () => {
    const malformedCsv = [
      "Date,Description,Amount",
      `2026-12-01,"UNCLOSED QUOTE ${runTag},450.00`,
    ].join("\n");

    const upRes = await uploadCsv(malformedCsv, "malformed.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "MALFORMED_CSV");

    const statusRes = await api.get(`/api/statements/${statementId}`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.dbStatus, "FAILED");
    assert.equal(statusRes.body.data.processingStatus, "FAILED");
  });

  it("11. preserves pre-header metadata and footer summary rows as SKIPPED_SUMMARY", async () => {
    const csvWithMetaAndFooter = [
      "HDFC BANK LIMITED - STATEMENT",
      `Account Number: XXXX9876 (${runTag})`,
      "Date,Narration,Withdrawal,Deposit,Balance",
      ",Opening Balance,,,10000.00",
      `01/12/2026,SWIGGY ${runTag},500.00,,9500.00`,
      ",Closing Balance,,,9500.00",
      "Total Debit,500.00,,,",
    ].join("\n");

    const upRes = await uploadCsv(csvWithMetaAndFooter, "hdfc_meta_footer.csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.parsedRows, 1);
    assert.equal(extRes.body.data.statement.skippedRows, 5);
    assert.equal(extRes.body.data.statement.totalRows, 6);

    const skippedRes = await api.get(
      `/api/statements/${statementId}/raw-rows?status=SKIPPED_SUMMARY`
    );
    assert.equal(skippedRes.body.data.rows.length, 5);

    const validRes = await api.get(
      `/api/statements/${statementId}/raw-rows?status=VALID`
    );
    assert.equal(validRes.body.data.rows.length, 1);
    assert.equal(validRes.body.data.rows[0].rawData.Narration, `SWIGGY ${runTag}`);
  });

  it("12. enforces idempotency on repeated processing and preserves immutable raw rows", async () => {
    const csv = [
      "Date,Description,Amount,Dr/Cr",
      `2026-12-06,IDEMPOTENT TEST ${runTag},750.00,Dr`,
    ].join("\n");

    const upRes = await uploadCsv(csv, "idempotent_extract.csv");
    assert.equal(upRes.status, 201);
    const batchId = upRes.body.data.batchId;
    const statementId = upRes.body.data.files[0].statement.id;

    // First extraction via batch endpoint
    const firstBatchExt = await api.post(`/api/uploads/${batchId}/extract`);
    assert.equal(firstBatchExt.status, 200);
    assert.equal(firstBatchExt.body.data.results[0].idempotent, false);

    const rowsAfterFirst = await prisma.rawExtractedRow.findMany({
      where: { statementId },
      orderBy: { rowNumber: "asc" },
    });
    assert.equal(rowsAfterFirst.length, 1);

    // Second extraction via statement endpoint must be idempotent
    const secondExt = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(secondExt.status, 200);
    assert.equal(secondExt.body.data.idempotent, true);

    const rowsAfterSecond = await prisma.rawExtractedRow.findMany({
      where: { statementId },
      orderBy: { rowNumber: "asc" },
    });
    assert.equal(rowsAfterSecond.length, 1);
    assert.equal(rowsAfterSecond[0].id, rowsAfterFirst[0].id);
  });
});
