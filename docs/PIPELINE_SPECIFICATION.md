# SmartSpend Technical Pipeline Specification

This document specifies the deterministic algorithms and integrity controls implemented across SmartSpend's five processing stages plus analytics and exports.

---

## 1. Upload & File Security (`upload.middleware.js`, `fileSecurity.js`, `upload.service.js`)
1. **Filename Safety:** Rejects `..`, `/`, `\`, or `\0` (`hasUnsafeFilename`) and stores files under collision-resistant server-generated `<timestamp>-<uuid><ext>` names.
2. **Format Verification:** Enforces extension allowlist (`.csv`, `.xls`, `.xlsx`, `.pdf`), MIME allowlist, magic-byte inspection (`%PDF-`, OLE2 `D0 CF 11 E0 A1 B1 1A E1`, ZIP `50 4B 03 04`, rejecting `MZ` / `ELF`), and fatal UTF-8 validation across 4096-byte buffer boundaries.
3. **Content Deduplication:** Computes SHA-256 `fileHash` per uploaded file. Re-uploading identical content detects existing `Statement` records cleanly (`registered` vs `duplicate`, or `409 DUPLICATE_FILE` when all files are duplicates).

---

## 2. Extraction (`extraction.service.js`, `parsers/*.js`, `zipSecurity.js`)
- **Document Identification (`documentIdentification.service.js`):** Classifies statements into `BANK_STATEMENT`, `CREDIT_CARD_STATEMENT`, `PAYMENT_EXPORT`, or `UNKNOWN` and assigns `detectedProfile` based on column signatures and header cues.
- **CSV (`csv.parser.js`):** Strips UTF-8 BOM, handles RFC 4180 quoted commas/newlines, classifies pre-header banners and `TOTAL SUMMARY` footers as `SKIPPED_SUMMARY`, and preserves raw rows even when optional descriptions are missing (`WARNING`) or required fields fail (`ERROR`).
- **Excel (`excel.parser.js`, `zipSecurity.js`):** Pre-scans XLSX ZIP Central Directories via `yauzl` (50 MB uncompressed cap, 500 ZIP entries, 100x compression ratio check above 1 MB) before SheetJS parsing, processes multiple worksheets (`sheetName`), and captures raw unrounded cell values in `_rawCellValues`.
- **PDF (`pdf.parser.js`):** Uses `pdfjs-dist` with strict page (`50`), dimension (`5000 pt`), text-item (`100,000`), extracted-byte (`10 MB`), and timeout (`30s` destroying `loadingTask`) caps. Rejects encrypted PDFs (`ENCRYPTED_PDF_UNSUPPORTED`) and image-only scanned PDFs (`SCANNED_PDF_OCR_REQUIRED`). Handles `/Rotate 90/180/270`, clusters coordinates into table columns, and merges wrapped narration lines.
- **Persistence:** Inserts verbatim `RawExtractedRow` rows sanitized against PostgreSQL NUL bytes and advances `Statement.status` to `PREVIEW_READY`.

---

## 3. Normalization & Commit (`normalization.service.js`, `financialParsers.js`)
1. **Document-Wide Inference:** Samples extracted rows to determine date order (`DD/MM/YYYY` vs `MM/DD/YYYY`, overridden optionally by `dateFormatHint`) and number style.
2. **Exact Monetary Parsing:** Resolves split `Debit`/`Credit` columns or `Amount` + `Direction`/sign into positive `amount` (`Decimal(18,4)`) and signed `signedAmount`. Unnormalizable rows stay linked to `RawExtractedRow` errors without fabricating transactions.
3. **Currency & Date Safety Gates:** Never invents `"INR"` silently when missing across row, headers, and linked `Account.currency`. Missing currency, missing date, ambiguous slash dates (`DD/MM <= 12` when format undetermined), or extraction warnings route the `Transaction` to **`reviewStatus = PENDING`**. Clean rows route to **`STAGING`**.
4. **Payment Method Mapping:** Derived deterministically from `StatementType`: `BANK_STATEMENT -> "bank_account"`, `CREDIT_CARD_STATEMENT -> "credit_card"`, `PAYMENT_EXPORT -> "payment_gateway"`.
5. **Commit Gate (`POST /commit`):** Promotes `STAGING -> APPROVED` atomically and intentionally leaves `PENDING` transactions unapproved (`skippedPendingIds`).

---

## 4. Categorization (`categorizationEngine.js`, `categorization.service.js`, `safeRegex.js`)
1. **Merchant Normalization (`merchantNormalizer.js`):** Extracts clean merchant labels separately from immutable raw `description`.
2. **6-Level Rule Precedence (`compareMatchedRules`):**
   1. Source tier: `CUSTOM` / `USER_LEARNED` before `SYSTEM`
   2. `priority` ascending within each tier
   3. Match specificity: `EXACT` > `STARTS_WITH` > `CONTAINS` > `REGEX`
   4. `pattern.length` descending
   5. `createdAt` ascending
   6. `id` ascending
3. **Income Safety:** Generic `CREDIT` inflows, refunds, and transfers never default into `Income` without an explicit active rule. Unmatched rows fall back to `Others` (`CategorizationSource.FALLBACK`) and remain visible for review.
4. **Manual Locks & Audits:** Manual category assignment sets `isCategoryManual = true` (`409 MANUAL_CATEGORY_LOCKED` unless `allowManualOverride: true`). User `REGEX` rules pass ReDoS safety validation (`safeRegex.js`). Every change appends a `CategorizationAuditLog`, and `hitIncrements` rule IDs are sorted ascending prior to updating `hitCount` to prevent PostgreSQL deadlocks.

---

## 5. Reconciliation (`reconciliationEngine.js`, `reconciliation.service.js`)
1. **Duplicate Detection:** Uses reference-agnostic `dedupeFingerprint` (UTC date + direction + exact 4dp amount + currency + canonical narration, intentionally excluding `referenceNumber`, `accountId`, and `paymentMethod`) with union-find star clustering (`selectClusterPrimary`). Conflicting non-empty references block matching; `CROSS_ACCOUNT_DISJOINT` pairs (distinct non-null `accountId`s) are never treated as duplicates.
2. **Internal Transfer Safety Gate:** Automatic `TRANSFER` confirmation requires **both** debit and credit legs to have **non-null, distinct `accountId`s** alongside transfer/reference alignment; unlinked legs cap at `SUGGESTED_TRANSFER`.
3. **Credit Card Bill Payments:** Matches bank statement debits against credit card statement credits within 5 days, handling single-leg and split-leg payments cleanly.
4. **Full & Partial Refunds:** Matches refund credits (within 0–45 days of purchase on compatible account/rail without reference conflict). Full exact refunds auto-confirm (`CONFIRMED_REFUND_LINK`, zero net spend); partial refunds cap at confidence `0.85` (`SUGGESTED_REFUND_LINK`) until user confirmation and enforce aggregate allocation `sum(matchedAmount) <= purchase.amount` (`409` on overflow).
5. **Outer Fresh-Transaction Retry Loop:** Acquires `Statement -> Transaction` `FOR UPDATE` locks in ascending UUID order. If post-lock closure discovers new neighbor matches, rolls back without writes and retries up to 3 attempts (`409 RECONCILIATION_CONCURRENCY_CONFLICT`). Recomputes `Transaction.isExcludedFromSpend` from active `CONFIRMED` matches on confirm/unlink and writes `ReconciliationAuditLog`.

---

## 6. Analytics & Exports (`analytics.service.js`, `export.service.js`)
- **Scope Filtering:** Only statements in `PREVIEW_READY` or `COMMITTED` status contribute; `REJECTED` transactions are always excluded (`reviewScope`: `approved` = `APPROVED`; `staged_and_approved` = `APPROVED|STAGING`; `all` = `APPROVED|STAGING|PENDING`).
- **Mutual Exclusivity of Credits:** Verified `Income` (`category.slug === "income"`, excluding confirmed refund credits & exclusions), `refundInflows` (confirmed `REFUND` credit legs), and `otherCashInflows` (remaining eligible non-excluded credits including NULL-category rows via explicit null-inclusive logic) are strictly disjoint. `unclassifiedCredits` surfaces credits with `categoryId === null` or fallback `Others` (`category.slug === "others"`).
- **Attribution Modes:**
  - `cash_month`: `netCashFlow = totalIncome + otherCashInflows + refundInflows - cashOutflow` (tracks refund cash inflows in the actual refund month).
  - `purchase_month`: attributes partial refund offsets to the original purchase month (`totalExpense = grossExpense - partialRefundOffset`).
- **Once-Counted Transfers:** `excludedTransferTotal` aggregates only confirmed transfer DEBIT legs (or once per pair) so a ₹25,000 transfer pair reports `₹25,000.00`, not `₹50,000.00`.
- **CSV / XLSX Exports:** Enforce 10,000-row ceiling, exact `toFixed(4)` Decimal formatting, and `'` prefixing for spreadsheet formula triggers (`=`, `+`, `-`, `@`, `\t`, `\r`).
