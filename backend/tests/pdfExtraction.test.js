import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import app from "../src/app.js";
import prisma, { disconnectDatabase } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import { sanitizePostgresNulBytes } from "../src/parsers/columnDetector.js";
import {
  cleanupTestUser,
  createLazyAuthClient,
  registerTestUser,
} from "./helpers/testAuth.js";

const runTag = crypto.randomUUID();
const shortTag = runTag.slice(0, 8);
const createdBatchIds = new Set();
const createdFilesOnDisk = new Set();
let suiteAuth;
const api = createLazyAuthClient(app, () => suiteAuth?.accessToken);

function escapePdfLiteral(text) {
  return String(text)
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)")
    .replaceAll("\u0000", "\\000");
}

/**
 * Pure-JS synthetic PDF 1.4 generator for isolated testing.
 * Supports multiple pages, custom MediaBox, /Rotate, raw PDF stream ops, and /Encrypt.
 */
function buildSyntheticPdf(pagesSpec, options = {}) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj(""); // placeholder 1
  const pagesId = addObj(""); // placeholder 2
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  const pageIds = [];
  for (const page of pagesSpec) {
    const ops =
      typeof page.rawStream === "string"
        ? page.rawStream
        : (page.items || [])
            .map((item) => {
              const fontSize = item.fontSize || 10;
              if (item.tm) {
                return `BT /F1 ${fontSize} Tf ${item.tm.join(" ")} Tm (${escapePdfLiteral(item.text)}) Tj ET`;
              }
              return `BT /F1 ${fontSize} Tf 1 0 0 1 ${item.x} ${item.y} Tm (${escapePdfLiteral(item.text)}) Tj ET`;
            })
            .join("\n");

    const streamLen = Buffer.byteLength(ops, "latin1");
    const contentId = addObj(`<< /Length ${streamLen} >>\nstream\n${ops}\nendstream`);
    const mediaBox = page.mediaBox || [0, 0, 612, 792];
    const rotatePart = page.rotate ? ` /Rotate ${page.rotate}` : "";
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [${mediaBox.join(" ")}]${rotatePart} /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let encryptRef = "";
  if (options.encrypted) {
    const encId = addObj(
      "<< /Filter /Standard /V 2 /R 3 /Length 128 /P -4 /O <0000000000000000000000000000000000000000000000000000000000000000> /U <0000000000000000000000000000000000000000000000000000000000000000> >>"
    );
    encryptRef = ` /Encrypt ${encId} 0 R`;
  }

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root ${catalogId} 0 R${encryptRef} /ID [<0123456789abcdef> <0123456789abcdef>] >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
}

async function uploadPdf(buffer, filename, extraFields = {}) {
  let req = api.post("/api/uploads");
  for (const [k, v] of Object.entries(extraFields)) {
    req = req.field(k, v);
  }
  req = req.attach("files", buffer, { filename, contentType: "application/pdf" });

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

describe("Phase 4C — PDF Statement Extraction (pdfjs-dist@6.5.438)", () => {
  before(async () => {
    await fsp.mkdir(env.uploadDir, { recursive: true });
    suiteAuth = await registerTestUser("pdf");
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

  it("1. extracts a simple one-page bank statement PDF with coordinates and page numbers", async () => {
    const pdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 740, text: "Date" },
          { x: 140, y: 740, text: "Description" },
          { x: 420, y: 740, text: "Amount" },
          { x: 40, y: 715, text: "01/12/2026" },
          { x: 140, y: 715, text: `UPI SWIGGY ${shortTag}` },
          { x: 420, y: 715, text: "450.00" },
        ],
      },
    ]);

    const upRes = await uploadPdf(pdf, "hdfc_simple.pdf");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.fileFormat, "PDF");
    assert.equal(extRes.body.data.statement.statementType, "BANK_STATEMENT");
    assert.equal(extRes.body.data.statement.detectedProfile, "bank_pdf_single_amount");
    assert.equal(extRes.body.data.statement.processingStatus, "COMPLETED");
    assert.equal(extRes.body.data.statement.parsedRows, 1);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    const row = rowsRes.body.data.rows[0];
    assert.equal(row.pageNumber, 1);
    assert.equal(row.rawData.Date, "01/12/2026");
    assert.equal(row.rawData.Description, `UPI SWIGGY ${shortTag}`);
    assert.equal(row.rawData.Amount, "450.00");
    assert.ok(row.rawData._pdfMeta.boundingBox);
  });

  it("2. extracts a credit-card statement PDF and identifies CREDIT_CARD_STATEMENT", async () => {
    const pdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 760, text: "SBI CREDIT CARD STATEMENT" },
          { x: 40, y: 730, text: "Txn Date" },
          { x: 140, y: 730, text: "Particulars" },
          { x: 380, y: 730, text: "Amount" },
          { x: 470, y: 730, text: "Dr/Cr" },
          { x: 40, y: 705, text: "02/12/2026" },
          { x: 140, y: 705, text: `NETFLIX ${shortTag}` },
          { x: 380, y: 705, text: "649.00" },
          { x: 470, y: 705, text: "Dr" },
        ],
      },
    ]);

    const upRes = await uploadPdf(pdf, "sbi_card.pdf");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.statementType, "CREDIT_CARD_STATEMENT");
    assert.equal(extRes.body.data.statement.detectedProfile, "credit_card_pdf_amount_with_direction");
  });

  it("3. extracts a payment export PDF and identifies PAYMENT_EXPORT", async () => {
    const pdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 760, text: "RAZORPAY SETTLEMENT EXPORT" },
          { x: 40, y: 730, text: "Created At" },
          { x: 150, y: 730, text: "Payment ID" },
          { x: 270, y: 730, text: "Merchant" },
          { x: 410, y: 730, text: "Gross Amount" },
          { x: 510, y: 730, text: "Fee" },
          { x: 40, y: 705, text: "2026-12-03" },
          { x: 150, y: 705, text: `pay_${shortTag}` },
          { x: 270, y: 705, text: "ACME STORE" },
          { x: 410, y: 705, text: "1500.00" },
          { x: 510, y: 705, text: "30.00" },
        ],
      },
    ]);

    const upRes = await uploadPdf(pdf, "gateway_payout.pdf");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.statementType, "PAYMENT_EXPORT");
    assert.equal(extRes.body.data.statement.parsedRows, 1);
  });

  it("4 & 5. extracts multi-page PDF with repeated headers and footer summaries", async () => {
    const pdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 740, text: "Date" },
          { x: 140, y: 740, text: "Narration" },
          { x: 400, y: 740, text: "Amount" },
          { x: 140, y: 720, text: "Opening Balance" },
          { x: 400, y: 720, text: "10000.00" },
          { x: 40, y: 695, text: "01/12/2026" },
          { x: 140, y: 695, text: `PAGE1 TXN ${shortTag}` },
          { x: 400, y: 695, text: "250.00" },
          { x: 250, y: 40, text: "Page 1 of 2" },
        ],
      },
      {
        items: [
          { x: 40, y: 740, text: "Date" },
          { x: 140, y: 740, text: "Narration" },
          { x: 400, y: 740, text: "Amount" },
          { x: 40, y: 715, text: "02/12/2026" },
          { x: 140, y: 715, text: `PAGE2 TXN ${shortTag}` },
          { x: 400, y: 715, text: "750.00" },
          { x: 140, y: 690, text: "Closing Balance" },
          { x: 400, y: 690, text: "9000.00" },
          { x: 250, y: 40, text: "Page 2 of 2" },
        ],
      },
    ]);

    const upRes = await uploadPdf(pdf, "multipage_repeated.pdf");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.parsedRows, 2);
    assert.equal(extRes.body.data.statement.skippedRows, 5);
    assert.equal(extRes.body.data.statement.extractionMeta.pdfMeta.numPages, 2);

    const validRes = await api.get(`/api/statements/${statementId}/raw-rows?status=VALID`);
    assert.equal(validRes.body.data.rows.length, 2);
    assert.equal(validRes.body.data.rows[0].pageNumber, 1);
    assert.equal(validRes.body.data.rows[1].pageNumber, 2);
  });

  it("6, 7 & 8. handles multi-column split debit/credit and Amount with Dr/Cr indicators", async () => {
    // 6-column split Withdrawal / Deposit
    const splitPdf = buildSyntheticPdf([
      {
        items: [
          { x: 30, y: 740, text: "Date" },
          { x: 110, y: 740, text: "Description" },
          { x: 260, y: 740, text: "Reference" },
          { x: 350, y: 740, text: "Withdrawal" },
          { x: 440, y: 740, text: "Deposit" },
          { x: 525, y: 740, text: "Balance" },
          { x: 30, y: 715, text: "04/12/2026" },
          { x: 110, y: 715, text: `FUEL ${shortTag}` },
          { x: 260, y: 715, text: "UTR111" },
          { x: 350, y: 715, text: "1200.00" },
          { x: 525, y: 715, text: "8800.00" },
          { x: 30, y: 695, text: "05/12/2026" },
          { x: 110, y: 695, text: `REFUND ${shortTag}` },
          { x: 260, y: 695, text: "UTR222" },
          { x: 440, y: 695, text: "500.00" },
          { x: 525, y: 695, text: "9300.00" },
        ],
      },
    ]);

    const upSplit = await uploadPdf(splitPdf, "hdfc_split_cols.pdf");
    assert.equal(upSplit.status, 201);
    const splitId = upSplit.body.data.files[0].statement.id;
    const extSplit = await api.post(`/api/statements/${splitId}/extract`);
    assert.equal(extSplit.status, 200);

    const rowsSplit = await api.get(`/api/statements/${splitId}/raw-rows?status=VALID`);
    assert.equal(rowsSplit.body.data.rows.length, 2);
    assert.equal(rowsSplit.body.data.rows[0].rawData.Withdrawal, "1200.00");
    assert.equal(rowsSplit.body.data.rows[0].rawData.Deposit, "");
    assert.equal(rowsSplit.body.data.rows[1].rawData.Withdrawal, "");
    assert.equal(rowsSplit.body.data.rows[1].rawData.Deposit, "500.00");

    // Amount + Dr/Cr
    const drcrPdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 740, text: "Txn Date" },
          { x: 140, y: 740, text: "Particulars" },
          { x: 380, y: 740, text: "Amount" },
          { x: 470, y: 740, text: "Dr/Cr" },
          { x: 40, y: 715, text: "05/12/2026" },
          { x: 140, y: 715, text: `AMAZON ${shortTag}` },
          { x: 380, y: 715, text: "999.00" },
          { x: 470, y: 715, text: "Cr" },
        ],
      },
    ]);
    const upDrCr = await uploadPdf(drcrPdf, "drcr.pdf");
    assert.equal(upDrCr.status, 201);
    const drCrId = upDrCr.body.data.files[0].statement.id;
    const extDrCr = await api.post(`/api/statements/${drCrId}/extract`);
    assert.equal(extDrCr.status, 200);
    const rowsDrCr = await api.get(`/api/statements/${drCrId}/raw-rows`);
    assert.equal(rowsDrCr.body.data.rows[0].rawData["Dr/Cr"], "Cr");
  });

  it("9 & 10. merges wrapped transaction descriptions and rows split across lines", async () => {
    const pdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 740, text: "Date" },
          { x: 140, y: 740, text: "Description" },
          { x: 420, y: 740, text: "Amount" },
          // Wrapped description (line 2 has only description continuation)
          { x: 40, y: 715, text: "01/12/2026" },
          { x: 140, y: 715, text: `NEFT ${shortTag}` },
          { x: 420, y: 715, text: "25000.00" },
          { x: 140, y: 700, text: "TO LANDLORD RENT DEC" },
          // Split transaction (line 1 has Date + Desc, line 2 has Amount)
          { x: 40, y: 675, text: "02/12/2026" },
          { x: 140, y: 675, text: `SPLIT ${shortTag}` },
          { x: 140, y: 660, text: "DELIVERY CHARGE" },
          { x: 420, y: 660, text: "149.00" },
        ],
      },
    ]);

    const upRes = await uploadPdf(pdf, "wrapped_and_split.pdf");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.parsedRows, 2);

    const rowsRes = await api.get(`/api/statements/${statementId}/raw-rows`);
    const wrappedRow = rowsRes.body.data.rows[0];
    const splitRow = rowsRes.body.data.rows[1];

    assert.equal(wrappedRow.rawData.Description, `NEFT ${shortTag}\nTO LANDLORD RENT DEC`);
    assert.equal(wrappedRow.rawData._pdfMeta.wrappedLineCount, 1);

    assert.equal(splitRow.rawData.Date, "02/12/2026");
    assert.equal(splitRow.rawData.Amount, "149.00");
    assert.equal(splitRow.rawData._pdfMeta.splitMerged, true);
  });

  it("11. preserves metadata lines before the PDF transaction table as SKIPPED_SUMMARY", async () => {
    const pdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 760, text: "HDFC BANK LIMITED" },
          { x: 40, y: 745, text: `Account No: XXXX1234 ${shortTag}` },
          { x: 40, y: 715, text: "Date" },
          { x: 140, y: 715, text: "Description" },
          { x: 420, y: 715, text: "Amount" },
          { x: 40, y: 690, text: "03/12/2026" },
          { x: 140, y: 690, text: `CAFE ${shortTag}` },
          { x: 420, y: 690, text: "180.00" },
        ],
      },
    ]);

    const upRes = await uploadPdf(pdf, "pre_header_meta.pdf");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.parsedRows, 1);
    assert.equal(extRes.body.data.statement.skippedRows, 2);
  });

  it("12 & 13. fails cleanly on empty PDF on disk and malformed PDF", async () => {
    const validForSetup = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 740, text: "Date" },
          { x: 140, y: 740, text: "Description" },
          { x: 420, y: 740, text: "Amount" },
          { x: 40, y: 715, text: "01/12/2026" },
          { x: 140, y: 715, text: `EMPTY TARGET ${shortTag}` },
          { x: 420, y: 715, text: "10" },
        ],
      },
    ]);
    const upEmpty = await uploadPdf(validForSetup, "empty_target.pdf");
    const emptyStmt = upEmpty.body.data.files[0].statement;
    await fsp.writeFile(path.join(env.uploadDir, emptyStmt.storedFileName), Buffer.alloc(0));

    const extEmpty = await api.post(`/api/statements/${emptyStmt.id}/extract`);
    assert.equal(extEmpty.status, 422);
    assert.equal(extEmpty.body.error.code, "EMPTY_PDF");

    const malformedBuf = Buffer.from(`%PDF-1.4\nCORRUPT_STREAM_${runTag}\n`, "ascii");
    const upMal = await uploadPdf(malformedBuf, "malformed.pdf");
    assert.equal(upMal.status, 201);
    const malId = upMal.body.data.files[0].statement.id;

    const extMal = await api.post(`/api/statements/${malId}/extract`);
    assert.equal(extMal.status, 422);
    assert.equal(extMal.body.error.code, "MALFORMED_PDF");
  });

  it("14. rejects encrypted/password-protected PDF with ENCRYPTED_PDF_UNSUPPORTED", async () => {
    const encryptedPdf = buildSyntheticPdf(
      [{ items: [{ x: 40, y: 740, text: `SECRET ${shortTag}` }] }],
      { encrypted: true }
    );

    const upRes = await uploadPdf(encryptedPdf, "encrypted.pdf");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 422);
    assert.equal(extRes.body.error.code, "ENCRYPTED_PDF_UNSUPPORTED");
  });

  it("15. rejects fully scanned/image-only PDF with SCANNED_PDF_OCR_REQUIRED and handles mixed PDFs", async () => {
    const scannedPdf = buildSyntheticPdf([
      { rawStream: `q 0 0 612 792 re f Q % scanned_1_${runTag}` },
      { rawStream: `q 0 0 612 792 re f Q % scanned_2_${runTag}` },
    ]);
    const upScanned = await uploadPdf(scannedPdf, "fully_scanned.pdf");
    assert.equal(upScanned.status, 201);
    const scannedId = upScanned.body.data.files[0].statement.id;

    const extScanned = await api.post(`/api/statements/${scannedId}/extract`);
    assert.equal(extScanned.status, 422);
    assert.equal(extScanned.body.error.code, "SCANNED_PDF_OCR_REQUIRED");

    const mixedPdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 740, text: "Date" },
          { x: 140, y: 740, text: "Description" },
          { x: 420, y: 740, text: "Amount" },
          { x: 40, y: 715, text: "05/12/2026" },
          { x: 140, y: 715, text: `MIXED PAGE ${shortTag}` },
          { x: 420, y: 715, text: "320.00" },
        ],
      },
      { rawStream: `q 0 0 612 792 re f Q % mixed_scanned_page2_${runTag}` },
    ]);
    const upMixed = await uploadPdf(mixedPdf, "mixed_scanned.pdf");
    assert.equal(upMixed.status, 201);
    const mixedId = upMixed.body.data.files[0].statement.id;

    const extMixed = await api.post(`/api/statements/${mixedId}/extract`);
    assert.equal(extMixed.status, 200);
    assert.equal(extMixed.body.data.statement.processingStatus, "COMPLETED_WITH_WARNINGS");
    assert.equal(extMixed.body.data.statement.parsedRows, 1);
    assert.deepEqual(extMixed.body.data.statement.extractionMeta.pdfMeta.scannedPages, [2]);
    assert.ok(
      extMixed.body.data.statement.extractionMeta.warnings.some(
        (w) => w.code === "SCANNED_PAGE_DETECTED" && w.pageNumber === 2
      )
    );
  });

  it("16. enforces page-count limit and page dimension limit", async () => {
    const pages51 = Array.from({ length: env.pdfLimits.maxPages + 1 }, (_, idx) => ({
      items: [{ x: 40, y: 740, text: `Page ${idx + 1} ${shortTag}` }],
    }));
    const tooManyPagesPdf = buildSyntheticPdf(pages51);
    const upPages = await uploadPdf(tooManyPagesPdf, "too_many_pages.pdf");
    assert.equal(upPages.status, 201);
    const extPages = await api.post(
      `/api/statements/${upPages.body.data.files[0].statement.id}/extract`
    );
    assert.equal(extPages.status, 422);
    assert.equal(extPages.body.error.code, "PDF_PAGE_LIMIT_EXCEEDED");

    const hugeDimPdf = buildSyntheticPdf([
      {
        mediaBox: [0, 0, 9000, 9000],
        items: [{ x: 40, y: 740, text: `HUGE PAGE ${shortTag}` }],
      },
    ]);
    const upDim = await uploadPdf(hugeDimPdf, "huge_dimension.pdf");
    assert.equal(upDim.status, 201);
    const extDim = await api.post(
      `/api/statements/${upDim.body.data.files[0].statement.id}/extract`
    );
    assert.equal(extDim.status, 422);
    assert.equal(extDim.body.error.code, "PDF_PAGE_DIMENSION_EXCEEDED");
  });

  it("17. enforces text-item limit and destroys loadingTask on parse timeout", async () => {
    const manyItems = [];
    for (let i = 0; i < env.pdfLimits.maxTextItemsPerPage + 20; i += 1) {
      manyItems.push({ x: 40 + (i % 10) * 40, y: 750 - Math.floor(i / 10), text: `T${i}` });
    }
    manyItems.push({ x: 40, y: 50, text: shortTag });

    const heavyPdf = buildSyntheticPdf([{ items: manyItems }]);
    const upHeavy = await uploadPdf(heavyPdf, "too_many_items.pdf");
    assert.equal(upHeavy.status, 201);
    const extHeavy = await api.post(
      `/api/statements/${upHeavy.body.data.files[0].statement.id}/extract`
    );
    assert.equal(extHeavy.status, 422);
    assert.equal(extHeavy.body.error.code, "PDF_TEXT_LIMIT_EXCEEDED");

    // 25-page PDF with 1,500 items/page (37,500 items < 100,000 limit) + 5ms timeout to trigger loadingTask.destroy()
    const slowPages = Array.from({ length: 25 }, (_, pIdx) => ({
      items: [
        { x: 40, y: 760, text: "Date" },
        { x: 140, y: 760, text: "Description" },
        { x: 420, y: 760, text: "Amount" },
        ...Array.from({ length: 1500 }, (_, i) => ({
          x: 40 + (i % 4) * 100,
          y: 740 - (i % 100) * 5,
          text: `P${pIdx}_${i}_${shortTag}`,
        })),
      ],
    }));
    const slowPdf = buildSyntheticPdf(slowPages);
    const upTimeout = await uploadPdf(slowPdf, "timeout_test.pdf");
    assert.equal(upTimeout.status, 201);
    const timeoutStmtId = upTimeout.body.data.files[0].statement.id;

    const origTimeout = env.pdfLimits.parseTimeoutMs;
    env.pdfLimits.parseTimeoutMs = 5;
    try {
      const extTimeout = await api.post(`/api/statements/${timeoutStmtId}/extract`);
      assert.equal(extTimeout.status, 408);
      assert.equal(extTimeout.body.error.code, "PDF_PARSE_TIMEOUT");
      const statusRes = await api.get(`/api/statements/${timeoutStmtId}`);
      assert.equal(statusRes.body.data.processingStatus, "FAILED");
    } finally {
      env.pdfLimits.parseTimeoutMs = origTimeout;
    }
  });

  it("18, 19 & 20. supports retry after failure, idempotency, batch extraction, and concurrency guard", async () => {
    const pdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 740, text: "Date" },
          { x: 140, y: 740, text: "Description" },
          { x: 420, y: 740, text: "Amount" },
          { x: 40, y: 715, text: "06/12/2026" },
          { x: 140, y: 715, text: `RETRY ${shortTag}` },
          { x: 420, y: 715, text: "888.00" },
        ],
      },
    ]);
    const upRes = await uploadPdf(pdf, "retry_idempotent.pdf");
    assert.equal(upRes.status, 201);
    const batchId = upRes.body.data.batchId;
    const statementId = upRes.body.data.files[0].statement.id;

    const [c1, c2] = await Promise.all([
      api.post(`/api/statements/${statementId}/extract`),
      api.post(`/api/statements/${statementId}/extract`),
    ]);
    const sorted = [c1.status, c2.status].sort((a, b) => a - b);
    assert.ok((sorted[0] === 200 && sorted[1] === 409) || (sorted[0] === 200 && sorted[1] === 200));

    const batchExt = await api.post(`/api/uploads/${batchId}/extract`);
    assert.equal(batchExt.status, 200);
    assert.equal(batchExt.body.data.results[0].idempotent, true);

    const rowCount = await prisma.rawExtractedRow.count({ where: { statementId } });
    assert.equal(rowCount, 1);
  });

  it("21 & 22. recovers from persistence failure, allows retry, and keeps NUL-byte persistence safe", async () => {
    const nulPdf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 740, text: "Date" },
          { x: 140, y: 740, text: "Description" },
          { x: 420, y: 740, text: "Amount" },
          { x: 40, y: 715, text: "06/12/2026" },
          { x: 140, y: 715, text: `PDF\u0000NUL ${shortTag}` },
          { x: 420, y: 715, text: "420.00" },
        ],
      },
    ]);

    const upRes = await uploadPdf(nulPdf, "nul_and_persist_fail.pdf");
    assert.equal(upRes.status, 201);
    const batchId = upRes.body.data.batchId;
    const statementId = upRes.body.data.files[0].statement.id;

    const origTx = prisma.$transaction.bind(prisma);
    let calls = 0;
    prisma.$transaction = async (fn, ...rest) => {
      calls += 1;
      if (calls === 2) throw new Error("Simulated PDF persistence crash");
      return origTx(fn, ...rest);
    };

    try {
      const failRes = await api.post(`/api/statements/${statementId}/extract`);
      assert.equal(failRes.status, 500);
      assert.equal(failRes.body.error.code, "PERSISTENCE_FAILED");
    } finally {
      prisma.$transaction = origTx;
    }

    const failedStmt = await prisma.statement.findUnique({ where: { id: statementId } });
    const failedBatch = await prisma.importBatch.findUnique({ where: { id: batchId } });
    assert.equal(failedStmt.status, "FAILED");
    assert.equal(failedBatch.status, "FAILED");

    // Retry succeeds cleanly and defense-in-depth NUL sanitizer escapes any raw \u0000
    const retryRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.data.statement.dbStatus, "PREVIEW_READY");
    assert.equal(sanitizePostgresNulBytes("A\u0000B"), "A\\u0000B");
  });

  it("23. handles rotated (/Rotate 90) PDF pages and preserves uncertain column alignment", async () => {
    const rotatedPdf = buildSyntheticPdf([
      {
        rotate: 90,
        items: [
          { x: 50, y: 720, text: "Date" },
          { x: 150, y: 720, text: "Description" },
          { x: 400, y: 720, text: "Amount" },
          { x: 50, y: 700, text: "06/12/2026" },
          { x: 150, y: 700, text: `ROTATED ${shortTag}` },
          { x: 400, y: 700, text: "250.00" },
          // Row with two colliding items in Amount column -> uncertain alignment preserved
          { x: 50, y: 680, text: "06/12/2026" },
          { x: 150, y: 680, text: `AMBIGUOUS ${shortTag}` },
          { x: 390, y: 680, text: "100.00" },
          { x: 450, y: 680, text: "900.00" },
        ],
      },
    ]);

    const upRes = await uploadPdf(rotatedPdf, "rotated_90.pdf");
    assert.equal(upRes.status, 201);
    const statementId = upRes.body.data.files[0].statement.id;

    const extRes = await api.post(`/api/statements/${statementId}/extract`);
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.statement.parsedRows, 1);
    assert.equal(extRes.body.data.statement.errorRows, 1);

    const validRes = await api.get(`/api/statements/${statementId}/raw-rows?status=VALID`);
    assert.equal(validRes.body.data.rows[0].rawData.Description, `ROTATED ${shortTag}`);
    assert.equal(validRes.body.data.rows[0].rawData._pdfMeta.rotation, 90);

    const errRes = await api.get(`/api/statements/${statementId}/raw-rows?status=ERROR`);
    assert.equal(errRes.body.data.rows[0].rawData._pdfMeta.uncertainColumnAlignment, true);
    assert.ok(
      errRes.body.data.rows[0].validationIssues.some((i) => i.code === "UNCERTAIN_COLUMN_ALIGNMENT")
    );
  });
});
