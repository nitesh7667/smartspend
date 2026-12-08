import { useEffect, useState } from "react";
import { Download, Eye, Layers, RefreshCw } from "lucide-react";
import { listAccounts } from "../api/accounts.api.js";
import { listCategories } from "../api/rules.api.js";
import { listStatements } from "../api/statements.api.js";
import { exportTransactions, listTransactions } from "../api/transactions.api.js";
import {
  formatAccountOptionLabel,
  formatCurrency,
  formatDate,
} from "../utils/formatters.js";
import { StatusBadge } from "../components/common/StatusBadge.jsx";
import {
  EmptyState,
  ErrorBanner,
  LoadingState,
  NoticeBanner,
} from "../components/common/FeedbackStates.jsx";
import { Pagination } from "../components/common/Pagination.jsx";
import { TransactionDrawer } from "../components/transactions/TransactionDrawer.jsx";
import { BulkRecategorizeModal } from "../components/transactions/BulkRecategorizeModal.jsx";

const INITIAL_FILTERS = {
  search: "",
  dateFrom: "",
  dateTo: "",
  categoryId: "",
  uncategorizedOnly: "",
  accountId: "",
  paymentMethod: "",
  direction: "",
  reviewStatus: "",
  reconciliationStatus: "",
  statementId: "",
  currency: "",
  sortBy: "transactionDate",
  sortOrder: "desc",
  page: 1,
  limit: 25,
};

export function TransactionTrackerPage() {
  const [filters, setFilters] = useState(INITIAL_FILTERS);
  const [data, setData] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [statements, setStatements] = useState([]);
  const [selectedIds, setSelectedIds] = useState([]);
  const [drawerTxnId, setDrawerTxnId] = useState(null);
  const [bulkOpen, setBulkOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState("");
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");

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

  const loadTransactions = async (active = filters) => {
    setLoading(true);
    setError(null);
    try {
      const query = {
        ...active,
        uncategorizedOnly: active.uncategorizedOnly === "true" ? "true" : undefined,
      };
      const res = await listTransactions(query);
      setData(res);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTransactions(filters);
  }, [filters]);

  const transactions = data?.transactions || [];
  const totalsByCurrency = data?.totalsByCurrency || {};
  const currencyKeys = Object.keys(totalsByCurrency);

  const toggleSelection = (id) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const toggleAllVisible = () => {
    const visibleIds = transactions.map((t) => t.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));
    if (allSelected) {
      setSelectedIds((prev) => prev.filter((id) => !visibleIds.includes(id)));
    } else {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...visibleIds])));
    }
  };

  const handleExport = async (format) => {
    setExporting(format);
    setError(null);
    setNotice("");
    try {
      const { blob, filename, rowCount } = await exportTransactions({
        ...filters,
        uncategorizedOnly: filters.uncategorizedOnly === "true" ? "true" : undefined,
        format,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice(
        `Exported ${rowCount ?? "matching"} row(s) as ${format.toUpperCase()} (${filename}).`
      );
    } catch (err) {
      setError(err);
    } finally {
      setExporting("");
    }
  };

  const updateFilter = (key, value) => {
    setFilters((prev) => ({ ...prev, [key]: value, page: 1 }));
  };

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Transaction Tracker & Exports</h2>
          <p className="page-subtitle">
            Search, filter, inspect raw sources and immutable audit logs, apply bulk category edits,
            and export exact Decimal CSV / XLSX reports.
          </p>
        </div>
        <div className="row-wrap">
          {selectedIds.length > 0 ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setBulkOpen(true)}
            >
              <Layers size={14} /> Bulk Recategorize ({selectedIds.length})
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary"
            disabled={Boolean(exporting)}
            onClick={() => handleExport("csv")}
          >
            <Download size={14} /> {exporting === "csv" ? "Exporting..." : "Export CSV"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={Boolean(exporting)}
            onClick={() => handleExport("xlsx")}
          >
            <Download size={14} /> {exporting === "xlsx" ? "Exporting..." : "Export XLSX"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => loadTransactions(filters)}
            disabled={loading}
          >
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <NoticeBanner variant="success" message={notice} onDismiss={() => setNotice("")} />

      {/* Filters */}
      <div className="filter-bar">
        <div>
          <label className="field-label" htmlFor="tx-search">
            Search (desc / merchant / ref)
          </label>
          <input
            id="tx-search"
            className="input"
            placeholder="Search..."
            value={filters.search}
            onChange={(e) => updateFilter("search", e.target.value)}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="tx-date-from">
            Date From
          </label>
          <input
            id="tx-date-from"
            type="date"
            className="input"
            value={filters.dateFrom}
            onChange={(e) => updateFilter("dateFrom", e.target.value)}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="tx-date-to">
            Date To
          </label>
          <input
            id="tx-date-to"
            type="date"
            className="input"
            value={filters.dateTo}
            onChange={(e) => updateFilter("dateTo", e.target.value)}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="tx-category">
            Category
          </label>
          <select
            id="tx-category"
            className="select"
            value={filters.categoryId}
            onChange={(e) => updateFilter("categoryId", e.target.value)}
          >
            <option value="">All Categories</option>
            {categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="tx-account">
            Account
          </label>
          <select
            id="tx-account"
            className="select"
            value={filters.accountId}
            onChange={(e) => updateFilter("accountId", e.target.value)}
          >
            <option value="">All Accounts</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {formatAccountOptionLabel(acc)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="tx-statement">
            Statement
          </label>
          <select
            id="tx-statement"
            className="select"
            value={filters.statementId}
            onChange={(e) => updateFilter("statementId", e.target.value)}
          >
            <option value="">All Statements</option>
            {statements.map((stmt) => (
              <option key={stmt.id} value={stmt.id}>
                {stmt.originalFileName}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="tx-direction">
            Direction
          </label>
          <select
            id="tx-direction"
            className="select"
            value={filters.direction}
            onChange={(e) => updateFilter("direction", e.target.value)}
          >
            <option value="">All</option>
            <option value="DEBIT">DEBIT</option>
            <option value="CREDIT">CREDIT</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="tx-review-status">
            Review Status
          </label>
          <select
            id="tx-review-status"
            className="select"
            value={filters.reviewStatus}
            onChange={(e) => updateFilter("reviewStatus", e.target.value)}
          >
            <option value="">All</option>
            <option value="APPROVED">APPROVED</option>
            <option value="STAGING">STAGING</option>
            <option value="PENDING">PENDING</option>
            <option value="REJECTED">REJECTED</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="tx-rec-status">
            Reconciliation
          </label>
          <select
            id="tx-rec-status"
            className="select"
            value={filters.reconciliationStatus}
            onChange={(e) => updateFilter("reconciliationStatus", e.target.value)}
          >
            <option value="">All</option>
            <option value="NONE">NONE</option>
            <option value="SUGGESTED_DUPLICATE">SUGGESTED_DUPLICATE</option>
            <option value="CONFIRMED_DUPLICATE">CONFIRMED_DUPLICATE</option>
            <option value="SUGGESTED_TRANSFER">SUGGESTED_TRANSFER</option>
            <option value="CONFIRMED_TRANSFER">CONFIRMED_TRANSFER</option>
            <option value="SUGGESTED_BILL_PAYMENT">SUGGESTED_BILL_PAYMENT</option>
            <option value="CONFIRMED_BILL_PAYMENT">CONFIRMED_BILL_PAYMENT</option>
            <option value="SUGGESTED_REFUND_LINK">SUGGESTED_REFUND_LINK</option>
            <option value="CONFIRMED_REFUND_LINK">CONFIRMED_REFUND_LINK</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="tx-uncat">
            Uncategorized
          </label>
          <select
            id="tx-uncat"
            className="select"
            value={filters.uncategorizedOnly}
            onChange={(e) => updateFilter("uncategorizedOnly", e.target.value)}
          >
            <option value="">All</option>
            <option value="true">Uncategorized Only</option>
          </select>
        </div>
        <div>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ width: "100%" }}
            onClick={() => {
              setFilters(INITIAL_FILTERS);
              setSelectedIds([]);
            }}
          >
            Clear Filters
          </button>
        </div>
      </div>

      {/* Per-currency summary strip */}
      {currencyKeys.length > 0 ? (
        <div className="grid-3">
          {currencyKeys.map((cur) => (
            <div key={cur} className="kpi-card">
              <div className="kpi-label">Filtered Totals ({cur})</div>
              <div style={{ fontSize: 13.5, marginTop: 6 }}>
                Debits:{" "}
                <strong className="mono" style={{ color: "var(--expense)" }}>
                  {formatCurrency(totalsByCurrency[cur].debitTotal, cur)}
                </strong>
              </div>
              <div style={{ fontSize: 13.5 }}>
                Credits:{" "}
                <strong className="mono" style={{ color: "var(--income)" }}>
                  {formatCurrency(totalsByCurrency[cur].creditTotal, cur)}
                </strong>
              </div>
              <div className="kpi-hint">
                Excluded from spend count: {totalsByCurrency[cur].excludedCount}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {loading && !data ? (
        <LoadingState message="Loading transactions..." rows={5} />
      ) : transactions.length === 0 ? (
        <EmptyState
          title="No matching transactions"
          description="Try clearing filters or normalize and commit uploaded statements."
        />
      ) : (
        <div className="card stack-md">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 32 }}>
                    <input
                      type="checkbox"
                      aria-label="Select all visible rows"
                      checked={
                        transactions.length > 0 &&
                        transactions.every((t) => selectedIds.includes(t.id))
                      }
                      onChange={toggleAllVisible}
                    />
                  </th>
                  <th>Date</th>
                  <th>Merchant / Description</th>
                  <th>Account & Method</th>
                  <th>Category</th>
                  <th>Review & Rec</th>
                  <th className="text-right">Amount</th>
                  <th>Inspect</th>
                </tr>
              </thead>
              <tbody>
                {transactions.map((txn) => (
                  <tr key={txn.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Select transaction ${txn.id}`}
                        checked={selectedIds.includes(txn.id)}
                        onChange={() => toggleSelection(txn.id)}
                      />
                    </td>
                    <td className="mono">{formatDate(txn.transactionDate)}</td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{txn.merchant || txn.description}</div>
                      {txn.merchant && txn.description && txn.merchant !== txn.description ? (
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {txn.description}
                        </div>
                      ) : null}
                      {txn.notes ? (
                        <div style={{ fontSize: 11.5, color: "var(--info)" }}>
                          Note: {txn.notes}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <div>{txn.account?.name || "Unlinked"}</div>
                      <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        {txn.paymentMethod}
                      </div>
                    </td>
                    <td>
                      <div>{txn.category?.name || "Uncategorized"}</div>
                      {txn.isCategoryManual ? (
                        <span className="badge badge-warning">Manual Lock</span>
                      ) : null}
                    </td>
                    <td>
                      <div className="row-wrap" style={{ gap: 4 }}>
                        <StatusBadge status={txn.reviewStatus} />
                        {txn.reconciliationStatus !== "NONE" ? (
                          <StatusBadge status={txn.reconciliationStatus} />
                        ) : null}
                        {txn.isExcludedFromSpend ? (
                          <span className="badge badge-danger">Excluded</span>
                        ) : null}
                      </div>
                    </td>
                    <td
                      className="text-right mono"
                      style={{
                        fontWeight: 600,
                        color: txn.direction === "CREDIT" ? "var(--income)" : "var(--expense)",
                      }}
                    >
                      {txn.direction === "CREDIT" ? "+" : "-"}
                      {formatCurrency(txn.amount, txn.currency)}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setDrawerTxnId(txn.id)}
                      >
                        <Eye size={13} /> Details
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <Pagination
            pagination={data.pagination}
            onPageChange={(nextPage) => setFilters((prev) => ({ ...prev, page: nextPage }))}
          />
        </div>
      )}

      <TransactionDrawer
        transactionId={drawerTxnId}
        categories={categories}
        onClose={() => setDrawerTxnId(null)}
        onUpdated={() => loadTransactions(filters)}
      />

      <BulkRecategorizeModal
        open={bulkOpen}
        selectedIds={selectedIds}
        categories={categories}
        onClose={() => setBulkOpen(false)}
        onCompleted={(res) => {
          setNotice(
            `Bulk recategorize (${res.mode}): ${res.updatedCount} updated, ${res.skippedManualIds?.length ?? 0} manual skipped, ${res.skippedRejectedIds?.length ?? 0} rejected skipped.`
          );
          setSelectedIds([]);
          loadTransactions(filters);
        }}
      />
    </div>
  );
}
