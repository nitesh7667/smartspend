import * as XLSX from "xlsx";
import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import { buildTrackerWhereClause } from "./transactionTracker.service.js";
import { toDecimal } from "./reconciliationEngine.js";

const MAX_EXPORT_ROWS = 10_000;

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
const CANONICAL_DECIMAL_RE = /^-?\d+(?:\.\d{1,4})?$/;

/**
 * Neutralizes spreadsheet formula injection in untrusted text fields by prefixing
 * values starting with =, +, -, @, tab, or CR with a single quote (').
 */
export function sanitizeSpreadsheetText(value) {
  const str = String(value ?? "");
  if (!str) return "";
  if (FORMULA_TRIGGER_RE.test(str)) {
    return `'${str}`;
  }
  return str;
}

function formatExactDecimalString(value) {
  const dec = value instanceof Prisma.Decimal ? value : new Prisma.Decimal(String(value));
  const fixed = dec.toFixed(4);
  if (!CANONICAL_DECIMAL_RE.test(fixed)) {
    throw new Error(`Invalid decimal export literal: ${fixed}`);
  }
  return fixed;
}

function escapeCsvCell(value) {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

const EXPORT_HEADERS = [
  "TransactionId",
  "Date",
  "RawDateText",
  "Description",
  "Merchant",
  "Amount",
  "SignedAmount",
  "Direction",
  "Currency",
  "Category",
  "ReviewStatus",
  "ReconciliationStatus",
  "IsExcludedFromSpend",
  "ExclusionReason",
  "Notes",
  "AccountName",
  "PaymentMethod",
  "SourceFile",
  "SourceSheet",
  "SourcePage",
  "SourceRow",
];

function buildExportRowValues(txn) {
  const dateStr = txn.transactionDate ? txn.transactionDate.toISOString().slice(0, 10) : "";
  const amountExact = formatExactDecimalString(txn.amount);
  const signedExact = formatExactDecimalString(txn.signedAmount);

  return [
    txn.id,
    dateStr,
    sanitizeSpreadsheetText(txn.rawDateText || ""),
    sanitizeSpreadsheetText(txn.description || ""),
    sanitizeSpreadsheetText(txn.merchant || ""),
    amountExact,
    signedExact,
    txn.direction,
    txn.currency || "",
    sanitizeSpreadsheetText(txn.category?.name || "Uncategorized"),
    txn.reviewStatus,
    txn.reconciliationStatus,
    txn.isExcludedFromSpend ? "true" : "false",
    sanitizeSpreadsheetText(txn.exclusionReason || ""),
    sanitizeSpreadsheetText(txn.notes || ""),
    sanitizeSpreadsheetText(txn.account?.name || txn.accountName || ""),
    txn.paymentMethod || "",
    sanitizeSpreadsheetText(txn.statement?.originalFileName || ""),
    sanitizeSpreadsheetText(txn.rawRow?.sheetName || ""),
    txn.sourcePage !== null && txn.sourcePage !== undefined ? String(txn.sourcePage) : "",
    txn.sourceRow !== null && txn.sourceRow !== undefined ? String(txn.sourceRow) : "",
  ];
}

export async function generateTransactionExport({ format = "csv", ...filters } = {}) {
  const userId = assertTenantUserId(filters.userId);
  const where = buildTrackerWhereClause({ ...filters, userId });

  const txns = await prisma.transaction.findMany({
    where,
    include: {
      category: { select: { name: true, slug: true } },
      account: { select: { name: true } },
      statement: { select: { originalFileName: true } },
      rawRow: { select: { sheetName: true } },
    },
    orderBy: [{ transactionDate: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    take: MAX_EXPORT_ROWS,
  });

  if (format === "csv") {
    const lines = [EXPORT_HEADERS.map(escapeCsvCell).join(",")];
    for (const t of txns) {
      lines.push(buildExportRowValues(t).map(escapeCsvCell).join(","));
    }
    const csvBuffer = Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8");
    return {
      contentType: "text/csv; charset=utf-8",
      filename: "smartspend-transactions.csv",
      buffer: csvBuffer,
      rowCount: txns.length,
    };
  }

  // Excel (.xlsx): write EVERY cell explicitly as string type `{ t: "s", v }` (no float rounding, no `.f` formulas)
  const wb = XLSX.utils.book_new();
  const wsData = {};
  const setStringCell = (rowIdx, colIdx, text) => {
    const ref = XLSX.utils.encode_cell({ r: rowIdx, c: colIdx });
    wsData[ref] = { t: "s", v: String(text ?? "") };
  };

  for (let c = 0; c < EXPORT_HEADERS.length; c += 1) {
    setStringCell(0, c, EXPORT_HEADERS[c]);
  }

  // Compute exact per-currency summary using Prisma.Decimal for the Summary sheet
  const summaryByCurrency = new Map();
  for (let i = 0; i < txns.length; i += 1) {
    const t = txns[i];
    const rowVals = buildExportRowValues(t);
    for (let c = 0; c < rowVals.length; c += 1) {
      setStringCell(i + 1, c, rowVals[c]);
    }

    if (t.currency) {
      if (!summaryByCurrency.has(t.currency)) {
        summaryByCurrency.set(t.currency, {
          nonExcludedDebit: new Prisma.Decimal("0"),
          credit: new Prisma.Decimal("0"),
          count: 0,
        });
      }
      const b = summaryByCurrency.get(t.currency);
      b.count += 1;
      if (t.direction === "DEBIT" && !t.isExcludedFromSpend) {
        b.nonExcludedDebit = b.nonExcludedDebit.add(toDecimal(t.amount));
      } else if (t.direction === "CREDIT" && !t.isExcludedFromSpend) {
        b.credit = b.credit.add(toDecimal(t.amount));
      }
    }
  }

  wsData["!ref"] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: txns.length, c: EXPORT_HEADERS.length - 1 },
  });
  XLSX.utils.book_append_sheet(wb, wsData, "Transactions");

  const summarySheet = {};
  const sumHeaders = ["Currency", "TransactionCount", "NonExcludedDebitTotal", "NonExcludedCreditTotal"];
  for (let c = 0; c < sumHeaders.length; c += 1) {
    summarySheet[XLSX.utils.encode_cell({ r: 0, c })] = { t: "s", v: sumHeaders[c] };
  }
  const entries = [...summaryByCurrency.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (let r = 0; r < entries.length; r += 1) {
    const [cur, stats] = entries[r];
    const rowCells = [
      cur,
      String(stats.count),
      stats.nonExcludedDebit.toFixed(4),
      stats.credit.toFixed(4),
    ];
    for (let c = 0; c < rowCells.length; c += 1) {
      summarySheet[XLSX.utils.encode_cell({ r: r + 1, c })] = { t: "s", v: rowCells[c] };
    }
  }
  summarySheet["!ref"] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: entries.length, c: sumHeaders.length - 1 },
  });
  XLSX.utils.book_append_sheet(wb, summarySheet, "Summary");

  const xlsxBuffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  return {
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    filename: "smartspend-transactions.xlsx",
    buffer: xlsxBuffer,
    rowCount: txns.length,
  };
}
