# SmartSpend REST API Reference

Base URL (default): `http://localhost:5000`

All endpoints are mounted under `/api` in [backend/src/app.js](../backend/src/app.js).
All validation rules mirror [backend/src/middleware/validate.middleware.js](../backend/src/middleware/validate.middleware.js) and [backend/src/middleware/error.middleware.js](../backend/src/middleware/error.middleware.js).

---

## Response & Error Conventions

**Success Envelope:**
```json
{
  "success": true,
  "message": "Optional status summary",
  "data": { }
}
```

**Error Envelope (`AppError` / `ZodError` / `MulterError`):**
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed.",
    "details": [{ "path": "accountType", "message": "..." }]
  }
}
```
> Exception: `409 DUPLICATE_FILE` from `POST /api/uploads` when **all** uploaded files already exist includes top-level `{ success: false, code: "DUPLICATE_FILE", message, data: { batchId: null, registeredCount: 0, duplicateCount, files } }`.

---

## 1. Health

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Returns service health and PostgreSQL `SELECT 1` status + latency (`200` connected, `503` degraded). |

---

## 2. Uploads & Batches (`/api/uploads`)

| Method | Path | Request / Query | Success & Key Errors |
| --- | --- | --- | --- |
| `POST` | `/api/uploads` | Multipart `files` (max 10 files, 10 MB each; `.csv/.xls/.xlsx/.pdf`) + optional body `{ label?, statementType? }` | `201` `{ batchId, batch, registeredCount, duplicateCount, files }`; `409 DUPLICATE_FILE` |
| `GET` | `/api/uploads` | *(none)* | Backward compatibility: `400 MISSING_BATCH_ID` |
| `GET` | `/api/uploads/batches` | Query: `status?` (`PENDING\|PROCESSING\|PREVIEW_READY\|COMMITTED\|FAILED`), `page`, `limit` (max 100) | `200` `{ pagination, batches }` |
| `GET` | `/api/uploads/:batchId` | Param: UUID `batchId` | `200` batch details + statements; `404 BATCH_NOT_FOUND` |
| `GET` | `/api/uploads/:batchId/files` | Param: UUID `batchId` | `200` registered file metadata |
| `POST` | `/api/uploads/:batchId/extract` | Param: UUID `batchId` | `200` `{ batch, results }` |
| `POST` | `/api/uploads/:batchId/normalize` | Body: `{ dateFormatHint?: "DD/MM/YYYY"\|"MM/DD/YYYY", defaultCurrency?: ISO3 }` | `200` `{ batchId, results }` |
| `POST` | `/api/uploads/:batchId/categorize` | Body: `{ recategorize?: false, includeApproved?: false, dryRun?: false }` | `200` `{ batchId, results }` |
| `POST` | `/api/uploads/:batchId/reconcile` | Body: `{ autoConfirm?: true, dryRun?: false }` | `200` batch reconciliation results |

---

## 3. Statements (`/api/statements`)

| Method | Path | Request / Query | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/statements` | Query: `status?` (`ImportBatchStatus`), `fileFormat?` (`CSV\|XLS\|XLSX\|PDF`), `statementType?`, `accountId?`, `batchId?`, `page`, `limit` | Paginated listing with `account`, `importBatch`, `rawRowCount`, `transactionCount`, `hasNormalized` |
| `GET` | `/api/statements/:statementId` | Param: UUID `statementId` | Extraction status, detected profile, and summary |
| `GET` | `/api/statements/:statementId/raw-rows` | Query: `status?` (`VALID\|WARNING\|ERROR\|SKIPPED_SUMMARY`), `page`, `limit` (max 200) | Immutable `RawExtractedRow` pagination |
| `POST` | `/api/statements/:statementId/extract` | Param: UUID `statementId` | Idempotent when already extracted (`idempotent: true`) |
| `POST` | `/api/statements/:statementId/normalize` | Body: `{ dateFormatHint?: "DD/MM/YYYY"\|"MM/DD/YYYY", defaultCurrency?: ISO3 }` | Normalizes into `STAGING` / `PENDING` transactions |
| `GET` | `/api/statements/:statementId/preview` | Param: UUID `statementId` | Returns `normalizationStatus`, review counts, transactions, `awaitingNormalizationRows`, and `unnormalizableErrorRows` |
| `POST` | `/api/statements/:statementId/commit` | Body: `{ transactionIds?: UUID[] }` | Promotes `STAGING -> APPROVED`; never auto-approves `PENDING` |
| `POST` | `/api/statements/:statementId/categorize` | Body: `{ recategorize?: false, includeApproved?: false, dryRun?: false }` | Deterministic rule categorization (`409` if `PROCESSING`) |
| `POST` | `/api/statements/:statementId/reconcile` | Body: `{ autoConfirm?: true, dryRun?: false }` | Reconciles statement against eligible ledger rows |

---

## 4. Accounts (`/api/accounts`)

| Method | Path | Request Body | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/accounts` | — | Lists accounts with `_count: { statements, transactions }` |
| `POST` | `/api/accounts` | `{ name, accountType?: "BANK_ACCOUNT"\|"CREDIT_CARD"\|"PAYMENT_GATEWAY"\|"WALLET"\|"OTHER", institution?, maskedIdentifier?, currency?: ISO3\|null }` | `201 { account }`; `currency` remains nullable when omitted |
| `PATCH` | `/api/accounts/:accountId` | Partial updatable fields (at least 1 required) | `200 { account }` |
| `POST` | `/api/accounts/:accountId/assign-statement` | `{ statementId: UUID, overwriteDifferentAccount?: false }` | `200` `{ statementId, accountId, previousStatementAccountId, updatedTransactionCount, overwrittenTransactionCount, affectedTransactions }`; `409 STATEMENT_ACCOUNT_CONFLICT` / `TRANSACTION_ACCOUNT_CONFLICT` when reassigning without overwrite flag |

---

## 5. Categories & Rules (`/api/categories`, `/api/rules`)

| Method | Path | Request / Query | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/categories` | — | Lists all categories |
| `POST` | `/api/categories` | `{ name, description?, isExpense?: true }` | `201 { category }` |
| `GET` | `/api/rules` | Query: `activeOnly?: "true"\|"false"` | Ordered rules list |
| `POST` | `/api/rules` | `{ categoryId: UUID, pattern, matchType?: "CONTAINS"\|"STARTS_WITH"\|"EXACT"\|"REGEX", fieldTarget?: "description"\|"merchant"\|"both", direction?: "DEBIT"\|"CREDIT"\|null, priority?: 20, confidence?: 0.92, description? }` | `201 { rule, conflictingRules }`; rejects unsafe ReDoS patterns (`400`) |
| `PATCH` | `/api/rules/:ruleId` | Partial update fields (`isActive`, `priority`, `pattern`, etc.) | `200 { rule }` |
| `DELETE` | `/api/rules/:ruleId` | Param: UUID `ruleId` | `403 SYSTEM_RULE_DELETE_FORBIDDEN` for `source === "SYSTEM"` |
| `POST` | `/api/rules/recategorize` | Body: `{ statementId?, includeApproved?: false, dryRun?: false }` | Applies rules across statements (`dryRun` makes zero DB writes) |

---

## 6. Transactions & Exports (`/api/transactions`)

| Method | Path | Request / Query | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/transactions` | Query: `search, dateFrom, dateTo, categoryId, uncategorizedOnly ("true"\|"false"), accountId, accountName, paymentMethod, transactionType, direction, reviewStatus, reviewScope ("approved"\|"staged_and_approved"\|"all"), reconciliationStatus, isExcludedFromSpend, needsReview, currency, statementId, batchId, page, limit (max 100), sortBy ("transactionDate"\|"amount"\|"createdAt"\|"merchant"), sortOrder ("asc"\|"desc")` | Returns `{ pagination, totalsByCurrency, transactions }` |
| `GET` | `/api/transactions/export` | Same tracker filters + `format?: "csv"\|"xlsx"` | Binary CSV or XLSX download with `X-Export-Row-Count` header (max 10,000 rows, exact 4dp Decimal strings, formula-injection neutralized) |
| `POST` | `/api/transactions/bulk-recategorize` | `{ transactionIds: UUID[], mode?: "manual"\|"rule_rescan", categoryId?, allowManualOverride?: false, note? }` | Protects manual locks unless `allowManualOverride: true`; skips `REJECTED` |
| `GET` | `/api/transactions/:transactionId` | Param: UUID `transactionId` | Returns `{ transaction (incl. category, account, statement, rawRow, matches), audits: { categorizationAudits, reconciliationAudits, editAudits } }` |
| `PATCH` | `/api/transactions/:transactionId` | `.strict()` `{ merchant?, notes?, currency?, transactionDate? ("YYYY-MM-DD"), reviewStatus?: "STAGING"\|"APPROVED"\|"REJECTED", reason? }` | Safe metadata update + `TransactionEditAuditLog`. Throws `409 IMMUTABLE_DATE_LOCKED` if overwriting a resolved date, or `409 PENDING_FIELDS_UNRESOLVED` if approving without date+currency |
| `PATCH` | `/api/transactions/:transactionId/category` | `{ categoryId: UUID, merchant?, allowManualOverride?: false, note?, createRule?: false, rulePattern?, ruleMatchType?: "EXACT", ruleFieldTarget?: "merchant", ruleDirection?, rulePriority?: 20 }` | `409 MANUAL_CATEGORY_LOCKED` unless overridden; optionally creates `USER_LEARNED` rule |
| `GET` | `/api/transactions/:transactionId/audit` | Param: UUID `transactionId` | Categorization audit history |
| `GET` | `/api/transactions/:transactionId/reconciliation-audit` | Param: UUID `transactionId` | Reconciliation audit history |
| `GET` | `/api/transactions/:transactionId/audit-history` | Param: UUID `transactionId` | Combined `categorizationAudits`, `reconciliationAudits`, `editAudits` (retained even if parent deleted via `SetNull`) |

---

## 7. Reconciliation (`/api/reconciliation`)

| Method | Path | Request / Query | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/reconciliation/run` | `{ statementIds?, batchId?, autoConfirm?: true, dryRun?: false }` | Fresh-transaction lock retry loop (`409 RECONCILIATION_CONCURRENCY_CONFLICT` on persistent contention) |
| `GET` | `/api/reconciliation/matches` | Query: `status?` (`SUGGESTED\|CONFIRMED\|DISMISSED`), `matchType?` (`DUPLICATE\|TRANSFER\|BILL_PAYMENT\|REFUND`), `statementId?` | Returns `{ matches }` with `primaryTransaction` & `secondaryTransaction` snippets |
| `POST` | `/api/reconciliation/matches/manual` | `{ primaryTransactionId, secondaryTransactionId, matchType, matchedAmount?, note? }` | `201 { match }`; validates partial-refund aggregate allocation cap (`409` on overflow) |
| `POST` | `/api/reconciliation/matches/:matchId/confirm` | Body: `{ note? }` | Confirms `SUGGESTED` match and recomputes exclusions atomically |
| `POST` | `/api/reconciliation/matches/:matchId/dismiss` | Body: `{ note? }` | Marks `SUGGESTED` match `DISMISSED` |
| `POST` | `/api/reconciliation/matches/:matchId/unlink` | Body: `{ note? }` | Transitions `CONFIRMED -> DISMISSED` and recomputes exclusions from remaining confirmed matches |
| `GET` | `/api/reconciliation/summary` | Query: `statementId?, batchId?` | Reconciled gross/net spend, verified income, and exclusion breakdowns |

---

## 8. Analytics (`/api/analytics`)

Shared query parameters across all analytics endpoints:
`dateFrom, dateTo, accountId, accountName, paymentMethod, categoryId, currency (ISO3), statementId, batchId, reviewScope ("approved"|"staged_and_approved"|"all", default "approved"), refundMode ("cash_month"|"purchase_month", default "cash_month")`.

| Method | Path | Extra Query | Response `data` Shape |
| --- | --- | --- | --- |
| `GET` | `/api/analytics/dashboard` | — | `{ filtersApplied, currencies, primarySummary, totalsByCurrency, otherCashInflowsByCurrency, unclassifiedCreditsByCurrency, refundInflowsByCurrency, excludedBreakdownByCurrency, categoryBreakdown, monthlyTrends, merchantBreakdownTop, accountBreakdown, paymentMethodBreakdown, reviewSummary, calculationRules }` |
| `GET` | `/api/analytics/trends` | — | `{ filtersApplied, currencies, monthlyTrends, undatedTransactionsCount }` |
| `GET` | `/api/analytics/breakdown` | `dimension`: `category` \| `merchant` \| `account` \| `paymentMethod` | `{ dimension, filtersApplied, currencies, items }` |
| `GET` | `/api/analytics/review-queue` | — | `reviewSummary` (`undatedTransactionsCount`, `awaitingReview`, `categorizationStats`, `reconciliationStats`) |
