-- CreateTable
CREATE TABLE "transaction_edit_audit_logs" (
    "id" UUID NOT NULL,
    "transactionId" UUID,
    "transactionRefId" UUID NOT NULL,
    "statementId" UUID,
    "statementRefId" UUID,
    "changes" JSONB NOT NULL,
    "reason" TEXT,
    "triggeredBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transaction_edit_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "transaction_edit_audit_logs_transactionId_createdAt_idx" ON "transaction_edit_audit_logs"("transactionId", "createdAt");

-- CreateIndex
CREATE INDEX "transaction_edit_audit_logs_transactionRefId_createdAt_idx" ON "transaction_edit_audit_logs"("transactionRefId", "createdAt");

-- CreateIndex
CREATE INDEX "transaction_edit_audit_logs_statementId_idx" ON "transaction_edit_audit_logs"("statementId");

-- AddForeignKey
ALTER TABLE "transaction_edit_audit_logs" ADD CONSTRAINT "transaction_edit_audit_logs_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transaction_edit_audit_logs" ADD CONSTRAINT "transaction_edit_audit_logs_statementId_fkey" FOREIGN KEY ("statementId") REFERENCES "statements"("id") ON DELETE SET NULL ON UPDATE CASCADE;
