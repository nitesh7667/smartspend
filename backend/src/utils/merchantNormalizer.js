const CANONICAL_MERCHANTS = [
  { canonical: "Swiggy", slug: "swiggy", patterns: [/\bSWIGGY(?:\s+INSTAMART)?\b/i, /\bBUNDL\s+TECHNOLOG(?:IES|Y)\b/i] },
  { canonical: "Zomato", slug: "zomato", patterns: [/\bZOMATO\b/i] },
  { canonical: "Starbucks", slug: "starbucks", patterns: [/\bSTARBUCKS\b/i, /\bTATA\s+STARBUCKS\b/i] },
  { canonical: "Cafe Coffee Day", slug: "cafe_coffee_day", patterns: [/\bCAFE\s+COFFEE\s+DAY\b/i] },
  { canonical: "Blinkit", slug: "blinkit", patterns: [/\bBLINKIT\b/i, /\bGROFERS\b/i] },
  { canonical: "Zepto", slug: "zepto", patterns: [/\bZEPTO\b/i, /\bKIRANAKART\b/i] },
  { canonical: "Dominos", slug: "dominos", patterns: [/\bDOMINOS?\b/i, /\bJUBILANT\s+FOODWORKS\b/i] },
  { canonical: "Uber", slug: "uber", patterns: [/\bUBER(?:\s+(?:TRIP|EATS|BV|INDIA))?\b/i] },
  { canonical: "Ola", slug: "ola", patterns: [/\bOLA(?:\s+(?:CABS|ELECTRIC|MONEY))?\b/i, /\bANI\s+TECHNOLOGIES\b/i] },
  { canonical: "IRCTC", slug: "irctc", patterns: [/\bIRCTC\b/i] },
  { canonical: "IndiGo", slug: "indigo", patterns: [/\bINDIGO(?:\s+AIRLINES)?\b/i, /\bINTERGLOBE\s+AVIATION\b/i] },
  { canonical: "MakeMyTrip", slug: "makemytrip", patterns: [/\bMAKEMYTRIP\b/i, /\bMMT\b/i] },
  { canonical: "FASTag", slug: "fastag", patterns: [/\bFASTAG\b/i] },
  { canonical: "Amazon", slug: "amazon", patterns: [/\bAMAZON(?:\s+(?:PAY|INDIA|IN|SELLERS))?\b/i, /\bAMZN(?:\s+MKTP)?\b/i] },
  { canonical: "Flipkart", slug: "flipkart", patterns: [/\bFLIPKART\b/i] },
  { canonical: "Myntra", slug: "myntra", patterns: [/\bMYNTRA\b/i] },
  { canonical: "IKEA", slug: "ikea", patterns: [/\bIKEA\b/i] },
  { canonical: "Netflix", slug: "netflix", patterns: [/\bNETFLIX(?:\.COM)?\b/i] },
  { canonical: "Spotify", slug: "spotify", patterns: [/\bSPOTIFY\b/i] },
  { canonical: "YouTube Premium", slug: "youtube_premium", patterns: [/\bYOUTUBE\s+PREMIUM\b/i] },
  { canonical: "GitHub", slug: "github", patterns: [/\bGITHUB\b/i] },
  { canonical: "BookMyShow", slug: "bookmyshow", patterns: [/\bBOOKMYSHOW\b/i] },
  { canonical: "PVR", slug: "pvr", patterns: [/\bPVR(?:\s+(?:INOX|CINEMAS))?\b/i] },
  { canonical: "Airtel", slug: "airtel", patterns: [/\bAIRTEL(?:\s+(?:PAYMENTS|POSTPAID|PREPAID))?\b/i, /\bBHARTI\s+AIRTEL\b/i] },
  { canonical: "Jio", slug: "jio", patterns: [/\bJIO(?:\s+(?:MART|FIBER|POSTPAID))?\b/i, /\bRELIANCE\s+JIO\b/i] },
  { canonical: "BESCOM", slug: "bescom", patterns: [/\bBESCOM\b/i] },
  { canonical: "Apollo Pharmacy", slug: "apollo_pharmacy", patterns: [/\bAPOLLO\s+PHARMAC(?:Y|IES)\b/i] },
  { canonical: "PharmEasy", slug: "pharmeasy", patterns: [/\bPHARMEASY\b/i] },
  { canonical: "1mg", slug: "1mg", patterns: [/(?:^|[^A-Z0-9])1MG(?:\s+TATA)?(?:[^A-Z0-9]|$)/i] },
  { canonical: "NoBroker", slug: "nobroker", patterns: [/\bNOBROKER\b/i] },
];

const AGGREGATOR_PREFIXES = [
  /^RAZORPAY[*:/\-\s]+/i,
  /^PAYU[*:/\-\s]+/i,
  /^BILLDESK[*:/\-\s]+/i,
  /^CCAVENUE[*:/\-\s]+/i,
  /^PAYTM[*:/\-\s]+/i,
  /^PHONEPE[*:/\-\s]+/i,
  /^STRIPE[*:/\-\s]+/i,
  /^CASHFREE[*:/\-\s]+/i,
];

const NON_MERCHANT_EXACT_TOKENS = new Set([
  "PAYMENT",
  "PURCHASE",
  "DEBIT",
  "CREDIT",
  "TRANSFER",
  "SELF TRANSFER",
  "INTERNAL TRANSFER",
  "BANK TRANSFER",
  "NEFT",
  "IMPS",
  "RTGS",
  "ACH",
  "UPI",
  "POS",
  "ECOM",
  "ATM",
  "ATM WITHDRAWAL",
  "ATM WDL",
  "CASH WITHDRAWAL",
  "INTEREST",
  "INTEREST CREDIT",
  "DIVIDEND",
  "SALARY",
  "SALARY CREDIT",
  "PAYROLL",
  "REFUND",
  "REVERSAL",
  "FEE",
  "LATE FEE",
  "ANNUAL FEE",
  "BANK CHARGE",
  "BANK CHARGES",
  "FOREX MARKUP",
  "CREDIT CARD PAYMENT",
  "CC BILL PAYMENT",
  "CLOSING BALANCE",
  "OPENING BALANCE",
  "PAYMENT RECEIVED",
  "TXN",
  "NA",
  "MISC",
  "OTHER",
  "OTHERS",
]);

function toSlug(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function toTitleCase(text) {
  return String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      if (/^[0-9]+[A-Z]{2,}$/i.test(word)) return word.toLowerCase(); // e.g., 1mg
      if (/^[A-Z]{2,5}$/.test(word) && ["IRCTC", "PVR", "IKEA", "BESCOM", "AT&T", "KFC"].includes(word)) {
        return word;
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

function isPureNoiseSegment(segment) {
  const s = String(segment || "").trim();
  if (!s) return true;
  if (/^\d+$/.test(s)) return true; // UTR/RRN/order numbers
  if (/^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}$/.test(s)) return true; // Dates
  if (/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(s)) return true; // IFSC code
  if (/^[A-Z]{3,6}$/.test(s) && ["UPI", "DR", "CR", "P2M", "P2A", "P2P", "NEFT", "IMPS", "RTGS", "POS", "ECOM", "ACH", "SBIN", "HDFC", "ICIC", "UTIB", "KKBK"].includes(s.toUpperCase())) {
    return true;
  }
  if (/^[\w.+-]+@[\w.-]+$/i.test(s)) return true; // VPA handle (e.g. merchant@okaxis)
  if (/^(?:TXN|REF|UTR|RRN|ORD|INV|AUTH|CARD|XXXX)[-: ]?[A-Z0-9]+$/i.test(s)) return true;
  if (/^X{2,}\d{2,6}$/i.test(s)) return true;
  return false;
}

function stripTrailingMetadata(candidate) {
  let text = String(candidate || "").trim();
  text = text
    // Remove embedded date tokens (YYYY-MM-DD, DD/MM/YYYY, DD-MM-YY)
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g, " ")
    // Remove reference / order / UTR tags and long digit runs (6+ digits)
    .replace(/\b(?:UTR|RRN|REF|TXN|AUTH|ORD|INV|ID)[\s#:.-]*[A-Z0-9-]{4,}\b/gi, " ")
    .replace(/\bX{2,}\d{2,6}\b/gi, " ")
    .replace(/\b\d{6,}\b/g, " ")
    // Remove store number tails like *1234 or #402
    .replace(/[*#][A-Z0-9-]{1,10}\b/gi, " ")
    // Remove trailing 2-letter country code if preceded by comma or multiple words
    .replace(/,\s*(?:IN|US|GB|UK|SG|AE)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();

  return text;
}

function extractUpiCandidate(raw) {
  // Formats: UPI/DR/123456789012/SWIGGY/UTIB/swiggy@axisbank or UPI-SWIGGY-swiggy@ybl-123456-Order
  const sep = raw.includes("/") ? "/" : "-";
  const parts = raw
    .slice(4) // after "UPI/" or "UPI-"
    .split(sep)
    .map((p) => p.trim())
    .filter(Boolean);

  for (const part of parts) {
    if (isPureNoiseSegment(part)) continue;
    const cleaned = stripTrailingMetadata(part);
    if (cleaned && /[A-Za-z]{2,}/.test(cleaned) && !NON_MERCHANT_EXACT_TOKENS.has(cleaned.toUpperCase())) {
      return cleaned;
    }
  }
  return null;
}

function extractBankTransferCandidate(raw) {
  // Formats: NEFT-HDFC0001234-ACME CORP-INV01 or IMPS/123456789012/SBIN0001234/BLUE TOKAI
  const withoutRail = raw.replace(/^(?:NEFT|IMPS|RTGS|ACH)[-/:\s]+/i, "").trim();
  const sep = withoutRail.includes("/") ? "/" : "-";
  const parts = withoutRail
    .split(sep)
    .map((p) => p.trim())
    .filter(Boolean);

  for (const part of parts) {
    if (isPureNoiseSegment(part)) continue;
    const cleaned = stripTrailingMetadata(part);
    if (cleaned && /[A-Za-z]{2,}/.test(cleaned) && !NON_MERCHANT_EXACT_TOKENS.has(cleaned.toUpperCase())) {
      return cleaned;
    }
  }
  return null;
}

/**
 * Deterministically normalizes noisy transaction descriptions into:
 * - `merchant`: clean display merchant name (or null if unreliable)
 * - `normalizedMerchant`: canonical lowercase lookup key (or null if unreliable)
 *
 * Never modifies the original description.
 */
export function normalizeMerchant(rawDescription) {
  const original = String(rawDescription ?? "").trim();
  if (!original) {
    return { merchant: null, normalizedMerchant: null, extractionMethod: "empty" };
  }

  // 1. Check canonical curated merchant patterns across the full description first
  for (const entry of CANONICAL_MERCHANTS) {
    if (entry.patterns.some((re) => re.test(original))) {
      return {
        merchant: entry.canonical,
        normalizedMerchant: entry.slug,
        extractionMethod: "canonical_alias",
      };
    }
  }

  // 2. Bail out early on non-merchant structural narrations (fees, interest, ATM, generic transfers)
  const upperTrimmed = original.replace(/\s+/g, " ").toUpperCase();
  if (
    NON_MERCHANT_EXACT_TOKENS.has(upperTrimmed) ||
    /^(?:ATM\s+(?:WITHDRAWAL|WDL)|CASH\s+WITHDRAWAL|SELF\s+TRANSFER|INTEREST\s+(?:CREDIT|CHARGED?)|SALARY(?:\s+CREDIT)?|CLOSING\s+BALANCE)\b/i.test(
      original
    )
  ) {
    return { merchant: null, normalizedMerchant: null, extractionMethod: "non_merchant_narration" };
  }

  let candidate = original;

  // 3. Rail-specific extraction (preserve actual counterparty over rail/UTR/IFSC noise)
  if (/^UPI[-/]/i.test(candidate)) {
    candidate = extractUpiCandidate(candidate) || "";
  } else if (/^(?:NEFT|IMPS|RTGS|ACH)[-/:\s]/i.test(candidate)) {
    candidate = extractBankTransferCandidate(candidate) || "";
  } else {
    // Payment gateway prefix stripping (e.g. RAZORPAY*BLUE TOKAI -> BLUE TOKAI)
    for (const prefixRe of AGGREGATOR_PREFIXES) {
      if (prefixRe.test(candidate)) {
        candidate = candidate.replace(prefixRe, "").trim();
        break;
      }
    }

    // POS / ECOM / Card prefixes
    candidate = candidate
      .replace(/^(?:POS|ECOM|PURCHASE|VISA|MASTERCARD|MC|RUPAY)\b[\s*:-]*/i, "")
      .replace(/^(?:POS|ECOM|PURCHASE)\b[\s*:-]*/i, "");

    candidate = stripTrailingMetadata(candidate);
  }

  // Re-check canonical table on the stripped candidate in case rail delimiters broke tokens
  if (candidate) {
    for (const entry of CANONICAL_MERCHANTS) {
      if (entry.patterns.some((re) => re.test(candidate))) {
        return {
          merchant: entry.canonical,
          normalizedMerchant: entry.slug,
          extractionMethod: "canonical_alias_cleaned",
        };
      }
    }
  }

  // Clean stray boundary punctuation
  candidate = candidate
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!candidate) {
    return { merchant: null, normalizedMerchant: null, extractionMethod: "unreliable" };
  }

  const alphaCount = (candidate.match(/[A-Za-z]/g) || []).length;
  if (alphaCount < 2 || NON_MERCHANT_EXACT_TOKENS.has(candidate.toUpperCase())) {
    return { merchant: null, normalizedMerchant: null, extractionMethod: "unreliable" };
  }

  const normalizedMerchant = toSlug(candidate);
  if (!normalizedMerchant || normalizedMerchant.length < 2) {
    return { merchant: null, normalizedMerchant: null, extractionMethod: "unreliable" };
  }

  return {
    merchant: toTitleCase(candidate),
    normalizedMerchant,
    extractionMethod: "heuristic_clean",
  };
}
