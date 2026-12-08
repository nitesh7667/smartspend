const STATUS_VARIANT_MAP = {
  APPROVED: "success",
  CONFIRMED: "success",
  COMMITTED: "success",
  COMPLETED: "success",
  COMPLETED_WITH_WARNINGS: "warning",
  PARSED: "success",
  VALID: "success",
  NONE: "neutral",
  STAGING: "info",
  PREVIEW_READY: "info",
  SUGGESTED_DUPLICATE: "warning",
  SUGGESTED_TRANSFER: "warning",
  SUGGESTED_BILL_PAYMENT: "warning",
  SUGGESTED_REFUND_LINK: "warning",
  SUGGESTED: "warning",
  PENDING: "warning",
  PROCESSING: "info",
  NORMALIZED: "info",
  EXTRACTED: "info",
  UPLOADED: "neutral",
  NOT_STARTED: "neutral",
  DUPLICATE_SKIPPED: "neutral",
  CONFIRMED_DUPLICATE: "danger",
  CONFIRMED_TRANSFER: "info",
  CONFIRMED_BILL_PAYMENT: "info",
  CONFIRMED_REFUND_LINK: "success",
  DISMISSED: "neutral",
  REJECTED: "danger",
  FAILED: "danger",
  ERROR: "danger",
  WARNING: "warning",
  SKIPPED_SUMMARY: "neutral",
  UNLINKED: "neutral",
  CREDIT: "success",
  DEBIT: "danger",
  BANK_ACCOUNT: "info",
  CREDIT_CARD: "info",
  PAYMENT_GATEWAY: "info",
  WALLET: "info",
  OTHER: "neutral",
};

export function StatusBadge({ status, label }) {
  const normalized = String(status || "UNKNOWN").toUpperCase();
  const variant = STATUS_VARIANT_MAP[normalized] || "neutral";
  return (
    <span className={`badge badge-${variant}`}>
      {label || normalized.replaceAll("_", " ")}
    </span>
  );
}
