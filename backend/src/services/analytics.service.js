import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import { toDecimal } from "./reconciliationEngine.js";

const ZERO = new Prisma.Decimal("0");

function resolveEligibleReviewStatuses(reviewScope = "approved") {
  if (reviewScope === "all") return ["APPROVED", "STAGING", "PENDING"];
  if (reviewScope === "staged_and_approved") return ["APPROVED", "STAGING"];
  return ["APPROVED"];
}

function parseDateBoundary(value, endOfDay = false) {
  if (!value) return null;
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [y, m, d] = text.split("-").map((n) => Number.parseInt(n, 10));
    return endOfDay
      ? new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999))
      : new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isDateInRange(dt, startDt, endDt) {
  if (!startDt && !endDt) return true;
  if (!dt) return false;
  const t = new Date(dt).getTime();
  if (startDt && t < startDt.getTime()) return false;
  if (endDt && t > endDt.getTime()) return false;
  return true;
}

function getMonthKey(dt) {
  if (!dt) return null;
  return new Date(dt).toISOString().slice(0, 7); // YYYY-MM UTC
}

function ensureCurrencyMap(map, currency, factory) {
  if (!map.has(currency)) {
    map.set(currency, factory());
  }
  return map.get(currency);
}

function addDecMap(map, key, amount) {
  const prev = map.get(key) || ZERO;
  map.set(key, prev.add(amount));
}

function serializeDecimalRecord(map, decimals = 2) {
  const out = {};
  for (const key of [...map.keys()].sort()) {
    out[key] = map.get(key).toFixed(decimals);
  }
  return out;
}

function emptyCurrencyMetrics() {
  return {
    totalIncome: ZERO,
    otherCashInflows: ZERO,
    unclassifiedCredits: ZERO,
    unclassifiedCreditsCount: 0,
    grossExpense: ZERO,
    partialRefundOffset: ZERO,
    totalExpense: ZERO,
    cashOutflow: ZERO,
    refundInflows: ZERO,
    netCashFlow: ZERO,
    transactionCount: 0,
  };
}

function buildScopeWhere(filters, reviewStatuses) {
  const tenantUserId = assertTenantUserId(filters.userId);
  const where = {
    userId: tenantUserId,
    reviewStatus: { in: reviewStatuses },
    statement: {
      status: { in: ["PREVIEW_READY", "COMMITTED"] },
      userId: tenantUserId,
    },
    ...(filters.statementId ? { statementId: filters.statementId } : {}),
    ...(filters.batchId ? { importBatchId: filters.batchId } : {}),
    ...(filters.accountId ? { accountId: filters.accountId } : {}),
    ...(filters.accountName ? { accountName: filters.accountName } : {}),
    ...(filters.paymentMethod ? { paymentMethod: filters.paymentMethod } : {}),
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.currency ? { currency: filters.currency.toUpperCase() } : {}),
  };
  return where;
}

/**
 * Computes full reconciliation-aware dashboard metrics, monthly trends, entity breakdowns,
 * and review-queue statistics strictly using Prisma.Decimal partitioned by currency.
 */
export async function getDashboardAnalytics(rawFilters = {}) {
  const tenantUserId = assertTenantUserId(rawFilters.userId);
  const reviewScope = rawFilters.reviewScope || "approved";
  const refundMode = rawFilters.refundMode || "cash_month";
  const dateFrom = parseDateBoundary(rawFilters.dateFrom, false);
  const dateTo = parseDateBoundary(rawFilters.dateTo, true);
  const eligibleStatuses = resolveEligibleReviewStatuses(reviewScope);

  const nonDateWhere = buildScopeWhere({ ...rawFilters, userId: tenantUserId }, eligibleStatuses);

  const [nonDateTxns, allNonRejectedTxns] = await Promise.all([
    prisma.transaction.findMany({
      where: nonDateWhere,
      select: {
        id: true,
        statementId: true,
        importBatchId: true,
        accountId: true,
        accountName: true,
        paymentMethod: true,
        categoryId: true,
        merchant: true,
        normalizedMerchant: true,
        transactionDate: true,
        amount: true,
        currency: true,
        direction: true,
        reviewStatus: true,
        reconciliationStatus: true,
        isExcludedFromSpend: true,
        categorizationSource: true,
        categorizationConfidence: true,
        category: { select: { id: true, name: true, slug: true } },
        account: { select: { id: true, name: true, accountType: true } },
      },
    }),
    // Unfiltered by reviewScope (except non-REJECTED & ready statements) for awaiting-review stats
    prisma.transaction.findMany({
      where: buildScopeWhere(
        {
          statementId: rawFilters.statementId,
          batchId: rawFilters.batchId,
          accountId: rawFilters.accountId,
          userId: tenantUserId,
        },
        ["APPROVED", "STAGING", "PENDING"]
      ),
      select: {
        id: true,
        amount: true,
        currency: true,
        transactionDate: true,
        reviewStatus: true,
        categoryId: true,
        categorizationSource: true,
        categorizationConfidence: true,
        isCategoryManual: true,
        category: { select: { slug: true } },
      },
    }),
  ]);

  const nonDateIdSet = new Set(nonDateTxns.map((t) => t.id));
  const nonDateIds = [...nonDateIdSet];

  const [confirmedMatches, allMatchesForReview] =
    nonDateIds.length > 0 || allNonRejectedTxns.length > 0
      ? await Promise.all([
          nonDateIds.length > 0
            ? prisma.reconciliationMatch.findMany({
                where: {
                  userId: tenantUserId,
                  status: "CONFIRMED",
                  OR: [
                    { primaryTransactionId: { in: nonDateIds } },
                    { secondaryTransactionId: { in: nonDateIds } },
                  ],
                },
                include: {
                  primaryTransaction: {
                    select: {
                      id: true,
                      transactionDate: true,
                      currency: true,
                      categoryId: true,
                      normalizedMerchant: true,
                      merchant: true,
                      accountId: true,
                      accountName: true,
                      paymentMethod: true,
                      isExcludedFromSpend: true,
                      category: { select: { id: true, name: true, slug: true } },
                      account: { select: { id: true, name: true } },
                    },
                  },
                  secondaryTransaction: {
                    select: {
                      id: true,
                      transactionDate: true,
                      currency: true,
                    },
                  },
                },
              })
            : Promise.resolve([]),
          allNonRejectedTxns.length > 0
            ? prisma.reconciliationMatch.findMany({
                where: {
                  userId: tenantUserId,
                  OR: [
                    { primaryTransactionId: { in: allNonRejectedTxns.map((t) => t.id) } },
                    { secondaryTransactionId: { in: allNonRejectedTxns.map((t) => t.id) } },
                  ],
                },
                select: {
                  id: true,
                  matchType: true,
                  status: true,
                  matchedAmount: true,
                  currency: true,
                },
              })
            : Promise.resolve([]),
        ])
      : [[], []];

  // Explicit set of every confirmed REFUND credit transaction ID so refunds never enter Income
  const confirmedRefundCreditIds = new Set();
  for (const m of confirmedMatches) {
    if (m.matchType === "REFUND") {
      confirmedRefundCreditIds.add(m.secondaryTransactionId);
    }
  }

  const currencyMetricsMap = new Map();
  const monthlyMap = new Map(); // `${month}|${currency}` -> metrics
  const categoryMap = new Map(); // `${catKey}|${currency}`
  const merchantMap = new Map(); // `${merchKey}|${currency}`
  const accountMap = new Map(); // `${acctKey}|${currency}`
  const paymentMethodMap = new Map(); // `${pmKey}|${currency}`

  const excludedMap = new Map(); // currency -> { duplicate, transfer, billPayment, fullRefundDebit }

  let undatedTransactionsCount = 0;
  const inRangeTxnIds = new Set();

  const getMonthlyBucket = (month, currency) => {
    const k = `${month}|${currency}`;
    if (!monthlyMap.has(k)) {
      monthlyMap.set(k, { month, currency, ...emptyCurrencyMetrics() });
    }
    return monthlyMap.get(k);
  };

  const upsertDimBucket = (dimMap, dimKey, meta, currency) => {
    const k = `${dimKey}|${currency}`;
    if (!dimMap.has(k)) {
      dimMap.set(k, {
        ...meta,
        currency,
        grossSpend: ZERO,
        partialRefundOffset: ZERO,
        netSpend: ZERO,
        excludedBillPaymentAmount: ZERO,
        transactionCount: 0,
      });
    }
    return dimMap.get(k);
  };

  for (const t of nonDateTxns) {
    if (!t.transactionDate) {
      undatedTransactionsCount += 1;
    }

    if (!isDateInRange(t.transactionDate, dateFrom, dateTo)) {
      continue;
    }
    inRangeTxnIds.add(t.id);

    if (!t.currency) {
      continue;
    }

    const c = t.currency;
    const amt = toDecimal(t.amount);
    const cm = ensureCurrencyMap(currencyMetricsMap, c, emptyCurrencyMetrics);
    cm.transactionCount += 1;

    const exBucket = ensureCurrencyMap(excludedMap, c, () => ({
      excludedDuplicateTotal: ZERO,
      excludedTransferTotal: ZERO,
      excludedBillPaymentTotal: ZERO,
      excludedFullRefundDebitTotal: ZERO,
    }));

    const monthKey = getMonthKey(t.transactionDate);
    const mb = monthKey ? getMonthlyBucket(monthKey, c) : null;
    if (mb) mb.transactionCount += 1;

    const catKey = t.categoryId || "uncategorized";
    const catMeta = {
      categoryId: t.categoryId,
      categoryName: t.category?.name || "Uncategorized",
      categorySlug: t.category?.slug || "uncategorized",
    };

    const merchName = t.merchant || "Unknown / Unidentified";
    const merchKey = t.normalizedMerchant || merchName.toLowerCase();
    const merchMeta = {
      normalizedMerchant: t.normalizedMerchant || null,
      merchant: merchName,
    };

    const acctKey = t.accountId || t.accountName || "unlinked";
    const acctMeta = {
      accountId: t.accountId,
      accountName: t.account?.name || t.accountName || "Unlinked Account",
    };

    const pmKey = t.paymentMethod || "unknown";
    const pmMeta = { paymentMethod: pmKey };

    if (t.direction === "DEBIT") {
      if (!t.isExcludedFromSpend) {
        cm.grossExpense = cm.grossExpense.add(amt);
        cm.cashOutflow = cm.cashOutflow.add(amt);
        if (mb) {
          mb.grossExpense = mb.grossExpense.add(amt);
          mb.cashOutflow = mb.cashOutflow.add(amt);
        }

        for (const [dimMap, dk, dm] of [
          [categoryMap, catKey, catMeta],
          [merchantMap, merchKey, merchMeta],
          [accountMap, acctKey, acctMeta],
          [paymentMethodMap, pmKey, pmMeta],
        ]) {
          const b = upsertDimBucket(dimMap, dk, dm, c);
          b.grossSpend = b.grossSpend.add(amt);
          b.transactionCount += 1;
        }
      } else if (t.reconciliationStatus === "CONFIRMED_REFUND_LINK") {
        // Fully refunded purchase: contributes 0 to Net Spend, but counts in Cash Outflow for its purchase date
        cm.cashOutflow = cm.cashOutflow.add(amt);
        if (mb) {
          mb.cashOutflow = mb.cashOutflow.add(amt);
        }
        exBucket.excludedFullRefundDebitTotal = exBucket.excludedFullRefundDebitTotal.add(amt);
      } else if (t.reconciliationStatus === "CONFIRMED_DUPLICATE") {
        exBucket.excludedDuplicateTotal = exBucket.excludedDuplicateTotal.add(amt);
      } else if (t.reconciliationStatus === "CONFIRMED_BILL_PAYMENT") {
        const ab = upsertDimBucket(accountMap, acctKey, acctMeta, c);
        ab.excludedBillPaymentAmount = ab.excludedBillPaymentAmount.add(amt);
      }
    } else if (t.direction === "CREDIT") {
      const isExcludedCredit =
        t.isExcludedFromSpend ||
        confirmedRefundCreditIds.has(t.id) ||
        t.reconciliationStatus === "CONFIRMED_DUPLICATE" ||
        t.reconciliationStatus === "CONFIRMED_TRANSFER" ||
        t.reconciliationStatus === "CONFIRMED_BILL_PAYMENT" ||
        t.reconciliationStatus === "CONFIRMED_REFUND_LINK";

      if (!isExcludedCredit) {
        if (t.category?.slug === "income") {
          cm.totalIncome = cm.totalIncome.add(amt);
          if (mb) mb.totalIncome = mb.totalIncome.add(amt);
        } else {
          // Null-inclusive non-income active credit
          cm.otherCashInflows = cm.otherCashInflows.add(amt);
          if (mb) mb.otherCashInflows = mb.otherCashInflows.add(amt);

          const isUnclassified =
            !t.categoryId ||
            t.category?.slug === "others" ||
            t.categorizationSource === "FALLBACK" ||
            (t.categorizationConfidence !== null &&
              toDecimal(t.categorizationConfidence).lt("0.70"));

          if (isUnclassified) {
            cm.unclassifiedCredits = cm.unclassifiedCredits.add(amt);
            cm.unclassifiedCreditsCount += 1;
            if (mb) {
              mb.unclassifiedCredits = mb.unclassifiedCredits.add(amt);
              mb.unclassifiedCreditsCount += 1;
            }
          }
        }
      }
    }
  }

  // Deduplicate CONFIRMED matches cleanly across match.id
  const seenTransferMatchIds = new Set();
  const seenBillPaymentMatchIds = new Set();
  const seenRefundMatchIds = new Set();

  for (const m of confirmedMatches) {
    const matchAmt = toDecimal(m.matchedAmount);
    const c = m.currency;

    if (m.matchType === "TRANSFER" && !seenTransferMatchIds.has(m.id)) {
      if (inRangeTxnIds.has(m.primaryTransactionId) || inRangeTxnIds.has(m.secondaryTransactionId)) {
        seenTransferMatchIds.add(m.id);
        const ex = ensureCurrencyMap(excludedMap, c, () => ({
          excludedDuplicateTotal: ZERO,
          excludedTransferTotal: ZERO,
          excludedBillPaymentTotal: ZERO,
          excludedFullRefundDebitTotal: ZERO,
        }));
        // Counted once per confirmed transfer pair (matchedAmount), never 2x
        ex.excludedTransferTotal = ex.excludedTransferTotal.add(matchAmt);
      }
      continue;
    }

    if (m.matchType === "BILL_PAYMENT" && !seenBillPaymentMatchIds.has(m.id)) {
      if (inRangeTxnIds.has(m.primaryTransactionId) || inRangeTxnIds.has(m.secondaryTransactionId)) {
        seenBillPaymentMatchIds.add(m.id);
        const ex = ensureCurrencyMap(excludedMap, c, () => ({
          excludedDuplicateTotal: ZERO,
          excludedTransferTotal: ZERO,
          excludedBillPaymentTotal: ZERO,
          excludedFullRefundDebitTotal: ZERO,
        }));
        ex.excludedBillPaymentTotal = ex.excludedBillPaymentTotal.add(matchAmt);
      }
      continue;
    }

    if (m.matchType === "REFUND" && !seenRefundMatchIds.has(m.id)) {
      seenRefundMatchIds.add(m.id);
      const p = m.primaryTransaction;
      const r = m.secondaryTransaction;
      if (!p || !r || !nonDateIdSet.has(p.id)) continue;

      const cm = ensureCurrencyMap(currencyMetricsMap, c, emptyCurrencyMetrics);

      // 1. Purchase-attributed spend analytics (partial refund offsets always tied to purchase p)
      if (!p.isExcludedFromSpend && isDateInRange(p.transactionDate, dateFrom, dateTo)) {
        cm.partialRefundOffset = cm.partialRefundOffset.add(matchAmt);

        const pMonth = getMonthKey(p.transactionDate);
        if (pMonth && refundMode === "purchase_month") {
          const pmb = getMonthlyBucket(pMonth, c);
          pmb.partialRefundOffset = pmb.partialRefundOffset.add(matchAmt);
        }

        const catKey = p.categoryId || "uncategorized";
        const catMeta = {
          categoryId: p.categoryId,
          categoryName: p.category?.name || "Uncategorized",
          categorySlug: p.category?.slug || "uncategorized",
        };
        const merchName = p.merchant || "Unknown / Unidentified";
        const merchKey = p.normalizedMerchant || merchName.toLowerCase();
        const acctKey = p.accountId || p.accountName || "unlinked";
        const pmKey = p.paymentMethod || "unknown";

        for (const [dimMap, dk, dm] of [
          [categoryMap, catKey, catMeta],
          [merchantMap, merchKey, { normalizedMerchant: p.normalizedMerchant || null, merchant: merchName }],
          [accountMap, acctKey, { accountId: p.accountId, accountName: p.account?.name || p.accountName || "Unlinked Account" }],
          [paymentMethodMap, pmKey, { paymentMethod: pmKey }],
        ]) {
          const b = upsertDimBucket(dimMap, dk, dm, c);
          b.partialRefundOffset = b.partialRefundOffset.add(matchAmt);
        }
      }

      // 2. Cash-flow refund inflows (includes BOTH full and partial refunds in r.transactionDate or p.transactionDate)
      const effectiveInflowDate =
        refundMode === "purchase_month" ? p.transactionDate : r.transactionDate;
      if (isDateInRange(effectiveInflowDate, dateFrom, dateTo)) {
        cm.refundInflows = cm.refundInflows.add(matchAmt);
        const effMonth = getMonthKey(effectiveInflowDate);
        if (effMonth) {
          const rmb = getMonthlyBucket(effMonth, c);
          rmb.refundInflows = rmb.refundInflows.add(matchAmt);
        }
      }
    }
  }

  // Finalize derived netExpense & netCashFlow per currency and per bucket
  const totalsByCurrency = {};
  const otherCashInflowsByCurrency = {};
  const unclassifiedCreditsByCurrency = {};
  const refundInflowsByCurrency = {};

  for (const [c, cm] of [...currencyMetricsMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    cm.totalExpense = cm.grossExpense.sub(cm.partialRefundOffset);
    cm.netCashFlow =
      refundMode === "purchase_month"
        ? cm.totalIncome.add(cm.otherCashInflows).sub(cm.totalExpense)
        : cm.totalIncome.add(cm.otherCashInflows).add(cm.refundInflows).sub(cm.cashOutflow);

    totalsByCurrency[c] = {
      currency: c,
      totalIncome: cm.totalIncome.toFixed(2),
      otherCashInflows: cm.otherCashInflows.toFixed(2),
      unclassifiedCredits: cm.unclassifiedCredits.toFixed(2),
      unclassifiedCreditsCount: cm.unclassifiedCreditsCount,
      grossExpense: cm.grossExpense.toFixed(2),
      partialRefundOffset: cm.partialRefundOffset.toFixed(2),
      totalExpense: cm.totalExpense.toFixed(2),
      cashOutflow: cm.cashOutflow.toFixed(2),
      refundInflows: cm.refundInflows.toFixed(2),
      netCashFlow: cm.netCashFlow.toFixed(2),
      transactionCount: cm.transactionCount,
    };

    otherCashInflowsByCurrency[c] = cm.otherCashInflows.toFixed(2);
    unclassifiedCreditsByCurrency[c] = cm.unclassifiedCredits.toFixed(2);
    refundInflowsByCurrency[c] = cm.refundInflows.toFixed(2);
  }

  const monthlyTrends = [...monthlyMap.values()]
    .sort((a, b) => a.month.localeCompare(b.month) || a.currency.localeCompare(b.currency))
    .map((m) => {
      const totalExpense = m.grossExpense.sub(m.partialRefundOffset);
      const netCashFlow =
        refundMode === "purchase_month"
          ? m.totalIncome.add(m.otherCashInflows).sub(totalExpense)
          : m.totalIncome.add(m.otherCashInflows).add(m.refundInflows).sub(m.cashOutflow);
      return {
        month: m.month,
        currency: m.currency,
        totalIncome: m.totalIncome.toFixed(2),
        otherCashInflows: m.otherCashInflows.toFixed(2),
        unclassifiedCredits: m.unclassifiedCredits.toFixed(2),
        grossExpense: m.grossExpense.toFixed(2),
        partialRefundOffset: m.partialRefundOffset.toFixed(2),
        totalExpense: totalExpense.toFixed(2),
        cashOutflow: m.cashOutflow.toFixed(2),
        refundInflows: m.refundInflows.toFixed(2),
        netCashFlow: netCashFlow.toFixed(2),
        transactionCount: m.transactionCount,
      };
    });

  const finalizeDimList = (dimMap, sortField = "netSpend") =>
    [...dimMap.values()]
      .map((b) => {
        const netSpend = b.grossSpend.sub(b.partialRefundOffset);
        return {
          ...b,
          grossSpend: b.grossSpend.toFixed(2),
          partialRefundOffset: b.partialRefundOffset.toFixed(2),
          netSpend: netSpend.toFixed(2),
          excludedBillPaymentAmount: b.excludedBillPaymentAmount.toFixed(2),
          _sortDec: netSpend,
        };
      })
      .sort((a, b) => b._sortDec.cmp(a._sortDec) || a.currency.localeCompare(b.currency))
      .map(({ _sortDec, ...rest }) => rest);

  const excludedBreakdownByCurrency = {};
  for (const [c, ex] of [...excludedMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    excludedBreakdownByCurrency[c] = {
      excludedDuplicateTotal: ex.excludedDuplicateTotal.toFixed(2),
      excludedTransferTotal: ex.excludedTransferTotal.toFixed(2),
      excludedBillPaymentTotal: ex.excludedBillPaymentTotal.toFixed(2),
      excludedFullRefundDebitTotal: ex.excludedFullRefundDebitTotal.toFixed(2),
    };
  }

  // Review queue & categorization health statistics
  const stagingAmts = new Map();
  const pendingAmts = new Map();
  let stagingCount = 0;
  let pendingCount = 0;
  let missingDateCount = 0;
  let missingCurrencyCount = 0;
  let uncategorizedCount = 0;
  let fallbackOthersCount = 0;
  let lowConfidenceCategoryCount = 0;
  let manualCategoryCount = 0;

  for (const t of allNonRejectedTxns) {
    const amt = toDecimal(t.amount);
    if (t.reviewStatus === "STAGING") {
      stagingCount += 1;
      if (t.currency) addDecMap(stagingAmts, t.currency, amt);
    } else if (t.reviewStatus === "PENDING") {
      pendingCount += 1;
      if (t.currency) addDecMap(pendingAmts, t.currency, amt);
    }
    if (!t.transactionDate) missingDateCount += 1;
    if (!t.currency) missingCurrencyCount += 1;
    if (!t.categoryId) uncategorizedCount += 1;
    if (t.categorizationSource === "FALLBACK" || t.category?.slug === "others") fallbackOthersCount += 1;
    if (t.categorizationConfidence !== null && toDecimal(t.categorizationConfidence).lt("0.70")) {
      lowConfidenceCategoryCount += 1;
    }
    if (t.isCategoryManual) manualCategoryCount += 1;
  }

  const suggestedByType = { DUPLICATE: 0, TRANSFER: 0, BILL_PAYMENT: 0, REFUND: 0 };
  const confirmedByType = { DUPLICATE: 0, TRANSFER: 0, BILL_PAYMENT: 0, REFUND: 0 };
  const suggestedValueMap = new Map();
  const seenReviewMatchIds = new Set();

  for (const m of allMatchesForReview) {
    if (seenReviewMatchIds.has(m.id)) continue;
    seenReviewMatchIds.add(m.id);
    if (m.status === "SUGGESTED") {
      suggestedByType[m.matchType] = (suggestedByType[m.matchType] || 0) + 1;
      addDecMap(suggestedValueMap, m.currency, toDecimal(m.matchedAmount));
    } else if (m.status === "CONFIRMED") {
      confirmedByType[m.matchType] = (confirmedByType[m.matchType] || 0) + 1;
    }
  }

  const currencies = Object.keys(totalsByCurrency);
  const primaryCurrency = rawFilters.currency
    ? rawFilters.currency.toUpperCase()
    : currencies.length === 1
      ? currencies[0]
      : null;

  return {
    filtersApplied: {
      reviewScope,
      refundMode,
      dateFrom: rawFilters.dateFrom || null,
      dateTo: rawFilters.dateTo || null,
      currency: rawFilters.currency || null,
      categoryId: rawFilters.categoryId || null,
      accountId: rawFilters.accountId || null,
      paymentMethod: rawFilters.paymentMethod || null,
      statementId: rawFilters.statementId || null,
      batchId: rawFilters.batchId || null,
    },
    currencies,
    primarySummary: primaryCurrency ? totalsByCurrency[primaryCurrency] || null : null,
    totalsByCurrency,
    otherCashInflowsByCurrency,
    unclassifiedCreditsByCurrency,
    refundInflowsByCurrency,
    excludedBreakdownByCurrency,
    categoryBreakdown: finalizeDimList(categoryMap),
    monthlyTrends,
    merchantBreakdownTop: finalizeDimList(merchantMap).slice(0, 20),
    accountBreakdown: finalizeDimList(accountMap),
    paymentMethodBreakdown: finalizeDimList(paymentMethodMap),
    reviewSummary: {
      undatedTransactionsCount,
      awaitingReview: {
        stagingCount,
        stagingAmountsByCurrency: serializeDecimalRecord(stagingAmts),
        pendingCount,
        pendingAmountsByCurrency: serializeDecimalRecord(pendingAmts),
        missingDateCount,
        missingCurrencyCount,
      },
      categorizationStats: {
        uncategorizedCount,
        fallbackOthersCount,
        lowConfidenceCategoryCount,
        manualCategoryCount,
      },
      reconciliationStats: {
        suggestedTotal: Object.values(suggestedByType).reduce((a, b) => a + b, 0),
        suggestedByType,
        suggestedMatchValueByCurrency: serializeDecimalRecord(suggestedValueMap),
        confirmedTotal: Object.values(confirmedByType).reduce((a, b) => a + b, 0),
        confirmedByType,
      },
    },
    calculationRules: {
      reviewScopeUsed: reviewScope,
      refundModeUsed: refundMode,
      netExpenseFormula: "grossNonFullyRefundedDebits - confirmedPartialRefundOffsets",
      cashFlowFormula:
        refundMode === "purchase_month"
          ? "totalIncome + otherCashInflows - totalExpense"
          : "totalIncome + otherCashInflows + refundInflows - cashOutflow",
      doubleCountProtections: [
        "Confirmed duplicate secondaries are excluded from expense and income.",
        "Confirmed internal transfers exclude both debit and credit legs from expense and income and count once in excludedTransferTotal.",
        "Confirmed credit-card bill payments exclude bank debit and card credit legs so underlying card purchases are never double counted.",
        "Confirmed refund credits are excluded from totalIncome and otherCashInflows; full refunds yield 0.00 net expense while cash_month tracks refund inflows.",
      ],
    },
  };
}
