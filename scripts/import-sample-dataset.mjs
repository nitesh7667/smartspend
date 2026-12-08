#!/usr/bin/env node
/**
 * SmartSpend Safe Reviewer Sample Dataset Importer
 *
 * Drives the actual HTTP API pipeline:
 *   Health Check -> Accounts -> Upload -> Extract -> Normalize -> Categorize
 *   -> Commit -> Account Assignment -> Reconcile -> Analytics -> Export
 *
 * Safety guarantees:
 * - Zero destructive resets, truncates, or deletes.
 * - Verifies API + PostgreSQL health and seeded categories before importing.
 * - Safely repeatable: handles already-imported SHA-256 duplicate statements
 *   and pre-existing accounts idempotently without bypassing API validation.
 *
 * Usage (from c:\Users\nites\Desktop\smartSpend\smartspend):
 *   node scripts/import-sample-dataset.mjs
 *   node scripts/import-sample-dataset.mjs --api-url http://localhost:5000 --export-dir sample-data/generated-exports
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SAMPLE_DIR = path.join(REPO_ROOT, "sample-data");

function parseArgs(argv) {
  const args = {
    apiUrl: process.env.SMARTSPEND_API_URL || "http://localhost:5000",
    exportDir: path.join(SAMPLE_DIR, "generated-exports"),
    jsonReport: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--api-url" && argv[i + 1]) {
      args.apiUrl = argv[i + 1].replace(/\/+$/, "");
      i += 1;
    } else if (argv[i] === "--export-dir" && argv[i + 1]) {
      args.exportDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--json-report" && argv[i + 1]) {
      args.jsonReport = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

const SAMPLE_FILES = [
  {
    fileName: "01_horizon_bank_checking.csv",
    mimeType: "text/csv",
    statementType: "BANK_STATEMENT",
    account: {
      name: "Horizon National Checking",
      accountType: "BANK_ACCOUNT",
      institution: "Horizon National Bank",
      maskedIdentifier: "XX4410",
      currency: "INR",
    },
  },
  {
    fileName: "02_aurora_credit_card.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    statementType: "CREDIT_CARD_STATEMENT",
    account: {
      name: "Aurora Platinum Card",
      accountType: "CREDIT_CARD",
      institution: "Aurora Bank",
      maskedIdentifier: "XX9102",
      currency: null, // Multi-currency workbook (INR + USD)
    },
  },
  {
    fileName: "03_nova_wallet_export.pdf",
    mimeType: "application/pdf",
    statementType: "PAYMENT_EXPORT",
    account: {
      name: "NovaPay Digital Wallet",
      accountType: "WALLET",
      institution: "NovaPay",
      maskedIdentifier: "NP-WALLET",
      currency: "INR",
    },
  },
  {
    fileName: "04_savings_account.csv",
    mimeType: "text/csv",
    statementType: "BANK_STATEMENT",
    account: {
      name: "Horizon National Savings",
      accountType: "BANK_ACCOUNT",
      institution: "Horizon National Bank",
      maskedIdentifier: "XX8820",
      currency: "INR",
    },
  },
];

async function apiFetch(baseUrl, route, options = {}) {
  const res = await fetch(`${baseUrl}${route}`, options);
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const payload = await res.json();
    if (!res.ok) {
      const err = new Error(payload?.error?.message || payload?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = payload?.error?.code || payload?.code || `HTTP_${res.status}`;
      err.details = payload?.error?.details ?? null;
      err.data = payload?.data ?? null;
      throw err;
    }
    return payload.data ?? payload;
  }

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} calling ${route}`);
  }
  return {
    buffer: Buffer.from(await res.arrayBuffer()),
    rowCount: res.headers.get("x-export-row-count"),
    disposition: res.headers.get("content-disposition"),
  };
}

async function ensureBackendReady(baseUrl) {
  console.log(`[1/9] Checking backend & PostgreSQL connectivity at ${baseUrl}...`);
  let health;
  try {
    health = await apiFetch(baseUrl, "/api/health");
  } catch (err) {
    throw new Error(
      `Cannot reach SmartSpend backend at ${baseUrl}. Start it first with:\n` +
        `  cd backend; npm start\n` +
        `Underlying error: ${err.message}`
    );
  }

  if (health?.database?.status !== "connected") {
    throw new Error(
      `PostgreSQL is not connected (health.database.status=${health?.database?.status}). ` +
        `Check backend/.env DATABASE_URL and verify migrations before retrying.`
    );
  }

  const catRes = await apiFetch(baseUrl, "/api/categories");
  const categories = catRes.categories || [];
  if (categories.length === 0) {
    throw new Error(
      "Categories table is empty. Run `cd backend; npx prisma migrate deploy; node prisma/seed.js` before importing."
    );
  }
  console.log(
    `    OK — DB connected (${health.database.latencyMs}ms), ${categories.length} categories ready.`
  );
}

async function ensureAccounts(baseUrl) {
  console.log("[2/9] Ensuring sample accounts exist (non-destructive)...");
  const existingRes = await apiFetch(baseUrl, "/api/accounts");
  const existing = existingRes.accounts || [];
  const byName = new Map(existing.map((a) => [a.name, a]));
  const accountMap = new Map();

  for (const spec of SAMPLE_FILES) {
    const found = byName.get(spec.account.name);
    if (found) {
      console.log(`    Reusing existing account: ${found.name} (${found.id})`);
      accountMap.set(spec.fileName, found);
    } else {
      const createdRes = await apiFetch(baseUrl, "/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(spec.account),
      });
      console.log(`    Created account: ${createdRes.account.name} (${createdRes.account.id})`);
      accountMap.set(spec.fileName, createdRes.account);
    }
  }
  return accountMap;
}

async function uploadSampleStatements(baseUrl) {
  console.log("[3/9] Uploading 4 synthetic sample statements via POST /api/uploads...");
  const form = new FormData();
  for (const spec of SAMPLE_FILES) {
    const fullPath = path.join(SAMPLE_DIR, spec.fileName);
    const bytes = await fs.readFile(fullPath);
    form.append("files", new Blob([bytes], { type: spec.mimeType }), spec.fileName);
  }
  form.append("label", "SmartSpend Sample Dataset (Q1 2026)");

  let statementIdsByFile = new Map();
  let batchId = null;

  try {
    const res = await apiFetch(baseUrl, "/api/uploads", { method: "POST", body: form });
    batchId = res.batchId;
    for (const f of res.files || []) {
      const id = f.statement?.id || f.existingStatementId;
      const name = f.statement?.originalFileName || f.originalFileName;
      if (id && name) statementIdsByFile.set(name, id);
    }
    console.log(
      `    Uploaded batch ${batchId}: ${res.registeredCount} registered, ${res.duplicateCount} already present.`
    );
  } catch (err) {
    if (err.code === "DUPLICATE_FILE" && Array.isArray(err.data?.files)) {
      console.log("    All sample files already exist (SHA-256 duplicate protection active); reusing existing statements.");
      for (const f of err.data.files) {
        const name = f.originalFileName || f.statement?.originalFileName;
        if (f.existingStatementId && name) {
          statementIdsByFile.set(name, f.existingStatementId);
        }
        if (!batchId && f.existingBatchId) {
          batchId = f.existingBatchId;
        }
      }
    } else {
      throw err;
    }
  }

  return { batchId, statementIdsByFile };
}

async function runStatementPipeline(baseUrl, statementIdsByFile, accountMap) {
  console.log("[4/9] Extracting raw rows...");
  const extractionResults = {};
  for (const spec of SAMPLE_FILES) {
    const id = statementIdsByFile.get(spec.fileName);
    const res = await apiFetch(baseUrl, `/api/statements/${id}/extract`, { method: "POST" });
    extractionResults[spec.fileName] = res.statement;
    console.log(
      `    ${spec.fileName}: status=${res.statement.processingStatus}, rows=${res.statement.totalRows} (parsed=${res.statement.parsedRows}, skipped=${res.statement.skippedRows}, errors=${res.statement.errorRows})`
    );
  }

  console.log("[5/9] Normalizing statements...");
  const normalizationResults = {};
  for (const spec of SAMPLE_FILES) {
    const id = statementIdsByFile.get(spec.fileName);
    const res = await apiFetch(baseUrl, `/api/statements/${id}/normalize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    normalizationResults[spec.fileName] = res.counts;
    console.log(
      `    ${spec.fileName}: normalized=${res.counts.totalNormalized} (STAGING=${res.counts.STAGING}, PENDING=${res.counts.PENDING}, APPROVED=${res.counts.APPROVED})`
    );
  }

  console.log("[6/9] Assigning statements atomically to accounts & running categorization...");
  const stmtListRes = await apiFetch(baseUrl, "/api/statements?limit=100");
  const stmtAccountMap = new Map((stmtListRes.statements || []).map((s) => [s.id, s.accountId]));
  const assignmentResults = {};
  const categorizationResults = {};
  for (const spec of SAMPLE_FILES) {
    const stmtId = statementIdsByFile.get(spec.fileName);
    const account = accountMap.get(spec.fileName);
    if (stmtAccountMap.get(stmtId) === account.id) {
      assignmentResults[spec.fileName] = { skippedAlreadyAssigned: true, accountId: account.id };
    } else {
      assignmentResults[spec.fileName] = await apiFetch(
        baseUrl,
        `/api/accounts/${account.id}/assign-statement`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ statementId: stmtId, overwriteDifferentAccount: false }),
        }
      );
    }

    const catRes = await apiFetch(baseUrl, `/api/statements/${stmtId}/categorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    categorizationResults[spec.fileName] = {
      totalTransactions: catRes.totalTransactions,
      categorizedCount: catRes.categorizedCount,
      updatedCount: catRes.updatedCount,
    };
    console.log(
      `    ${spec.fileName}: account=${account.name}, categorized=${catRes.categorizedCount}/${catRes.totalTransactions}`
    );
  }

  console.log("[7/9] Committing valid STAGING rows (preserving PENDING for review)...");
  const commitResults = {};
  for (const spec of SAMPLE_FILES) {
    const stmtId = statementIdsByFile.get(spec.fileName);
    const res = await apiFetch(baseUrl, `/api/statements/${stmtId}/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    commitResults[spec.fileName] = res;
    console.log(
      `    ${spec.fileName}: APPROVED=${res.counts.APPROVED}, PENDING_SKIPPED=${res.skippedPendingIds?.length ?? 0}`
    );
  }

  return { extractionResults, normalizationResults, assignmentResults, categorizationResults, commitResults };
}

async function runReconcileAnalyticsAndExport(baseUrl, statementIdsByFile, exportDir) {
  console.log("[8/9] Running cross-statement reconciliation...");
  const statementIds = SAMPLE_FILES.map((s) => statementIdsByFile.get(s.fileName));
  const reconcileRes = await apiFetch(baseUrl, "/api/reconciliation/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ statementIds, autoConfirm: true, dryRun: false }),
  });

  const allMatchesRes = await apiFetch(baseUrl, "/api/reconciliation/matches");
  const reconcileSummary = await apiFetch(baseUrl, "/api/reconciliation/summary");
  console.log(
    `    Reconciliation: created=${reconcileRes.createdCount ?? 0}, autoConfirmed=${reconcileRes.autoConfirmedCount ?? 0}, totalMatches=${allMatchesRes.matches?.length ?? 0}`
  );

  console.log("[9/9] Collecting analytics & generating CSV/XLSX exports...");
  const [dashCashApproved, dashCashStaged, dashPurchaseApproved, reviewQueue] = await Promise.all([
    apiFetch(baseUrl, "/api/analytics/dashboard?reviewScope=approved&refundMode=cash_month"),
    apiFetch(baseUrl, "/api/analytics/dashboard?reviewScope=staged_and_approved&refundMode=cash_month"),
    apiFetch(baseUrl, "/api/analytics/dashboard?reviewScope=approved&refundMode=purchase_month"),
    apiFetch(baseUrl, "/api/analytics/review-queue"),
  ]);

  await fs.mkdir(exportDir, { recursive: true });
  const csvExport = await apiFetch(baseUrl, "/api/transactions/export?format=csv");
  const xlsxExport = await apiFetch(baseUrl, "/api/transactions/export?format=xlsx");
  const csvPath = path.join(exportDir, "sample-transactions.csv");
  const xlsxPath = path.join(exportDir, "sample-transactions.xlsx");
  await fs.writeFile(csvPath, csvExport.buffer);
  await fs.writeFile(xlsxPath, xlsxExport.buffer);

  console.log(
    `    Exports written: ${csvPath} (${csvExport.rowCount} rows), ${xlsxPath} (${xlsxExport.rowCount} rows)`
  );

  return {
    reconcileRun: {
      createdCount: reconcileRes.createdCount,
      autoConfirmedCount: reconcileRes.autoConfirmedCount,
      suggestedCount: reconcileRes.suggestedCount,
    },
    matchesCount: allMatchesRes.matches?.length ?? 0,
    matches: (allMatchesRes.matches || []).map((m) => ({
      id: m.id,
      matchType: m.matchType,
      status: m.status,
      matchedAmount: m.matchedAmount,
      currency: m.currency,
      confidence: m.confidence,
      reason: m.reason,
      primaryDesc: m.primaryTransaction?.description,
      secondaryDesc: m.secondaryTransaction?.description,
    })),
    reconcileSummary,
    dashCashApproved,
    dashCashStaged,
    dashPurchaseApproved,
    reviewQueue,
    exports: {
      csvPath,
      csvRowCount: Number(csvExport.rowCount),
      xlsxPath,
      xlsxRowCount: Number(xlsxExport.rowCount),
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await ensureBackendReady(args.apiUrl);
  const accountMap = await ensureAccounts(args.apiUrl);
  const { batchId, statementIdsByFile } = await uploadSampleStatements(args.apiUrl);
  const pipeline = await runStatementPipeline(args.apiUrl, statementIdsByFile, accountMap);
  const postPipeline = await runReconcileAnalyticsAndExport(
    args.apiUrl,
    statementIdsByFile,
    args.exportDir
  );

  const report = {
    apiUrl: args.apiUrl,
    batchId,
    statementIds: Object.fromEntries(statementIdsByFile),
    ...pipeline,
    ...postPipeline,
  };

  if (args.jsonReport) {
    await fs.writeFile(args.jsonReport, JSON.stringify(report, null, 2), "utf8");
    console.log(`JSON report saved to ${args.jsonReport}`);
  }

  console.log("\n=== SmartSpend Sample Import Complete ===");
  console.log("Currencies:", postPipeline.dashCashApproved.currencies);
  console.log("Totals (approved, cash_month):", postPipeline.dashCashApproved.totalsByCurrency);
  console.log("Excluded (approved):", postPipeline.dashCashApproved.excludedBreakdownByCurrency);
  console.log("Review summary:", postPipeline.reviewQueue);
}

main().catch((err) => {
  console.error("\n[ERROR] Sample dataset import failed:");
  console.error(err.message);
  if (err.details) console.error("Details:", JSON.stringify(err.details));
  process.exit(1);
});
