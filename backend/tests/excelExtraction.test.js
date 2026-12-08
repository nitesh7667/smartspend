import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import * as XLSX from "xlsx";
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

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const XLS_MIME = "application/vnd.ms-excel";

function buildWorkbookBuffer(sheetsSpec, bookType = "xlsx") {
  const wb = XLSX.utils.book_new();
  for (const spec of sheetsSpec) {
    const ws = XLSX.utils.aoa_to_sheet(spec.rows);
    if (spec.merges) {
      ws["!merges"] = spec.merges;
    }
    if (typeof spec.customize === "function") {
      spec.customize(ws);
    }
    XLSX.utils.book_append_sheet(wb, ws, spec.name);
  }
  return XLSX.write(wb, { type: "buffer", bookType });
}

async function uploadExcel(buffer, filename, mimeType) {
  const res = await api
    .post("/api/uploads")
    .attach("files", buffer, { filename, contentType: mimeType });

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

describe("Phase 4B — Excel Statement Extraction (.xls & .xlsx)", () => {
  before(async () => {
    await fsp.mkdir(env.uploadDir, { recursive: true });
    suiteAuth = await registerTestUser("excel");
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

  it("1. extracts a standard XLSX bank statement and persists RawExtractedRow with sheetName", async () => {
    const buf = buildWorkbookBuffer(
      [
        {
          name: "OpTransactionHistory",
          rows: [
            ["Value Date", "Transaction Remarks", "Withdrawal Amount (INR)", "Deposit Amount (INR)", "Balance (INR)"],
            ["01/12/2026", `UPI SWIGGY ${runTag}`, "450.00", "", "19550.00"],
            ["02/12/2026", `SALARY CREDIT ${runTag}`, "", "50000.00", "69550.00"],
          ],
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(buf, "icici_bank_dec.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.fileFormat, "XLSX");
    assert.equal(extRes.body.data.statement.statementType, "BANK_STATEMENT");
    assert.equal(extRes.body.data.statement.detectedProfile, "bank_xlsx_split_debit_credit");
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED");
    assert.equal(extRes.body.data.statement.parsedRows, 2);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    assert.equal(rowsRes.status, 200);
    assert.equal(rowsRes.body.data.rows.length, 2);
    assert.equal(rowsRes.body.data.rows[0].sheetName, "OpTransactionHistory");
    assert.equal(rowsRes.body.data.rows[0].rowNumber, 2);
    assert.equal(rowsRes.body.data.rows[0].rawData["Transaction Remarks"], `UPI SWIGGY ${runTag}`);
  });

  it("2. extracts a legacy binary XLS (BIFF8/OLE2) statement", async () => {
    const buf = buildWorkbookBuffer(
      [
        {
          name: "Sheet1",
          rows: [
            ["Txn Date", "Narration", "Debit", "Credit"],
            ["03/12/2026", `LEGACY XLS TXN ${runTag}`, 1200, ""],
          ],
        },
      ],
      "xls"
    );

    const upRes = await uploadExcel(buf, "axis_legacy.xls", XLS_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.fileFormat, "XLS");
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED");
    assert.equal(extRes.body.data.statement.parsedRows, 1);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    assert.equal(rowsRes.body.data.rows[0].sheetName, "Sheet1");
    assert.equal(rowsRes.body.data.rows[0].rawData.Narration, `LEGACY XLS TXN ${runTag}`);
  });

  it("3. extracts multiple worksheets while preserving each worksheet name and row number", async () => {
    const buf = buildWorkbookBuffer(
      [
        {
          name: "Overview",
          rows: [
            ["ICICI Multi-Account Export", runTag],
            ["Customer Name", "Test User"],
          ],
        },
        {
          name: "Savings_Account",
          rows: [
            ["Date", "Description", "Withdrawal", "Deposit"],
            ["04/12/2026", `GROCERIES ${runTag}`, "850.00", ""],
          ],
        },
        {
          name: "Credit_Card",
          rows: [
            ["Txn Date", "Particulars", "Amount", "Dr/Cr"],
            ["05/12/2026", `NETFLIX ${runTag}`, "649.00", "Dr"],
          ],
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(buf, "multi_sheet.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");
    assert.equal(extRes.body.data.statement.parsedRows, 2);
    assert.equal(extRes.body.data.statement.skippedRows, 2);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    const rows = rowsRes.body.data.rows;
    assert.equal(rows.length, 4);

    const savingsRow = rows.find((r) => r.sheetName === "Savings_Account");
    const cardRow = rows.find((r) => r.sheetName === "Credit_Card");
    assert.equal(savingsRow.rowNumber, 2);
    assert.equal(cardRow.rowNumber, 2);
    assert.equal(savingsRow.parseStatus, "VALID");
    assert.equal(cardRow.parseStatus, "VALID");
  });

  it("4. handles an empty worksheet gracefully with EMPTY_WORKSHEET warning", async () => {
    const buf = buildWorkbookBuffer(
      [
        { name: "BlankSheet", rows: [] },
        {
          name: "Transactions",
          rows: [
            ["Date", "Description", "Amount"],
            ["06/12/2026", `BOOKSTORE ${runTag}`, "499.00"],
          ],
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(buf, "with_empty_sheet.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");
    assert.equal(extRes.body.data.statement.parsedRows, 1);

    const warnings = extRes.body.data.statement.extractionMeta.warnings;
    assert.ok(warnings.some((w) => w.code === "EMPTY_WORKSHEET" && w.sheetName === "BlankSheet"));
  });

  it("5. flags missing optional description column with WARNING without discarding rows", async () => {
    const buf = buildWorkbookBuffer(
      [
        {
          name: "Txns",
          rows: [
            [`Account: ${runTag}`],
            ["Date", "Amount", "Dr/Cr"],
            ["06/12/2026", "320.00", "Dr"],
          ],
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(buf, "missing_optional_excel.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");

    const warnRes = await api.get(
      `/api/statements/${statementId}/raw-rows?status=WARNING`
    );
    assert.equal(warnRes.body.data.rows.length, 1);
    assert.equal(warnRes.body.data.rows[0].validationIssues[0].code, "MISSING_DESCRIPTION_COLUMN");
  });

  it("6. flags missing required amount column on rows as ERROR while preserving raw data", async () => {
    const buf = buildWorkbookBuffer(
      [
        {
          name: "Txns",
          rows: [
            ["Date", "Description", "Reference"],
            ["06/12/2026", `NO AMOUNT COL ${runTag}`, "REF100"],
          ],
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(buf, "missing_required_excel.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");
    assert.equal(extRes.body.data.statement.errorRows, 1);

    const errRes = await api.get(
      `/api/statements/${statementId}/raw-rows?status=ERROR`
    );
    assert.equal(errRes.body.data.rows.length, 1);
    assert.equal(errRes.body.data.rows[0].rawData.Description, `NO AMOUNT COL ${runTag}`);
    assert.equal(errRes.body.data.rows[0].validationIssues[0].code, "MISSING_AMOUNT_COLUMN");
  });

  it("7 & 8. preserves numeric, unformatted date, and formatted date/currency cells accurately", async () => {
    const buf = buildWorkbookBuffer(
      [
        {
          name: "FormattedCells",
          rows: [
            ["Transaction Date", "Description", "Amount"],
            [new Date(Date.UTC(2026, 11, 5)), `FORMATTED CELL ${runTag}`, 2450.75],
            [new Date(Date.UTC(2026, 11, 6)), `UNFORMATTED NUM ${runTag}`, 99],
          ],
          customize: (ws) => {
            ws["A2"].z = "dd-mmm-yyyy";
            ws["C2"].z = "#,##0.00";
          },
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(buf, "formatted_cells.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED");
    assert.equal(extRes.body.data.statement.parsedRows, 2);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    const row1 = rowsRes.body.data.rows[0];
    const row2 = rowsRes.body.data.rows[1];

    assert.equal(row1.rawData["Transaction Date"], "05-Dec-2026");
    assert.equal(row1.rawData.Amount, "2,450.75");
    assert.equal(row1.rawData._rawCellValues.Amount.rawValue, 2450.75);
    assert.equal(row1.rawData._rawCellValues["Transaction Date"].type, "date");
    assert.equal(row2.rawData.Amount, "99");
  });

  it("9. preserves merged header banners, pre-header metadata, and footer summary rows as SKIPPED_SUMMARY", async () => {
    const buf = buildWorkbookBuffer(
      [
        {
          name: "BankStatement",
          rows: [
            ["ICICI BANK STATEMENT", null, null, null, null],
            [`Account: XXXX7788 (${runTag})`, null, null, null, null],
            [],
            ["Date", "Narration", "Withdrawal", "Deposit", "Balance"],
            ["", "Opening Balance", "", "", "10000.00"],
            ["06/12/2026", `AMAZON SHOPPING ${runTag}`, "1500.00", "", "8500.00"],
            ["", "Closing Balance", "", "", "8500.00"],
            ["Total", "", "1500.00", "0.00", ""],
          ],
          merges: [{ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }],
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(buf, "merged_meta_footer.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.parsedRows, 1);
    assert.equal(extRes.body.data.statement.skippedRows, 5);
    assert.equal(extRes.body.data.statement.extractionMeta.headerRowNumber, 4);

    const validRes = await api.get(
      `/api/statements/${statementId}/raw-rows?status=VALID`
    );
    assert.equal(validRes.body.data.rows.length, 1);
    assert.equal(validRes.body.data.rows[0].rowNumber, 6);
    assert.equal(validRes.body.data.rows[0].rawData.Narration, `AMAZON SHOPPING ${runTag}`);
  });

  it("10. fails gracefully on malformed XLSX workbook and sets status to FAILED", async () => {
    const validBuf = buildWorkbookBuffer(
      [
        {
          name: "Sheet1",
          rows: [
            ["Date", "Description", "Amount"],
            ["06/12/2026", `TRUNCATED_${runTag}`, "100"],
          ],
        },
      ],
      "xlsx"
    );
    // Truncate valid XLSX so it keeps the PK header but has corrupt/incomplete ZIP structure
    const corruptZip = validBuf.subarray(0, 64);

    const upRes = await uploadExcel(corruptZip, "corrupt_workbook.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "MALFORMED_WORKBOOK");

    const statusRes = await api.get(`/api/statements/${statementId}`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.processingStatus, "FAILED");
  });

  it("11. fails cleanly on unsupported workbook layout with no recognizable transaction headers", async () => {
    const nonStatementBuf = buildWorkbookBuffer(
      [
        {
          name: "Directory",
          rows: [
            ["Employee", "Department", "Extension"],
            [`Alice ${runTag}`, "Engineering", "101"],
          ],
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(nonStatementBuf, "not_a_statement.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "UNSUPPORTED_WORKBOOK");

    const statusRes = await api.get(`/api/statements/${statementId}`);
    assert.equal(statusRes.body.data.processingStatus, "FAILED");
  });

  it("12. enforces idempotency on repeated Excel extraction", async () => {
    const buf = buildWorkbookBuffer(
      [
        {
          name: "Ledger",
          rows: [
            ["Date", "Description", "Debit", "Credit"],
            ["06/12/2026", `IDEMPOTENT EXCEL ${runTag}`, "400.00", ""],
          ],
        },
      ],
      "xlsx"
    );

    const upRes = await uploadExcel(buf, "idempotent_excel.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const first = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(first.status, 200);
    assert.equal(first.body.data.idempotent, false);

    const rowsFirst = await prisma.rawExtractedRow.findMany({ where: { statementId } });
    assert.equal(rowsFirst.length, 1);

    const second = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(second.status, 200);
    assert.equal(second.body.data.idempotent, true);

    const rowsSecond = await prisma.rawExtractedRow.findMany({ where: { statementId } });
    assert.equal(rowsSecond.length, 1);
    assert.equal(rowsSecond[0].id, rowsFirst[0].id);
  });
});
