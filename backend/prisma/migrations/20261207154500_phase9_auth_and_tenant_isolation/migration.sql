-- Phase 9: Authentication, Google OAuth 2.0, Session Tokens & Multi-Tenant Constraint Preparation
-- Forward-only migration: preserves all existing financial, statement, category, rule, and audit rows.

-- CreateEnum
CREATE TYPE "AuthProvider" AS ENUM ('GOOGLE');

-- Drop global unique indexes so uniqueness is scoped per tenant userId (with partial null-user indexes below)
DROP INDEX "categories_name_key";
DROP INDEX "categories_slug_key";
DROP INDEX "categorization_rules_pattern_matchType_categoryId_key";
DROP INDEX "statements_fileHash_key";

-- AlterTable: audit logs gain optional userId for ownership checks after SetNull parent deletions
ALTER TABLE "categorization_audit_logs" ADD COLUMN "userId" UUID;
ALTER TABLE "reconciliation_audit_logs" ADD COLUMN "userId" UUID;
ALTER TABLE "transaction_edit_audit_logs" ADD COLUMN "userId" UUID;

-- AlterTable: User gains verification, profile avatar, and last-login timestamps
ALTER TABLE "users"
ADD COLUMN "avatarUrl" TEXT,
ADD COLUMN "emailVerifiedAt" TIMESTAMP(3),
ADD COLUMN "lastLoginAt" TIMESTAMP(3);

-- CreateTable: OAuthAccount
CREATE TABLE "oauth_accounts" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "provider" "AuthProvider" NOT NULL,
    "providerAccountId" TEXT NOT NULL,
    "providerEmail" TEXT,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "profile" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "oauth_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable: RefreshToken (hashed rotating sessions with family reuse detection)
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "familyId" UUID NOT NULL,
    "replacedByTokenId" UUID,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "userAgent" TEXT,
    "ipAddress" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable: PasswordResetToken (hashed single-use expiring tokens)
CREATE TABLE "password_reset_tokens" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable: EmailVerificationToken (hashed single-use expiring tokens)
CREATE TABLE "email_verification_tokens" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_verification_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: Auth tables
-- Note: users_email_lower_key is a manually maintained PostgreSQL functional unique index outside Prisma schema DSL.
-- Any future `prisma migrate dev --create-only` diff must preserve it (remove any auto-generated DROP INDEX).
CREATE UNIQUE INDEX "users_email_lower_key" ON "users" (LOWER(BTRIM("email")));
CREATE INDEX "oauth_accounts_userId_idx" ON "oauth_accounts"("userId");
CREATE INDEX "oauth_accounts_providerEmail_idx" ON "oauth_accounts"("providerEmail");
CREATE UNIQUE INDEX "oauth_accounts_provider_providerAccountId_key" ON "oauth_accounts"("provider", "providerAccountId");

CREATE UNIQUE INDEX "refresh_tokens_tokenHash_key" ON "refresh_tokens"("tokenHash");
CREATE INDEX "refresh_tokens_userId_revokedAt_idx" ON "refresh_tokens"("userId", "revokedAt");
CREATE INDEX "refresh_tokens_familyId_idx" ON "refresh_tokens"("familyId");
CREATE INDEX "refresh_tokens_expiresAt_idx" ON "refresh_tokens"("expiresAt");

CREATE UNIQUE INDEX "password_reset_tokens_tokenHash_key" ON "password_reset_tokens"("tokenHash");
CREATE INDEX "password_reset_tokens_userId_expiresAt_idx" ON "password_reset_tokens"("userId", "expiresAt");

CREATE UNIQUE INDEX "email_verification_tokens_tokenHash_key" ON "email_verification_tokens"("tokenHash");
CREATE INDEX "email_verification_tokens_userId_expiresAt_idx" ON "email_verification_tokens"("userId", "expiresAt");

-- CreateIndex: Composite tenant-scoped unique constraints (for non-null userId rows)
CREATE UNIQUE INDEX "categories_userId_name_key" ON "categories"("userId", "name");
CREATE UNIQUE INDEX "categories_userId_slug_key" ON "categories"("userId", "slug");
CREATE UNIQUE INDEX "categorization_rules_userId_pattern_matchType_categoryId_key" ON "categorization_rules"("userId", "pattern", "matchType", "categoryId");
CREATE INDEX "statements_fileHash_idx" ON "statements"("fileHash");
CREATE UNIQUE INDEX "statements_userId_fileHash_key" ON "statements"("userId", "fileHash");

CREATE INDEX "categorization_audit_logs_userId_idx" ON "categorization_audit_logs"("userId");
CREATE INDEX "reconciliation_audit_logs_userId_idx" ON "reconciliation_audit_logs"("userId");
CREATE INDEX "transaction_edit_audit_logs_userId_idx" ON "transaction_edit_audit_logs"("userId");

-- Partial unique indexes enforcing uniqueness when userId IS NULL (system & legacy unowned records)
CREATE UNIQUE INDEX "accounts_null_user_name_key" ON "accounts"("name") WHERE "userId" IS NULL;
CREATE UNIQUE INDEX "statements_null_user_fileHash_key" ON "statements"("fileHash") WHERE "userId" IS NULL;
CREATE UNIQUE INDEX "categories_null_user_name_key" ON "categories"("name") WHERE "userId" IS NULL;
CREATE UNIQUE INDEX "categories_null_user_slug_key" ON "categories"("slug") WHERE "userId" IS NULL;
CREATE UNIQUE INDEX "categorization_rules_null_user_sig_key" ON "categorization_rules"("pattern", "matchType", "categoryId") WHERE "userId" IS NULL;

-- AddForeignKey
ALTER TABLE "oauth_accounts" ADD CONSTRAINT "oauth_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "email_verification_tokens" ADD CONSTRAINT "email_verification_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "categorization_audit_logs" ADD CONSTRAINT "categorization_audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "reconciliation_matches" ADD CONSTRAINT "reconciliation_matches_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "reconciliation_audit_logs" ADD CONSTRAINT "reconciliation_audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "transaction_edit_audit_logs" ADD CONSTRAINT "transaction_edit_audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
