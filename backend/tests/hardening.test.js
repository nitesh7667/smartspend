import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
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

/**
 * Minimal standard ZIP builder using Node zlib so we can test genuine
 * Central Directory limits (entry floods and high-ratio/oversized archives).
 */
function buildSyntheticZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const compressedBuf = entry.compress ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = entry.compress ? 8 : 0;
    const crc = zlib.crc32(rawBuf) >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressedBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, compressedBuf);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressedBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeMinimalXlsx(sheetXml, sheetName = "Sheet1") {
  return buildSyntheticZipBuffer([
    {
      name: "[Content_Types].xml",
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
      compress: true,
    },
    {
      name: "_rels/.rels",
      data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      compress: true,
    },
    {
      name: "xl/workbook.xml",
      data: `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      compress: true,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      compress: true,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: sheetXml,
      compress: true,
    },
  ]);
}

async function uploadFile(buffer, filename, mimeType) {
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

describe("Phase 4B — Excel & Extraction Security Hardening", () => {
  before(async () => {
    await fsp.mkdir(env.uploadDir, { recursive: true });
    suiteAuth = await registerTestUser("hardening");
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

  it("1. rejects XLSX ZIP bomb exceeding uncompressed size / compression ratio limit", async () => {
    // 2 MB of zeros compresses to ~2 KB (> 1000:1 ratio) and catches ZIP_BOMB_DETECTED
    const payload = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const bombZip = buildSyntheticZipBuffer([
      { name: `xl/sharedStrings_${runTag}.xml`, data: payload, compress: true },
    ]);

    const upRes = await uploadFile(bombZip, "zip_bomb.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "ZIP_BOMB_DETECTED");

    const statusRes = await api.get(`/api/statements/${statementId}`);
    assert.equal(statusRes.body.data.processingStatus, "FAILED");
  });

  it("2. rejects XLSX archive exceeding maximum ZIP entry count", async () => {
    const entries = [];
    for (let i = 0; i < env.excelLimits.maxZipEntries + 5; i += 1) {
      entries.push({ name: `part_${runTag}_${i}.xml`, data: "<a/>", compress: false });
    }
    const floodZip = buildSyntheticZipBuffer(entries);

    const upRes = await uploadFile(floodZip, "entry_flood.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "ZIP_ENTRY_LIMIT_EXCEEDED");
  });

  it("3. handles/rejects forged A1:XFD1048576 dimension without iterating sparse grid", async () => {
    // Part A: Full HTTP flow with forged <dimension ref="A1:XFD1048576"/> and a cell at XFD1
    const forgedXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:XFD1048576"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Description</t></is></c><c r="XFD1" t="inlineStr"><is><t>${runTag}</t></is></c></row></sheetData></worksheet>`;
    const buf = makeMinimalXlsx(forgedXml, "ForgedDim");

    const upRes = await uploadFile(buf, "forged_dimension.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "WORKSHEET_LIMIT_EXCEEDED");

    // Part B: Verify extractSheetGrid rejects a raw sheet object whose !ref is A1:XFD1048576 in O(1)
    const { extractSheetGrid } = await import("../src/parsers/excel.parser.js");
    assert.throws(
      () =>
        extractSheetGrid(
          { "!ref": "A1:XFD1048576", A1: { t: "s", v: "Date" } },
          "ForgedDirect",
          env.excelLimits
        ),
      (err) => err?.code === "WORKSHEET_LIMIT_EXCEEDED"
    );
  });

  it("4. rejects sparse cells placed beyond row (>50000) and column (>100) limits", async () => {
    // Case A: Column beyond 100 (DV1 = col 126)
    const sparseColXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C2"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="DV1" t="inlineStr"><is><t>${runTag}</t></is></c></row></sheetData></worksheet>`;
    const upCol = await uploadFile(makeMinimalXlsx(sparseColXml, "SparseCol"), "sparse_col.xlsx", XLSX_MIME);
    assert.equal(upCol.status, 201);
    const extCol = await api.post(`/api/statements/${upCol.body.data.files[0].statement.id}/extract`);
    assert.equal(extCol.status, 422);
    assert.equal(extCol.body.error.code, "WORKSHEET_LIMIT_EXCEEDED");

    // Case B: Row beyond 50000 (A50001)
    const sparseRowXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C2"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c></row><row r="50001"><c r="A50001" t="inlineStr"><is><t>${runTag}</t></is></c></row></sheetData></worksheet>`;
    const upRow = await uploadFile(makeMinimalXlsx(sparseRowXml, "SparseRow"), "sparse_row.xlsx", XLSX_MIME);
    assert.equal(upRow.status, 201);
    const extRow = await api.post(`/api/statements/${upRow.body.data.files[0].statement.id}/extract`);
    assert.equal(extRow.status, 422);
    assert.equal(extRow.body.error.code, "WORKSHEET_LIMIT_EXCEEDED");
  });

  it("5. rejects workbook exceeding maximum worksheet count (> 20)", async () => {
    const wb = XLSX.utils.book_new();
    for (let i = 1; i <= env.excelLimits.maxSheets + 1; i += 1) {
      const ws = XLSX.utils.aoa_to_sheet([
        ["Date", "Description", "Amount"],
        ["06/12/2026", `SHEET ${i} ${runTag}`, "10.00"],
      ]);
      XLSX.utils.book_append_sheet(wb, ws, `Sheet_${i}`);
    }
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    const upRes = await uploadFile(buf, "too_many_sheets.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "WORKSHEET_LIMIT_EXCEEDED");
  });

  it("6. rejects worksheet containing horizontal merge span exceeding limit (> 100)", async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      [`WIDE BANNER ${runTag}`],
      ["Date", "Description", "Amount"],
      ["06/12/2026", "ITEM", "50.00"],
    ]);
    ws["!merges"] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: env.excelLimits.maxMergeSpan + 5 } }];
    XLSX.utils.book_append_sheet(wb, ws, "WideMerge");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    const upRes = await uploadFile(buf, "wide_merge.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "WORKSHEET_LIMIT_EXCEEDED");
  });

  it("7. recovers Statement and ImportBatch from PROCESSING to FAILED when final persistence fails, and allows retry", async () => {
    const csv = Buffer.from(
      `Date,Description,Amount\n2026-12-06,TX FAIL RECOVERY ${runTag},500.00\n`,
      "utf8"
    );
    const upRes = await uploadFile(csv, "tx_fail_recovery.csv", "text/csv");
    assert.equal(upRes.status, 201);
    const batchId = upRes.body.data.batchId;
    const statementId = upRes.body.data.files[0].statement.id;

    const originalTransaction = prisma.$transaction.bind(prisma);
    let txCalls = 0;
    // Call 1 = atomic PROCESSING claim (let succeed), Call 2 = final RawExtractedRow write (fail!)
    prisma.$transaction = async (fn, ...rest) => {
      txCalls += 1;
      if (txCalls === 2) {
        throw new Error("Simulated final persistence crash");
      }
      return originalTransaction(fn, ...rest);
    };

    try {
      const failRes = await api.post(`/api/statements/${statementId}/extract`);
      assert.equal(failRes.status, 500);
      assert.equal(failRes.body.error.code, "PERSISTENCE_FAILED");
    } finally {
      prisma.$transaction = originalTransaction;
    }

    // Verify neither Statement nor ImportBatch is stuck at PROCESSING, and 0 partial rows exist
    const stmtAfterFail = await prisma.statement.findUnique({ where: { id: statementId } });
    const batchAfterFail = await prisma.importBatch.findUnique({ where: { id: batchId } });
    const rawCountAfterFail = await prisma.rawExtractedRow.count({ where: { statementId } });

    assert.equal(stmtAfterFail.status, "FAILED");
    assert.equal(batchAfterFail.status, "FAILED");
    assert.equal(rawCountAfterFail, 0);

    // Retry must now succeed cleanly
    const retryRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.data.statement.dbStatus, "PREVIEW_READY");
    assert.equal(retryRes.body.data.statement.parsedRows, 1);
  });

  it("8. safely escapes NUL (\\u0000) bytes in CSV cells past 4096 bytes and flags row ERROR", async () => {
    const padding = "P".repeat(4200);
    const csv = Buffer.from(
      `Date,Description,Amount\n2026-12-06,"CLEAN ROW ${padding} ${runTag}",100.00\n2026-12-06,"BAD\u0000NUL ${runTag}",250.00\n`,
      "utf8"
    );

    const upRes = await uploadFile(csv, "nul_byte_csv.csv", "text/csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");
    assert.equal(extRes.body.data.statement.parsedRows, 1);
    assert.equal(extRes.body.data.statement.errorRows, 1);

    const errRows = await api.get(`/api/statements/${statementId}/raw-rows?status=ERROR`);
    assert.equal(errRows.body.data.rows.length, 1);
    assert.equal(errRows.body.data.rows[0].rawData.Description, `BAD\\u0000NUL ${runTag}`);
    assert.equal(
      errRows.body.data.rows[0].validationIssues[0].code,
      "INVALID_NUL_BYTE_CHARACTER"
    );
  });

  it("9. safely escapes NUL (\\u0000) bytes in Excel cells without crashing PostgreSQL", async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ["Date", "Description", "Amount"],
      ["06/12/2026", `EXCEL\u0000NUL ${runTag}`, "300.00"],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, "NulSheet");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    const upRes = await uploadFile(buf, "nul_byte_excel.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");
    assert.equal(extRes.body.data.statement.errorRows, 1);

    const errRows = await api.get(`/api/statements/${statementId}/raw-rows?status=ERROR`);
    assert.equal(errRows.body.data.rows.length, 1);
    assert.equal(errRows.body.data.rows[0].rawData.Description, `EXCEL\\u0000NUL ${runTag}`);
    assert.equal(
      errRows.body.data.rows[0].validationIssues[0].code,
      "INVALID_NUL_BYTE_CHARACTER"
    );
  });

  it("10. handles concurrent extraction requests safely via atomic PROCESSING claim", async () => {
    const csv = Buffer.from(
      `Date,Description,Amount\n2026-12-06,CONCURRENT EXTRACT ${runTag},900.00\n`,
      "utf8"
    );
    const upRes = await uploadFile(csv, "concurrent_extract.csv", "text/csv");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const [r1, r2] = await Promise.all([
      api.post(`/api/statements/${statementId}/extract`),
      api.post(`/api/statements/${statementId}/extract`),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    // One request wins (200); the second gets either 409 EXTRACTION_IN_PROGRESS or 200 idempotent
    assert.ok(
      (statuses[0] === 200 && statuses[1] === 409) ||
        (statuses[0] === 200 && statuses[1] === 200)
    );

    const rowsCount = await prisma.rawExtractedRow.count({ where: { statementId } });
    assert.equal(rowsCount, 1);
  });

  it("11. detects formula cells without cached values and emits FORMULA_WITHOUT_CACHED_VALUE warning", async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ["Date", "Description", "Debit", "Credit"],
      ["06/12/2026", `CACHED FORMULA ${runTag}`, "100.00", ""],
      ["06/12/2026", `UNCACHED FORMULA ${runTag}`, "", ""],
    ]);
    // Put a formula with NO cached v/w in C3 (Debit column of row 3)
    ws["C3"] = { t: "n", f: "C2*2" };
    XLSX.utils.book_append_sheet(wb, ws, "Formulas");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    const upRes = await uploadFile(buf, "uncached_formula.xlsx", XLSX_MIME);
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    const formulaRow = rowsRes.body.data.rows[1];
    assert.equal(formulaRow.rawData._formulaCells.Debit, "C2*2");
    assert.ok(
      formulaRow.validationIssues.some((i) => i.code === "FORMULA_WITHOUT_CACHED_VALUE")
    );
  });
});
