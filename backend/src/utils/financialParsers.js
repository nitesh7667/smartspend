import { Prisma } from "../../generated/prisma/client.ts";

const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
const DOLLAR_ISO_CODES = new Set(["USD", "CAD", "AUD", "NZD", "SGD", "HKD"]);

const MONTH_MAP = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const KNOWN_ISO_CODES = new Set([
  "INR",
  "USD",
  "EUR",
  "GBP",
  "AED",
  "SGD",
  "CAD",
  "AUD",
  "NZD",
  "HKD",
  "CHF",
  "JPY",
  "CNY",
  "SAR",
  "QAR",
  "KWD",
  "BHD",
  "OMR",
]);

function expandTwoDigitYear(yy) {
  return yy < 70 ? 2000 + yy : 1900 + yy;
}

function buildUtcDateOnly(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

/**
 * Infers a statement-wide DMY vs MDY date order ONLY when unambiguous rows (day > 12)
 * agree consistently across the statement, or when an explicit user hint is provided.
 */
export function inferStatementDateFormat(rawDateStrings = [], dateFormatHint = null) {
  if (dateFormatHint === "DD/MM/YYYY") {
    return {
      resolvedOrder: "DMY",
      source: "user_hint",
      reason: "Explicit user dateFormatHint DD/MM/YYYY applied.",
      ddMmEvidence: 0,
      mmDdEvidence: 0,
    };
  }

  if (dateFormatHint === "MM/DD/YYYY") {
    return {
      resolvedOrder: "MDY",
      source: "user_hint",
      reason: "Explicit user dateFormatHint MM/DD/YYYY applied.",
      ddMmEvidence: 0,
      mmDdEvidence: 0,
    };
  }

  let ddMmEvidence = 0;
  let mmDdEvidence = 0;

  for (const raw of rawDateStrings) {
    const text = String(raw ?? "").trim();
    if (!text) continue;
    const match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/);
    if (!match) continue;

    const first = Number.parseInt(match[1], 10);
    const second = Number.parseInt(match[2], 10);
    if (first > 12 && second >= 1 && second <= 12) {
      ddMmEvidence += 1;
    } else if (second > 12 && first >= 1 && first <= 12) {
      mmDdEvidence += 1;
    }
  }

  if (ddMmEvidence > 0 && mmDdEvidence === 0) {
    return {
      resolvedOrder: "DMY",
      source: "inferred",
      reason: `Inferred DD/MM/YYYY from ${ddMmEvidence} unambiguous statement row(s) with day > 12.`,
      ddMmEvidence,
      mmDdEvidence,
    };
  }

  if (mmDdEvidence > 0 && ddMmEvidence === 0) {
    return {
      resolvedOrder: "MDY",
      source: "inferred",
      reason: `Inferred MM/DD/YYYY from ${mmDdEvidence} unambiguous statement row(s) with day > 12.`,
      ddMmEvidence,
      mmDdEvidence,
    };
  }

  if (ddMmEvidence > 0 && mmDdEvidence > 0) {
    return {
      resolvedOrder: null,
      source: "conflicting",
      reason: `Conflicting date evidence in statement (${ddMmEvidence} DMY vs ${mmDdEvidence} MDY rows).`,
      ddMmEvidence,
      mmDdEvidence,
    };
  }

  return {
    resolvedOrder: null,
    source: "insufficient",
    reason: "No unambiguous DD/MM vs MM/DD evidence found in statement.",
    ddMmEvidence: 0,
    mmDdEvidence: 0,
  };
}

/**
 * Deterministically parses a raw date text into a UTC date-only Date object.
 * Never calls `new Date(string)` and never silently guesses ambiguous `AA/BB/YYYY` dates.
 */
export function parseDeterministicDate(rawDateText, formatContext = {}) {
  const text = String(rawDateText ?? "").trim();
  if (!text) {
    return { ok: false, code: "MISSING_DATE", message: "Date text is empty." };
  }

  // 1. ISO / YYYY-MM-DD / YYYY/MM/DD (with optional timestamp)
  const isoMatch = text.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
  );
  if (isoMatch) {
    const dt = buildUtcDateOnly(
      Number.parseInt(isoMatch[1], 10),
      Number.parseInt(isoMatch[2], 10),
      Number.parseInt(isoMatch[3], 10)
    );
    if (!dt) {
      return { ok: false, code: "INVALID_DATE", message: `Invalid calendar date '${text}'.` };
    }
    return { ok: true, date: dt, ambiguous: false, inferredFrom: "iso" };
  }

  // 2. DD-MMM-YYYY or DD MMM YYYY or DD-MMM-YY
  const dmyTextMatch = text.match(/^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s,](\d{2,4})$/);
  if (dmyTextMatch) {
    const day = Number.parseInt(dmyTextMatch[1], 10);
    const month = MONTH_MAP[dmyTextMatch[2].toLowerCase()];
    let year = Number.parseInt(dmyTextMatch[3], 10);
    if (dmyTextMatch[3].length === 2) year = expandTwoDigitYear(year);
    const dt = month ? buildUtcDateOnly(year, month, day) : null;
    if (!dt) {
      return { ok: false, code: "INVALID_DATE", message: `Invalid calendar date '${text}'.` };
    }
    return { ok: true, date: dt, ambiguous: false, inferredFrom: "named_month" };
  }

  // 3. MMM DD, YYYY or MMM DD YYYY
  const mdyTextMatch = text.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{2,4})$/);
  if (mdyTextMatch) {
    const month = MONTH_MAP[mdyTextMatch[1].toLowerCase()];
    const day = Number.parseInt(mdyTextMatch[2], 10);
    let year = Number.parseInt(mdyTextMatch[3], 10);
    if (mdyTextMatch[3].length === 2) year = expandTwoDigitYear(year);
    const dt = month ? buildUtcDateOnly(year, month, day) : null;
    if (!dt) {
      return { ok: false, code: "INVALID_DATE", message: `Invalid calendar date '${text}'.` };
    }
    return { ok: true, date: dt, ambiguous: false, inferredFrom: "named_month" };
  }

  // 4. Numeric AA/BB/YYYY or AA-BB-YYYY (and 2-digit YY)
  const numMatch = text.match(
    /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/
  );
  if (numMatch) {
    const first = Number.parseInt(numMatch[1], 10);
    const second = Number.parseInt(numMatch[2], 10);
    let year = Number.parseInt(numMatch[3], 10);
    if (numMatch[3].length === 2) year = expandTwoDigitYear(year);

    if (first > 12 && second >= 1 && second <= 12) {
      const dt = buildUtcDateOnly(year, second, first);
      if (!dt) {
        return { ok: false, code: "INVALID_DATE", message: `Invalid calendar date '${text}'.` };
      }
      return { ok: true, date: dt, ambiguous: false, inferredFrom: "unambiguous_dmy" };
    }

    if (second > 12 && first >= 1 && first <= 12) {
      const dt = buildUtcDateOnly(year, first, second);
      if (!dt) {
        return { ok: false, code: "INVALID_DATE", message: `Invalid calendar date '${text}'.` };
      }
      return { ok: true, date: dt, ambiguous: false, inferredFrom: "unambiguous_mdy" };
    }

    if (first >= 1 && first <= 12 && second >= 1 && second <= 12) {
      const order = formatContext?.resolvedOrder;
      if (order === "DMY") {
        const dt = buildUtcDateOnly(year, second, first);
        if (!dt) {
          return { ok: false, code: "INVALID_DATE", message: `Invalid calendar date '${text}'.` };
        }
        return {
          ok: true,
          date: dt,
          ambiguous: false,
          inferredFrom: formatContext.source || "inferred_dmy",
          inferenceReason: formatContext.reason,
        };
      }
      if (order === "MDY") {
        const dt = buildUtcDateOnly(year, first, second);
        if (!dt) {
          return { ok: false, code: "INVALID_DATE", message: `Invalid calendar date '${text}'.` };
        }
        return {
          ok: true,
          date: dt,
          ambiguous: false,
          inferredFrom: formatContext.source || "inferred_mdy",
          inferenceReason: formatContext.reason,
        };
      }

      return {
        ok: true,
        date: null,
        ambiguous: true,
        code:
          formatContext?.source === "conflicting"
            ? "CONFLICTING_DATE_FORMATS"
            : "AMBIGUOUS_DATE_FORMAT",
        message: `Date '${text}' is ambiguous between DD/MM and MM/DD (${formatContext?.reason || "no disambiguating hint"}).`,
      };
    }

    return { ok: false, code: "INVALID_DATE", message: `Invalid calendar date '${text}'.` };
  }

  return {
    ok: false,
    code: "UNRECOGNIZED_DATE_FORMAT",
    message: `Date '${text}' could not be parsed deterministically.`,
  };
}

/**
 * Detects whether the statement's amounts follow standard (1,234.56) or
 * European (1.234,56) decimal formatting so single-separator tokens can be validated safely.
 */
export function inferDocumentNumberStyle(rawAmountStrings = []) {
  let standardEvidence = 0;
  let europeanEvidence = 0;

  for (const raw of rawAmountStrings) {
    const cleaned = String(raw ?? "")
      .replace(/^\((.+)\)$/, "$1")
      .replace(/[^0-9.,]/g, "");
    if (!cleaned) continue;

    if (/^\d{1,3}(,\d{2,3})+\.\d{1,4}$/.test(cleaned) || /^\d+\.\d{1,2}$/.test(cleaned)) {
      standardEvidence += 1;
    } else if (/^\d{1,3}(\.\d{3})+,\d{1,4}$/.test(cleaned) || /^\d+,\d{1,2}$/.test(cleaned)) {
      europeanEvidence += 1;
    }
  }

  if (europeanEvidence > 0 && standardEvidence === 0) return "european";
  if (standardEvidence > 0 && europeanEvidence === 0) return "standard";
  if (europeanEvidence > 0 && standardEvidence > 0) return "mixed";
  return "unknown";
}

/**
 * Extracts explicit currency clues from text or column headers.
 * Never infers USD from a bare `$` symbol alone.
 */
export function extractCurrencySignal(rawText, headerText = "") {
  const combined = `${String(rawText ?? "")} ${String(headerText ?? "")}`.trim();
  if (!combined) return { code: null, ambiguousSymbol: null };

  // 1. Explicit 3-letter ISO code (e.g., INR, USD, KWD, EUR)
  const isoMatches = combined.toUpperCase().match(/\b[A-Z]{3}\b/g) || [];
  for (const token of isoMatches) {
    if (KNOWN_ISO_CODES.has(token)) {
      return { code: token, ambiguousSymbol: null };
    }
  }

  // 2. Qualified dollar symbols (unambiguous)
  if (/US\$/i.test(combined)) return { code: "USD", ambiguousSymbol: null };
  if (/CA\$/i.test(combined)) return { code: "CAD", ambiguousSymbol: null };
  if (/(?:AU\$|A\$)/i.test(combined)) return { code: "AUD", ambiguousSymbol: null };
  if (/S\$/i.test(combined)) return { code: "SGD", ambiguousSymbol: null };

  // 3. Unambiguous non-dollar currency symbols
  if (combined.includes("₹") || /\bRS\.?\b/i.test(combined)) {
    return { code: "INR", ambiguousSymbol: null };
  }
  if (combined.includes("€")) return { code: "EUR", ambiguousSymbol: null };
  if (combined.includes("£")) return { code: "GBP", ambiguousSymbol: null };

  // 4. Ambiguous symbols (bare $ or ¥)
  if (combined.includes("$")) {
    return { code: null, ambiguousSymbol: "$" };
  }
  if (combined.includes("¥")) {
    return { code: null, ambiguousSymbol: "¥" };
  }

  return { code: null, ambiguousSymbol: null };
}

/**
 * Resolves row currency deterministically without silently inventing "INR".
 */
export function resolveCurrency({
  rawCurrencyCell = "",
  rawAmountTexts = [],
  headerTexts = [],
  defaultCurrency = null,
}) {
  const issues = [];
  const cellText = String(rawCurrencyCell ?? "").trim().toUpperCase();

  if (cellText) {
    if (/^[A-Z]{3}$/.test(cellText)) {
      return { currency: cellText, issues, needsReview: false };
    }
    const cellSignal = extractCurrencySignal(cellText);
    if (cellSignal.code) {
      return { currency: cellSignal.code, issues, needsReview: false };
    }
    issues.push({
      code: "INVALID_CURRENCY_CODE",
      message: `Currency value '${rawCurrencyCell}' is not a valid ISO 4217 code.`,
    });
  }

  let ambiguousSymbol = null;
  for (const amtText of rawAmountTexts) {
    const signal = extractCurrencySignal(amtText);
    if (signal.code) {
      return { currency: signal.code, issues, needsReview: false };
    }
    if (signal.ambiguousSymbol) {
      ambiguousSymbol = signal.ambiguousSymbol;
    }
  }

  for (const headerText of headerTexts) {
    const signal = extractCurrencySignal(headerText);
    if (signal.code) {
      return { currency: signal.code, issues, needsReview: false };
    }
    if (!ambiguousSymbol && signal.ambiguousSymbol) {
      ambiguousSymbol = signal.ambiguousSymbol;
    }
  }

  if (ambiguousSymbol) {
    if (defaultCurrency) {
      const compatibleDollar = ambiguousSymbol === "$" && DOLLAR_ISO_CODES.has(defaultCurrency);
      if (compatibleDollar) {
        return { currency: defaultCurrency, issues, needsReview: false };
      }
      issues.push({
        code: "AMBIGUOUS_CURRENCY_SYMBOL",
        message: `Ambiguous symbol '${ambiguousSymbol}' found with defaultCurrency '${defaultCurrency}'; flagged for review.`,
      });
      return { currency: null, issues, needsReview: true };
    }
    issues.push({
      code: "AMBIGUOUS_CURRENCY_SYMBOL",
      message: `Ambiguous currency symbol '${ambiguousSymbol}' cannot be inferred as USD/JPY without an explicit ISO code or defaultCurrency.`,
    });
    return { currency: null, issues, needsReview: true };
  }

  if (defaultCurrency) {
    return { currency: defaultCurrency, issues, needsReview: false };
  }

  issues.push({
    code: "MISSING_CURRENCY",
    message: "No currency code or unambiguous symbol found; currency left null for review.",
  });
  return { currency: null, issues, needsReview: true };
}

/**
 * Parses a raw amount string into an exact Prisma.Decimal using deterministic
 * separator & sign rules. Never uses JS Number / parseFloat arithmetic.
 */
export function parseDecimalAmount(rawInput, { currency = null, numberStyle = "standard" } = {}) {
  const originalText = String(rawInput ?? "").trim();
  if (!originalText || originalText === "-" || originalText === "--" || originalText.toUpperCase() === "NA") {
    return { ok: false, code: "MISSING_AMOUNT", message: "Amount value is empty." };
  }

  let working = originalText;
  let isParentheses = false;
  if (/^\((.+)\)$/.test(working)) {
    isParentheses = true;
    working = working.slice(1, -1).trim();
  }

  let explicitIndicator = null;
  const trailingDir = working.match(/\s+(CR|DR)$/i);
  if (trailingDir) {
    explicitIndicator = trailingDir[1].toUpperCase() === "CR" ? "CREDIT" : "DEBIT";
    working = working.slice(0, trailingDir.index).trim();
  }

  // Strip recognized currency tokens/symbols (prefix or suffix)
  working = working
    .replace(/^(US\$|CA\$|AU\$|A\$|S\$|RS\.?|INR|USD|EUR|GBP|AED|SGD|CAD|AUD|KWD|BHD|OMR|JPY|CNY|CHF|₹|\$|€|£|¥)\s*/i, "")
    .replace(/\s*(INR|USD|EUR|GBP|AED|SGD|CAD|AUD|KWD|BHD|OMR|JPY|CNY|CHF|₹|\$|€|£|¥)$/i, "")
    .trim();

  let explicitSign = null;
  if (working.startsWith("-")) {
    explicitSign = "NEGATIVE";
    working = working.slice(1).trim();
  } else if (working.startsWith("+")) {
    explicitSign = "POSITIVE";
    working = working.slice(1).trim();
  }

  if (!working || !/^[0-9.,]+$/.test(working)) {
    return {
      ok: false,
      code: "INVALID_AMOUNT_FORMAT",
      message: `Amount '${originalText}' contains non-numeric characters.`,
    };
  }

  const hasComma = working.includes(",");
  const hasDot = working.includes(".");
  let normalizedNumeric = null;

  if (!hasComma && !hasDot) {
    normalizedNumeric = working;
  } else if (!hasComma && hasDot) {
    const dotParts = working.split(".");
    if (dotParts.length === 2) {
      const [intPart, fracPart] = dotParts;
      if (!intPart && !fracPart) {
        return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid amount '${originalText}'.` };
      }
      // Check European thousands ambiguity on `1.234` (exactly 3 digits after single dot)
      if (fracPart.length === 3 && (numberStyle === "european" || numberStyle === "mixed")) {
        if (numberStyle === "european" && !THREE_DECIMAL_CURRENCIES.has(currency || "")) {
          normalizedNumeric = `${intPart}${fracPart}`;
        } else {
          return {
            ok: false,
            code: "AMBIGUOUS_AMOUNT_SEPARATOR",
            message: `Amount '${originalText}' has ambiguous '.' separator with 3 trailing digits.`,
          };
        }
      } else {
        normalizedNumeric = `${intPart || "0"}.${fracPart}`;
      }
    } else if (/^\d{1,3}(\.\d{3})+$/.test(working)) {
      // Multi-dot European thousands grouping (e.g., 1.234.567)
      normalizedNumeric = working.replaceAll(".", "");
    } else {
      return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid amount '${originalText}'.` };
    }
  } else if (hasComma && !hasDot) {
    const commaParts = working.split(",");
    if (commaParts.length === 2) {
      const [intPart, fracPart] = commaParts;
      if (!intPart || !fracPart) {
        return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid amount '${originalText}'.` };
      }
      if (fracPart.length <= 2) {
        // Unambiguous European decimal comma (e.g. 1250,50 or 12,5)
        normalizedNumeric = `${intPart}.${fracPart}`;
      } else if (fracPart.length === 3) {
        // 1,234 could be thousands (1234) or 3-decimal European (1.234)
        if (THREE_DECIMAL_CURRENCIES.has(currency || "") || numberStyle === "european" || numberStyle === "mixed") {
          return {
            ok: false,
            code: "AMBIGUOUS_AMOUNT_SEPARATOR",
            message: `Amount '${originalText}' has ambiguous ',' separator with 3 trailing digits.`,
          };
        }
        normalizedNumeric = `${intPart}${fracPart}`;
      } else {
        return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid amount '${originalText}'.` };
      }
    } else if (/^\d{1,3}(,\d{2,3})+$/.test(working) && commaParts[commaParts.length - 1].length === 3) {
      // Standard or Indian thousands grouping (1,234,567 or 1,25,000)
      normalizedNumeric = working.replaceAll(",", "");
    } else {
      return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid amount '${originalText}'.` };
    }
  } else {
    // Both ',' and '.' are present
    const lastComma = working.lastIndexOf(",");
    const lastDot = working.lastIndexOf(".");

    if (lastDot > lastComma) {
      // Standard: commas for thousands, dot for decimals (e.g. 1,234.56 or 1,25,000.50)
      const intSection = working.slice(0, lastDot);
      const fracSection = working.slice(lastDot + 1);
      if (!/^\d{1,3}(,\d{2,3})+$/.test(intSection) || !/^\d{1,4}$/.test(fracSection)) {
        return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid amount '${originalText}'.` };
      }
      normalizedNumeric = `${intSection.replaceAll(",", "")}.${fracSection}`;
    } else {
      // European: dots for thousands, comma for decimals (e.g. 1.234,56)
      const intSection = working.slice(0, lastComma);
      const fracSection = working.slice(lastComma + 1);
      if (!/^\d{1,3}(\.\d{3})+$/.test(intSection) || !/^\d{1,4}$/.test(fracSection)) {
        return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid amount '${originalText}'.` };
      }
      normalizedNumeric = `${intSection.replaceAll(".", "")}.${fracSection}`;
    }
  }

  let decimal;
  try {
    decimal = new Prisma.Decimal(normalizedNumeric);
  } catch {
    return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid decimal '${originalText}'.` };
  }

  if (!decimal.isFinite() || decimal.isNegative()) {
    return { ok: false, code: "INVALID_AMOUNT_FORMAT", message: `Invalid amount '${originalText}'.` };
  }

  if (decimal.decimalPlaces() > 4) {
    return {
      ok: false,
      code: "AMOUNT_PRECISION_EXCEEDED",
      message: `Amount '${originalText}' exceeds maximum supported 4 decimal places.`,
    };
  }

  const isNegativeSign = isParentheses || explicitSign === "NEGATIVE";
  const isPositiveSign = !isParentheses && explicitSign === "POSITIVE";

  return {
    ok: true,
    decimal,
    isZero: decimal.isZero(),
    isNegativeSign,
    isPositiveSign,
    explicitIndicator,
  };
}

/**
 * Resolves direction from explicit Dr/Cr or transaction-type text tokens.
 */
export function parseDirectionText(rawDirText) {
  const normalized = String(rawDirText ?? "").trim().toUpperCase();
  if (!normalized) return null;

  if (
    normalized === "DR" ||
    normalized === "D" ||
    normalized === "DEBIT" ||
    normalized === "DEBITS" ||
    normalized === "WD" ||
    normalized === "WITHDRAWAL" ||
    normalized === "OUTFLOW" ||
    normalized === "PAID"
  ) {
    return "DEBIT";
  }

  if (
    normalized === "CR" ||
    normalized === "C" ||
    normalized === "CREDIT" ||
    normalized === "CREDITS" ||
    normalized === "DEP" ||
    normalized === "DEPOSIT" ||
    normalized === "INFLOW" ||
    normalized === "REFUND" ||
    normalized === "CAPTURED" ||
    normalized === "SETTLED"
  ) {
    return "CREDIT";
  }

  return null;
}

/**
 * Resolves canonical positive `amount`, `direction` (DEBIT|CREDIT), and `signedAmount`
 * across split debit/credit columns, amount+direction columns, and signed amount columns.
 * Never invents missing amounts or defaults unsigned ambiguous amounts to DEBIT.
 */
export function resolveAmountAndDirection({
  rawDebitText = "",
  rawCreditText = "",
  rawAmountText = "",
  rawDirectionText = "",
  hasSplitColumns = false,
  currency = null,
  numberStyle = "standard",
}) {
  const debitStr = String(rawDebitText ?? "").trim();
  const creditStr = String(rawCreditText ?? "").trim();
  const amountStr = String(rawAmountText ?? "").trim();
  const dirStr = String(rawDirectionText ?? "").trim();

  const hasDebitToken = Boolean(debitStr && debitStr !== "-" && debitStr !== "--");
  const hasCreditToken = Boolean(creditStr && creditStr !== "-" && creditStr !== "--");

  // 1. Split Debit / Credit columns
  if (hasSplitColumns && (hasDebitToken || hasCreditToken)) {
    const debitParsed = hasDebitToken
      ? parseDecimalAmount(debitStr, { currency, numberStyle })
      : null;
    const creditParsed = hasCreditToken
      ? parseDecimalAmount(creditStr, { currency, numberStyle })
      : null;

    if (debitParsed && !debitParsed.ok) return debitParsed;
    if (creditParsed && !creditParsed.ok) return creditParsed;

    const debitNonZero = debitParsed && !debitParsed.isZero;
    const creditNonZero = creditParsed && !creditParsed.isZero;

    if (debitNonZero && creditNonZero) {
      return {
        ok: false,
        code: "AMBIGUOUS_SPLIT_AMOUNT",
        message: "Both debit and credit columns contain non-zero amounts on the same row.",
      };
    }

    if (debitNonZero) {
      const amount = debitParsed.decimal;
      return {
        ok: true,
        amount,
        direction: "DEBIT",
        signedAmount: amount.neg(),
        issues: debitParsed.isNegativeSign
          ? [{ code: "NEGATIVE_VALUE_IN_DEBIT_COLUMN", message: "Debit column contained an explicit negative sign; preserved as DEBIT magnitude." }]
          : [],
      };
    }

    if (creditNonZero) {
      const amount = creditParsed.decimal;
      return {
        ok: true,
        amount,
        direction: "CREDIT",
        signedAmount: amount,
        issues: creditParsed.isNegativeSign
          ? [{ code: "NEGATIVE_VALUE_IN_CREDIT_COLUMN", message: "Credit column contained an explicit negative sign; preserved as CREDIT magnitude." }]
          : [],
      };
    }

    // Both or one present and explicitly zero (e.g., Debit="0.00", Credit="")
    if (debitParsed?.isZero && !creditParsed) {
      return {
        ok: true,
        amount: new Prisma.Decimal("0"),
        direction: "DEBIT",
        signedAmount: new Prisma.Decimal("0"),
        issues: [{ code: "ZERO_AMOUNT", message: "Explicit zero amount in debit column; flagged for review." }],
      };
    }
    if (creditParsed?.isZero && !debitParsed) {
      return {
        ok: true,
        amount: new Prisma.Decimal("0"),
        direction: "CREDIT",
        signedAmount: new Prisma.Decimal("0"),
        issues: [{ code: "ZERO_AMOUNT", message: "Explicit zero amount in credit column; flagged for review." }],
      };
    }

    return {
      ok: false,
      code: "AMBIGUOUS_SPLIT_AMOUNT",
      message: "Both debit and credit columns contain values on the same row.",
    };
  }

  // 2. Single Amount column (with optional Dr/Cr column or explicit sign)
  if (!amountStr || amountStr === "-" || amountStr === "--") {
    return {
      ok: false,
      code: "MISSING_AMOUNT",
      message: "Transaction amount is missing.",
    };
  }

  const parsed = parseDecimalAmount(amountStr, { currency, numberStyle });
  if (!parsed.ok) return parsed;

  const colDir = dirStr ? parseDirectionText(dirStr) : null;
  if (dirStr && !colDir) {
    return {
      ok: false,
      code: "UNRECOGNIZED_DIRECTION",
      message: `Direction indicator '${dirStr}' is not recognized.`,
    };
  }

  const inlineDir = parsed.explicitIndicator;
  if (colDir && inlineDir && colDir !== inlineDir) {
    return {
      ok: false,
      code: "CONFLICTING_DIRECTION",
      message: `Direction column '${colDir}' conflicts with inline indicator '${inlineDir}'.`,
    };
  }

  let resolvedDirection = colDir || inlineDir || null;
  const issues = [];

  if (!resolvedDirection) {
    if (parsed.isNegativeSign) {
      resolvedDirection = "DEBIT";
    } else if (parsed.isPositiveSign) {
      resolvedDirection = "CREDIT";
    }
  } else if (parsed.isNegativeSign && resolvedDirection === "CREDIT") {
    // e.g., Amount "-500.00" with Dr/Cr = "Cr" is contradictory
    return {
      ok: false,
      code: "CONFLICTING_DIRECTION",
      message: "Negative signed amount conflicts with CREDIT direction indicator.",
    };
  }

  if (!resolvedDirection) {
    return {
      ok: false,
      code: "MISSING_DIRECTION",
      message: "Unsigned amount has no reliable DEBIT/CREDIT direction indicator.",
    };
  }

  if (parsed.isZero) {
    issues.push({
      code: "ZERO_AMOUNT",
      message: "Explicit zero transaction amount; flagged for review.",
    });
  }

  const amount = parsed.decimal;
  const signedAmount = resolvedDirection === "DEBIT" ? amount.neg() : amount;

  return {
    ok: true,
    amount,
    direction: resolvedDirection,
    signedAmount,
    issues,
  };
}
