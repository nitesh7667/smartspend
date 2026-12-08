/**
 * Deterministic document identification service.
 * Determines StatementType (BANK_STATEMENT, CREDIT_CARD_STATEMENT, PAYMENT_EXPORT, UNKNOWN)
 * and a descriptive profile key from headers, metadata lines, filename, and sample rows.
 */

const PAYMENT_GATEWAY_SIGNALS = [
  "payment id",
  "settlement",
  "payout",
  "gross amount",
  "gateway",
  "razorpay",
  "stripe",
  "paypal",
  "cashfree",
  "payu",
  "order id",
  "refund id",
];

const CREDIT_CARD_SIGNALS = [
  "credit card",
  "card number",
  "card no",
  "cardholder",
  "credit limit",
  "minimum amount due",
  "reward points",
  "billing cycle",
  "statement balance",
  "sbi card",
  "amex",
  "mastercard",
  "visa",
];

const BANK_STATEMENT_SIGNALS = [
  "withdrawal",
  "deposit",
  "chq",
  "cheque",
  "ifsc",
  "neft",
  "imps",
  "rtgs",
  "upi",
  "value date",
  "opening balance",
  "closing balance",
  "savings",
  "current account",
  "hdfc",
  "icici",
  "axis",
  "sbi",
];

function scoreSignals(haystack, signals) {
  const matched = [];
  for (const signal of signals) {
    if (haystack.includes(signal)) {
      matched.push(signal);
    }
  }
  return matched;
}

/**
 * Identifies the statement type and layout profile deterministically.
 */
export function identifyDocument({
  originalFileName = "",
  fileFormat = "CSV",
  existingStatementType = "UNKNOWN",
  detectedHeaders = [],
  columnMapping = {},
  metadataLines = [],
  sampleRows = [],
}) {
  const headerText = detectedHeaders.join(" ").toLowerCase();
  const metadataText = metadataLines.map((m) => m.rawText || "").join(" ").toLowerCase();
  const sampleText = sampleRows
    .slice(0, 15)
    .map((r) => Object.values(r.rawData || {}).join(" "))
    .join(" ")
    .toLowerCase();
  const fileText = originalFileName.toLowerCase();

  const combinedText = `${fileText} ${headerText} ${metadataText} ${sampleText}`;

  const gatewayMatches = scoreSignals(combinedText, PAYMENT_GATEWAY_SIGNALS);
  const cardMatches = scoreSignals(combinedText, CREDIT_CARD_SIGNALS);
  const bankMatches = scoreSignals(combinedText, BANK_STATEMENT_SIGNALS);

  // Additional structural bonuses
  let gatewayScore = gatewayMatches.length * 10;
  let cardScore = cardMatches.length * 10;
  let bankScore = bankMatches.length * 10;

  if (columnMapping.fee) gatewayScore += 15;
  if (columnMapping.status && columnMapping.reference) gatewayScore += 10;
  if (columnMapping.debit && columnMapping.credit) bankScore += 12;
  if (columnMapping.balance && !cardMatches.length) bankScore += 10;

  let detectedType = "UNKNOWN";
  let topScore = 0;

  if (gatewayScore >= cardScore && gatewayScore >= bankScore && gatewayScore >= 10) {
    detectedType = "PAYMENT_EXPORT";
    topScore = gatewayScore;
  } else if (cardScore >= bankScore && cardScore >= 10) {
    detectedType = "CREDIT_CARD_STATEMENT";
    topScore = cardScore;
  } else if (bankScore >= 10) {
    detectedType = "BANK_STATEMENT";
    topScore = bankScore;
  }

  // Respect explicit user-specified statementType if already set during upload
  const finalStatementType =
    existingStatementType && existingStatementType !== "UNKNOWN"
      ? existingStatementType
      : detectedType;

  // Build descriptive layout profile name for auditability
  const layoutKind =
    columnMapping.debit && columnMapping.credit
      ? "split_debit_credit"
      : columnMapping.amount && columnMapping.direction
        ? "amount_with_direction"
        : columnMapping.amount
          ? "single_amount"
          : "unmapped";

  const typePrefix =
    finalStatementType === "BANK_STATEMENT"
      ? "bank"
      : finalStatementType === "CREDIT_CARD_STATEMENT"
        ? "credit_card"
        : finalStatementType === "PAYMENT_EXPORT"
          ? "payment_gateway"
          : "generic";

  const formatTag = String(fileFormat || "csv").toLowerCase();
  const detectedProfile = `${typePrefix}_${formatTag}_${layoutKind}`;

  return {
    statementType: finalStatementType,
    autoDetectedType: detectedType,
    detectedProfile,
    confidence: Math.min(0.99, Number((topScore / 50).toFixed(2))),
    signals: {
      bank: bankMatches,
      creditCard: cardMatches,
      paymentGateway: gatewayMatches,
    },
  };
}
