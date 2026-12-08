import { getDashboardAnalytics } from "../services/analytics.service.js";

export async function handleGetDashboard(req, res) {
  const data = await getDashboardAnalytics({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data,
  });
}

export async function handleGetTrends(req, res) {
  const data = await getDashboardAnalytics({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data: {
      filtersApplied: data.filtersApplied,
      currencies: data.currencies,
      monthlyTrends: data.monthlyTrends,
      undatedTransactionsCount: data.reviewSummary.undatedTransactionsCount,
    },
  });
}

export async function handleGetBreakdown(req, res) {
  const query = {
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  };
  const data = await getDashboardAnalytics(query);
  const dimension = query.dimension || "category";

  const breakdownMap = {
    category: data.categoryBreakdown,
    merchant: data.merchantBreakdownTop,
    account: data.accountBreakdown,
    paymentMethod: data.paymentMethodBreakdown,
  };

  return res.status(200).json({
    success: true,
    data: {
      dimension,
      filtersApplied: data.filtersApplied,
      currencies: data.currencies,
      items: breakdownMap[dimension] || data.categoryBreakdown,
    },
  });
}

export async function handleGetReviewQueueSummary(req, res) {
  const data = await getDashboardAnalytics({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data: data.reviewSummary,
  });
}
