import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import * as XLSX from "xlsx";
import app from "../src/app.js";
import prisma, { disconnectDatabase, pool } from "../src/config/db.js";
import { Prisma } from "../generated/prisma/client.ts";
import { env } from "../src/config/env.js";
import {
  cleanupTestUser,
  createLazyAuthClient,
  registerTestUser,
} from "./helpers/testAuth.js";
import {
  extractCurrencySignal,
  inferDocumentNumberStyle,
  inferStatementDateFormat,
  parseDecimalAmount,
  parseDeterministicDate,
  resolveAmountAndDirection,
  resolveCurrency,
} from "../src/utils/financialParsers.js";
import {
  commitStatementTransactions,
  normalizeStatement,
} from "../src/services/normalization.service.js";

const runTag = crypto.randomUUID();
const shortTag = runTag.slice(0, 8);
const createdBatchIds = new Set();
const createdAccountIds = new Set();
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

function buildSyntheticPdf(pagesSpec) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj("");
  const pagesId = addObj("");
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  const pageIds = [];
  for (const page of pagesSpec) {
    const ops = (page.items || [])
      .map((item) => {
        const fontSize = item.fontSize || 10;
        return `BT /F1 ${fontSize} Tf 1 0 0 1 ${item.x} ${item.y} Tm (${escapePdfLiteral(item.text)}) Tj ET`;
      })
      .join("\n");

    const streamLen = Buffer.byteLength(ops, "latin1");
    const contentId = addObj(`<< /Length ${streamLen} >>\nstream\n${ops}\nendstream`);
    const mediaBox = page.mediaBox || [0, 0, 612, 792];
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [${mediaBox.join(" ")}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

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
  pdf += `trailer << /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
}

function buildWorkbookBuffer(sheets) {
  const wb = XLSX.utils.book_new();
  for (const { name, rows } of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

async function uploadAndExtract(buffer, filename, contentType) {
  const uploadRes = await api
    .post("/api/uploads")
    .attach("files", buffer, { filename, contentType });

  assert.equal(uploadRes.status, 201, `Upload failed for ${filename}: ${JSON.stringify(uploadRes.body)}`);
  const batchId = uploadRes.body.data.batchId;
  createdBatchIds.add(batchId);

  const fileEntry = uploadRes.body.data.files[0];
  if (fileEntry?.statement?.storedFileName) {
    createdFilesOnDisk.add(path.resolve(env.uploadDir, fileEntry.statement.storedFileName));
  }
  assert.equal(fileEntry.status, "registered");

  const statementId = fileEntry.statement.id;
  const extractRes = await api.post(`/api/statements/${statementId}/extract`).send({});
  assert.equal(extractRes.status, 200, `Extract failed for ${filename}: ${JSON.stringify(extractRes.body)}`);

  return { batchId, statementId, statement: extractRes.body.data.statement };
}

describe("Phase 5: Financial Parsers Unit Tests", () => {
  it("parses exact Decimal amounts including 4 decimals, KWD 3 decimals, European 1.234,56, and accounting parentheses", () => {
    const stdStyle = inferDocumentNumberStyle(["1,250.00", "99.1234", "(450.50)"]);
    assert.equal(stdStyle, "standard");

    const p1 = parseDecimalAmount("99.1234", { numberStyle: stdStyle, currency: "USD" });
    assert.equal(p1.ok, true);
    assert.equal(p1.decimal.toFixed(4), "99.1234");

    const pAcc = parseDecimalAmount("(1,250.00)", { numberStyle: stdStyle, currency: "USD" });
    assert.equal(pAcc.ok, true);
    assert.equal(pAcc.isNegativeSign, true);
    assert.equal(pAcc.decimal.toFixed(2), "1250.00");

    const euStyle = inferDocumentNumberStyle(["1.234,56", "89,50"]);
    assert.equal(euStyle, "european");
    const pEu = parseDecimalAmount("1.234,56", { numberStyle: euStyle, currency: "EUR" });
    assert.equal(pEu.ok, true);
    assert.equal(pEu.decimal.toFixed(2), "1234.56");

    const pKwd = parseDecimalAmount("125.750", { numberStyle: "standard", currency: "KWD" });
    assert.equal(pKwd.ok, true);
    assert.equal(pKwd.decimal.toFixed(3), "125.750");

    // Single ambiguous separator `1,234` in KWD without unambiguous context fails safely
    const pAmbigKwd = parseDecimalAmount("1,234", { numberStyle: "unknown", currency: "KWD" });
    assert.equal(pAmbigKwd.ok, false);
    assert.equal(pAmbigKwd.code, "AMBIGUOUS_AMOUNT_SEPARATOR");
  });

  it("rejects bare $ currency as ambiguous unless explicit prefix or defaultCurrency is given", () => {
    const bare = extractCurrencySignal("$145.20");
    assert.equal(bare.ambiguousSymbol, "$");
    const resBare = resolveCurrency({ rawAmountTexts: ["$145.20"], defaultCurrency: null });
    assert.equal(resBare.currency, null);
    assert.equal(resBare.needsReview, true);
    assert.equal(resBare.issues[0].code, "AMBIGUOUS_CURRENCY_SYMBOL");

    const resDefault = resolveCurrency({ rawAmountTexts: ["$145.20"], defaultCurrency: "CAD" });
    assert.equal(resDefault.currency, "CAD");
    assert.equal(resDefault.needsReview, false);

    const explicitUsd = extractCurrencySignal("US$ 99.00");
    assert.equal(explicitUsd.code, "USD");
    assert.equal(resolveCurrency({ rawAmountTexts: ["US$ 99.00"], defaultCurrency: null }).currency, "USD");

    const inrSym = extractCurrencySignal("₹ 4,200.00");
    assert.equal(inrSym.code, "INR");

    const eurSym = extractCurrencySignal("€45,00");
    assert.equal(eurSym.code, "EUR");

    const gbpSym = extractCurrencySignal("£19.99");
    assert.equal(gbpSym.code, "GBP");
  });

  it("parses UTC dates deterministically and refuses to guess ambiguous DD/MM vs MM/DD without evidence", () => {
    const iso = parseDeterministicDate("2026-12-01", {});
    assert.equal(iso.ok, true);
    assert.equal(iso.date.toISOString(), "2026-12-01T00:00:00.000Z");

    const dmy = parseDeterministicDate("05/06/2026", { resolvedOrder: null, source: "insufficient" });
    assert.equal(dmy.ok, true);
    assert.equal(dmy.ambiguous, true);
    assert.equal(dmy.date, null);
    assert.equal(dmy.code, "AMBIGUOUS_DATE_FORMAT");

    const dmyHinted = parseDeterministicDate("05/06/2026", inferStatementDateFormat(["05/06/2026"], "MM/DD/YYYY"));
    assert.equal(dmyHinted.ok, true);
    assert.equal(dmyHinted.ambiguous, false);
    assert.equal(dmyHinted.date.toISOString(), "2026-05-06T00:00:00.000Z");

    // Unambiguous doc-level DD/MM/YYYY inference
    const inferredDmy = inferStatementDateFormat(["25/12/2026", "05/06/2026"]);
    assert.equal(inferredDmy.resolvedOrder, "DMY");
    assert.equal(inferredDmy.source, "inferred");

    // Conflicting evidence refuses inference
    const conflict = inferStatementDateFormat(["25/12/2026", "12/25/2026"]);
    assert.equal(conflict.resolvedOrder, null);
    assert.equal(conflict.source, "conflicting");
  });

  it("enforces positive amount, signedAmount parity, explicit DEBIT/CREDIT, and flags unsigned or conflicting split rows", () => {
    const debit = resolveAmountAndDirection({
      rawAmountText: "-150.25",
      currency: "INR",
      numberStyle: "standard",
    });
    assert.equal(debit.ok, true);
    assert.equal(debit.direction, "DEBIT");
    assert.equal(debit.amount.toFixed(2), "150.25");
    assert.equal(debit.signedAmount.toFixed(2), "-150.25");

    const credit = resolveAmountAndDirection({
      rawAmountText: "500.00",
      rawDirectionText: "CR",
      currency: "INR",
      numberStyle: "standard",
    });
    assert.equal(credit.ok, true);
    assert.equal(credit.direction, "CREDIT");
    assert.equal(credit.signedAmount.toFixed(2), "500.00");

    const unsignedMissing = resolveAmountAndDirection({
      rawAmountText: "100.00",
      currency: "INR",
      numberStyle: "standard",
    });
    assert.equal(unsignedMissing.ok, false);
    assert.equal(unsignedMissing.code, "MISSING_DIRECTION");

    const bothSplit = resolveAmountAndDirection({
      rawDebitText: "100.00",
      rawCreditText: "200.00",
      hasSplitColumns: true,
      currency: "INR",
      numberStyle: "standard",
    });
    assert.equal(bothSplit.ok, false);
    assert.equal(bothSplit.code, "AMBIGUOUS_SPLIT_AMOUNT");
  });
});

describe("Phase 5: End-to-End Statement Normalization & Review Workflow", () => {
  before(async () => {
    suiteAuth = await registerTestUser("norm");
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

  it("normalizes CSV with Decimal precision, European & KWD amounts, postingDate, Balance exclusion, and rejects invalid/summary rows from Transaction", async () => {
    const csvContent = [
      "Txn Date,Value Date,Description,Amount,Currency,Balance",
      "2026-12-01,2026-12-02,SALARY CREDIT,+25000.00,INR,75000.00",
      "2026-12-03,2026-12-03,CAFE COFFEE DAY,-450.50,INR,74549.50",
      "2026-12-04,2026-12-04,FOUR DECIMAL FEE,-99.1234,USD,74450.3766",
      "2026-12-05,2026-12-05,ACCOUNTING FEE,(1250.00),INR,73200.3766",
      "2026-12-06,2026-12-06,KUWAIT DINAR,-125.750,KWD,0.00",
      "2026-12-07,2026-12-07,ZERO CHARGE,0.00 DR,INR,73200.3766",
      "2026-12-08,2026-12-08,UNSIGNED MISSING DIR,100.00,INR,73100.3766",
      "Closing Balance,,,73100.3766,INR,73100.3766",
    ].join("\n");

    const { batchId, statementId } = await uploadAndExtract(
      Buffer.from(csvContent, "utf8"),
      `phase5-csv-${shortTag}.csv`,
      "text/csv"
    );

    const normRes = await api
      .post(`/api/statements/${statementId}/normalize`)
      .send({});

    assert.equal(normRes.status, 200);
    assert.equal(normRes.body.data.idempotent, false);
    assert.equal(normRes.body.data.statementStatus, "PREVIEW_READY");
    assert.equal(normRes.body.data.counts.totalNormalized, 6);
    assert.equal(normRes.body.data.counts.skippedSummaryCount, 1);
    assert.equal(normRes.body.data.counts.unnormalizableErrorCount, 1);

    const dbTxns = await prisma.transaction.findMany({
      where: { statementId },
      include: { rawRow: true },
      orderBy: { rawRow: { rowNumber: "asc" } },
    });

    assert.equal(dbTxns.length, 6);

    // Check salary CREDIT
    const salary = dbTxns[0];
    assert.equal(salary.direction, "CREDIT");
    assert.equal(salary.transactionType, "CREDIT");
    assert.equal(new Prisma.Decimal(salary.amount.toString()).toFixed(2), "25000.00");
    assert.equal(new Prisma.Decimal(salary.signedAmount.toString()).toFixed(2), "25000.00");
    assert.equal(salary.currency, "INR");
    assert.equal(salary.transactionDate.toISOString(), "2026-12-01T00:00:00.000Z");
    assert.equal(salary.postingDate.toISOString(), "2026-12-02T00:00:00.000Z");
    assert.equal(salary.rawPostingDateText, "2026-12-02");
    assert.equal(salary.reviewStatus, "STAGING");
    assert.equal(salary.importBatchId, batchId);

    // Check 4-decimal FEE (not overwritten by Balance 74450.3766)
    const fourDec = dbTxns[2];
    assert.equal(fourDec.direction, "DEBIT");
    assert.equal(new Prisma.Decimal(fourDec.amount.toString()).toFixed(4), "99.1234");
    assert.equal(new Prisma.Decimal(fourDec.signedAmount.toString()).toFixed(4), "-99.1234");
    assert.equal(fourDec.currency, "USD");

    // Check accounting parentheses -> DEBIT
    const acc = dbTxns[3];
    assert.equal(acc.direction, "DEBIT");
    assert.equal(new Prisma.Decimal(acc.amount.toString()).toFixed(2), "1250.00");
    assert.equal(new Prisma.Decimal(acc.signedAmount.toString()).toFixed(2), "-1250.00");

    // Check KWD 3 decimals
    const kwd = dbTxns[4];
    assert.equal(new Prisma.Decimal(kwd.amount.toString()).toFixed(3), "125.750");
    assert.equal(kwd.currency, "KWD");

    // Check 0.00 -> ZERO_AMOUNT flagged PENDING
    const zeroTxn = dbTxns[5];
    assert.equal(new Prisma.Decimal(zeroTxn.amount.toString()).toFixed(2), "0.00");
    assert.equal(zeroTxn.reviewStatus, "PENDING");
    assert.ok(Array.isArray(zeroTxn.normalizationIssues));
    assert.equal(zeroTxn.normalizationIssues[0].code, "ZERO_AMOUNT");

    // Unsigned row without Dr/Cr was NOT turned into a Transaction
    assert.equal(normRes.body.data.unnormalizableErrorRows[0].normalizationError.code, "MISSING_DIRECTION");
  });

  it("normalizes European 1.234,56 CSV and bare $ currency ambiguity cleanly", async () => {
    const csvContent = [
      "Date,Narration,Debit,Credit,Currency",
      "2026-12-01,EURO VENDOR,\"1.234,56\",,EUR",
      "2026-12-02,DOLLAR CAFE,$45.50,,",
    ].join("\n");

    const { statementId } = await uploadAndExtract(
      Buffer.from(csvContent, "utf8"),
      `phase5-eu-cur-${shortTag}.csv`,
      "text/csv"
    );

    const normRes = await api
      .post(`/api/statements/${statementId}/normalize`)
      .send({});

    assert.equal(normRes.status, 200);
    assert.equal(normRes.body.data.counts.totalNormalized, 2);

    const txns = normRes.body.data.transactions;
    assert.equal(new Prisma.Decimal(txns[0].amount).toFixed(2), "1234.56");
    assert.equal(txns[0].currency, "EUR");
    assert.equal(txns[0].reviewStatus, "STAGING");

    // Bare `$` has null currency and PENDING review status
    assert.equal(txns[1].currency, null);
    assert.equal(txns[1].reviewStatus, "PENDING");
    assert.ok(txns[1].normalizationIssues.some((i) => i.code === "AMBIGUOUS_CURRENCY_SYMBOL"));
  });

  it("normalizes multi-sheet XLSX with worksheet traceability, dateFormatHint, and batch normalize endpoint", async () => {
    const wbBuf = buildWorkbookBuffer([
      {
        name: "Savings",
        rows: [
          ["Date", "Description", "Debit", "Credit"],
          ["25/12/2026", "GIFT PURCHASE", "500.00", ""],
          ["05/06/2026", "RENT TRANSFER", "", "1500.00"],
        ],
      },
      {
        name: "Checking",
        rows: [
          ["Date", "Description", "Debit", "Credit"],
          ["15/12/2026", "CONFLICTING SPLIT", "10.00", "20.00"],
          ["16/12/2026", "GROCERY", "250.75", ""],
        ],
      },
    ]);

    const { batchId, statementId } = await uploadAndExtract(
      wbBuf,
      `phase5-multi-${shortTag}.xlsx`,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    const batchRes = await api
      .post(`/api/uploads/${batchId}/normalize`)
      .send({ defaultCurrency: "INR" });

    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.body.data.batchId, batchId);
    assert.equal(batchRes.body.data.results.length, 1);

    const result = batchRes.body.data.results[0];
    assert.equal(result.statementId, statementId);
    assert.equal(result.counts.totalNormalized, 3);
    assert.equal(result.counts.unnormalizableErrorCount, 1);
    assert.equal(result.unnormalizableErrorRows[0].normalizationError.code, "AMBIGUOUS_SPLIT_AMOUNT");

    // `25/12/2026` proves DD/MM/YYYY for `05/06/2026` -> 2026-06-05
    const rent = result.transactions.find((t) => t.description === "RENT TRANSFER");
    assert.equal(rent.transactionDate, "2026-06-05T00:00:00.000Z");
    assert.equal(rent.direction, "CREDIT");
    assert.equal(rent.currency, "INR");

    const grocery = result.transactions.find((t) => t.description === "GROCERY");
    assert.equal(grocery.rawRow.sheetName, "Checking");
    assert.equal(grocery.direction, "DEBIT");
  });

  it("keeps ambiguous 05/06/2026 date null and PENDING without dateFormatHint, and resolves when dateFormatHint=MM/DD/YYYY", async () => {
    const csvContent = [
      "Date,Description,Amount,Currency",
      "05/06/2026,AMBIGUOUS DATE TXN,-85.00,USD",
    ].join("\n");

    const first = await uploadAndExtract(
      Buffer.from(csvContent, "utf8"),
      `phase5-ambig-date-1-${shortTag}.csv`,
      "text/csv"
    );
    const res1 = await api.post(`/api/statements/${first.statementId}/normalize`).send({});
    assert.equal(res1.status, 200);
    assert.equal(res1.body.data.transactions[0].transactionDate, null);
    assert.equal(res1.body.data.transactions[0].rawDateText, "05/06/2026");
    assert.equal(res1.body.data.transactions[0].reviewStatus, "PENDING");
    assert.ok(res1.body.data.transactions[0].normalizationIssues.some((i) => i.code === "AMBIGUOUS_DATE_FORMAT"));

    const csvContent2 = [
      "Date,Description,Amount,Currency",
      "05/06/2026,AMBIGUOUS DATE TXN TWO,-85.00,USD",
    ].join("\n");

    const second = await uploadAndExtract(
      Buffer.from(csvContent2, "utf8"),
      `phase5-ambig-date-2-${shortTag}.csv`,
      "text/csv"
    );
    const res2 = await api
      .post(`/api/statements/${second.statementId}/normalize`)
      .send({ dateFormatHint: "MM/DD/YYYY" });
    assert.equal(res2.status, 200);
    assert.equal(res2.body.data.transactions[0].transactionDate, "2026-05-06T00:00:00.000Z");
    assert.equal(res2.body.data.transactions[0].reviewStatus, "STAGING");
  });

  it("normalizes PDF statement transactions with pageNumber and rawRow traceability", async () => {
    const pdfBuf = buildSyntheticPdf([
      {
        items: [
          { x: 40, y: 720, text: "Date" },
          { x: 130, y: 720, text: "Description" },
          { x: 380, y: 720, text: "Amount" },
          { x: 480, y: 720, text: "Balance" },

          { x: 40, y: 690, text: "2026-12-01" },
          { x: 130, y: 690, text: "PDF ELECTRIC BILL" },
          { x: 380, y: 690, text: "-1420.50 INR" },
          { x: 480, y: 690, text: "50000.00" },

          { x: 40, y: 665, text: "2026-12-02" },
          { x: 130, y: 665, text: "PDF DIVIDEND CREDIT" },
          { x: 380, y: 665, text: "+3200.00 INR" },
          { x: 480, y: 665, text: "53200.00" },
        ],
      },
    ]);

    const { statementId } = await uploadAndExtract(
      pdfBuf,
      `phase5-pdf-${shortTag}.pdf`,
      "application/pdf"
    );

    const normRes = await api
      .post(`/api/statements/${statementId}/normalize`)
      .send({});

    assert.equal(normRes.status, 200);
    assert.equal(normRes.body.data.counts.totalNormalized, 2);

    const txns = normRes.body.data.transactions;
    assert.equal(txns[0].sourcePage, 1);
    assert.equal(txns[0].rawRow.pageNumber, 1);
    assert.equal(txns[0].direction, "DEBIT");
    assert.equal(new Prisma.Decimal(txns[0].amount).toFixed(2), "1420.50");
    assert.equal(txns[0].currency, "INR");

    assert.equal(txns[1].sourcePage, 1);
    assert.equal(txns[1].rawRow.pageNumber, 1);
    assert.equal(txns[1].direction, "CREDIT");
    assert.equal(new Prisma.Decimal(txns[1].signedAmount).toFixed(2), "3200.00");
  });

  it("supports idempotent retries, preview, partial commit keeping PREVIEW_READY when PENDING remains, and full commit transitioning to COMMITTED", async () => {
    const csvContent = [
      "Date,Description,Amount,Currency",
      "2026-12-01,CLEAN TXN,-100.00,INR",
      "2026-12-02,AMBIGUOUS CURRENCY,-50.00,",
    ].join("\n");

    const { batchId, statementId } = await uploadAndExtract(
      Buffer.from(csvContent, "utf8"),
      `phase5-workflow-${shortTag}.csv`,
      "text/csv"
    );

    const norm1 = await api.post(`/api/statements/${statementId}/normalize`).send({});
    assert.equal(norm1.status, 200);
    assert.equal(norm1.body.data.counts.STAGING, 1);
    assert.equal(norm1.body.data.counts.PENDING, 1);

    const cleanId = norm1.body.data.transactions.find((t) => t.description === "CLEAN TXN").id;
    const pendingId = norm1.body.data.transactions.find((t) => t.description === "AMBIGUOUS CURRENCY").id;

    // Simulate user approving or editing clean txn isn't overwritten by idempotent re-normalize
    await prisma.transaction.update({
      where: { id: cleanId },
      data: { description: "MANUALLY EDITED TXN" },
    });

    const norm2 = await api.post(`/api/statements/${statementId}/normalize`).send({});
    assert.equal(norm2.status, 200);
    assert.equal(norm2.body.data.idempotent, true);
    const cleanAfterRetry = norm2.body.data.transactions.find((t) => t.id === cleanId);
    assert.equal(cleanAfterRetry.description, "MANUALLY EDITED TXN");

    // GET /preview works
    const previewRes = await api.get(`/api/statements/${statementId}/preview`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.data.transactions.length, 2);

    // Partial commit: STAGING becomes APPROVED, PENDING stays PENDING, statement remains PREVIEW_READY
    const commitPartial = await api
      .post(`/api/statements/${statementId}/commit`)
      .send({ transactionIds: [cleanId, pendingId] });

    assert.equal(commitPartial.status, 200);
    assert.equal(commitPartial.body.data.statementStatus, "PREVIEW_READY");
    assert.deepEqual(commitPartial.body.data.skippedPendingIds, [pendingId]);
    assert.equal(commitPartial.body.data.counts.APPROVED, 1);
    assert.equal(commitPartial.body.data.counts.PENDING, 1);

    // Re-running normalize after partial commit still keeps APPROVED status intact
    const norm3 = await api.post(`/api/statements/${statementId}/normalize`).send({});
    assert.equal(norm3.status, 200);
    assert.equal(norm3.body.data.counts.APPROVED, 1);

    // Resolve the remaining PENDING transaction (e.g. user supplies missing currency & marks STAGING)
    await prisma.transaction.update({
      where: { id: pendingId },
      data: { currency: "INR", reviewStatus: "STAGING", normalizationIssues: Prisma.JsonNull },
    });

    const commitFinal = await api
      .post(`/api/statements/${statementId}/commit`)
      .send({});

    assert.equal(commitFinal.status, 200);
    assert.equal(commitFinal.body.data.statementStatus, "COMMITTED");
    assert.equal(commitFinal.body.data.counts.APPROVED, 2);
    assert.equal(commitFinal.body.data.counts.unresolvedTotal, 0);

    const batch = await prisma.importBatch.findUnique({ where: { id: batchId } });
    assert.equal(batch.status, "COMMITTED");
  });

  it("rejects concurrent normalization with 409 and restores PREVIEW_READY if DB write fails midway", async () => {
    const csvContent = [
      "Date,Description,Amount,Currency",
      "2026-12-01,RECOVERY TXN,-75.00,INR",
    ].join("\n");

    const { statementId } = await uploadAndExtract(
      Buffer.from(csvContent, "utf8"),
      `phase5-recovery-${shortTag}.csv`,
      "text/csv"
    );

    // Simulate concurrent PROCESSING lock
    await prisma.statement.update({
      where: { id: statementId },
      data: { status: "PROCESSING" },
    });

    const conflictRes = await api
      .post(`/api/statements/${statementId}/normalize`)
      .send({});
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.body.error.code, "NORMALIZATION_IN_PROGRESS");

    await prisma.statement.update({
      where: { id: statementId },
      data: { status: "PREVIEW_READY" },
    });

    // Inject transient DB error on the persistence transaction (#2) while letting claim (#1) & recovery (#3) hit real PostgreSQL
    const originalTx = prisma.$transaction.bind(prisma);
    let txCallCount = 0;
    prisma.$transaction = async (fn, opts) => {
      txCallCount += 1;
      if (txCallCount === 2) {
        throw new Error("Simulated DB normalization failure");
      }
      return originalTx(fn, opts);
    };

    try {
      await assert.rejects(
        () => normalizeStatement(statementId, { userId: suiteAuth.userId }),
        /Simulated DB normalization failure/
      );
    } finally {
      prisma.$transaction = originalTx;
    }

    // Verify statement status restored to PREVIEW_READY and zero partial Transaction records exist
    const afterFailStmt = await prisma.statement.findUnique({ where: { id: statementId } });
    assert.equal(afterFailStmt.status, "PREVIEW_READY");
    const partialTxns = await prisma.transaction.count({ where: { statementId } });
    assert.equal(partialTxns, 0);

    // Retry cleanly succeeds
    const retryRes = await api
      .post(`/api/statements/${statementId}/normalize`)
      .send({});
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.data.counts.totalNormalized, 1);
  });

  it("verifies Phase 5 Transaction and Account PostgreSQL schema columns", async () => {
    const [txnCols, accCols] = await Promise.all([
      prisma.$queryRaw`
        SELECT column_name, data_type, is_nullable, column_default, numeric_precision, numeric_scale
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'transactions'
        ORDER BY ordinal_position
      `,
      prisma.$queryRaw`
        SELECT column_name, data_type, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'accounts'
        ORDER BY ordinal_position
      `,
    ]);

    const txnByName = new Map(txnCols.map((c) => [c.column_name, c]));
    assert.equal(txnByName.get("amount").numeric_precision, 18);
    assert.equal(txnByName.get("amount").numeric_scale, 4);
    assert.equal(txnByName.get("amount").is_nullable, "NO");

    assert.equal(txnByName.get("signedAmount").numeric_precision, 18);
    assert.equal(txnByName.get("signedAmount").numeric_scale, 4);

    assert.equal(txnByName.get("currency").is_nullable, "YES");
    assert.equal(txnByName.get("currency").column_default, null);

    assert.ok(txnByName.has("postingDate"));
    assert.ok(txnByName.has("rawPostingDateText"));
    assert.ok(txnByName.has("normalizationIssues"));

    const accByName = new Map(accCols.map((c) => [c.column_name, c]));
    assert.equal(accByName.get("currency").is_nullable, "YES");
    assert.equal(accByName.get("currency").column_default, null);
  });

  it("concurrency: rejects concurrent normalize & commit with 409 during active PROCESSING, keeps ImportBatch PROCESSING, and prevents overwriting COMMITTED", async () => {
    const csv1 = [
      "Date,Description,Amount,Currency",
      "2026-12-01,CONC ONE,-100.00,INR",
      "2026-12-02,CONC TWO,-200.00,INR",
    ].join("\n");

    const { batchId, statementId } = await uploadAndExtract(
      Buffer.from(csv1, "utf8"),
      `phase5-conc-active-${shortTag}.csv`,
      "text/csv"
    );

    // Pause normalizeStatement right before its persistence TX (#2) while letting claim TX (#1) commit in real PostgreSQL
    const originalTx = prisma.$transaction.bind(prisma);
    let releaseMidFlight;
    let signalInFlight;
    const inFlightGate = new Promise((resolve) => {
      signalInFlight = resolve;
    });
    const waitToProceed = new Promise((resolve) => {
      releaseMidFlight = resolve;
    });

    let txCount = 0;
    prisma.$transaction = async (fn, opts) => {
      txCount += 1;
      if (txCount === 2) {
        prisma.$transaction = originalTx;
        signalInFlight();
        await waitToProceed;
      }
      return originalTx(fn, opts);
    };

    // .then(...) triggers Supertest to dispatch the HTTP request immediately
    const normalizePromise = api
      .post(`/api/statements/${statementId}/normalize`)
      .send({})
      .then((res) => res);

    try {
      await inFlightGate;

      // Real PostgreSQL now holds Statement.status = PROCESSING & ImportBatch.status = PROCESSING
      const midBatch = await prisma.importBatch.findUnique({ where: { id: batchId } });
      assert.equal(midBatch.status, "PROCESSING");
      assert.equal(midBatch.completedAt, null);

      const [concNormRes, concCommitRes] = await Promise.all([
        api.post(`/api/statements/${statementId}/normalize`).send({}),
        api.post(`/api/statements/${statementId}/commit`).send({}),
      ]);

      assert.equal(concNormRes.status, 409);
      assert.equal(concNormRes.body.error.code, "NORMALIZATION_IN_PROGRESS");

      assert.equal(concCommitRes.status, 409);
      assert.equal(concCommitRes.body.error.code, "NORMALIZATION_IN_PROGRESS");
    } finally {
      prisma.$transaction = originalTx;
      releaseMidFlight();
    }

    const firstNormRes = await normalizePromise;
    assert.equal(firstNormRes.status, 200);
    assert.equal(firstNormRes.body.data.statementStatus, "PREVIEW_READY");

    const afterBatch = await prisma.importBatch.findUnique({ where: { id: batchId } });
    assert.equal(afterBatch.status, "PREVIEW_READY");
    assert.equal(afterBatch.completedAt, null);

    // Verify a normalization run cannot overwrite a Statement that concurrently reached COMMITTED
    const csv2 = [
      "Date,Description,Amount,Currency",
      "2026-12-03,CONC COMMIT GUARD,-300.00,INR",
    ].join("\n");
    const second = await uploadAndExtract(
      Buffer.from(csv2, "utf8"),
      `phase5-conc-committed-${shortTag}.csv`,
      "text/csv"
    );

    let signalSecondMid;
    let releaseSecondMid;
    const secondGate = new Promise((resolve) => {
      signalSecondMid = resolve;
    });
    const secondWait = new Promise((resolve) => {
      releaseSecondMid = resolve;
    });
    let txCount2 = 0;
    prisma.$transaction = async (fn, opts) => {
      txCount2 += 1;
      if (txCount2 === 2) {
        prisma.$transaction = originalTx;
        signalSecondMid();
        await secondWait;
      }
      return originalTx(fn, opts);
    };

    const guardedNormalize = normalizeStatement(second.statementId, { userId: suiteAuth.userId });
    try {
      await secondGate;
      await prisma.statement.update({
        where: { id: second.statementId },
        data: { status: "COMMITTED" },
      });
    } finally {
      prisma.$transaction = originalTx;
      releaseSecondMid();
    }

    await assert.rejects(
      () => guardedNormalize,
      (err) => err.statusCode === 409 && err.code === "NORMALIZATION_STATE_CONFLICT"
    );
    const guardStmt = await prisma.statement.findUnique({ where: { id: second.statementId } });
    assert.equal(guardStmt.status, "COMMITTED");
  });

  it("concurrency: serializes parallel partial commits via PostgreSQL FOR UPDATE without losing counts or COMMITTED transition", async () => {
    const csvContent = [
      "Date,Description,Amount,Currency",
      "2026-12-01,PARTIAL 1,-10.00,INR",
      "2026-12-02,PARTIAL 2,-20.00,INR",
      "2026-12-03,PARTIAL 3,-30.00,INR",
      "2026-12-04,PARTIAL 4,-40.00,INR",
    ].join("\n");

    const { batchId, statementId } = await uploadAndExtract(
      Buffer.from(csvContent, "utf8"),
      `phase5-conc-commits-${shortTag}.csv`,
      "text/csv"
    );

    const normRes = await api.post(`/api/statements/${statementId}/normalize`).send({});
    assert.equal(normRes.status, 200);
    const ids = normRes.body.data.transactions.map((t) => t.id);
    assert.equal(ids.length, 4);

    // Fire 4 concurrent partial commit HTTP requests in parallel against real PostgreSQL
    const responses = await Promise.all(
      ids.map((id) =>
        api
          .post(`/api/statements/${statementId}/commit`)
          .send({ transactionIds: [id] })
      )
    );

    for (const res of responses) {
      assert.equal(res.status, 200);
    }

    // Also test real pg pool FOR UPDATE lock blocking a concurrent HTTP commit until unlocked
    const pgClient = await pool.connect();
    await pgClient.query("BEGIN");
    await pgClient.query('SELECT id FROM "statements" WHERE id = $1::uuid FOR UPDATE', [statementId]);

    let blockedFinished = false;
    const lockedCommitPromise = api
      .post(`/api/statements/${statementId}/commit`)
      .send({ transactionIds: [ids[0]] })
      .then((res) => {
        blockedFinished = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(blockedFinished, false, "HTTP commit should wait on PostgreSQL FOR UPDATE lock");

    await pgClient.query("COMMIT");
    pgClient.release();

    const blockedRes = await lockedCommitPromise;
    assert.equal(blockedRes.status, 200);
    assert.equal(blockedRes.body.data.statementStatus, "COMMITTED");
    assert.equal(blockedRes.body.data.counts.APPROVED, 4);
    assert.equal(blockedRes.body.data.counts.unresolvedTotal, 0);

    const finalBatch = await prisma.importBatch.findUnique({ where: { id: batchId } });
    assert.equal(finalBatch.status, "COMMITTED");
    assert.ok(finalBatch.completedAt instanceof Date);
  });

  it("commit validation: rejects empty transactionIds [], invalid UUIDs, nonexistent IDs, and foreign statement IDs", async () => {
    const csvA = [
      "Date,Description,Amount,Currency",
      "2026-12-01,STMT A TXN,-100.00,INR",
    ].join("\n");
    const csvB = [
      "Date,Description,Amount,Currency",
      "2026-12-01,STMT B TXN,-200.00,INR",
    ].join("\n");

    const stmtA = await uploadAndExtract(
      Buffer.from(csvA, "utf8"),
      `phase5-val-a-${shortTag}.csv`,
      "text/csv"
    );
    const stmtB = await uploadAndExtract(
      Buffer.from(csvB, "utf8"),
      `phase5-val-b-${shortTag}.csv`,
      "text/csv"
    );

    const normA = await api.post(`/api/statements/${stmtA.statementId}/normalize`).send({});
    const normB = await api.post(`/api/statements/${stmtB.statementId}/normalize`).send({});
    const txnAId = normA.body.data.transactions[0].id;
    const txnBId = normB.body.data.transactions[0].id;

    // 1. HTTP empty array [] rejected
    const httpEmpty = await api
      .post(`/api/statements/${stmtA.statementId}/commit`)
      .send({ transactionIds: [] });
    assert.equal(httpEmpty.status, 400);

    // 2. Direct service empty array [] rejected without approving STAGING rows
    await assert.rejects(
      () => commitStatementTransactions(stmtA.statementId, { transactionIds: [], userId: suiteAuth.userId }),
      (err) => err.statusCode === 400 && err.code === "EMPTY_TRANSACTION_SELECTION"
    );

    // 3. Nonexistent UUID rejected
    const nonexistentRes = await api
      .post(`/api/statements/${stmtA.statementId}/commit`)
      .send({ transactionIds: [crypto.randomUUID()] });
    assert.equal(nonexistentRes.status, 400);
    assert.equal(nonexistentRes.body.error.code, "TRANSACTION_IDS_NOT_FOUND");
    assert.equal(nonexistentRes.body.error.details.nonexistentIds.length, 1);

    // 4. Foreign statement transactionId rejected without approving either statement
    const foreignRes = await api
      .post(`/api/statements/${stmtA.statementId}/commit`)
      .send({ transactionIds: [txnAId, txnBId] });
    assert.equal(foreignRes.status, 400);
    assert.equal(foreignRes.body.error.code, "FOREIGN_TRANSACTION_IDS");
    assert.deepEqual(foreignRes.body.error.details.foreignIds, [txnBId]);

    const afterForeignA = await prisma.transaction.findUnique({ where: { id: txnAId } });
    const afterForeignB = await prisma.transaction.findUnique({ where: { id: txnBId } });
    assert.equal(afterForeignA.reviewStatus, "STAGING");
    assert.equal(afterForeignB.reviewStatus, "STAGING");

    // 5. Omitted transactionIds runs full commit on STMT A only
    const fullCommitA = await api
      .post(`/api/statements/${stmtA.statementId}/commit`)
      .send({});
    assert.equal(fullCommitA.status, 200);
    assert.equal(fullCommitA.body.data.statementStatus, "COMMITTED");
    assert.equal(fullCommitA.body.data.counts.APPROVED, 1);
    const untouchedB = await prisma.transaction.findUnique({ where: { id: txnBId } });
    assert.equal(untouchedB.reviewStatus, "STAGING");
  });

  it("preview before normalization distinguishes awaitingNormalization from unnormalizable errors and reconciles totals", async () => {
    const csvContent = [
      "Date,Description,Amount,Currency",
      "2026-12-01,CLEAN ROW,-50.00,INR",
      "2026-12-02,UNSIGNED DIR,75.00,INR",
      "2026-12-03,BAD PARSE AMT,INVALID,INR",
      "Closing Balance,,,1000.00,INR",
    ].join("\n");

    const { statementId } = await uploadAndExtract(
      Buffer.from(csvContent, "utf8"),
      `phase5-preview-counts-${shortTag}.csv`,
      "text/csv"
    );

    // Preview BEFORE normalization
    const prePreview = await api.get(`/api/statements/${statementId}/preview`);
    assert.equal(prePreview.status, 200);
    assert.equal(prePreview.body.data.normalizationStatus, "NOT_STARTED");
    const preCounts = prePreview.body.data.counts;
    assert.equal(preCounts.totalNormalized, 0);
    assert.equal(preCounts.awaitingNormalizationCount, 2); // CLEAN ROW + UNSIGNED DIR
    assert.equal(preCounts.parserErrorCount, 1); // BAD PARSE AMT
    assert.equal(preCounts.normalizationErrorCount, 0);
    assert.equal(preCounts.unnormalizableErrorCount, 1);
    assert.equal(preCounts.skippedSummaryCount, 1);
    assert.equal(
      preCounts.totalNormalized +
        preCounts.awaitingNormalizationCount +
        preCounts.unnormalizableErrorCount +
        preCounts.skippedSummaryCount,
      preCounts.rawRowTotal
    );

    // Normalize statement
    const normRes = await api.post(`/api/statements/${statementId}/normalize`).send({});
    assert.equal(normRes.status, 200);

    // Preview AFTER normalization
    const postPreview = await api.get(`/api/statements/${statementId}/preview`);
    assert.equal(postPreview.status, 200);
    assert.equal(postPreview.body.data.normalizationStatus, "COMPLETED");
    const postCounts = postPreview.body.data.counts;
    assert.equal(postCounts.totalNormalized, 1);
    assert.equal(postCounts.STAGING, 1);
    assert.equal(postCounts.PENDING, 0);
    assert.equal(postCounts.awaitingNormalizationCount, 0);
    assert.equal(postCounts.parserErrorCount, 1);
    assert.equal(postCounts.normalizationErrorCount, 1); // UNSIGNED DIR failed normalization
    assert.equal(postCounts.unnormalizableErrorCount, 2);
    assert.equal(postCounts.skippedSummaryCount, 1);
    assert.equal(
      postCounts.totalNormalized +
        postCounts.awaitingNormalizationCount +
        postCounts.unnormalizableErrorCount +
        postCounts.skippedSummaryCount,
      postCounts.rawRowTotal
    );
  });

  it("ImportBatch multi-statement sync: transitions to COMMITTED and sets completedAt only when all child Statements commit", async () => {
    const csv1 = [
      "Date,Description,Amount,Currency",
      "2026-12-01,MULTI BATCH ONE,-100.00,INR",
    ].join("\n");
    const csv2 = [
      "Date,Description,Amount,Currency",
      "2026-12-02,MULTI BATCH TWO,-200.00,INR",
    ].join("\n");

    const upRes = await api
      .post("/api/uploads")
      .attach("files", Buffer.from(csv1, "utf8"), {
        filename: `phase5-mb-1-${shortTag}.csv`,
        contentType: "text/csv",
      })
      .attach("files", Buffer.from(csv2, "utf8"), {
        filename: `phase5-mb-2-${shortTag}.csv`,
        contentType: "text/csv",
      });

    assert.equal(upRes.status, 201);
    const batchId = upRes.body.data.batchId;
    createdBatchIds.add(batchId);
    for (const f of upRes.body.data.files) {
      if (f?.statement?.storedFileName) {
        createdFilesOnDisk.add(path.resolve(env.uploadDir, f.statement.storedFileName));
      }
    }

    const [stmt1Id, stmt2Id] = upRes.body.data.files.map((f) => f.statement.id);

    const extBatch = await api.post(`/api/uploads/${batchId}/extract`).send({});
    assert.equal(extBatch.status, 200);

    const normBatch = await api.post(`/api/uploads/${batchId}/normalize`).send({});
    assert.equal(normBatch.status, 200);

    const batchAfterNorm = await prisma.importBatch.findUnique({ where: { id: batchId } });
    assert.equal(batchAfterNorm.status, "PREVIEW_READY");
    assert.equal(batchAfterNorm.completedAt, null);

    // Commit ONLY stmt1
    const commit1 = await api.post(`/api/statements/${stmt1Id}/commit`).send({});
    assert.equal(commit1.status, 200);
    assert.equal(commit1.body.data.statementStatus, "COMMITTED");

    const batchAfterStmt1 = await prisma.importBatch.findUnique({ where: { id: batchId } });
    assert.equal(batchAfterStmt1.status, "PREVIEW_READY");
    assert.equal(batchAfterStmt1.completedAt, null);

    // Commit stmt2 -> now ALL child statements are COMMITTED
    const commit2 = await api.post(`/api/statements/${stmt2Id}/commit`).send({});
    assert.equal(commit2.status, 200);
    assert.equal(commit2.body.data.statementStatus, "COMMITTED");

    const batchAfterAll = await prisma.importBatch.findUnique({ where: { id: batchId } });
    assert.equal(batchAfterAll.status, "COMMITTED");
    assert.ok(batchAfterAll.completedAt instanceof Date);
  });

  it("Account.currency without explicit choice stays null and is never silently defaulted to INR during normalization", async () => {
    const accountWithoutCurrency = await prisma.account.create({
      data: {
        userId: suiteAuth.userId,
        name: `Test Unselected Currency Account ${shortTag}`,
        accountType: "BANK_ACCOUNT",
      },
    });
    createdAccountIds.add(accountWithoutCurrency.id);
    assert.equal(accountWithoutCurrency.currency, null);

    const csvContent = [
      "Date,Description,Amount",
      "2026-12-01,NO CURRENCY ROW,-125.00",
    ].join("\n");

    const { statementId } = await uploadAndExtract(
      Buffer.from(csvContent, "utf8"),
      `phase5-acc-null-cur-${shortTag}.csv`,
      "text/csv"
    );

    await prisma.statement.update({
      where: { id: statementId },
      data: { accountId: accountWithoutCurrency.id },
    });

    const normRes = await api
      .post(`/api/statements/${statementId}/normalize`)
      .send({});

    assert.equal(normRes.status, 200);
    assert.equal(normRes.body.data.counts.PENDING, 1);
    const txn = normRes.body.data.transactions[0];
    assert.equal(txn.currency, null);
    assert.equal(txn.reviewStatus, "PENDING");
    assert.ok(txn.normalizationIssues.some((i) => i.code === "MISSING_CURRENCY"));

    // Contrast: an Account with an explicit EUR selection does apply EUR cleanly
    const eurAccount = await prisma.account.create({
      data: {
        userId: suiteAuth.userId,
        name: `Test Explicit EUR Account ${shortTag}`,
        accountType: "BANK_ACCOUNT",
        currency: "EUR",
      },
    });
    createdAccountIds.add(eurAccount.id);

    const csvContent2 = [
      "Date,Description,Amount",
      "2026-12-02,EXPLICIT ACCOUNT CUR,-85.00",
    ].join("\n");

    const second = await uploadAndExtract(
      Buffer.from(csvContent2, "utf8"),
      `phase5-acc-eur-cur-${shortTag}.csv`,
      "text/csv"
    );
    await prisma.statement.update({
      where: { id: second.statementId },
      data: { accountId: eurAccount.id },
    });

    const normEur = await api
      .post(`/api/statements/${second.statementId}/normalize`)
      .send({});
    assert.equal(normEur.status, 200);
    assert.equal(normEur.body.data.transactions[0].currency, "EUR");
    assert.equal(normEur.body.data.transactions[0].reviewStatus, "STAGING");
  });
});
