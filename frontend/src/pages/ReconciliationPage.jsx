import { useEffect, useState } from "react";
import { Check, Link2, Play, RefreshCw, Unlink, X } from "lucide-react";
import { getReviewQueueAnalytics } from "../api/analytics.api.js";
import {
  confirmReconciliationMatch,
  createManualReconciliationMatch,
  dismissReconciliationMatch,
  getReconciliationSummary,
  listReconciliationMatches,
  runReconciliation,
  unlinkReconciliationMatch,
} from "../api/reconciliation.api.js";
import { listStatements } from "../api/statements.api.js";
import { listTransactions } from "../api/transactions.api.js";
import { formatCurrency, formatDate, formatExactDecimal } from "../utils/formatters.js";
import { StatusBadge } from "../components/common/StatusBadge.jsx";
import {
  EmptyState,
  ErrorBanner,
  LoadingState,
  NoticeBanner,
} from "../components/common/FeedbackStates.jsx";
import { Modal } from "../components/common/Modal.jsx";

export function ReconciliationPage() {
  const [matches, setMatches] = useState([]);
  const [summary, setSummary] = useState(null);
  const [reviewStats, setReviewStats] = useState(null);
  const [statements, setStatements] = useState([]);
  const [transactions, setTransactions] = useState([]);

  const [statusFilter, setStatusFilter] = useState("SUGGESTED");
  const [matchTypeFilter, setMatchTypeFilter] = useState("");
  const [statementFilter, setStatementFilter] = useState("");

  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState("");
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");

  const [manualOpen, setManualOpen] = useState(false);
  const [manualForm, setManualForm] = useState({
    primaryTransactionId: "",
    secondaryTransactionId: "",
    matchType: "REFUND",
    matchedAmount: "",
    note: "",
  });

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [matchesRes, sumRes, revRes, stmtRes] = await Promise.all([
        listReconciliationMatches({
          status: statusFilter || undefined,
          matchType: matchTypeFilter || undefined,
          statementId: statementFilter || undefined,
        }),
        getReconciliationSummary({
          statementId: statementFilter || undefined,
        }),
        getReviewQueueAnalytics({
          statementId: statementFilter || undefined,
        }),
        listStatements({ page: 1, limit: 100 }),
      ]);
      setMatches(matchesRes?.matches || []);
      setSummary(sumRes);
      setReviewStats(revRes?.reconciliationStats || null);
      setStatements(stmtRes?.statements || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [statusFilter, matchTypeFilter, statementFilter]);

  const openManualModal = async () => {
    setManualOpen(true);
    try {
      const res = await listTransactions({ limit: 100, page: 1 });
      setTransactions(res?.transactions || []);
    } catch {
      setTransactions([]);
    }
  };

  const handleRunReconciliation = async (autoConfirm) => {
    setBusyKey("run");
    setError(null);
    setNotice("");
    try {
      const res = await runReconciliation({
        ...(statementFilter ? { statementIds: [statementFilter] } : {}),
        autoConfirm,
        dryRun: false,
      });
      setNotice(
        `Reconciliation complete: ${res.createdCount ?? 0} created, ${res.autoConfirmedCount ?? 0} auto-confirmed.`
      );
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey("");
    }
  };

  const handleMatchAction = async (matchId, action) => {
    setBusyKey(`${action}-${matchId}`);
    setError(null);
    setNotice("");
    try {
      if (action === "confirm") {
        await confirmReconciliationMatch(matchId, {});
        setNotice(`Confirmed reconciliation match ${matchId}.`);
      } else if (action === "dismiss") {
        await dismissReconciliationMatch(matchId, {});
        setNotice(`Dismissed reconciliation match ${matchId}.`);
      } else if (action === "unlink") {
        await unlinkReconciliationMatch(matchId, {});
        setNotice(`Unlinked reconciliation match ${matchId} and recomputed exclusions.`);
      }
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey("");
    }
  };

  const handleManualSubmit = async (e) => {
    e.preventDefault();
    setBusyKey("manual");
    setError(null);
    setNotice("");
    try {
      const payload = {
        primaryTransactionId: manualForm.primaryTransactionId.trim(),
        secondaryTransactionId: manualForm.secondaryTransactionId.trim(),
        matchType: manualForm.matchType,
        ...(manualForm.matchedAmount.trim()
          ? { matchedAmount: manualForm.matchedAmount.trim() }
          : {}),
        ...(manualForm.note.trim() ? { note: manualForm.note.trim() } : {}),
      };
      await createManualReconciliationMatch(payload);
      setManualOpen(false);
      setManualForm({
        primaryTransactionId: "",
        secondaryTransactionId: "",
        matchType: "REFUND",
        matchedAmount: "",
        note: "",
      });
      setNotice("Created manual reconciliation link.");
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey("");
    }
  };

  const stmtNameMap = new Map(statements.map((s) => [s.id, s.originalFileName]));

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Reconciliation & Deduplication</h2>
          <p className="page-subtitle">
            Review duplicate, cross-account transfer, credit-card bill payment, and partial/full
            refund matches. Confirmed matches exclude double-counted rows atomically.
          </p>
        </div>
        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={Boolean(busyKey)}
            onClick={openManualModal}
          >
            <Link2 size={14} /> Manual Match
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={Boolean(busyKey)}
            onClick={() => handleRunReconciliation(true)}
          >
            <Play size={14} /> Run Reconciliation
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={loadData}
            disabled={loading}
          >
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <NoticeBanner variant="success" message={notice} onDismiss={() => setNotice("")} />

      {/* Summary strip */}
      {summary || reviewStats ? (
        <div className="grid-4">
          <div className="kpi-card">
            <div className="kpi-label">Suggested Matches</div>
            <div className="kpi-value">{reviewStats?.suggestedTotal ?? 0}</div>
            <div className="kpi-hint">
              Dup: {reviewStats?.suggestedByType?.DUPLICATE ?? 0} · Trf:{" "}
              {reviewStats?.suggestedByType?.TRANSFER ?? 0} · Refund:{" "}
              {reviewStats?.suggestedByType?.REFUND ?? 0}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Confirmed Matches</div>
            <div className="kpi-value" style={{ color: "var(--income)" }}>
              {reviewStats?.confirmedTotal ?? 0}
            </div>
            <div className="kpi-hint">
              Eligible ledger txns: {summary?.transactionCount ?? 0}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Reconciled Gross / Net Spend</div>
            <div className="kpi-value" style={{ fontSize: 18 }}>
              {formatExactDecimal(summary?.netSpend ?? "0")}
            </div>
            <div className="kpi-hint">
              Gross: {formatExactDecimal(summary?.grossSpend ?? "0")} · Partial refund offset:{" "}
              {formatExactDecimal(summary?.partialRefundOffset ?? "0")}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Excluded Totals (Dup / Trf / CC / Full Ref)</div>
            <div className="mono" style={{ fontSize: 12.5, marginTop: 6 }}>
              Dup {formatExactDecimal(summary?.excludedDuplicateTotal ?? "0")} · Trf{" "}
              {formatExactDecimal(summary?.excludedTransferTotal ?? "0")}
            </div>
            <div className="mono" style={{ fontSize: 12.5 }}>
              CC {formatExactDecimal(summary?.excludedBillPaymentTotal ?? "0")} · Ref{" "}
              {formatExactDecimal(summary?.excludedFullRefundDebitTotal ?? "0")}
            </div>
          </div>
        </div>
      ) : null}

      {/* Filter Bar */}
      <div className="filter-bar">
        <div>
          <label className="field-label" htmlFor="rec-status-filter">
            Match Status
          </label>
          <select
            id="rec-status-filter"
            className="select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="">All Statuses</option>
            <option value="SUGGESTED">SUGGESTED</option>
            <option value="CONFIRMED">CONFIRMED</option>
            <option value="DISMISSED">DISMISSED</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="rec-type-filter">
            Match Type
          </label>
          <select
            id="rec-type-filter"
            className="select"
            value={matchTypeFilter}
            onChange={(e) => setMatchTypeFilter(e.target.value)}
          >
            <option value="">All Types</option>
            <option value="DUPLICATE">DUPLICATE</option>
            <option value="TRANSFER">TRANSFER</option>
            <option value="BILL_PAYMENT">BILL_PAYMENT</option>
            <option value="REFUND">REFUND</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="rec-stmt-filter">
            Statement Scope
          </label>
          <select
            id="rec-stmt-filter"
            className="select"
            value={statementFilter}
            onChange={(e) => setStatementFilter(e.target.value)}
          >
            <option value="">All Statements</option>
            {statements.map((stmt) => (
              <option key={stmt.id} value={stmt.id}>
                {stmt.originalFileName}
              </option>
            ))}
          </select>
        </div>
      </div>

      {loading ? (
        <LoadingState message="Loading reconciliation matches..." rows={4} />
      ) : matches.length === 0 ? (
        <EmptyState
          title="No reconciliation matches in this view"
          description="Run reconciliation across statements or switch match status filters."
        />
      ) : (
        <div className="stack-md">
          {matches.map((match) => {
            const p = match.primaryTransaction;
            const s = match.secondaryTransaction;
            return (
              <div key={match.id} className="card stack-md">
                <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                  <div className="row-wrap">
                    <StatusBadge status={match.matchType} />
                    <StatusBadge status={match.status} />
                    <span className="badge badge-neutral mono">
                      Confidence: {match.confidence ?? "—"}
                    </span>
                    {match.matchedAmount ? (
                      <span className="badge badge-info mono">
                        Matched Amount: {formatCurrency(match.matchedAmount, match.currency || p?.currency || s?.currency)}
                      </span>
                    ) : null}
                  </div>
                  <div className="row-wrap">
                    {match.status === "SUGGESTED" ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-success btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() => handleMatchAction(match.id, "confirm")}
                        >
                          <Check size={13} /> Confirm
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() => handleMatchAction(match.id, "dismiss")}
                        >
                          <X size={13} /> Dismiss
                        </button>
                      </>
                    ) : null}
                    {match.status === "CONFIRMED" ? (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={Boolean(busyKey)}
                        onClick={() => handleMatchAction(match.id, "unlink")}
                      >
                        <Unlink size={13} /> Unlink
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="grid-2">
                  <div className="card" style={{ background: "var(--bg-subtle)", padding: 12 }}>
                    <div className="row-wrap" style={{ justifyContent: "space-between", marginBottom: 4 }}>
                      <span style={{ fontSize: 11.5, fontWeight: 700 }}>PRIMARY LEG</span>
                      <StatusBadge status={p?.direction} />
                    </div>
                    <div style={{ fontWeight: 600 }}>{p?.merchant || p?.description || p?.id}</div>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 2 }}>
                      {p?.description}
                    </div>
                    <div className="row-wrap" style={{ justifyContent: "space-between", marginTop: 8 }}>
                      <span className="mono" style={{ fontSize: 12 }}>
                        {formatDate(p?.transactionDate)} ·{" "}
                        {stmtNameMap.get(p?.statementId) || p?.statementId?.slice(0, 8) || "Statement"}
                      </span>
                      <strong className="mono">
                        {formatCurrency(p?.amount, p?.currency)}
                      </strong>
                    </div>
                  </div>

                  <div className="card" style={{ background: "var(--bg-subtle)", padding: 12 }}>
                    <div className="row-wrap" style={{ justifyContent: "space-between", marginBottom: 4 }}>
                      <span style={{ fontSize: 11.5, fontWeight: 700 }}>SECONDARY LEG</span>
                      <StatusBadge status={s?.direction} />
                    </div>
                    <div style={{ fontWeight: 600 }}>{s?.merchant || s?.description || s?.id}</div>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 2 }}>
                      {s?.description}
                    </div>
                    <div className="row-wrap" style={{ justifyContent: "space-between", marginTop: 8 }}>
                      <span className="mono" style={{ fontSize: 12 }}>
                        {formatDate(s?.transactionDate)} ·{" "}
                        {stmtNameMap.get(s?.statementId) || s?.statementId?.slice(0, 8) || "Statement"}
                      </span>
                      <strong className="mono">
                        {formatCurrency(s?.amount, s?.currency)}
                      </strong>
                    </div>
                  </div>
                </div>

                {match.reason ? (
                  <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                    <strong>Reason:</strong> {match.reason}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {/* Manual Match Modal */}
      <Modal
        open={manualOpen}
        title="Create Manual Reconciliation Link"
        onClose={() => setManualOpen(false)}
      >
        <form className="stack-md" onSubmit={handleManualSubmit}>
          <div>
            <label className="field-label" htmlFor="man-type">
              Match Type
            </label>
            <select
              id="man-type"
              className="select"
              value={manualForm.matchType}
              onChange={(e) => setManualForm((p) => ({ ...p, matchType: e.target.value }))}
            >
              <option value="REFUND">REFUND</option>
              <option value="TRANSFER">TRANSFER</option>
              <option value="BILL_PAYMENT">BILL_PAYMENT</option>
              <option value="DUPLICATE">DUPLICATE</option>
            </select>
          </div>

          <div>
            <label className="field-label" htmlFor="man-primary">
              Primary Transaction ID *
            </label>
            <select
              id="man-primary"
              className="select"
              required
              value={manualForm.primaryTransactionId}
              onChange={(e) =>
                setManualForm((p) => ({ ...p, primaryTransactionId: e.target.value }))
              }
            >
              <option value="">Select primary transaction...</option>
              {transactions.map((t) => (
                <option key={t.id} value={t.id}>
                  {formatDate(t.transactionDate)} · {t.direction} ·{" "}
                  {formatCurrency(t.amount, t.currency)} · {t.merchant || t.description}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="field-label" htmlFor="man-secondary">
              Secondary Transaction ID *
            </label>
            <select
              id="man-secondary"
              className="select"
              required
              value={manualForm.secondaryTransactionId}
              onChange={(e) =>
                setManualForm((p) => ({ ...p, secondaryTransactionId: e.target.value }))
              }
            >
              <option value="">Select secondary transaction...</option>
              {transactions.map((t) => (
                <option key={t.id} value={t.id}>
                  {formatDate(t.transactionDate)} · {t.direction} ·{" "}
                  {formatCurrency(t.amount, t.currency)} · {t.merchant || t.description}
                </option>
              ))}
            </select>
          </div>

          <div className="grid-2">
            <div>
              <label className="field-label" htmlFor="man-amount">
                Matched Amount (optional, for partial refunds)
              </label>
              <input
                id="man-amount"
                className="input mono"
                placeholder="e.g. 250.00"
                value={manualForm.matchedAmount}
                onChange={(e) => setManualForm((p) => ({ ...p, matchedAmount: e.target.value }))}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="man-note">
                Note (optional)
              </label>
              <input
                id="man-note"
                className="input"
                value={manualForm.note}
                onChange={(e) => setManualForm((p) => ({ ...p, note: e.target.value }))}
              />
            </div>
          </div>

          <div className="row-wrap" style={{ justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setManualOpen(false)}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busyKey === "manual"}>
              {busyKey === "manual" ? "Linking..." : "Confirm Manual Link"}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
