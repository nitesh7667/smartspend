/**
 * Schema-agnostic column header detection and row-level extraction validation.
 * Works across varying bank, credit-card, and payment-gateway column names
 * without mutating or inventing any original raw values.
 */

const HEADER_ALIASES = {
  date: [
    "date",
    "txn date",
    "transaction date",
    "value date",
    "val date",
    "posting date",
    "post date",
    "created at",
    "created date",
    "payment date",
    "settlement date",
    "tran date",
    "timestamp",
  ],
  description: [
    "description",
    "narration",
    "particulars",
    "transaction details",
    "txn details",
    "details",
    "remarks",
    "memo",
    "transaction remarks",
    "merchant",
    "merchant name",
    "counterparty",
    "payee",
    "title",
  ],
  debit: [
    "debit",
    "debit amount",
    "debit amt",
    "withdrawal",
    "withdrawal amt",
    "withdrawal amount",
    "withdrawals",
    "dr",
    "dr amount",
    "paid out",
    "outflow",
    "spend",
  ],
  credit: [
    "credit",
    "credit amount",
    "credit amt",
    "deposit",
    "deposit amt",
    "deposit amount",
    "deposits",
    "cr",
    "cr amount",
    "paid in",
    "inflow",
  ],
  amount: [
    "amount",
    "txn amount",
    "transaction amount",
    "gross amount",
    "net amount",
    "value",
    "amt",
    "total amount",
    "billing amount",
  ],
  direction: [
    "dr/cr",
    "cr/dr",
    "d/c",
    "type",
    "txn type",
    "transaction type",
    "direction",
    "indicator",
    "debit/credit",
  ],
  balance: [
    "balance",
    "closing balance",
    "available balance",
    "running balance",
    "closing bal",
    "bal",
  ],
  reference: [
    "reference",
    "ref",
    "ref no",
    "reference no",
    "reference number",
    "utr",
    "utr no",
    "cheque no",
    "chq no",
    "chq/ref number",
    "payment id",
    "txn id",
    "transaction id",
    "order id",
    "settlement id",
  ],
  currency: ["currency", "curr", "ccy", "iso currency"],
  account: ["account", "account no", "account number", "card number", "card no", "card"],
  status: ["status", "payment status", "txn status", "state"],
  fee: ["fee", "fees", "charges", "gateway fee", "commission", "tax"],
};

const SUMMARY_KEYWORDS = [
  "opening balance",
  "closing balance",
  "brought forward",
  "carried forward",
  "total debit",
  "total credit",
  "total withdrawal",
  "total deposit",
  "grand total",
  "statement summary",
  "payment due",
  "minimum amount due",
  "total amount due",
  "available credit limit",
  "credit limit",
  "end of statement",
  "generated on",
];

/**
 * Normalizes a header label for matching while keeping original headers intact.
 */
export function normalizeHeaderLabel(value) {
  return String(value ?? "")
    .replace(/^\uFEFF/, "")
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, " ")
    .trim();
}

/**
 * Matches a single header string to a semantic role (if recognized).
 */
export function matchHeaderRole(headerText) {
  const normalized = normalizeHeaderLabel(headerText);
  if (!normalized) return null;

  for (const [role, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.includes(normalized)) {
      return role;
    }
  }

  // Secondary partial matches for verbose bank headers (e.g., "Withdrawal Amt (INR)")
  for (const [role, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.some((alias) => alias.length >= 4 && normalized.includes(alias))) {
      return role;
    }
  }

  return null;
}

const POSTING_DATE_ALIASES = new Set([
  "value date",
  "val date",
  "posting date",
  "post date",
  "settlement date",
]);

/**
 * Maps an array of header labels to semantic roles.
 * Returns both role->headerName mapping and an array of recognized roles.
 * If both a primary transaction date and a posting/value date column exist,
 * maps them separately to `date` and `postingDate`.
 */
export function buildColumnMapping(headers = []) {
  const roleToColumn = {};
  const columnToRole = {};
  const primaryDateCandidates = [];
  const postingDateCandidates = [];

  for (const rawHeader of headers) {
    const header = String(rawHeader ?? "").trim();
    if (!header) continue;
    const role = matchHeaderRole(header);
    if (role) {
      if (role === "date") {
        const normalized = normalizeHeaderLabel(header);
        const isPostingAlias =
          POSTING_DATE_ALIASES.has(normalized) ||
          [...POSTING_DATE_ALIASES].some((alias) => normalized.includes(alias));
        if (isPostingAlias) {
          postingDateCandidates.push(header);
          columnToRole[header] = "postingDate";
        } else {
          primaryDateCandidates.push(header);
          columnToRole[header] = "date";
        }
      } else {
        columnToRole[header] = role;
        if (!roleToColumn[role]) {
          roleToColumn[role] = header;
        }
      }
    }
  }

  if (primaryDateCandidates.length > 0) {
    roleToColumn.date = primaryDateCandidates[0];
    if (postingDateCandidates.length > 0) {
      roleToColumn.postingDate = postingDateCandidates[0];
    }
  } else if (postingDateCandidates.length > 0) {
    // Fallback when a statement only provides Value Date / Posting Date
    roleToColumn.date = postingDateCandidates[0];
    columnToRole[postingDateCandidates[0]] = "date";
  }

  return { roleToColumn, columnToRole };
}

/**
 * Scans early rows in a tabular dataset to find the most likely transaction header row.
 * Handles statements with bank/account metadata rows before the table header.
 */
export function detectHeaderRow(records, maxScanRows = 25) {
  let bestIndex = -1;
  let bestScore = -1;
  let bestMapping = null;

  const scanLimit = Math.min(records.length, maxScanRows);

  for (let i = 0; i < scanLimit; i += 1) {
    const cells = records[i].map((c) => String(c ?? "").trim());
    const nonEmptyCount = cells.filter(Boolean).length;
    if (nonEmptyCount < 2) continue;

    const { roleToColumn } = buildColumnMapping(cells);
    const matchedRoles = Object.keys(roleToColumn);
    if (matchedRoles.length === 0) continue;

    const hasDate = Boolean(roleToColumn.date);
    const hasDesc = Boolean(roleToColumn.description);
    const hasMoney = Boolean(roleToColumn.amount || roleToColumn.debit || roleToColumn.credit);

    let score = matchedRoles.length * 10;
    if (hasDate) score += 20;
    if (hasDesc) score += 15;
    if (hasMoney) score += 25;

    // Require at least 2 semantic roles AND at least one money or date signal
    if (matchedRoles.length >= 2 && (hasMoney || (hasDate && hasDesc)) && score > bestScore) {
      bestScore = score;
      bestIndex = i;
      bestMapping = roleToColumn;
    }
  }

  if (bestIndex === -1) {
    return { found: false, headerIndex: -1, headers: [], columnMapping: {} };
  }

  const rawHeaders = records[bestIndex].map((cell, idx) => {
    const cleaned = String(cell ?? "").replace(/^\uFEFF/, "").trim();
    return cleaned || `column_${idx + 1}`;
  });

  // Deduplicate identical column headers deterministically so no column data is overwritten
  const seen = new Map();
  const headers = rawHeaders.map((h) => {
    const count = seen.get(h) || 0;
    seen.set(h, count + 1);
    return count === 0 ? h : `${h}_${count + 1}`;
  });

  const { roleToColumn } = buildColumnMapping(headers);
  return {
    found: true,
    headerIndex: bestIndex,
    headers,
    columnMapping: roleToColumn || bestMapping,
  };
}

/**
 * Checks whether a raw string looks like a recognizable date without modifying it.
 */
export function isRecognizableDateText(value) {
  const text = String(value ?? "").trim();
  if (!text) return false;

  // ISO / YYYY-MM-DD / YYYY/MM/DD (with optional time)
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}([T ]\d{1,2}:\d{2}(:\d{2})?.*)?$/.test(text)) {
    return true;
  }
  // DD/MM/YYYY, DD-MM-YYYY, MM/DD/YYYY, DD/MM/YY
  if (/^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}(\s+\d{1,2}:\d{2}(:\d{2})?)?$/.test(text)) {
    return true;
  }
  // DD-MMM-YYYY or DD MMM YYYY or MMM DD, YYYY
  if (/^\d{1,2}[-\s][A-Za-z]{3,9}[-\s,]\d{2,4}$/.test(text)) {
    return true;
  }
  if (/^[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{2,4}$/.test(text)) {
    return true;
  }
  return false;
}

/**
 * Checks whether a raw string represents a valid numeric amount candidate
 * (without mutating the stored raw value).
 */
export function isRecognizableAmountText(value) {
  let text = String(value ?? "").trim();
  if (!text || text === "-" || text === "--" || text.toUpperCase() === "NA") {
    return false;
  }

  // Strip optional accounting parentheses and currency/direction markers for validation only
  text = text
    .replace(/^\((.+)\)$/, "$1")
    .replace(/\s*(CR|DR)$/i, "")
    .replace(/^(US\$|CA\$|AU\$|A\$|S\$|INR|USD|EUR|GBP|AED|SGD|CAD|AUD|KWD|BHD|OMR|JPY|RS\.?|₹|\$|€|£)\s*/i, "")
    .replace(/\s*(INR|USD|EUR|GBP|AED|SGD|CAD|AUD|KWD|BHD|OMR|JPY|RS\.?|₹|\$|€|£)$/i, "")
    .replace(/\s*(CR|DR)$/i, "")
    .replace(/,/g, "")
    .trim();

  return /^[+-]?\d+(\.\d+)?$/.test(text);
}

/**
 * Detects non-transaction summary, opening/closing balance, total, or footer lines.
 */
export function isSummaryOrFooterRow(rawData, columnMapping) {
  const values = Object.entries(rawData)
    .filter(([key]) => !key.startsWith("_"))
    .map(([, v]) => String(v ?? "").trim())
    .filter(Boolean);

  const joinedValues = values.join(" ").toLowerCase();

  if (!joinedValues) return { isSummary: true, reason: "Blank row" };

  const descValue = columnMapping.description ? String(rawData[columnMapping.description] ?? "").toLowerCase().trim() : "";
  const dateValue = columnMapping.date ? String(rawData[columnMapping.date] ?? "").trim() : "";
  const firstCell = (values[0] || "").toLowerCase();

  if (
    /^(total|sub[\s-]?total|totals)$/i.test(firstCell) ||
    /^(total|sub[\s-]?total|totals)$/i.test(descValue) ||
    /^page\s+\d+(\s+of\s+\d+)?$/i.test(joinedValues)
  ) {
    return {
      isSummary: true,
      reason: "Non-transaction summary/footer row.",
    };
  }

  const matchedKeyword = SUMMARY_KEYWORDS.find(
    (kw) => descValue.includes(kw) || joinedValues.includes(kw)
  );

  if (matchedKeyword) {
    // Summary lines typically lack a transaction date or explicitly label statement totals/balances
    if (!dateValue || !isRecognizableDateText(dateValue) || matchedKeyword.includes("balance") || matchedKeyword.includes("total") || matchedKeyword.includes("due")) {
      return {
        isSummary: true,
        reason: `Non-transaction summary/footer row matched '${matchedKeyword}'.`,
      };
    }
  }

  return { isSummary: false };
}

/**
 * Checks if a string contains a PostgreSQL-incompatible NUL (\u0000) byte.
 */
export function containsNulByte(value) {
  return typeof value === "string" && value.includes("\u0000");
}

/**
 * Recursively escapes \u0000 -> "\\u0000" across strings, arrays, and plain objects
 * so PostgreSQL TEXT/JSONB never fails with 22P05 while preserving an audit trail.
 */
export function sanitizePostgresNulBytes(value) {
  if (typeof value === "string") {
    return value.includes("\u0000") ? value.replaceAll("\u0000", "\\u0000") : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePostgresNulBytes(item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const safeKey = typeof k === "string" && k.includes("\u0000") ? k.replaceAll("\u0000", "\\u0000") : k;
      out[safeKey] = sanitizePostgresNulBytes(v);
    }
    return out;
  }
  return value;
}

/**
 * Evaluates an extracted row for completeness and assigns parseStatus + validationIssues
 * without altering original row values.
 */
export function evaluateExtractedRow(rawData, columnMapping, extraColumnCount = 0, extraIssues = []) {
  const issues = [...extraIssues];

  const summaryCheck = isSummaryOrFooterRow(rawData, columnMapping);
  if (summaryCheck.isSummary) {
    return {
      parseStatus: "SKIPPED_SUMMARY",
      validationIssues: [{ code: "NON_TRANSACTION_ROW", message: summaryCheck.reason }],
      rowClassification: "summary",
    };
  }

  const rawDate = columnMapping.date ? String(rawData[columnMapping.date] ?? "").trim() : "";
  const rawDesc = columnMapping.description
    ? String(rawData[columnMapping.description] ?? "").trim()
    : "";
  const rawAmount = columnMapping.amount ? String(rawData[columnMapping.amount] ?? "").trim() : "";
  const rawDebit = columnMapping.debit ? String(rawData[columnMapping.debit] ?? "").trim() : "";
  const rawCredit = columnMapping.credit ? String(rawData[columnMapping.credit] ?? "").trim() : "";

  let hasFatalError = false;

  // Date validation
  if (!columnMapping.date) {
    issues.push({ code: "MISSING_DATE_COLUMN", message: "No date column detected in statement." });
    hasFatalError = true;
  } else if (!rawDate) {
    issues.push({ code: "MISSING_DATE", message: "Transaction date value is empty." });
    hasFatalError = true;
  } else if (!isRecognizableDateText(rawDate)) {
    issues.push({
      code: "UNRECOGNIZED_DATE_FORMAT",
      message: `Date value '${rawDate}' does not match a known date format.`,
    });
    hasFatalError = true;
  }

  // Amount validation (either single amount column OR split debit/credit columns)
  const hasSplitMoneyCols = Boolean(columnMapping.debit || columnMapping.credit);
  if (!columnMapping.amount && !hasSplitMoneyCols) {
    issues.push({
      code: "MISSING_AMOUNT_COLUMN",
      message: "No amount, debit, or credit column detected.",
    });
    hasFatalError = true;
  } else if (columnMapping.amount && !hasSplitMoneyCols) {
    if (!rawAmount) {
      issues.push({ code: "MISSING_AMOUNT", message: "Transaction amount is empty." });
      hasFatalError = true;
    } else if (!isRecognizableAmountText(rawAmount)) {
      issues.push({
        code: "INVALID_AMOUNT_FORMAT",
        message: `Amount value '${rawAmount}' is not numeric.`,
      });
      hasFatalError = true;
    }
  } else {
    // Split debit/credit (or both amount + split)
    const validAmount = rawAmount && isRecognizableAmountText(rawAmount);
    const validDebit = rawDebit && isRecognizableAmountText(rawDebit);
    const validCredit = rawCredit && isRecognizableAmountText(rawCredit);

    const hasAnyRawMoney = Boolean(rawAmount || rawDebit || rawCredit);
    if (!hasAnyRawMoney) {
      issues.push({
        code: "MISSING_AMOUNT",
        message: "Both debit and credit amount fields are empty.",
      });
      hasFatalError = true;
    } else if (!validAmount && !validDebit && !validCredit) {
      issues.push({
        code: "INVALID_AMOUNT_FORMAT",
        message: "Debit/Credit/Amount fields contain non-numeric values.",
      });
      hasFatalError = true;
    }
  }

  // Non-fatal warnings (missing optional/descriptive fields or extra ragged CSV columns)
  if (!columnMapping.description) {
    issues.push({
      code: "MISSING_DESCRIPTION_COLUMN",
      message: "No description/narration column detected.",
    });
  } else if (!rawDesc) {
    issues.push({
      code: "EMPTY_DESCRIPTION",
      message: "Transaction narration/description is empty.",
    });
  }

  if (extraColumnCount > 0) {
    issues.push({
      code: "EXTRA_COLUMNS_PRESENT",
      message: `Row contains ${extraColumnCount} extra column(s) beyond the header row.`,
    });
  }

  if (issues.some((issue) => issue.severity === "error")) {
    hasFatalError = true;
  }

  if (hasFatalError) {
    return {
      parseStatus: "ERROR",
      validationIssues: issues,
      rowClassification: "transaction",
    };
  }

  if (issues.length > 0) {
    return {
      parseStatus: "WARNING",
      validationIssues: issues,
      rowClassification: "transaction",
    };
  }

  return {
    parseStatus: "VALID",
    validationIssues: null,
    rowClassification: "transaction",
  };
}
