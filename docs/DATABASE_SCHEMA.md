# SmartSpend Database Schema & ER Diagram

Derived directly from [backend/prisma/schema.prisma](../backend/prisma/schema.prisma) across **6 forward-only migrations** (`20261206152137_init_smartspend_schema` through `20261207052134_phase8_transaction_edit_audit`).

- **Models:** 12 (`users`, `accounts`, `import_batches`, `statements`, `raw_extracted_rows`, `categories`, `categorization_rules`, `transactions`, `categorization_audit_logs`, `reconciliation_matches`, `reconciliation_audit_logs`, `transaction_edit_audit_logs`)
- **Enums:** 14

---

## Entity-Relationship Diagram

```mermaid
erDiagram
    User ||--o{ Account : "owns (nullable userId)"
    User ||--o{ ImportBatch : "creates"
    User ||--o{ Statement : "owns"
    User ||--o{ Category : "defines"
    User ||--o{ CategorizationRule : "defines"
    User ||--o{ Transaction : "owns"

    ImportBatch ||--|{ Statement : "contains"
    ImportBatch ||--o{ Transaction : "groups"

    Account ||--o{ Statement : "linked statements (SetNull)"
    Account ||--o{ Transaction : "linked ledger rows (SetNull)"

    Statement ||--o{ RawExtractedRow : "extracts immutable rows"
    Statement ||--o{ Transaction : "normalizes"
    Statement ||--o{ CategorizationAuditLog : "SetNull retention"
    Statement ||--o{ ReconciliationAuditLog : "SetNull retention"
    Statement ||--o{ TransactionEditAuditLog : "SetNull retention"

    RawExtractedRow ||--o| Transaction : "1-to-1 rawRowId traceability"

    Category ||--o{ CategorizationRule : "target category"
    Category ||--o{ Transaction : "assigned category"
    Category ||--o{ CategorizationAuditLog : "previous / new (SetNull)"

    CategorizationRule ||--o{ Transaction : "appliedRuleId (SetNull)"
    CategorizationRule ||--o{ CategorizationAuditLog : "previous / applied (SetNull)"

    Transaction ||--o{ Transaction : "relatedTransactionId self-link"
    Transaction ||--o{ CategorizationAuditLog : "SetNull retention"
    Transaction ||--o{ ReconciliationMatch : "primary / secondary leg"
    Transaction ||--o{ ReconciliationAuditLog : "txn / relatedTxn (SetNull)"
    Transaction ||--o{ TransactionEditAuditLog : "SetNull retention"

    ReconciliationMatch ||--o{ ReconciliationAuditLog : "SetNull retention"
```

---

## Prisma Enums (14)

| Enum | Values |
| --- | --- |
| `AccountType` | `BANK_ACCOUNT`, `CREDIT_CARD`, `PAYMENT_GATEWAY`, `WALLET`, `OTHER` |
| `StatementFileFormat` | `CSV`, `XLS`, `XLSX`, `PDF` |
| `StatementType` | `BANK_STATEMENT`, `CREDIT_CARD_STATEMENT`, `PAYMENT_EXPORT`, `UNKNOWN` |
| `ImportBatchStatus` | `PENDING`, `PROCESSING`, `PREVIEW_READY`, `COMMITTED`, `FAILED` |
| `RawRowParseStatus` | `VALID`, `WARNING`, `ERROR`, `SKIPPED_SUMMARY` |
| `TransactionDirection` | `DEBIT`, `CREDIT` |
| `TransactionType` | `DEBIT`, `CREDIT`, `REFUND`, `REVERSAL`, `TRANSFER`, `CC_BILL_PAYMENT`, `FEE`, `INTEREST`, `OTHER` |
| `ReviewStatus` | `STAGING`, `PENDING`, `APPROVED`, `REJECTED` |
| `CategorizationSource` | `RULE`, `HEURISTIC`, `FALLBACK`, `MANUAL` |
| `RuleMatchType` | `CONTAINS`, `STARTS_WITH`, `EXACT`, `REGEX` |
| `RuleSource` | `SYSTEM`, `CUSTOM`, `USER_LEARNED` |
| `ReconciliationStatus` | `NONE`, `SUGGESTED_DUPLICATE`, `CONFIRMED_DUPLICATE`, `SUGGESTED_TRANSFER`, `CONFIRMED_TRANSFER`, `SUGGESTED_BILL_PAYMENT`, `CONFIRMED_BILL_PAYMENT`, `SUGGESTED_REFUND_LINK`, `CONFIRMED_REFUND_LINK`, `DISMISSED` |
| `ReconciliationMatchType` | `DUPLICATE`, `TRANSFER`, `BILL_PAYMENT`, `REFUND` |
| `ReconciliationMatchState` | `SUGGESTED`, `CONFIRMED`, `DISMISSED` |

---

## Table Specifications (12 Models)

### 1. `users` (`User`)
- Auth-ready root user record (`id` UUID PK, `email` unique, `name?`, `passwordHash?`, `defaultCurrency` default `"INR"` `VarChar(3)`, timestamps). Optional (`userId?`) on downstream tables for Phase 8 single-workspace operation.

> [!IMPORTANT]
> **Manually Maintained PostgreSQL Indexes Outside Prisma Schema DSL:**
> Phase 9 adds PostgreSQL expression and partial unique indexes directly in SQL migrations because Prisma schema syntax does not model functional or filtered `WHERE` indexes:
> - `users_email_lower_key` ON `"users" (LOWER(BTRIM("email")))`
> - `accounts_null_user_name_key` ON `"accounts"("name") WHERE "userId" IS NULL`
> - `statements_null_user_fileHash_key` ON `"statements"("fileHash") WHERE "userId" IS NULL`
> - `categories_null_user_name_key` ON `"categories"("name") WHERE "userId" IS NULL`
> - `categories_null_user_slug_key` ON `"categories"("slug") WHERE "userId" IS NULL`
> - `categorization_rules_null_user_sig_key` ON `"categorization_rules"("pattern", "matchType", "categoryId") WHERE "userId" IS NULL`
>
> Whenever running `npx prisma migrate dev --create-only` in future phases, inspect the generated SQL and **remove any `DROP INDEX` statements** targeting these manually maintained indexes so Prisma never strips them.

### 2. `accounts` (`Account`)
- Represents user bank accounts, cards, wallets, or gateways (`id`, `userId?`, `name`, `accountType` default `BANK_ACCOUNT`, `institution?`, `maskedIdentifier?`, `currency?` nullable `VarChar(3)`, timestamps).
- Unique constraint: `@@unique([userId, name])`. Note that `currency` is intentionally nullable so multi-currency statements can link cleanly without forcing INR.

### 3. `import_batches` (`ImportBatch`)
- Groups multi-file uploads (`id`, `userId?`, `label?`, `status` `ImportBatchStatus`, `totalFiles`, `processedFiles`, `totalRows`, `validRows`, `errorRows`, `startedAt?`, `completedAt?`, timestamps).

### 4. `statements` (`Statement`)
- Tracks uploaded source files (`id`, `userId?`, `importBatchId`, `accountId?`, `originalFileName`, `storedFilePath`, `fileHash` unique `VarChar(64)`, `fileSizeBytes`, `mimeType`, `fileFormat`, `statementType`, `detectedProfile?`, `status` `ImportBatchStatus`, `totalRows`, `parsedRows`, `skippedRows`, `errorRows`, `errorSummary Json?`, `periodStart?`, `periodEnd?`, `processedAt?`, timestamps).

### 5. `raw_extracted_rows` (`RawExtractedRow`)
- Immutable verbatim parser output (`id`, `statementId`, `rowNumber`, `pageNumber` default `1`, `sheetName` default `""`, `rawData Json`, `rawText?`, `rowFingerprint` `VarChar(64)`, `parseStatus`, `validationIssues Json?`, `createdAt`).
- Unique constraint: `@@unique([statementId, sheetName, pageNumber, rowNumber])`.

### 6. `categories` (`Category`)
- Canonical spend/income buckets (`id`, `userId?`, `name` unique, `slug` unique, `description?`, `isSystem`, `isExpense`, timestamps).

### 7. `categorization_rules` (`CategorizationRule`)
- Deterministic matching rules (`id`, `userId?`, `categoryId`, `pattern`, `matchType`, `fieldTarget` default `"both"`, `direction?`, `description?`, `priority` default `100`, `confidence` `Decimal(3,2)`, `source` `RuleSource`, `hitCount`, `isActive`, timestamps).
- Unique constraint: `@@unique([pattern, matchType, categoryId])`.

### 8. `transactions` (`Transaction`)
- Normalized financial ledger row (`id`, `userId?`, `accountId?`, `statementId`, `importBatchId`, `rawRowId` unique, `categoryId?`, `appliedRuleId?`).
- Immutable monetary & source fields: `transactionDate?`, `rawDateText?`, `postingDate?`, `rawPostingDateText?`, `description`, `amount` `Decimal(18,4)`, `signedAmount` `Decimal(18,4)`, `currency?` `VarChar(3)`, `direction` `TransactionDirection`, `transactionType`, `paymentMethod?`, `accountName?`, `referenceNumber?`, `sourcePage?`, `sourceRow?`.
- Mutable/review/categorization/reconciliation fields: `merchant?`, `normalizedMerchant?`, `confidenceScore?`, `categorizationConfidence?`, `categorizationSource?`, `categorizationReason?`, `isCategoryManual` (default `false`), `categorizedAt?`, `reviewStatus` (default `STAGING`), `normalizationIssues Json?`, `notes?`, `dedupeFingerprint?`, `reconciliationStatus` (default `NONE`), `reconciliationScore?`, `reconciliationReason?`, `isExcludedFromSpend` (default `false`), `exclusionReason?`, `relatedTransactionId?`.

### 9. `reconciliation_matches` (`ReconciliationMatch`)
- Paired relationship record (`id`, `userId?`, `matchType`, `status` `ReconciliationMatchState`, `primaryTransactionId`, `secondaryTransactionId`, `matchedAmount` `Decimal(18,4)`, `currency` `VarChar(3)`, `confidence` `Decimal(3,2)`, `reason`, `metadata Json?`, `resolvedBy?`, `resolvedAt?`, timestamps).
- Unique constraint: `@@unique([primaryTransactionId, secondaryTransactionId, matchType])`.

### 10. `categorization_audit_logs` (`CategorizationAuditLog`)
- Append-only categorization history (`id`, `transactionId?`, `transactionRefId`, `statementId?`, `statementRefId?`, `previousCategoryId?`, `newCategoryId?`, `previousCategoryName?`, `newCategoryName?`, `previousMerchant?`, `newMerchant?`, `previousRuleId?`, `appliedRuleId?`, `appliedRulePattern?`, `source`, `confidence?`, `reason?`, `triggeredBy`, `createdAt`). Uses `onDelete: SetNull` with non-null `transactionRefId` so audit trails survive cascades.

### 11. `reconciliation_audit_logs` (`ReconciliationAuditLog`)
- Append-only reconciliation transition log (`id`, `matchId?`, `matchRefId?`, `transactionId?`, `transactionRefId`, `relatedTransactionId?`, `relatedTransactionRefId?`, `statementId?`, `statementRefId?`, `matchType`, `previousMatchState?`, `newMatchState?`, `previousTxnStatus`, `newTxnStatus`, `previousExcluded`, `newExcluded`, `matchedAmount` `Decimal(18,4)`, `confidence?`, `reason?`, `triggeredBy`, `createdAt`). Uses `onDelete: SetNull`.

### 12. `transaction_edit_audit_logs` (`TransactionEditAuditLog`)
- Append-only safe metadata edit log (`id`, `transactionId?`, `transactionRefId`, `statementId?`, `statementRefId?`, `changes Json` array of `{ field, previousValue, newValue }`, `reason?`, `triggeredBy`, `createdAt`). Uses `onDelete: SetNull`.
