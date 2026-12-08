-- AlterTable
ALTER TABLE "transactions" ADD COLUMN     "normalizationIssues" JSONB,
ADD COLUMN     "postingDate" TIMESTAMP(3),
ADD COLUMN     "rawPostingDateText" TEXT,
ALTER COLUMN "amount" SET DATA TYPE DECIMAL(18,4),
ALTER COLUMN "signedAmount" SET DATA TYPE DECIMAL(18,4),
ALTER COLUMN "currency" DROP NOT NULL,
ALTER COLUMN "currency" DROP DEFAULT;
