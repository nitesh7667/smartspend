import { useEffect, useState } from "react";
import { Check, Eye, RefreshCw, X } from "lucide-react";
import { Link } from "react-router-dom";
import { getReviewQueueAnalytics } from "../api/analytics.api.js";
import { listCategories } from "../api/rules.api.js";
import { listTransactions, updateTransaction } from "../api/transactions.api.js";
import { formatCurrency, formatDate } from "../utils/formatters.js";
import { StatusBadge } from "../components/common/StatusBadge.jsx";
import {
  EmptyState,
  ErrorBanner,
  LoadingState,
  NoticeBanner,
} from "../components/common/FeedbackStates.jsx";
import { TransactionDrawer } from "../components/transactions/TransactionDrawer.jsx";

export function ReviewQueuePage() {
  const [summary, setSummary] = useState(null);
  const [queueItems, setQueueItems] = useState([]);
  const [categories, setCategories] = useState([]);
  const [focusTab, setFocusTab] = useState("all");
  const [drawerTxnId, setDrawerTxnId] = useState(null);

  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");

  const loadQueue = async (activeTab = focusTab) => {
    setLoading(true);
    setError(null);
    try {
      const [sumRes, catRes] = await Promise.all([
        getReviewQueueAnalytics({}),
        listCategories().catch(() => ({ categories: [] })),
      ]);
      setSummary(sumRes);
      setCategories(catRes?.categories || []);

      // Fetch targeted non-rejected subsets and deduplicate strictly by txn.id
      let rows = [];
      if (activeTab === "pending") {
        const res = await listTransactions({ reviewStatus: "PENDING", limit: 100 });
        rows = (res?.transactions || []).map((t) => ({ ...t, _reasons: ["PENDING"] }));
      } else if (activeTab === "staging") {
        const res = await listTransactions({ reviewStatus: "STAGING", limit: 100 });
        rows = (res?.transactions || []).map((t) => ({ ...t, _reasons: ["STAGING"] }));
      } else if (activeTab === "uncategorized") {
        const res = await listTransactions({
          uncategorizedOnly: "true",
          reviewScope: "all",
          limit: 100,
        });
        rows = (res?.transactions || []).map((t) => ({
          ...t,
          _reasons: ["UNCATEGORIZED"],
        }));
      } else {
        const [pendingRes, stagingRes, uncatRes] = await Promise.all([
          listTransactions({ reviewStatus: "PENDING", limit: 100 }),
          listTransactions({ reviewStatus: "STAGING", limit: 100 }),
          listTransactions({ uncategorizedOnly: "true", reviewScope: "all", limit: 100 }),
        ]);

        const deduped = new Map();
        const mergeRows = (list, reason) => {
          (list || []).forEach((txn) => {
            if (txn.reviewStatus === "REJECTED") return;
            const existing = deduped.get(txn.id);
            if (existing) {
              if (!existing._reasons.includes(reason)) {
                existing._reasons.push(reason);
              }
            } else {
              deduped.set(txn.id, { ...txn, _reasons: [reason] });
            }
          });
        };

        mergeRows(pendingRes?.transactions, "PENDING");
        mergeRows(stagingRes?.transactions, "STAGING");
        mergeRows(uncatRes?.transactions, "UNCATEGORIZED");
        rows = Array.from(deduped.values());
      }

      setQueueItems(rows);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadQueue(focusTab);
  }, [focusTab]);

  const handleQuickStatus = async (txnId, nextStatus) => {
    setBusyId(txnId);
    setError(null);
    setNotice("");
    try {
      await updateTransaction(txnId, {
        reviewStatus: nextStatus,
        reason: `Quick action from Review Queue -> ${nextStatus}`,
      });
      setNotice(`Updated transaction ${txnId} to ${nextStatus}.`);
      await loadQueue(focusTab);
    } catch (err) {
      setError(err);
    } finally {
      setBusyId("");
    }
  };

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Review Queue</h2>
          <p className="page-subtitle">
            Deduplicated queue of pending, staging, undated, and uncategorized transactions plus
            suggested reconciliation counts.
          </p>
        </div>
        <div className="row-wrap">
          <Link to="/reconciliation" className="btn btn-secondary">
            Review Suggested Matches ({summary?.reconciliationStats?.suggestedTotal ?? 0})
          </Link>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => loadQueue(focusTab)}
            disabled={loading}
          >
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <NoticeBanner variant="success" message={notice} onDismiss={() => setNotice("")} />

      {summary ? (
        <div className="grid-4">
          <div className="kpi-card">
            <div className="kpi-label">Pending Transactions</div>
            <div className="kpi-value">{summary.awaitingReview?.pendingCount ?? 0}</div>
            <div className="kpi-hint">
              Missing Date: {summary.awaitingReview?.missingDateCount ?? 0} · Missing Currency:{" "}
              {summary.awaitingReview?.missingCurrencyCount ?? 0}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Staging Transactions</div>
            <div className="kpi-value">{summary.awaitingReview?.stagingCount ?? 0}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Uncategorized</div>
            <div className="kpi-value">{summary.categorizationStats?.uncategorizedCount ?? 0}</div>
            <div className="kpi-hint">
              Low confidence: {summary.categorizationStats?.lowConfidenceCategoryCount ?? 0}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Suggested Reconciliations</div>
            <div className="kpi-value">{summary.reconciliationStats?.suggestedTotal ?? 0}</div>
          </div>
        </div>
      ) : null}

      <div className="card stack-md">
        <div className="tabs" style={{ marginBottom: 0 }}>
          {[
            { id: "all", label: "All Attention Items (Deduplicated)" },
            { id: "pending", label: "Pending Only" },
            { id: "staging", label: "Staging Only" },
            { id: "uncategorized", label: "Uncategorized Only" },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`tab-btn ${focusTab === tab.id ? "active" : ""}`}
              onClick={() => setFocusTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {loading ? (
          <LoadingState message="Loading review queue..." rows={4} />
        ) : queueItems.length === 0 ? (
          <EmptyState
            title="Review queue is clear"
            description="No pending, staging, or uncategorized transactions currently require action."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Merchant / Description</th>
                  <th>Category</th>
                  <th>Attention Flags</th>
                  <th className="text-right">Amount</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {queueItems.map((txn) => (
                  <tr key={txn.id}>
                    <td className="mono">{formatDate(txn.transactionDate)}</td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{txn.merchant || txn.description}</div>
                      {txn.merchant && txn.description && txn.merchant !== txn.description ? (
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {txn.description}
                        </div>
                      ) : null}
                    </td>
                    <td>{txn.category?.name || "Uncategorized"}</td>
                    <td>
                      <div className="row-wrap" style={{ gap: 4 }}>
                        {txn._reasons.map((reason) => (
                          <StatusBadge key={reason} status={reason} />
                        ))}
                        {!txn.transactionDate ? (
                          <span className="badge badge-danger">MISSING DATE</span>
                        ) : null}
                      </div>
                    </td>
                    <td className="text-right mono">
                      {formatCurrency(txn.amount, txn.currency)}
                    </td>
                    <td>
                      <div className="row-wrap">
                        <button
                          type="button"
                          className="btn btn-success btn-sm"
                          disabled={busyId === txn.id}
                          onClick={() => handleQuickStatus(txn.id, "APPROVED")}
                        >
                          <Check size={13} /> Approve
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busyId === txn.id}
                          onClick={() => handleQuickStatus(txn.id, "REJECTED")}
                        >
                          <X size={13} /> Reject
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => setDrawerTxnId(txn.id)}
                        >
                          <Eye size={13} /> Inspect
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TransactionDrawer
        transactionId={drawerTxnId}
        categories={categories}
        onClose={() => setDrawerTxnId(null)}
        onUpdated={() => loadQueue(focusTab)}
      />
    </div>
  );
}
