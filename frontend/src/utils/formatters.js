const CURRENCY_SYMBOLS = {
  INR: "₹",
  USD: "$",
  EUR: "€",
  GBP: "£",
  AED: "AED ",
  SGD: "S$",
};

/**
 * Formats a backend exact Decimal string (or numeric fallback) with grouping
 * separators WITHOUT converting high-precision decimals to binary floats for display.
 */
export function formatExactDecimal(value, decimals = 2) {
  if (value === null || value === undefined || value === "") {
    return "0.00";
  }

  const raw = String(value).trim();
  const match = raw.match(/^([+-])?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      return raw;
    }
    return parsed.toLocaleString("en-IN", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }

  const sign = match[1] === "-" ? "-" : "";
  const intPart = match[2];
  const fracRaw = match[3] || "";
  const fracPart =
    decimals > 0
      ? (fracRaw + "0".repeat(decimals)).slice(0, decimals)
      : "";

  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return decimals > 0 ? `${sign}${groupedInt}.${fracPart}` : `${sign}${groupedInt}`;
}

/**
 * Formats an exact Decimal string with its currency prefix/code while keeping
 * currencies strictly separated.
 */
export function formatCurrency(value, currency = "INR") {
  const cur = (currency || "INR").toUpperCase();
  const formatted = formatExactDecimal(value, 2);
  const symbol = CURRENCY_SYMBOLS[cur] || `${cur} `;
  if (formatted.startsWith("-")) {
    return `-${symbol}${formatted.slice(1)}`;
  }
  return `${symbol}${formatted}`;
}

export function toChartNumber(value) {
  if (value === null || value === undefined || value === "") return 0;
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

export function formatDate(value) {
  if (!value) return "Undated";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().slice(0, 10);
}

export function formatDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)} UTC`;
}

export function formatAccountOptionLabel(account) {
  if (!account) return "Unlinked";
  const suffix = account.maskedIdentifier ? ` (${account.maskedIdentifier})` : "";
  const cur = account.currency ? ` · ${account.currency}` : "";
  return `${account.name}${suffix}${cur}`;
}
