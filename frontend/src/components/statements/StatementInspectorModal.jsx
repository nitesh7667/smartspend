import { useEffect, useState } from "react";
import {
  commitStatement,
  getStatementPreview,
  getStatementRawRows,
} from "../../api/statements.api.js";
import { formatCurrency, formatDate } from "../../utils/formatters.js";
import { Modal } from "../common/Modal.jsx";
import { StatusBadge } from "../common/StatusBadge.jsx";
import { ErrorBanner, LoadingState, NoticeBanner } from "../common/FeedbackStates.jsx";
import { Pagination } from "../common/Pagination.jsx";

export function StatementInspectorModal({
  statementId,
  statementName,
  onClose,
  onMutated,
}) {
  const [tab, setTab] = useState("preview");
  const [preview, setPreview] = useState(null);
  const [rawRowsData, setRawRowsData] = useState(null);
  const [rawStatus, setRawStatus] = useState("");
  const [rawPage, setRawPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");

  const loadPreview = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await getStatementPreview(statementId);
      setPreview(data);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  const loadRawRows = async (page = rawPage, status = rawStatus) => {
    setLoading(true);
    setError(null);
    try {
      const data = await getStatementRawRows(statementId, {
        page,
        limit: 20,
        status: status || undefined,
      });
      setRawRowsData(data);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!statementId) return;
    if (tab === "preview") {
      loadPreview();
    } else {
      loadRawRows(rawPage, rawStatus);
    }
  }, [statementId, tab, rawPage, rawStatus]);

  const handleCommitValid = async () => {
    setActionBusy(true);
    setError(null);
    setNotice("");
    try {
      const res = await commitStatement(statementId, {});
      setNotice(
        `Committed statement (${res.statementStatus}). Approved: ${res.counts?.APPROVED ?? 0}, Pending skipped: ${res.skippedPendingIds?.length ?? 0}.`
      );
      await loadPreview();
      onMutated?.();
    } catch (err) {
      setError(err);
    } finally {
      setActionBusy(false);
    }
  };

  if (!statementId) return null;

  return (
    <Modal
      open={Boolean(statementId)}
      title={`Statement Inspector — ${statementName || statementId}`}
      onClose={onClose}
      maxWidth={960}
      footer={
        <>
          {tab === "preview" && preview?.counts?.STAGING > 0 ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={actionBusy}
              onClick={handleCommitValid}
            >
              {actionBusy ? "Committing..." : `Commit ${preview.counts.STAGING} Staged Rows`}
            </button>
          ) : null}
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="stack-md">
        <div className="tabs">
          <button
            type="button"
            className={`tab-btn ${tab === "preview" ? "active" : ""}`}
            onClick={() => setTab("preview")}
          >
            Normalized Preview
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === "raw" ? "active" : ""}`}
            onClick={() => setTab("raw")}
          >
            Immutable Raw Rows
          </button>
        </div>

        <ErrorBanner error={error} onDismiss={() => setError(null)} />
        <NoticeBanner variant="success" message={notice} onDismiss={() => setNotice("")} />

        {loading ? (
          <LoadingState message="Loading statement inspection data..." rows={4} />
        ) : tab === "preview" && preview ? (
          <div className="stack-md">
            <div className="row-wrap">
              <StatusBadge status={preview.statementStatus} />
              <StatusBadge status={preview.normalizationStatus} label={`Norm: ${preview.normalizationStatus}`} />
              <span className="badge badge-info">Raw Rows: {preview.counts?.rawRowTotal ?? 0}</span>
              <span className="badge badge-info">Normalized: {preview.counts?.totalNormalized ?? 0}</span>
              <span className="badge badge-success">Approved: {preview.counts?.APPROVED ?? 0}</span>
              <span className="badge badge-warning">Staging: {preview.counts?.STAGING ?? 0}</span>
              <span className="badge badge-warning">Pending: {preview.counts?.PENDING ?? 0}</span>
              <span className="badge badge-danger">
                Unnormalizable Errors: {preview.counts?.unnormalizableErrorCount ?? 0}
              </span>
            </div>

            {preview.transactions?.length > 0 ? (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Description / Merchant</th>
                      <th>Direction</th>
                      <th className="text-right">Amount</th>
                      <th>Category</th>
                      <th>Review</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.transactions.slice(0, 50).map((txn) => (
                      <tr key={txn.id}>
                        <td className="mono">{formatDate(txn.transactionDate)}</td>
                        <td>
                          <div style={{ fontWeight: 500 }}>{txn.merchant || txn.description}</div>
                          {txn.merchant && txn.description && txn.merchant !== txn.description ? (
                            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                              {txn.description}
                            </div>
                          ) : null}
                        </td>
                        <td>
                          <StatusBadge status={txn.direction} />
                        </td>
                        <td className="text-right mono">
                          {formatCurrency(txn.amount, txn.currency)}
                        </td>
                        <td>{txn.category?.name || "Uncategorized"}</td>
                        <td>
                          <StatusBadge status={txn.reviewStatus} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="alert alert-info">
                No normalized transactions yet. Run Extract then Normalize from the pipeline actions.
              </div>
            )}

            {preview.unnormalizableErrorRows?.length > 0 ? (
              <div className="stack-sm">
                <strong style={{ color: "var(--expense)" }}>
                  Unnormalizable Raw Rows ({preview.unnormalizableErrorRows.length})
                </strong>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Row #</th>
                        <th>Status</th>
                        <th>Issues</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.unnormalizableErrorRows.map((row) => (
                        <tr key={row.id || row.rowNumber}>
                          <td className="mono">{row.rowNumber}</td>
                          <td>
                            <StatusBadge status={row.parseStatus} />
                          </td>
                          <td style={{ fontSize: 12 }}>
                            {JSON.stringify(row.validationErrors || row.rawData)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </div>
        ) : tab === "raw" && rawRowsData ? (
          <div className="stack-md">
            <div className="row-wrap" style={{ justifyContent: "space-between" }}>
              <div style={{ width: 220 }}>
                <label className="field-label" htmlFor="raw-status-filter">
                  Filter Parse Status
                </label>
                <select
                  id="raw-status-filter"
                  className="select"
                  value={rawStatus}
                  onChange={(e) => {
                    setRawStatus(e.target.value);
                    setRawPage(1);
                  }}
                >
                  <option value="">All raw row statuses</option>
                  <option value="VALID">VALID</option>
                  <option value="WARNING">WARNING</option>
                  <option value="ERROR">ERROR</option>
                  <option value="SKIPPED_SUMMARY">SKIPPED_SUMMARY</option>
                </select>
              </div>
            </div>

            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Row #</th>
                    <th>Sheet</th>
                    <th>Status</th>
                    <th>Raw Payload</th>
                  </tr>
                </thead>
                <tbody>
                  {(rawRowsData.rows || []).map((row) => (
                    <tr key={row.id}>
                      <td className="mono">{row.rowNumber}</td>
                      <td className="mono">{row.sheetName || "—"}</td>
                      <td>
                        <StatusBadge status={row.parseStatus} />
                      </td>
                      <td className="mono" style={{ fontSize: 11.5, maxWidth: 520, wordBreak: "break-word" }}>
                        {JSON.stringify(row.rawData)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Pagination
              pagination={rawRowsData.pagination}
              onPageChange={(nextPage) => setRawPage(nextPage)}
            />
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
