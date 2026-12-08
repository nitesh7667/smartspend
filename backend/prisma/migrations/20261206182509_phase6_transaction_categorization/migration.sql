-- CreateEnum
CREATE TYPE "CategorizationSource" AS ENUM ('RULE', 'HEURISTIC', 'FALLBACK', 'MANUAL');

-- AlterTable
ALTER TABLE "categorization_rules" ADD COLUMN     "description" TEXT,
ADD COLUMN     "direction" "TransactionDirection";

-- AlterTable
ALTER TABLE "transactions" ADD COLUMN     "categorizationConfidence" DECIMAL(3,2),
ADD COLUMN     "categorizationReason" TEXT,
ADD COLUMN     "categorizationSource" "CategorizationSource",
ADD COLUMN     "categorizedAt" TIMESTAMP(3),
ADD COLUMN     "isCategoryManual" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "normalizedMerchant" TEXT;

-- CreateTable
CREATE TABLE "categorization_audit_logs" (
    "id" UUID NOT NULL,
    "transactionId" UUID,
    "transactionRefId" UUID NOT NULL,
    "statementId" UUID,
    "statementRefId" UUID,
    "previousCategoryId" UUID,
    "newCategoryId" UUID,
    "previousCategoryName" TEXT,
    "newCategoryName" TEXT,
    "previousMerchant" TEXT,
    "newMerchant" TEXT,
    "previousRuleId" UUID,
    "appliedRuleId" UUID,
    "appliedRulePattern" TEXT,
    "source" "CategorizationSource" NOT NULL,
    "confidence" DECIMAL(3,2),
    "reason" TEXT,
    "triggeredBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "categorization_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "categorization_audit_logs_transactionId_createdAt_idx" ON "categorization_audit_logs"("transactionId", "createdAt");

-- CreateIndex
CREATE INDEX "categorization_audit_logs_transactionRefId_createdAt_idx" ON "categorization_audit_logs"("transactionRefId", "createdAt");

-- CreateIndex
CREATE INDEX "categorization_audit_logs_statementId_idx" ON "categorization_audit_logs"("statementId");

-- CreateIndex
CREATE INDEX "categorization_audit_logs_statementRefId_idx" ON "categorization_audit_logs"("statementRefId");

-- CreateIndex
CREATE INDEX "transactions_normalizedMerchant_idx" ON "transactions"("normalizedMerchant");

-- CreateIndex
CREATE INDEX "transactions_isCategoryManual_idx" ON "transactions"("isCategoryManual");

-- AddForeignKey
ALTER TABLE "categorization_audit_logs" ADD CONSTRAINT "categorization_audit_logs_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categorization_audit_logs" ADD CONSTRAINT "categorization_audit_logs_statementId_fkey" FOREIGN KEY ("statementId") REFERENCES "statements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categorization_audit_logs" ADD CONSTRAINT "categorization_audit_logs_previousCategoryId_fkey" FOREIGN KEY ("previousCategoryId") REFERENCES "categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categorization_audit_logs" ADD CONSTRAINT "categorization_audit_logs_newCategoryId_fkey" FOREIGN KEY ("newCategoryId") REFERENCES "categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categorization_audit_logs" ADD CONSTRAINT "categorization_audit_logs_previousRuleId_fkey" FOREIGN KEY ("previousRuleId") REFERENCES "categorization_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categorization_audit_logs" ADD CONSTRAINT "categorization_audit_logs_appliedRuleId_fkey" FOREIGN KEY ("appliedRuleId") REFERENCES "categorization_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;
