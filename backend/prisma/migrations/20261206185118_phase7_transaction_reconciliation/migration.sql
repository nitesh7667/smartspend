-- CreateEnum
CREATE TYPE "ReconciliationMatchType" AS ENUM ('DUPLICATE', 'TRANSFER', 'BILL_PAYMENT', 'REFUND');

-- CreateEnum
CREATE TYPE "ReconciliationMatchState" AS ENUM ('SUGGESTED', 'CONFIRMED', 'DISMISSED');

-- CreateTable
CREATE TABLE "reconciliation_matches" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "matchType" "ReconciliationMatchType" NOT NULL,
    "status" "ReconciliationMatchState" NOT NULL DEFAULT 'SUGGESTED',
    "primaryTransactionId" UUID NOT NULL,
    "secondaryTransactionId" UUID NOT NULL,
    "matchedAmount" DECIMAL(18,4) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "confidence" DECIMAL(3,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "metadata" JSONB,
    "resolvedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reconciliation_matches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reconciliation_audit_logs" (
    "id" UUID NOT NULL,
    "matchId" UUID,
    "matchRefId" UUID,
    "transactionId" UUID,
    "transactionRefId" UUID NOT NULL,
    "relatedTransactionId" UUID,
    "relatedTransactionRefId" UUID,
    "statementId" UUID,
    "statementRefId" UUID,
    "matchType" "ReconciliationMatchType" NOT NULL,
    "previousMatchState" "ReconciliationMatchState",
    "newMatchState" "ReconciliationMatchState",
    "previousTxnStatus" "ReconciliationStatus" NOT NULL,
    "newTxnStatus" "ReconciliationStatus" NOT NULL,
    "previousExcluded" BOOLEAN NOT NULL,
    "newExcluded" BOOLEAN NOT NULL,
    "matchedAmount" DECIMAL(18,4) NOT NULL,
    "confidence" DECIMAL(3,2),
    "reason" TEXT,
    "triggeredBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reconciliation_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "reconciliation_matches_primaryTransactionId_status_idx" ON "reconciliation_matches"("primaryTransactionId", "status");

-- CreateIndex
CREATE INDEX "reconciliation_matches_secondaryTransactionId_status_idx" ON "reconciliation_matches"("secondaryTransactionId", "status");

-- CreateIndex
CREATE INDEX "reconciliation_matches_matchType_status_idx" ON "reconciliation_matches"("matchType", "status");

-- CreateIndex
CREATE INDEX "reconciliation_matches_userId_idx" ON "reconciliation_matches"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "reconciliation_matches_primaryTransactionId_secondaryTransa_key" ON "reconciliation_matches"("primaryTransactionId", "secondaryTransactionId", "matchType");

-- CreateIndex
CREATE INDEX "reconciliation_audit_logs_transactionId_createdAt_idx" ON "reconciliation_audit_logs"("transactionId", "createdAt");

-- CreateIndex
CREATE INDEX "reconciliation_audit_logs_transactionRefId_createdAt_idx" ON "reconciliation_audit_logs"("transactionRefId", "createdAt");

-- CreateIndex
CREATE INDEX "reconciliation_audit_logs_matchId_idx" ON "reconciliation_audit_logs"("matchId");

-- CreateIndex
CREATE INDEX "reconciliation_audit_logs_matchRefId_idx" ON "reconciliation_audit_logs"("matchRefId");

-- CreateIndex
CREATE INDEX "reconciliation_audit_logs_statementId_idx" ON "reconciliation_audit_logs"("statementId");

-- AddForeignKey
ALTER TABLE "reconciliation_matches" ADD CONSTRAINT "reconciliation_matches_primaryTransactionId_fkey" FOREIGN KEY ("primaryTransactionId") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reconciliation_matches" ADD CONSTRAINT "reconciliation_matches_secondaryTransactionId_fkey" FOREIGN KEY ("secondaryTransactionId") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reconciliation_audit_logs" ADD CONSTRAINT "reconciliation_audit_logs_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "reconciliation_matches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reconciliation_audit_logs" ADD CONSTRAINT "reconciliation_audit_logs_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reconciliation_audit_logs" ADD CONSTRAINT "reconciliation_audit_logs_relatedTransactionId_fkey" FOREIGN KEY ("relatedTransactionId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reconciliation_audit_logs" ADD CONSTRAINT "reconciliation_audit_logs_statementId_fkey" FOREIGN KEY ("statementId") REFERENCES "statements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CheckConstraints
ALTER TABLE "reconciliation_matches" ADD CONSTRAINT "reconciliation_matches_distinct_transactions_chk" CHECK ("primaryTransactionId" <> "secondaryTransactionId");
ALTER TABLE "reconciliation_matches" ADD CONSTRAINT "reconciliation_matches_positive_matched_amount_chk" CHECK ("matchedAmount" > 0);
