import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { BookOpen, RefreshCw } from "lucide-react";
import {
  getAnalyticsBreakdown,
  getAnalyticsTrends,
  getDashboardAnalytics,
} from "../api/analytics.api.js";
import { listAccounts } from "../api/accounts.api.js";
import { listCategories } from "../api/rules.api.js";
import { listStatements } from "../api/statements.api.js";
import { formatCurrency, toChartNumber } from "../utils/formatters.js";
import { DashboardFilterBar } from "../components/analytics/DashboardFilterBar.jsx";
import {
  EmptyState,
  ErrorBanner,
  LoadingState,
} from "../components/common/FeedbackStates.jsx";
import { Drawer } from "../components/common/Modal.jsx";

const INITIAL_FILTERS = {
  dateFrom: "",
  dateTo: "",
  accountId: "",
  paymentMethod: "",
  categoryId: "",
  currency: "",
  statementId: "",
  batchId: "",
  reviewScope: "staged_and_approved",
  refundMode: "cash_month",
};

const CHART_COLORS = [
  "#2563eb",
  "#0284c7",
  "#16a34a",
  "#d97706",
  "#7c3aed",
  "#dc2626",
  "#0d9488",
  "#db2777",
];

function CurrencyAwareTooltip({ active, payload, label, currency }) {
  if (!active || !payload?.length) return null;
  return (
    <div
      style={{
        background: "#ffffff",
        border: "1px solid #cbd5e1",
        borderRadius: 8,
        padding: "8px 12px",
        boxShadow: "0 4px 14px rgba(15,23,42,0.12)",
        fontSize: 12,
      }}
    >
      {label ? <div style={{ fontWeight: 700, marginBottom: 4 }}>{label}</div> : null}
      {payload.map((entry) => {
        const exactKey = `${entry.dataKey}Exact`;
        const rawExact = entry.payload?.[exactKey] ?? entry.value;
        return (
          <div key={entry.dataKey} className="row-wrap" style={{ justifyContent: "space-between", gap: 12 }}>
            <span style={{ color: entry.color || "#0f172a" }}>{entry.name}:</span>
            <strong className="mono">{formatCurrency(rawExact, currency)}</strong>
          </div>
        );
      })}
    </div>
  );
}

export function DashboardPage() {
  const [filters, setFilters] = useState(INITIAL_FILTERS);
  const [dashboard, setDashboard] = useState(null);
  const [trendsData, setTrendsData] = useState(null);
  const [breakdownDim, setBreakdownDim] = useState("merchant");
  const [breakdownData, setBreakdownData] = useState(null);

  const [accounts, setAccounts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [statements, setStatements] = useState([]);
  const [selectedCurrency, setSelectedCurrency] = useState("");
  const [rulesDrawerOpen, setRulesDrawerOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    Promise.all([
      listAccounts().catch(() => ({ accounts: [] })),
      listCategories().catch(() => ({ categories: [] })),
      listStatements({ page: 1, limit: 100 }).catch(() => ({ statements: [] })),
    ]).then(([accRes, catRes, stmtRes]) => {
      setAccounts(accRes?.accounts || []);
      setCategories(catRes?.categories || []);
      setStatements(stmtRes?.statements || []);
    });
  }, []);

  const loadAnalytics = async (activeFilters = filters, activeDim = breakdownDim) => {
    setLoading(true);
    setError(null);
    try {
      const [dashRes, trendsRes, dimRes] = await Promise.all([
        getDashboardAnalytics(activeFilters),
        getAnalyticsTrends(activeFilters),
        getAnalyticsBreakdown(activeDim, activeFilters),
      ]);
      setDashboard(dashRes);
      setTrendsData(trendsRes);
      setBreakdownData(dimRes);

      const availableCurrencies = dashRes?.currencies || [];
      if (activeFilters.currency) {
        setSelectedCurrency(activeFilters.currency);
      } else if (
        availableCurrencies.length > 0 &&
        !availableCurrencies.includes(selectedCurrency)
      ) {
        setSelectedCurrency(availableCurrencies[0]);
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAnalytics(filters, breakdownDim);
  }, [filters, breakdownDim]);

  const currencies = dashboard?.currencies || [];
  const activeCurrency =
    filters.currency ||
    (currencies.includes(selectedCurrency) ? selectedCurrency : currencies[0]) ||
    "INR";

  const activeSummary = dashboard?.totalsByCurrency?.[activeCurrency] || null;
  const activeExcluded = dashboard?.excludedBreakdownByCurrency?.[activeCurrency] || null;

  const monthlyChartData = useMemo(() => {
    const rows = trendsData?.monthlyTrends || dashboard?.monthlyTrends || [];
    return rows
      .filter((row) => row.currency === activeCurrency)
      .map((row) => ({
        month: row.month,
        totalIncomeNum: toChartNumber(row.totalIncome),
        totalIncomeExact: row.totalIncome,
        otherInflowsNum: toChartNumber(row.otherCashInflows),
        otherInflowsExact: row.otherCashInflows,
        refundInflowsNum: toChartNumber(row.refundInflows),
        refundInflowsExact: row.refundInflows,
        cashOutflowNum: toChartNumber(row.cashOutflow),
        cashOutflowExact: row.cashOutflow,
        totalExpenseNum: toChartNumber(row.totalExpense),
        totalExpenseExact: row.totalExpense,
        netCashFlowNum: toChartNumber(row.netCashFlow),
        netCashFlowExact: row.netCashFlow,
      }));
  }, [trendsData, dashboard, activeCurrency]);

  const categoryChartData = useMemo(() => {
    const rows = dashboard?.categoryBreakdown || [];
    return rows
      .filter((row) => row.currency === activeCurrency && toChartNumber(row.netSpend) > 0)
      .slice(0, 8)
      .map((row) => ({
        name: row.categoryName || "Uncategorized",
        netSpendNum: toChartNumber(row.netSpend),
        netSpendExact: row.netSpend,
        grossSpendExact: row.grossSpend,
        partialRefundOffsetExact: row.partialRefundOffset,
        transactionCount: row.transactionCount,
      }));
  }, [dashboard, activeCurrency]);

  const dimensionRows = useMemo(() => {
    const items = breakdownData?.items || [];
    return items.filter((item) => item.currency === activeCurrency);
  }, [breakdownData, activeCurrency]);

  const reviewSummary = dashboard?.reviewSummary;

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Financial Analytics Dashboard</h2>
          <p className="page-subtitle">
            Reconciliation-aware income, spending, cash flow, exclusions, and review metrics with
            strict currency isolation.
          </p>
        </div>
        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setRulesDrawerOpen(true)}
            disabled={!dashboard?.calculationRules}
          >
            <BookOpen size={14} /> Calculation Rules
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => loadAnalytics(filters, breakdownDim)}
            disabled={loading}
          >
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      <DashboardFilterBar
        filters={filters}
        onChange={setFilters}
        onReset={() => setFilters(INITIAL_FILTERS)}
        accounts={accounts}
        categories={categories}
        statements={statements}
        currencies={currencies}
      />

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {/* Multi-currency notice & switcher */}
      {currencies.length > 1 && !filters.currency ? (
        <div className="alert alert-info" style={{ flexWrap: "wrap" }}>
          <div>
            <strong>Multi-Currency Isolation Active:</strong> Never summing{" "}
            {currencies.join(" + ")} together. Select a currency view below:
          </div>
          <div className="row-wrap">
            {currencies.map((cur) => (
              <button
                key={cur}
                type="button"
                className={`btn btn-sm ${
                  activeCurrency === cur ? "btn-primary" : "btn-secondary"
                }`}
                onClick={() => setSelectedCurrency(cur)}
              >
                {cur}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {loading && !dashboard ? (
        <LoadingState message="Computing reconciliation-aware analytics..." rows={5} />
      ) : !activeSummary ? (
        <EmptyState
          title="No transactions match the selected filters"
          description="Upload and normalize statements or widen your reviewScope / date filters to inspect analytics."
          action={
            <Link to="/uploads" className="btn btn-primary">
              Go to Upload & Statements
            </Link>
          }
        />
      ) : (
        <>
          {/* Primary KPI Cards */}
          <div className="grid-4">
            <div className="kpi-card">
              <div className="kpi-label">Verified Income ({activeCurrency})</div>
              <div className="kpi-value" style={{ color: "var(--income)" }}>
                {formatCurrency(activeSummary.totalIncome, activeCurrency)}
              </div>
              <div className="kpi-hint">
                Excludes confirmed refunds, transfers, bill payments & duplicates
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                {filters.refundMode === "purchase_month"
                  ? `Net Spend (${activeCurrency})`
                  : `Cash Outflow (${activeCurrency})`}
              </div>
              <div className="kpi-value" style={{ color: "var(--expense)" }}>
                {formatCurrency(
                  filters.refundMode === "purchase_month"
                    ? activeSummary.totalExpense
                    : activeSummary.cashOutflow,
                  activeCurrency
                )}
              </div>
              <div className="kpi-hint">
                Gross {formatCurrency(activeSummary.grossExpense, activeCurrency)} · Partial refund
                offset {formatCurrency(activeSummary.partialRefundOffset, activeCurrency)}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">Other + Refund Inflows ({activeCurrency})</div>
              <div className="kpi-value" style={{ color: "var(--info)" }}>
                {formatCurrency(activeSummary.otherCashInflows, activeCurrency)}
              </div>
              <div className="kpi-hint">
                Refund inflows: {formatCurrency(activeSummary.refundInflows, activeCurrency)} ·
                Unclassified credits ({activeSummary.unclassifiedCreditsCount}):{" "}
                {formatCurrency(activeSummary.unclassifiedCredits, activeCurrency)}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">Net Cash Flow ({activeCurrency})</div>
              <div
                className="kpi-value"
                style={{
                  color:
                    toChartNumber(activeSummary.netCashFlow) >= 0
                      ? "var(--income)"
                      : "var(--expense)",
                }}
              >
                {formatCurrency(activeSummary.netCashFlow, activeCurrency)}
              </div>
              <div className="kpi-hint">
                {filters.refundMode === "cash_month"
                  ? "totalIncome + otherCashInflows + refundInflows − cashOutflow"
                  : `Purchase-month attributed · ${activeSummary.transactionCount} txns`}
              </div>
            </div>
          </div>

          {/* Excluded & Reconciliation Integrity Strip */}
          <div className="grid-4">
            <div className="kpi-card">
              <div className="kpi-label">Excluded Duplicates</div>
              <div className="kpi-value mono" style={{ fontSize: 18 }}>
                {formatCurrency(activeExcluded?.excludedDuplicateTotal || "0", activeCurrency)}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Excluded Transfers (Once-Counted)</div>
              <div className="kpi-value mono" style={{ fontSize: 18 }}>
                {formatCurrency(activeExcluded?.excludedTransferTotal || "0", activeCurrency)}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Excluded CC Bill Payments</div>
              <div className="kpi-value mono" style={{ fontSize: 18 }}>
                {formatCurrency(activeExcluded?.excludedBillPaymentTotal || "0", activeCurrency)}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Full-Refund Excluded Debits</div>
              <div className="kpi-value mono" style={{ fontSize: 18 }}>
                {formatCurrency(activeExcluded?.excludedFullRefundDebitTotal || "0", activeCurrency)}
              </div>
            </div>
          </div>

          {/* Charts Row */}
          <div className="grid-2">
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">
                  Monthly Cash Flow & Spend Trend ({activeCurrency} · {filters.refundMode})
                </h3>
                {trendsData?.undatedTransactionsCount > 0 ? (
                  <span className="badge badge-warning">
                    {trendsData.undatedTransactionsCount} undated excluded from month buckets
                  </span>
                ) : null}
              </div>

              {monthlyChartData.length === 0 ? (
                <EmptyState
                  title="No dated monthly trend buckets"
                  description="Dated eligible transactions will appear here grouped by calendar month."
                />
              ) : (
                <div style={{ width: "100%", height: 310 }}>
                  <ResponsiveContainer>
                    <ComposedChart data={monthlyChartData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="month" fontSize={12} />
                      <YAxis fontSize={12} />
                      <Tooltip content={<CurrencyAwareTooltip currency={activeCurrency} />} />
                      <Legend />
                      <Bar dataKey="totalIncomeNum" name="Income" fill="#16a34a" radius={[4, 4, 0, 0]} />
                      <Bar
                        dataKey={
                          filters.refundMode === "purchase_month"
                            ? "totalExpenseNum"
                            : "cashOutflowNum"
                        }
                        name={filters.refundMode === "purchase_month" ? "Net Spend" : "Cash Outflow"}
                        fill="#dc2626"
                        radius={[4, 4, 0, 0]}
                      />
                      <Bar
                        dataKey="refundInflowsNum"
                        name="Refund Inflows"
                        fill="#0284c7"
                        radius={[4, 4, 0, 0]}
                      />
                      <Line
                        type="monotone"
                        dataKey="netCashFlowNum"
                        name="Net Cash Flow"
                        stroke="#2563eb"
                        strokeWidth={2.5}
                      />
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Top Spend Categories ({activeCurrency})</h3>
                <span className="badge badge-neutral">Net spend after partial refunds</span>
              </div>

              {categoryChartData.length === 0 ? (
                <EmptyState
                  title="No category spend data"
                  description="Expenses in the selected review scope will populate the category chart."
                />
              ) : (
                <div className="grid-2" style={{ alignItems: "center" }}>
                  <div style={{ width: "100%", height: 280 }}>
                    <ResponsiveContainer>
                      <PieChart>
                        <Pie
                          data={categoryChartData}
                          dataKey="netSpendNum"
                          nameKey="name"
                          innerRadius={52}
                          outerRadius={96}
                          paddingAngle={2}
                        >
                          {categoryChartData.map((entry, idx) => (
                            <Cell
                              key={entry.name}
                              fill={CHART_COLORS[idx % CHART_COLORS.length]}
                            />
                          ))}
                        </Pie>
                        <Tooltip content={<CurrencyAwareTooltip currency={activeCurrency} />} />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>

                  <div className="stack-sm">
                    {categoryChartData.map((cat, idx) => (
                      <div
                        key={cat.name}
                        className="row-wrap"
                        style={{ justifyContent: "space-between", fontSize: 12.5 }}
                      >
                        <div className="row-wrap" style={{ gap: 6 }}>
                          <span
                            style={{
                              width: 10,
                              height: 10,
                              borderRadius: 99,
                              background: CHART_COLORS[idx % CHART_COLORS.length],
                              display: "inline-block",
                            }}
                          />
                          <span>{cat.name}</span>
                        </div>
                        <span className="mono">{formatCurrency(cat.netSpendExact, activeCurrency)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Dimension Breakdown + Review Indicators */}
          <div className="grid-2">
            <div className="card stack-md">
              <div className="card-header" style={{ marginBottom: 0 }}>
                <h3 className="card-title">Breakdown Dimension ({activeCurrency})</h3>
                <div className="row-wrap">
                  {["merchant", "account", "paymentMethod", "category"].map((dim) => (
                    <button
                      key={dim}
                      type="button"
                      className={`btn btn-sm ${
                        breakdownDim === dim ? "btn-primary" : "btn-secondary"
                      }`}
                      onClick={() => setBreakdownDim(dim)}
                    >
                      {dim}
                    </button>
                  ))}
                </div>
              </div>

              {dimensionRows.length === 0 ? (
                <EmptyState
                  title="No breakdown rows"
                  description="No rows match this currency and breakdown dimension."
                />
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Label</th>
                        <th className="text-right">Count</th>
                        <th className="text-right">Net Spend</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dimensionRows.slice(0, 10).map((item, idx) => (
                        <tr key={`${item.merchant || item.accountId || item.paymentMethod || item.categoryId || idx}`}>
                          <td>
                            {item.categoryName ||
                              item.merchant ||
                              item.accountName ||
                              item.paymentMethod ||
                              "Unassigned"}
                          </td>
                          <td className="text-right mono">{item.transactionCount}</td>
                          <td className="text-right mono">
                            {formatCurrency(
                              item.netSpend ?? item.totalExpense ?? item.totalDebit ?? "0",
                              activeCurrency
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card stack-md">
              <div className="card-header" style={{ marginBottom: 0 }}>
                <h3 className="card-title">Review, Categorization & Reconciliation Health</h3>
                <Link to="/review" className="btn btn-secondary btn-sm">
                  Open Review Queue
                </Link>
              </div>

              {reviewSummary ? (
                <div className="grid-2">
                  <div className="kpi-card">
                    <div className="kpi-label">Pending Review Rows</div>
                    <div className="kpi-value">{reviewSummary.awaitingReview?.pendingCount ?? 0}</div>
                    <div className="kpi-hint">
                      Staging: {reviewSummary.awaitingReview?.stagingCount ?? 0} · Missing Date:{" "}
                      {reviewSummary.awaitingReview?.missingDateCount ?? 0}
                    </div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Uncategorized / Low Confidence</div>
                    <div className="kpi-value">
                      {reviewSummary.categorizationStats?.uncategorizedCount ?? 0}
                    </div>
                    <div className="kpi-hint">
                      Fallback Others: {reviewSummary.categorizationStats?.fallbackOthersCount ?? 0} ·
                      Manual: {reviewSummary.categorizationStats?.manualCategoryCount ?? 0}
                    </div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Suggested Reconciliations</div>
                    <div className="kpi-value">
                      {reviewSummary.reconciliationStats?.suggestedTotal ?? 0}
                    </div>
                    <div className="kpi-hint">
                      Confirmed: {reviewSummary.reconciliationStats?.confirmedTotal ?? 0}
                    </div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Unclassified Credits</div>
                    <div className="kpi-value">{activeSummary.unclassifiedCreditsCount}</div>
                    <div className="kpi-hint">
                      Total: {formatCurrency(activeSummary.unclassifiedCredits, activeCurrency)}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </>
      )}

      <Drawer
        open={rulesDrawerOpen}
        title="SmartSpend Deterministic Calculation Rules"
        onClose={() => setRulesDrawerOpen(false)}
      >
        <pre
          className="mono"
          style={{
            background: "var(--bg-subtle)",
            padding: 14,
            borderRadius: "var(--radius-sm)",
            fontSize: 12,
            overflowX: "auto",
            margin: 0,
            whiteSpace: "pre-wrap",
          }}
        >
          {JSON.stringify(dashboard?.calculationRules || {}, null, 2)}
        </pre>
      </Drawer>
    </div>
  );
}
