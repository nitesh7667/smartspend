import "dotenv/config";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, "..", "..");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(5000),
  BACKEND_URL: z.string().url().default("http://localhost:5000"),
  FRONTEND_URL: z.string().url().default("http://localhost:5173"),
  CORS_ORIGINS: z.string().optional().default(""),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  JWT_ACCESS_SECRET: z.string().optional().default(""),
  JWT_REFRESH_SECRET: z.string().optional().default(""),
  ACCESS_TOKEN_TTL: z.string().trim().min(2).default("15m"),
  REFRESH_TOKEN_DAYS: z.coerce.number().int().positive().max(90).default(7),
  REFRESH_REMEMBER_ME_DAYS: z.coerce.number().int().positive().max(180).default(30),
  COOKIE_DOMAIN: z.string().trim().optional().default(""),
  COOKIE_SAME_SITE: z.preprocess(
    (val) => {
      if (typeof val !== "string") return undefined;
      const trimmed = val.trim().toLowerCase();
      return trimmed === "" ? undefined : trimmed;
    },
    z.enum(["lax", "strict", "none"]).optional()
  ),

  GOOGLE_CLIENT_ID: z.string().trim().optional().default(""),
  GOOGLE_CLIENT_SECRET: z.string().trim().optional().default(""),
  GOOGLE_CALLBACK_URL: z.string().trim().optional().default(""),

  SMTP_HOST: z.string().trim().optional().default(""),
  SMTP_PORT: z.coerce.number().int().positive().optional().default(587),
  SMTP_USER: z.string().trim().optional().default(""),
  SMTP_PASS: z.string().trim().optional().default(""),
  SMTP_FROM: z.string().trim().optional().default(""),

  UPLOAD_DIR: z.string().default("uploads"),
  UPLOAD_MAX_FILE_SIZE_MB: z.coerce.number().positive().max(100).default(10),
  UPLOAD_MAX_FILES: z.coerce.number().int().positive().max(50).default(10),
  EXCEL_MAX_UNCOMPRESSED_MB: z.coerce.number().positive().max(200).default(50),
  EXCEL_MAX_ZIP_ENTRIES: z.coerce.number().int().positive().max(5000).default(500),
  EXCEL_MAX_COMPRESSION_RATIO: z.coerce.number().positive().max(1000).default(100),
  EXCEL_COMPRESSION_RATIO_MIN_BYTES: z.coerce.number().int().nonnegative().default(1024 * 1024),
  EXCEL_MAX_SHEETS: z.coerce.number().int().positive().max(100).default(20),
  EXCEL_MAX_ROWS_PER_SHEET: z.coerce.number().int().positive().max(200000).default(50000),
  EXCEL_MAX_COLS_PER_SHEET: z.coerce.number().int().positive().max(500).default(100),
  EXCEL_MAX_TOTAL_ROWS: z.coerce.number().int().positive().max(500000).default(100000),
  EXCEL_MAX_MERGE_SPAN: z.coerce.number().int().positive().max(500).default(100),
  PDF_MAX_PAGES: z.coerce.number().int().positive().max(500).default(50),
  PDF_MAX_TEXT_ITEMS_PER_PAGE: z.coerce.number().int().positive().max(100000).default(10000),
  PDF_MAX_TOTAL_TEXT_ITEMS: z.coerce.number().int().positive().max(500000).default(100000),
  PDF_MAX_EXTRACTED_TEXT_MB: z.coerce.number().positive().max(50).default(10),
  PDF_PARSE_TIMEOUT_MS: z.coerce.number().int().positive().max(300000).default(30000),
  PDF_MAX_PAGE_DIMENSION_PT: z.coerce.number().positive().max(20000).default(5000),
  PDF_MIN_TEXT_CHARS_NON_SCANNED: z.coerce.number().int().nonnegative().max(1000).default(20),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`Invalid environment configuration: ${issues}`);
}

const data = parsed.data;

if (data.NODE_ENV === "production") {
  if (!data.JWT_ACCESS_SECRET || data.JWT_ACCESS_SECRET.length < 32) {
    throw new Error("JWT_ACCESS_SECRET (at least 32 characters) is required in production.");
  }
  if (!data.JWT_REFRESH_SECRET || data.JWT_REFRESH_SECRET.length < 32) {
    throw new Error("JWT_REFRESH_SECRET (at least 32 characters) is required in production.");
  }
}

const ephemeralAccessSecret = crypto.randomBytes(32).toString("hex");
const ephemeralRefreshSecret = crypto.randomBytes(32).toString("hex");

export function resolveCookiePolicy({ nodeEnv = "development", cookieSameSite } = {}) {
  const normalized =
    typeof cookieSameSite === "string" ? cookieSameSite.trim().toLowerCase() : "";
  const sameSite = ["lax", "strict", "none"].includes(normalized) ? normalized : "lax";
  // Browsers reject SameSite=None without Secure=true; always enforce Secure=true for SameSite=None.
  const secure = sameSite === "none" ? true : nodeEnv === "production";
  return { sameSite, secure };
}

export function parseCorsOrigins(frontendUrl, rawCorsOrigins = "") {
  const candidates = [
    frontendUrl,
    ...String(rawCorsOrigins || "")
      .split(",")
      .map((o) => o.trim()),
  ];

  const normalized = candidates
    .map((o) => String(o || "").trim().replace(/\/+$/, ""))
    .filter((o) => Boolean(o) && o !== "*");

  return [...new Set(normalized)];
}

const normalizedFrontendUrl = data.FRONTEND_URL.replace(/\/+$/, "");
const normalizedBackendUrl = data.BACKEND_URL.replace(/\/+$/, "");

const corsOrigins = parseCorsOrigins(normalizedFrontendUrl, data.CORS_ORIGINS);
const cookiePolicy = resolveCookiePolicy({
  nodeEnv: data.NODE_ENV,
  cookieSameSite: data.COOKIE_SAME_SITE,
});

const resolvedUploadDir = path.isAbsolute(data.UPLOAD_DIR)
  ? data.UPLOAD_DIR
  : path.resolve(BACKEND_ROOT, data.UPLOAD_DIR);

export const env = {
  nodeEnv: data.NODE_ENV,
  port: data.PORT,
  backendRoot: BACKEND_ROOT,
  backendUrl: normalizedBackendUrl,
  frontendUrl: normalizedFrontendUrl,
  corsOrigins,
  auth: {
    jwtAccessSecret: data.JWT_ACCESS_SECRET || ephemeralAccessSecret,
    jwtRefreshSecret: data.JWT_REFRESH_SECRET || ephemeralRefreshSecret,
    accessTokenTtl: data.ACCESS_TOKEN_TTL,
    refreshTokenDays: data.REFRESH_TOKEN_DAYS,
    refreshRememberMeDays: data.REFRESH_REMEMBER_ME_DAYS,
    cookieDomain: data.COOKIE_DOMAIN || undefined,
    cookieSameSite: cookiePolicy.sameSite,
    isCookieSecure: cookiePolicy.secure,
    oauthStateSecret:
      crypto
        .createHmac("sha256", data.JWT_REFRESH_SECRET || ephemeralRefreshSecret)
        .update("oauth-state-key")
        .digest("hex"),
  },
  googleOAuth: {
    clientId: data.GOOGLE_CLIENT_ID,
    clientSecret: data.GOOGLE_CLIENT_SECRET,
    callbackUrl:
      data.GOOGLE_CALLBACK_URL || `${normalizedBackendUrl}/api/auth/google/callback`,
    isConfigured: Boolean(data.GOOGLE_CLIENT_ID && data.GOOGLE_CLIENT_SECRET),
  },
  smtp: {
    host: data.SMTP_HOST,
    port: data.SMTP_PORT,
    user: data.SMTP_USER,
    pass: data.SMTP_PASS,
    from: data.SMTP_FROM || "SmartSpend <no-reply@smartspend.local>",
    isConfigured: Boolean(data.SMTP_HOST),
  },
  uploadDir: resolvedUploadDir,
  uploadRelativeDir: path.relative(BACKEND_ROOT, resolvedUploadDir).replace(/\\/g, "/") || "uploads",
  maxFileSizeBytes: Math.floor(data.UPLOAD_MAX_FILE_SIZE_MB * 1024 * 1024),
  maxFilesPerRequest: data.UPLOAD_MAX_FILES,
  excelLimits: {
    maxUncompressedBytes: Math.floor(data.EXCEL_MAX_UNCOMPRESSED_MB * 1024 * 1024),
    maxZipEntries: data.EXCEL_MAX_ZIP_ENTRIES,
    maxCompressionRatio: data.EXCEL_MAX_COMPRESSION_RATIO,
    compressionRatioMinBytes: data.EXCEL_COMPRESSION_RATIO_MIN_BYTES,
    maxSheets: data.EXCEL_MAX_SHEETS,
    maxRowsPerSheet: data.EXCEL_MAX_ROWS_PER_SHEET,
    maxColsPerSheet: data.EXCEL_MAX_COLS_PER_SHEET,
    maxTotalRows: data.EXCEL_MAX_TOTAL_ROWS,
    maxMergeSpan: data.EXCEL_MAX_MERGE_SPAN,
  },
  pdfLimits: {
    maxPages: data.PDF_MAX_PAGES,
    maxTextItemsPerPage: data.PDF_MAX_TEXT_ITEMS_PER_PAGE,
    maxTotalTextItems: data.PDF_MAX_TOTAL_TEXT_ITEMS,
    maxExtractedTextBytes: Math.floor(data.PDF_MAX_EXTRACTED_TEXT_MB * 1024 * 1024),
    parseTimeoutMs: data.PDF_PARSE_TIMEOUT_MS,
    maxPageDimensionPt: data.PDF_MAX_PAGE_DIMENSION_PT,
    minTextCharsNonScanned: data.PDF_MIN_TEXT_CHARS_NON_SCANNED,
  },
};

export default env;
