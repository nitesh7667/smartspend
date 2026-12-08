import { useEffect, useState } from "react";
import {
  assignTransactionCategory,
  getTransaction,
  updateTransaction,
} from "../../api/transactions.api.js";
import { formatCurrency, formatDate, formatDateTime } from "../../utils/formatters.js";
import { Drawer } from "../common/Modal.jsx";
import { StatusBadge } from "../common/StatusBadge.jsx";
import { ErrorBanner, LoadingState, NoticeBanner } from "../common/FeedbackStates.jsx";

export function TransactionDrawer({
  transactionId,
  categories = [],
  onClose,
  onUpdated,
}) {
  const [detail, setDetail] = useState(null);
  const [tab, setTab] = useState("details");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");

  // Safe metadata form (strictly allowed fields only)
  const [metaForm, setMetaForm] = useState({
    merchant: "",
    notes: "",
    currency: "",
    transactionDate: "",
    reviewStatus: "STAGING",
    reason: "",
  });

  // Category + optional rule learning form
  const [catForm, setCatForm] = useState({
    categoryId: "",
    allowManualOverride: false,
    note: "",
    createRule: false,
    rulePattern: "",
    ruleMatchType: "CONTAINS",
    ruleFieldTarget: "both",
    ruleDirection: "",
    rulePriority: 50,
  });
  const [lockConflict, setLockConflict] = useState(false);

  const loadDetail = async () => {
    if (!transactionId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await getTransaction(transactionId);
      setDetail(res);
      const txn = res.transaction;
      setMetaForm({
        merchant: txn.merchant || "",
        notes: txn.notes || "",
        currency: txn.currency || "",
        transactionDate: txn.transactionDate ? formatDate(txn.transactionDate) : "",
        reviewStatus:
          txn.reviewStatus === "APPROVED" || txn.reviewStatus === "REJECTED"
            ? txn.reviewStatus
            : "STAGING",
        reason: "",
      });
      setCatForm((prev) => ({
        ...prev,
        categoryId: txn.categoryId || "",
        allowManualOverride: false,
        rulePattern: txn.merchant || txn.description || "",
      }));
      setLockConflict(false);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (transactionId) {
      setTab("details");
      setNotice("");
      loadDetail();
    }
  }, [transactionId]);

  const handleSaveMetadata = async (e) => {
    e.preventDefault();
    if (!detail?.transaction) return;
    setSaving(true);
    setError(null);
    setNotice("");
    try {
      const currentTxn = detail.transaction;
      const payload = {
        merchant: metaForm.merchant.trim() || null,
        notes: metaForm.notes.trim() || null,
        // Existing resolved currency/date are immutable on backend; only send when unresolved
        ...(currentTxn.currency === null && metaForm.currency.trim()
          ? { currency: metaForm.currency.trim().toUpperCase() }
          : {}),
        ...(currentTxn.transactionDate === null && metaForm.transactionDate
          ? { transactionDate: metaForm.transactionDate }
          : {}),
        ...(metaForm.reviewStatus === "STAGING" && currentTxn.reviewStatus === "PENDING"
          ? {}
          : { reviewStatus: metaForm.reviewStatus }),
        ...(metaForm.reason.trim() ? { reason: metaForm.reason.trim() } : {}),
      };
      const res = await updateTransaction(transactionId, payload);
      setNotice(
        res.idempotent
          ? "No metadata changes detected (idempotent)."
          : "Saved safe metadata edits and appended edit audit entry."
      );
      await loadDetail();
      onUpdated?.();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveCategory = async (e) => {
    e.preventDefault();
    if (!catForm.categoryId) {
      setError("Please select a category.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice("");
    try {
      const body = {
        categoryId: catForm.categoryId,
        allowManualOverride: catForm.allowManualOverride,
        ...(catForm.note.trim() ? { note: catForm.note.trim() } : {}),
        createRule: catForm.createRule,
        ...(catForm.createRule
          ? {
              rulePattern: catForm.rulePattern.trim(),
              ruleMatchType: catForm.ruleMatchType,
              ruleFieldTarget: catForm.ruleFieldTarget,
              ...(catForm.ruleDirection ? { ruleDirection: catForm.ruleDirection } : {}),
              rulePriority: Number(catForm.rulePriority) || 50,
            }
          : {}),
      };
      const res = await assignTransactionCategory(transactionId, body);
      setNotice(
        res.learnedRule
          ? `Category updated and learned rule "${res.learnedRule.pattern}" created.`
          : "Category updated and categorization audit logged."
      );
      await loadDetail();
      onUpdated?.();
    } catch (err) {
      if (err?.code === "MANUAL_CATEGORY_LOCKED" || err?.status === 409) {
        setLockConflict(true);
      }
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const txn = detail?.transaction;
  const audits = detail?.audits;

  return (
    <Drawer
      open={Boolean(transactionId)}
      title={txn ? `Transaction — ${txn.merchant || txn.description}` : "Transaction Details"}
      onClose={onClose}
      maxWidth={680}
    >
      <div className="stack-md">
        <div className="tabs">
          {[
            { id: "details", label: "Details & Edit" },
            { id: "category", label: "Category & Rule" },
            { id: "raw", label: "Raw & Source" },
            { id: "audits", label: "Audit Trail" },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              className={`tab-btn ${tab === item.id ? "active" : ""}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <ErrorBanner error={error} onDismiss={() => setError(null)} />
        <NoticeBanner variant="success" message={notice} onDismiss={() => setNotice("")} />

        {loading || !txn ? (
          <LoadingState message="Loading transaction details..." rows={4} />
        ) : tab === "details" ? (
          <div className="stack-md">
            <div className="card" style={{ background: "var(--bg-subtle)" }}>
              <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                <div>
                  <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                    Immutable Ledger Amount & Direction
                  </div>
                  <div className="mono" style={{ fontSize: 20, fontWeight: 700 }}>
                    {formatCurrency(txn.amount, txn.currency)}
                  </div>
                </div>
                <div className="row-wrap">
                  <StatusBadge status={txn.direction} />
                  <StatusBadge status={txn.reviewStatus} />
                  <StatusBadge status={txn.reconciliationStatus} />
                  {txn.isExcludedFromSpend ? (
                    <span className="badge badge-danger">Excluded from Spend</span>
                  ) : null}
                </div>
              </div>
              <div style={{ fontSize: 12.5, marginTop: 8, color: "var(--text-secondary)" }}>
                <strong>Raw Description:</strong> {txn.description}
              </div>
              <div style={{ fontSize: 12, marginTop: 4, color: "var(--text-muted)" }}>
                Account: {txn.account?.name || "Unlinked"} · Statement:{" "}
                {txn.statement?.originalFileName || txn.statementId} · Method:{" "}
                {txn.paymentMethod || "—"}
              </div>
            </div>

            <form className="stack-md" onSubmit={handleSaveMetadata}>
              <div className="grid-2">
                <div>
                  <label className="field-label" htmlFor="txn-edit-merchant">
                    Merchant
                  </label>
                  <input
                    id="txn-edit-merchant"
                    className="input"
                    value={metaForm.merchant}
                    onChange={(e) => setMetaForm((p) => ({ ...p, merchant: e.target.value }))}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="txn-edit-currency">
                    Currency {txn.currency ? "(Locked once resolved)" : "(Unresolved — editable)"}
                  </label>
                  <input
                    id="txn-edit-currency"
                    className="input mono"
                    maxLength={3}
                    disabled={Boolean(txn.currency)}
                    value={metaForm.currency}
                    onChange={(e) =>
                      setMetaForm((p) => ({ ...p, currency: e.target.value.toUpperCase() }))
                    }
                  />
                </div>
              </div>

              <div className="grid-2">
                <div>
                  <label className="field-label" htmlFor="txn-edit-date">
                    Transaction Date{" "}
                    {txn.transactionDate ? "(Locked once resolved)" : "(Unresolved — editable)"}
                  </label>
                  <input
                    id="txn-edit-date"
                    type="date"
                    className="input"
                    disabled={Boolean(txn.transactionDate)}
                    value={metaForm.transactionDate}
                    onChange={(e) =>
                      setMetaForm((p) => ({ ...p, transactionDate: e.target.value }))
                    }
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="txn-edit-review">
                    Review Status
                  </label>
                  <select
                    id="txn-edit-review"
                    className="select"
                    value={metaForm.reviewStatus}
                    onChange={(e) => setMetaForm((p) => ({ ...p, reviewStatus: e.target.value }))}
                  >
                    <option value="STAGING">STAGING</option>
                    <option value="APPROVED">APPROVED</option>
                    <option value="REJECTED">REJECTED</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="field-label" htmlFor="txn-edit-notes">
                  Notes
                </label>
                <textarea
                  id="txn-edit-notes"
                  className="textarea"
                  rows={2}
                  value={metaForm.notes}
                  onChange={(e) => setMetaForm((p) => ({ ...p, notes: e.target.value }))}
                />
              </div>

              <div>
                <label className="field-label" htmlFor="txn-edit-reason">
                  Audit Reason (optional)
                </label>
                <input
                  id="txn-edit-reason"
                  className="input"
                  placeholder="Why are you making this metadata update?"
                  value={metaForm.reason}
                  onChange={(e) => setMetaForm((p) => ({ ...p, reason: e.target.value }))}
                />
              </div>

              <div className="row-wrap" style={{ justifyContent: "flex-end" }}>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? "Saving..." : "Save Safe Metadata"}
                </button>
              </div>
            </form>
          </div>
        ) : tab === "category" ? (
          <form className="stack-md" onSubmit={handleSaveCategory}>
            <div className="row-wrap">
              <span>
                Current Category: <strong>{txn.category?.name || "Uncategorized"}</strong>
              </span>
              <span className="badge badge-neutral">
                Source: {txn.categorizationSource || "NONE"}
              </span>
              {txn.isCategoryManual ? (
                <span className="badge badge-warning">Manual Lock Enabled</span>
              ) : null}
            </div>

            {lockConflict ? (
              <div className="alert alert-warning">
                This transaction has a manual category lock. Check &ldquo;Allow Manual
                Override&rdquo; below to authorize replacing the manual category.
              </div>
            ) : null}

            <div>
              <label className="field-label" htmlFor="txn-cat-select">
                Category *
              </label>
              <select
                id="txn-cat-select"
                className="select"
                value={catForm.categoryId}
                onChange={(e) => setCatForm((p) => ({ ...p, categoryId: e.target.value }))}
              >
                <option value="">Select category...</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </select>
            </div>

            <label className="row-wrap" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={catForm.allowManualOverride}
                onChange={(e) =>
                  setCatForm((p) => ({ ...p, allowManualOverride: e.target.checked }))
                }
              />
              <span>Allow Manual Category Override (`allowManualOverride`)</span>
            </label>

            <div>
              <label className="field-label" htmlFor="txn-cat-note">
                Audit Note (optional)
              </label>
              <input
                id="txn-cat-note"
                className="input"
                value={catForm.note}
                onChange={(e) => setCatForm((p) => ({ ...p, note: e.target.value }))}
              />
            </div>

            <div className="card stack-sm" style={{ background: "var(--bg-subtle)" }}>
              <label className="row-wrap" style={{ cursor: "pointer", fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={catForm.createRule}
                  onChange={(e) => setCatForm((p) => ({ ...p, createRule: e.target.checked }))}
                />
                <span>Also create a USER_LEARNED rule from this transaction</span>
              </label>

              {catForm.createRule ? (
                <div className="stack-sm" style={{ marginTop: 8 }}>
                  <div>
                    <label className="field-label">Pattern</label>
                    <input
                      className="input"
                      required
                      value={catForm.rulePattern}
                      onChange={(e) => setCatForm((p) => ({ ...p, rulePattern: e.target.value }))}
                    />
                  </div>
                  <div className="grid-3">
                    <div>
                      <label className="field-label">Match Type</label>
                      <select
                        className="select"
                        value={catForm.ruleMatchType}
                        onChange={(e) =>
                          setCatForm((p) => ({ ...p, ruleMatchType: e.target.value }))
                        }
                      >
                        <option value="EXACT">EXACT</option>
                        <option value="CONTAINS">CONTAINS</option>
                        <option value="STARTS_WITH">STARTS_WITH</option>
                        <option value="REGEX">REGEX</option>
                      </select>
                    </div>
                    <div>
                      <label className="field-label">Field Target</label>
                      <select
                        className="select"
                        value={catForm.ruleFieldTarget}
                        onChange={(e) =>
                          setCatForm((p) => ({ ...p, ruleFieldTarget: e.target.value }))
                        }
                      >
                        <option value="both">both</option>
                        <option value="merchant">merchant</option>
                        <option value="description">description</option>
                      </select>
                    </div>
                    <div>
                      <label className="field-label">Priority</label>
                      <input
                        type="number"
                        className="input"
                        min={1}
                        max={1000}
                        value={catForm.rulePriority}
                        onChange={(e) =>
                          setCatForm((p) => ({ ...p, rulePriority: e.target.value }))
                        }
                      />
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="row-wrap" style={{ justifyContent: "flex-end" }}>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? "Applying..." : "Update Category"}
              </button>
            </div>
          </form>
        ) : tab === "raw" ? (
          <div className="stack-md">
            <div>
              <strong>Source Statement</strong>
              <pre
                className="mono"
                style={{
                  background: "var(--bg-subtle)",
                  padding: 12,
                  borderRadius: 6,
                  fontSize: 12,
                  overflowX: "auto",
                }}
              >
                {JSON.stringify(txn.statement || {}, null, 2)}
              </pre>
            </div>
            <div>
              <strong>Immutable Raw Extracted Row</strong>
              <pre
                className="mono"
                style={{
                  background: "var(--bg-subtle)",
                  padding: 12,
                  borderRadius: 6,
                  fontSize: 12,
                  overflowX: "auto",
                }}
              >
                {JSON.stringify(txn.rawRow || {}, null, 2)}
              </pre>
            </div>
          </div>
        ) : (
          <div className="stack-md">
            <div>
              <strong>Edit Audit Log ({audits?.editAudits?.length ?? 0})</strong>
              {!audits?.editAudits?.length ? (
                <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                  No metadata edits logged.
                </div>
              ) : (
                <div className="stack-sm" style={{ marginTop: 6 }}>
                  {audits.editAudits.map((log) => (
                    <div key={log.id} className="card" style={{ padding: 10 }}>
                      <div className="row-wrap" style={{ justifyContent: "space-between", fontSize: 12 }}>
                        <strong>{log.triggeredBy || "edit"}</strong>
                        <span className="mono">{formatDateTime(log.createdAt)}</span>
                      </div>
                      {Array.isArray(log.changes) ? (
                        <div className="stack-sm" style={{ marginTop: 4 }}>
                          {log.changes.map((chg, idx) => (
                            <div key={`${log.id}-${idx}`} className="mono" style={{ fontSize: 12 }}>
                              <strong>{chg.field}:</strong>{" "}
                              {chg.previousValue === null ? "null" : String(chg.previousValue)} →{" "}
                              {chg.newValue === null ? "null" : String(chg.newValue)}
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {log.reason ? (
                        <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 4 }}>
                          Reason: {log.reason}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <strong>Categorization Audit Log ({audits?.categorizationAudits?.length ?? 0})</strong>
              {!audits?.categorizationAudits?.length ? (
                <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                  No categorization audits.
                </div>
              ) : (
                <div className="stack-sm" style={{ marginTop: 6 }}>
                  {audits.categorizationAudits.map((log) => (
                    <div key={log.id} className="card" style={{ padding: 10 }}>
                      <div className="row-wrap" style={{ justifyContent: "space-between", fontSize: 12 }}>
                        <div className="row-wrap" style={{ gap: 6 }}>
                          <StatusBadge status={log.source || "RULE"} />
                          <span style={{ color: "var(--text-secondary)" }}>
                            {log.triggeredBy}
                          </span>
                        </div>
                        <span className="mono">{formatDateTime(log.createdAt)}</span>
                      </div>
                      <div style={{ fontSize: 12, marginTop: 4 }}>
                        {log.previousCategoryName || log.previousCategoryId || "Uncategorized"} →{" "}
                        <strong>{log.newCategoryName || log.newCategoryId || "Uncategorized"}</strong>
                        {log.appliedRulePattern ? (
                          <span className="mono" style={{ marginLeft: 8, color: "var(--text-muted)" }}>
                            (rule: {log.appliedRulePattern})
                          </span>
                        ) : null}
                      </div>
                      {log.reason ? (
                        <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                          {log.reason}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <strong>Reconciliation Audit Log ({audits?.reconciliationAudits?.length ?? 0})</strong>
              {!audits?.reconciliationAudits?.length ? (
                <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                  No reconciliation audits.
                </div>
              ) : (
                <div className="stack-sm" style={{ marginTop: 6 }}>
                  {audits.reconciliationAudits.map((log) => (
                    <div key={log.id} className="card" style={{ padding: 10 }}>
                      <div className="row-wrap" style={{ justifyContent: "space-between", fontSize: 12 }}>
                        <div className="row-wrap" style={{ gap: 6 }}>
                          <StatusBadge status={log.matchType} />
                          <span style={{ color: "var(--text-secondary)" }}>
                            {log.triggeredBy}
                          </span>
                        </div>
                        <span className="mono">{formatDateTime(log.createdAt)}</span>
                      </div>
                      <div style={{ fontSize: 12, marginTop: 4 }}>
                        Match: {log.previousMatchState || "NONE"} →{" "}
                        <strong>{log.newMatchState || "—"}</strong> · Txn:{" "}
                        {log.previousTxnStatus} → <strong>{log.newTxnStatus}</strong>
                        {log.matchedAmount ? ` · Amount: ${log.matchedAmount}` : ""}
                      </div>
                      {log.reason ? (
                        <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                          {log.reason}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
