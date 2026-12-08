import { z } from "zod";
import { cleanupFiles } from "../utils/fileSecurity.js";

/**
 * Validates request params, query, and/or body against Zod schemas.
 * If validation fails after Multer has written temporary files to req.files,
 * cleans up those temporary files before forwarding the error.
 * @param {{ params?: z.ZodType, query?: z.ZodType, body?: z.ZodType }} schemas
 */
export function validate(schemas) {
  return async (req, _res, next) => {
    try {
      if (schemas.params) {
        req.params = schemas.params.parse(req.params);
      }
      if (schemas.query) {
        req.validatedQuery = schemas.query.parse(req.query);
      }
      if (schemas.body) {
        req.body = schemas.body.parse(req.body ?? {});
      }
      return next();
    } catch (err) {
      if (Array.isArray(req.files) && req.files.length > 0) {
        const tempPaths = req.files.map((file) => file.path);
        req.files = [];
        await cleanupFiles(tempPaths);
      }
      return next(err);
    }
  };
}

export const batchIdParamsSchema = z.object({
  batchId: z.string().uuid("batchId must be a valid UUID."),
});

export const statementIdParamsSchema = z.object({
  statementId: z.string().uuid("statementId must be a valid UUID."),
});

export const rawRowsQuerySchema = z.object({
  status: z.enum(["VALID", "WARNING", "ERROR", "SKIPPED_SUMMARY"]).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(200).default(50),
});

export const uploadBodySchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  statementType: z
    .enum(["BANK_STATEMENT", "CREDIT_CARD_STATEMENT", "PAYMENT_EXPORT", "UNKNOWN"])
    .optional(),
});

export const normalizeBodySchema = z.object({
  dateFormatHint: z.enum(["DD/MM/YYYY", "MM/DD/YYYY"]).optional(),
  defaultCurrency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "defaultCurrency must be a 3-letter ISO 4217 code.")
    .optional(),
});

export const commitBodySchema = z.object({
  transactionIds: z.array(z.string().uuid()).min(1).optional(),
});

export const transactionIdParamsSchema = z.object({
  transactionId: z.string().uuid("transactionId must be a valid UUID."),
});

export const ruleIdParamsSchema = z.object({
  ruleId: z.string().uuid("ruleId must be a valid UUID."),
});

export const categorizeBodySchema = z.object({
  recategorize: z.boolean().optional().default(false),
  includeApproved: z.boolean().optional().default(false),
  dryRun: z.boolean().optional().default(false),
});

export const manualCategoryBodySchema = z.object({
  categoryId: z.string().uuid("categoryId must be a valid UUID."),
  merchant: z.string().trim().max(160).nullable().optional(),
  allowManualOverride: z.boolean().optional().default(false),
  note: z.string().trim().max(300).nullable().optional(),
  createRule: z.boolean().optional().default(false),
  rulePattern: z.string().trim().min(1).max(160).optional(),
  ruleMatchType: z.enum(["EXACT", "STARTS_WITH", "CONTAINS", "REGEX"]).optional().default("EXACT"),
  ruleFieldTarget: z.enum(["description", "merchant", "both"]).optional().default("merchant"),
  ruleDirection: z.enum(["DEBIT", "CREDIT"]).nullable().optional(),
  rulePriority: z.number().int().min(1).max(1000).optional().default(20),
});

export const createCategoryBodySchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).nullable().optional(),
  isExpense: z.boolean().optional().default(true),
});

export const createRuleBodySchema = z.object({
  categoryId: z.string().uuid("categoryId must be a valid UUID."),
  pattern: z.string().trim().min(1).max(160),
  matchType: z.enum(["CONTAINS", "STARTS_WITH", "EXACT", "REGEX"]).optional().default("CONTAINS"),
  fieldTarget: z.enum(["description", "merchant", "both"]).optional().default("both"),
  direction: z.enum(["DEBIT", "CREDIT"]).nullable().optional(),
  priority: z.number().int().min(1).max(1000).optional().default(20),
  confidence: z.number().min(0.01).max(1).optional().default(0.92),
  description: z.string().trim().max(300).nullable().optional(),
});

export const updateRuleBodySchema = z
  .object({
    categoryId: z.string().uuid("categoryId must be a valid UUID.").optional(),
    pattern: z.string().trim().min(1).max(160).optional(),
    matchType: z.enum(["CONTAINS", "STARTS_WITH", "EXACT", "REGEX"]).optional(),
    fieldTarget: z.enum(["description", "merchant", "both"]).optional(),
    direction: z.enum(["DEBIT", "CREDIT"]).nullable().optional(),
    priority: z.number().int().min(1).max(1000).optional(),
    confidence: z.number().min(0.01).max(1).optional(),
    description: z.string().trim().max(300).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((obj) => Object.keys(obj).length > 0, {
    message: "At least one rule field must be supplied for update.",
  });

export const listRulesQuerySchema = z.object({
  activeOnly: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

export const recategorizeBodySchema = z.object({
  statementId: z.string().uuid().optional(),
  includeApproved: z.boolean().optional().default(false),
  dryRun: z.boolean().optional().default(false),
});

export const matchIdParamsSchema = z.object({
  matchId: z.string().uuid("matchId must be a valid UUID."),
});

export const reconcileStatementBodySchema = z.object({
  autoConfirm: z.boolean().optional().default(true),
  dryRun: z.boolean().optional().default(false),
});

export const runReconciliationBodySchema = z.object({
  statementIds: z.array(z.string().uuid()).min(1).optional(),
  batchId: z.string().uuid().optional(),
  autoConfirm: z.boolean().optional().default(true),
  dryRun: z.boolean().optional().default(false),
});

export const listReconciliationMatchesQuerySchema = z.object({
  status: z.enum(["SUGGESTED", "CONFIRMED", "DISMISSED"]).optional(),
  matchType: z.enum(["DUPLICATE", "TRANSFER", "BILL_PAYMENT", "REFUND"]).optional(),
  statementId: z.string().uuid().optional(),
});

export const reconciliationActionBodySchema = z.object({
  note: z.string().trim().max(300).nullable().optional(),
});

export const manualReconciliationBodySchema = z.object({
  primaryTransactionId: z.string().uuid("primaryTransactionId must be a valid UUID."),
  secondaryTransactionId: z.string().uuid("secondaryTransactionId must be a valid UUID."),
  matchType: z.enum(["DUPLICATE", "TRANSFER", "BILL_PAYMENT", "REFUND"]),
  matchedAmount: z
    .union([z.number().positive(), z.string().trim().regex(/^\d+(\.\d{1,4})?$/)])
    .optional(),
  note: z.string().trim().max(300).nullable().optional(),
});

export const reconciliationSummaryQuerySchema = z.object({
  statementId: z.string().uuid().optional(),
  batchId: z.string().uuid().optional(),
});

export const accountIdParamsSchema = z.object({
  accountId: z.string().uuid("accountId must be a valid UUID."),
});

export const createAccountBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  accountType: z
    .enum(["BANK_ACCOUNT", "CREDIT_CARD", "PAYMENT_GATEWAY", "WALLET", "OTHER"])
    .optional()
    .default("BANK_ACCOUNT"),
  institution: z.string().trim().max(120).nullable().optional(),
  maskedIdentifier: z.string().trim().max(60).nullable().optional(),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO 4217 code.")
    .nullable()
    .optional(),
});

export const updateAccountBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    accountType: z
      .enum(["BANK_ACCOUNT", "CREDIT_CARD", "PAYMENT_GATEWAY", "WALLET", "OTHER"])
      .optional(),
    institution: z.string().trim().max(120).nullable().optional(),
    maskedIdentifier: z.string().trim().max(60).nullable().optional(),
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO 4217 code.")
      .nullable()
      .optional(),
  })
  .refine((obj) => Object.keys(obj).length > 0, {
    message: "At least one account field must be provided.",
  });

export const assignStatementAccountBodySchema = z.object({
  statementId: z.string().uuid("statementId must be a valid UUID."),
  overwriteDifferentAccount: z.boolean().optional().default(false),
});

export const analyticsQuerySchema = z.object({
  dateFrom: z.string().trim().optional(),
  dateTo: z.string().trim().optional(),
  accountId: z.string().uuid().optional(),
  accountName: z.string().trim().max(120).optional(),
  paymentMethod: z.string().trim().max(60).optional(),
  categoryId: z.string().uuid().optional(),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  statementId: z.string().uuid().optional(),
  batchId: z.string().uuid().optional(),
  reviewScope: z.enum(["approved", "staged_and_approved", "all"]).optional().default("approved"),
  refundMode: z.enum(["cash_month", "purchase_month"]).optional().default("cash_month"),
});

export const analyticsBreakdownQuerySchema = analyticsQuerySchema.extend({
  dimension: z
    .enum(["category", "merchant", "account", "paymentMethod"])
    .optional()
    .default("category"),
});

const trackerBaseFilterFields = {
  search: z.string().trim().max(200).optional(),
  dateFrom: z.string().trim().optional(),
  dateTo: z.string().trim().optional(),
  categoryId: z.string().uuid().optional(),
  uncategorizedOnly: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
  accountId: z.string().uuid().optional(),
  accountName: z.string().trim().max(120).optional(),
  paymentMethod: z.string().trim().max(60).optional(),
  transactionType: z
    .enum(["DEBIT", "CREDIT", "REFUND", "REVERSAL", "TRANSFER", "CC_BILL_PAYMENT", "FEE", "INTEREST", "OTHER"])
    .optional(),
  direction: z.enum(["DEBIT", "CREDIT"]).optional(),
  reviewStatus: z.enum(["STAGING", "PENDING", "APPROVED", "REJECTED"]).optional(),
  reviewScope: z.enum(["approved", "staged_and_approved", "all"]).optional(),
  reconciliationStatus: z
    .enum([
      "NONE",
      "SUGGESTED_DUPLICATE",
      "CONFIRMED_DUPLICATE",
      "SUGGESTED_TRANSFER",
      "CONFIRMED_TRANSFER",
      "SUGGESTED_BILL_PAYMENT",
      "CONFIRMED_BILL_PAYMENT",
      "SUGGESTED_REFUND_LINK",
      "CONFIRMED_REFUND_LINK",
      "DISMISSED",
    ])
    .optional(),
  isExcludedFromSpend: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
  needsReview: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  statementId: z.string().uuid().optional(),
  batchId: z.string().uuid().optional(),
};

export const trackerListQuerySchema = z.object({
  ...trackerBaseFilterFields,
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(25),
  sortBy: z
    .enum(["transactionDate", "amount", "createdAt", "merchant"])
    .optional()
    .default("transactionDate"),
  sortOrder: z.enum(["asc", "desc"]).optional().default("desc"),
});

export const exportTransactionsQuerySchema = z.object({
  ...trackerBaseFilterFields,
  format: z.enum(["csv", "xlsx"]).optional().default("csv"),
});

export const editTransactionBodySchema = z
  .object({
    merchant: z.string().trim().max(160).nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO 4217 code.")
      .optional(),
    transactionDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "transactionDate must be YYYY-MM-DD.")
      .optional(),
    reviewStatus: z.enum(["STAGING", "APPROVED", "REJECTED"]).optional(),
    reason: z.string().trim().max(300).nullable().optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, {
    message: "At least one editable field must be provided.",
  });

export const bulkRecategorizeBodySchema = z.object({
  transactionIds: z.array(z.string().uuid()).min(1).max(500),
  mode: z.enum(["manual", "rule_rescan"]).optional().default("manual"),
  categoryId: z.string().uuid().optional(),
  allowManualOverride: z.boolean().optional().default(false),
  note: z.string().trim().max(300).nullable().optional(),
});

export const listStatementsQuerySchema = z.object({
  status: z.enum(["PENDING", "PROCESSING", "PREVIEW_READY", "COMMITTED", "FAILED"]).optional(),
  fileFormat: z.enum(["CSV", "XLS", "XLSX", "PDF"]).optional(),
  statementType: z
    .enum(["BANK_STATEMENT", "CREDIT_CARD_STATEMENT", "PAYMENT_EXPORT", "UNKNOWN"])
    .optional(),
  accountId: z.string().uuid().optional(),
  batchId: z.string().uuid().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(25),
});

export const listBatchesQuerySchema = z.object({
  status: z.enum(["PENDING", "PROCESSING", "PREVIEW_READY", "COMMITTED", "FAILED"]).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export const registerBodySchema = z.object({
  name: z.string().trim().min(1, "Name cannot be empty.").max(120).optional(),
  email: z.string().trim().email("Please enter a valid email address.").max(254),
  password: z.string().min(8, "Password must be at least 8 characters.").max(128),
  defaultCurrency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "defaultCurrency must be a 3-letter ISO 4217 code.")
    .optional(),
});

export const loginBodySchema = z.object({
  email: z.string().trim().email("Please enter a valid email address.").max(254),
  password: z.string().min(1, "Password is required.").max(128),
  rememberMe: z.boolean().optional().default(false),
});

export const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(128).optional(),
  newPassword: z.string().min(8, "New password must be at least 8 characters.").max(128),
});

export const forgotPasswordBodySchema = z.object({
  email: z.string().trim().email("Please enter a valid email address.").max(254),
});

export const resetPasswordBodySchema = z.object({
  token: z.string().trim().min(16, "Reset token is invalid.").max(256),
  newPassword: z.string().min(8, "New password must be at least 8 characters.").max(128),
});

export const verifyEmailTokenSchema = z.object({
  token: z.string().trim().min(16, "Verification token is invalid.").max(256),
});

export const googleInitiateQuerySchema = z.object({
  returnTo: z.string().trim().max(300).optional(),
});
