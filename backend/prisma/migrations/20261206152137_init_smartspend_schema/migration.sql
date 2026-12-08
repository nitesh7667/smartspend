-- CreateEnum
CREATE TYPE "AccountType" AS ENUM ('BANK_ACCOUNT', 'CREDIT_CARD', 'PAYMENT_GATEWAY', 'WALLET', 'OTHER');

-- CreateEnum
CREATE TYPE "StatementFileFormat" AS ENUM ('CSV', 'XLS', 'XLSX', 'PDF');

-- CreateEnum
CREATE TYPE "StatementType" AS ENUM ('BANK_STATEMENT', 'CREDIT_CARD_STATEMENT', 'PAYMENT_EXPORT', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ImportBatchStatus" AS ENUM ('PENDING', 'PROCESSING', 'PREVIEW_READY', 'COMMITTED', 'FAILED');

-- CreateEnum
CREATE TYPE "RawRowParseStatus" AS ENUM ('VALID', 'WARNING', 'ERROR', 'SKIPPED_SUMMARY');

-- CreateEnum
CREATE TYPE "TransactionDirection" AS ENUM ('DEBIT', 'CREDIT');

-- CreateEnum
CREATE TYPE "TransactionType" AS ENUM ('DEBIT', 'CREDIT', 'REFUND', 'REVERSAL', 'TRANSFER', 'CC_BILL_PAYMENT', 'FEE', 'INTEREST', 'OTHER');

-- CreateEnum
CREATE TYPE "ReviewStatus" AS ENUM ('STAGING', 'PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "RuleMatchType" AS ENUM ('CONTAINS', 'STARTS_WITH', 'EXACT', 'REGEX');

-- CreateEnum
CREATE TYPE "RuleSource" AS ENUM ('SYSTEM', 'CUSTOM', 'USER_LEARNED');

-- CreateEnum
CREATE TYPE "ReconciliationStatus" AS ENUM ('NONE', 'SUGGESTED_DUPLICATE', 'CONFIRMED_DUPLICATE', 'SUGGESTED_TRANSFER', 'CONFIRMED_TRANSFER', 'SUGGESTED_BILL_PAYMENT', 'CONFIRMED_BILL_PAYMENT', 'SUGGESTED_REFUND_LINK', 'CONFIRMED_REFUND_LINK', 'DISMISSED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "passwordHash" TEXT,
    "defaultCurrency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accounts" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "name" TEXT NOT NULL,
    "accountType" "AccountType" NOT NULL DEFAULT 'BANK_ACCOUNT',
    "institution" TEXT,
    "maskedIdentifier" TEXT,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_batches" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "label" TEXT,
    "status" "ImportBatchStatus" NOT NULL DEFAULT 'PENDING',
    "totalFiles" INTEGER NOT NULL DEFAULT 0,
    "processedFiles" INTEGER NOT NULL DEFAULT 0,
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "validRows" INTEGER NOT NULL DEFAULT 0,
    "errorRows" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "import_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "statements" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "importBatchId" UUID NOT NULL,
    "accountId" UUID,
    "originalFileName" TEXT NOT NULL,
    "storedFilePath" TEXT NOT NULL,
    "fileHash" VARCHAR(64) NOT NULL,
    "fileSizeBytes" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "fileFormat" "StatementFileFormat" NOT NULL,
    "statementType" "StatementType" NOT NULL DEFAULT 'UNKNOWN',
    "detectedProfile" TEXT,
    "status" "ImportBatchStatus" NOT NULL DEFAULT 'PENDING',
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "parsedRows" INTEGER NOT NULL DEFAULT 0,
    "skippedRows" INTEGER NOT NULL DEFAULT 0,
    "errorRows" INTEGER NOT NULL DEFAULT 0,
    "errorSummary" JSONB,
    "periodStart" TIMESTAMP(3),
    "periodEnd" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "statements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "raw_extracted_rows" (
    "id" UUID NOT NULL,
    "statementId" UUID NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "pageNumber" INTEGER NOT NULL DEFAULT 1,
    "sheetName" TEXT NOT NULL DEFAULT '',
    "rawData" JSONB NOT NULL,
    "rawText" TEXT,
    "rowFingerprint" VARCHAR(64) NOT NULL,
    "parseStatus" "RawRowParseStatus" NOT NULL DEFAULT 'VALID',
    "validationIssues" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "raw_extracted_rows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "categories" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "isExpense" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "categorization_rules" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "categoryId" UUID NOT NULL,
    "pattern" TEXT NOT NULL,
    "matchType" "RuleMatchType" NOT NULL DEFAULT 'CONTAINS',
    "fieldTarget" TEXT NOT NULL DEFAULT 'both',
    "priority" INTEGER NOT NULL DEFAULT 100,
    "confidence" DECIMAL(3,2) NOT NULL DEFAULT 0.90,
    "source" "RuleSource" NOT NULL DEFAULT 'SYSTEM',
    "hitCount" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "categorization_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transactions" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "accountId" UUID,
    "statementId" UUID NOT NULL,
    "importBatchId" UUID NOT NULL,
    "rawRowId" UUID NOT NULL,
    "categoryId" UUID,
    "appliedRuleId" UUID,
    "transactionDate" TIMESTAMP(3),
    "rawDateText" TEXT,
    "description" TEXT NOT NULL,
    "merchant" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "signedAmount" DECIMAL(14,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "direction" "TransactionDirection" NOT NULL,
    "transactionType" "TransactionType" NOT NULL DEFAULT 'DEBIT',
    "paymentMethod" TEXT,
    "accountName" TEXT,
    "referenceNumber" TEXT,
    "sourcePage" INTEGER,
    "sourceRow" INTEGER,
    "confidenceScore" DECIMAL(3,2),
    "reviewStatus" "ReviewStatus" NOT NULL DEFAULT 'STAGING',
    "notes" TEXT,
    "dedupeFingerprint" VARCHAR(64),
    "reconciliationStatus" "ReconciliationStatus" NOT NULL DEFAULT 'NONE',
    "reconciliationScore" DECIMAL(3,2),
    "reconciliationReason" TEXT,
    "isExcludedFromSpend" BOOLEAN NOT NULL DEFAULT false,
    "exclusionReason" TEXT,
    "relatedTransactionId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "transactions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "accounts_userId_idx" ON "accounts"("userId");

-- CreateIndex
CREATE INDEX "accounts_accountType_idx" ON "accounts"("accountType");

-- CreateIndex
CREATE UNIQUE INDEX "accounts_userId_name_key" ON "accounts"("userId", "name");

-- CreateIndex
CREATE INDEX "import_batches_userId_idx" ON "import_batches"("userId");

-- CreateIndex
CREATE INDEX "import_batches_status_idx" ON "import_batches"("status");

-- CreateIndex
CREATE UNIQUE INDEX "statements_fileHash_key" ON "statements"("fileHash");

-- CreateIndex
CREATE INDEX "statements_userId_idx" ON "statements"("userId");

-- CreateIndex
CREATE INDEX "statements_importBatchId_idx" ON "statements"("importBatchId");

-- CreateIndex
CREATE INDEX "statements_accountId_idx" ON "statements"("accountId");

-- CreateIndex
CREATE INDEX "statements_status_idx" ON "statements"("status");

-- CreateIndex
CREATE INDEX "raw_extracted_rows_statementId_parseStatus_idx" ON "raw_extracted_rows"("statementId", "parseStatus");

-- CreateIndex
CREATE INDEX "raw_extracted_rows_rowFingerprint_idx" ON "raw_extracted_rows"("rowFingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "raw_extracted_rows_statementId_sheetName_pageNumber_rowNumb_key" ON "raw_extracted_rows"("statementId", "sheetName", "pageNumber", "rowNumber");

-- CreateIndex
CREATE UNIQUE INDEX "categories_name_key" ON "categories"("name");

-- CreateIndex
CREATE UNIQUE INDEX "categories_slug_key" ON "categories"("slug");

-- CreateIndex
CREATE INDEX "categories_userId_idx" ON "categories"("userId");

-- CreateIndex
CREATE INDEX "categorization_rules_userId_idx" ON "categorization_rules"("userId");

-- CreateIndex
CREATE INDEX "categorization_rules_categoryId_idx" ON "categorization_rules"("categoryId");

-- CreateIndex
CREATE INDEX "categorization_rules_isActive_priority_idx" ON "categorization_rules"("isActive", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "categorization_rules_pattern_matchType_categoryId_key" ON "categorization_rules"("pattern", "matchType", "categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "transactions_rawRowId_key" ON "transactions"("rawRowId");

-- CreateIndex
CREATE INDEX "transactions_userId_idx" ON "transactions"("userId");

-- CreateIndex
CREATE INDEX "transactions_accountId_idx" ON "transactions"("accountId");

-- CreateIndex
CREATE INDEX "transactions_statementId_idx" ON "transactions"("statementId");

-- CreateIndex
CREATE INDEX "transactions_importBatchId_idx" ON "transactions"("importBatchId");

-- CreateIndex
CREATE INDEX "transactions_categoryId_idx" ON "transactions"("categoryId");

-- CreateIndex
CREATE INDEX "transactions_transactionDate_idx" ON "transactions"("transactionDate");

-- CreateIndex
CREATE INDEX "transactions_reviewStatus_idx" ON "transactions"("reviewStatus");

-- CreateIndex
CREATE INDEX "transactions_transactionType_idx" ON "transactions"("transactionType");

-- CreateIndex
CREATE INDEX "transactions_dedupeFingerprint_idx" ON "transactions"("dedupeFingerprint");

-- CreateIndex
CREATE INDEX "transactions_reconciliationStatus_idx" ON "transactions"("reconciliationStatus");

-- CreateIndex
CREATE INDEX "transactions_relatedTransactionId_idx" ON "transactions"("relatedTransactionId");

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "statements" ADD CONSTRAINT "statements_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "statements" ADD CONSTRAINT "statements_importBatchId_fkey" FOREIGN KEY ("importBatchId") REFERENCES "import_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "statements" ADD CONSTRAINT "statements_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "raw_extracted_rows" ADD CONSTRAINT "raw_extracted_rows_statementId_fkey" FOREIGN KEY ("statementId") REFERENCES "statements"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categories" ADD CONSTRAINT "categories_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categorization_rules" ADD CONSTRAINT "categorization_rules_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categorization_rules" ADD CONSTRAINT "categorization_rules_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_statementId_fkey" FOREIGN KEY ("statementId") REFERENCES "statements"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_importBatchId_fkey" FOREIGN KEY ("importBatchId") REFERENCES "import_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_rawRowId_fkey" FOREIGN KEY ("rawRowId") REFERENCES "raw_extracted_rows"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_appliedRuleId_fkey" FOREIGN KEY ("appliedRuleId") REFERENCES "categorization_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_relatedTransactionId_fkey" FOREIGN KEY ("relatedTransactionId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
