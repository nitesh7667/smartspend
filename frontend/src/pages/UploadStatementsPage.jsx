import { useEffect, useRef, useState } from "react";
import { FileUp, Play, RefreshCw, Search } from "lucide-react";
import {
  categorizeBatch,
  extractBatch,
  listUploadBatches,
  normalizeBatch,
  reconcileBatch,
  uploadStatements,
} from "../api/uploads.api.js";
import {
  categorizeStatement,
  commitStatement,
  extractStatement,
  listStatements,
  normalizeStatement,
  reconcileStatement,
} from "../api/statements.api.js";
import { listAccounts } from "../api/accounts.api.js";
import { formatAccountOptionLabel, formatDateTime } from "../utils/formatters.js";
import { StatusBadge } from "../components/common/StatusBadge.jsx";
import {
  EmptyState,
  ErrorBanner,
  LoadingState,
  NoticeBanner,
} from "../components/common/FeedbackStates.jsx";
import { Pagination } from "../components/common/Pagination.jsx";
import { StatementInspectorModal } from "../components/statements/StatementInspectorModal.jsx";

export function UploadStatementsPage() {
  const fileInputRef = useRef(null);
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [label, setLabel] = useState("");
  const [statementType, setStatementType] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadReport, setUploadReport] = useState(null);

  const [batchesData, setBatchesData] = useState(null);
  const [statementsData, setStatementsData] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState("");
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");

  const [filters, setFilters] = useState({
    batchId: "",
    status: "",
    fileFormat: "",
    statementType: "",
    accountId: "",
    page: 1,
    limit: 20,
  });

  const [dateFormatHint, setDateFormatHint] = useState("");
  const [defaultCurrency, setDefaultCurrency] = useState("");
  const [inspectorTarget, setInspectorTarget] = useState(null);

  const loadAll = async (activeFilters = filters) => {
    setLoading(true);
    setError(null);
    try {
      const [batchesRes, statementsRes, accountsRes] = await Promise.all([
        listUploadBatches({ page: 1, limit: 15 }),
        listStatements(activeFilters),
        listAccounts(),
      ]);
      setBatchesData(batchesRes);
      setStatementsData(statementsRes);
      setAccounts(accountsRes?.accounts || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll(filters);
  }, [filters]);

  const handleUploadSubmit = async (e) => {
    e.preventDefault();
    if (!selectedFiles.length) {
      setError("Please select at least one CSV, XLS, XLSX, or PDF file.");
      return;
    }

    setUploading(true);
    setError(null);
    setNotice("");
    setUploadReport(null);
    try {
      const res = await uploadStatements({
        files: selectedFiles,
        label: label.trim() || undefined,
        statementType: statementType || undefined,
      });
      setUploadReport(res);
      setNotice(
        `Registered ${res.registeredCount} file(s) in batch ${res.batchId}${
          res.duplicateCount ? ` (${res.duplicateCount} duplicate skipped)` : ""
        }.`
      );
      setSelectedFiles([]);
      setLabel("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      await loadAll(filters);
    } catch (err) {
      if (err?.code === "DUPLICATE_FILE" && err?.data) {
        setUploadReport(err.data);
        setNotice("All selected files matched previously uploaded SHA-256 hashes.");
      } else {
        setError(err);
      }
    } finally {
      setUploading(false);
    }
  };

  const runAction = async (key, fn, successMessage) => {
    setBusyKey(key);
    setError(null);
    setNotice("");
    try {
      const res = await fn();
      setNotice(typeof successMessage === "function" ? successMessage(res) : successMessage);
      await loadAll(filters);
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey("");
    }
  };

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Upload & Statements Pipeline</h2>
          <p className="page-subtitle">
            Upload CSV, Excel (.xls/.xlsx), or PDF statements, inspect SHA-256 duplicates, and drive
            Extract → Normalize → Categorize → Commit → Reconcile deterministically.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => loadAll(filters)}
          disabled={loading}
        >
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <NoticeBanner variant="success" message={notice} onDismiss={() => setNotice("")} />

      <div className="grid-2">
        <form className="card stack-md" onSubmit={handleUploadSubmit}>
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h3 className="card-title">Upload Statements</h3>
            <span className="badge badge-info">Max 10 files · 10 MB each</span>
          </div>

          <div
            className="dropzone"
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                fileInputRef.current?.click();
              }
            }}
          >
            <FileUp size={24} style={{ color: "var(--accent)", marginBottom: 6 }} />
            <div style={{ fontWeight: 600 }}>
              {selectedFiles.length
                ? `${selectedFiles.length} file(s) selected`
                : "Click to choose CSV, XLS, XLSX, or PDF files"}
            </div>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
              {selectedFiles.length
                ? selectedFiles.map((f) => f.name).join(", ")
                : "Content hashes are verified server-side for duplicate protection."}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".csv,.xls,.xlsx,.pdf"
              style={{ display: "none" }}
              onChange={(e) => setSelectedFiles(Array.from(e.target.files || []))}
            />
          </div>

          <div className="grid-2">
            <div>
              <label className="field-label" htmlFor="upload-batch-label">
                Batch Label (optional)
              </label>
              <input
                id="upload-batch-label"
                className="input"
                placeholder="e.g. Q1 Statements"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="upload-stmt-type">
                Statement Type Override
              </label>
              <select
                id="upload-stmt-type"
                className="select"
                value={statementType}
                onChange={(e) => setStatementType(e.target.value)}
              >
                <option value="">Auto-detect during extraction</option>
                <option value="BANK_STATEMENT">BANK_STATEMENT</option>
                <option value="CREDIT_CARD_STATEMENT">CREDIT_CARD_STATEMENT</option>
                <option value="PAYMENT_EXPORT">PAYMENT_EXPORT</option>
              </select>
            </div>
          </div>

          <div className="row-wrap" style={{ justifyContent: "flex-end" }}>
            <button type="submit" className="btn btn-primary" disabled={uploading}>
              <FileUp size={15} /> {uploading ? "Uploading..." : "Upload Batch"}
            </button>
          </div>
        </form>

        <div className="card stack-md">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h3 className="card-title">Normalization Hints & Upload Report</h3>
          </div>
          <div className="grid-2">
            <div>
              <label className="field-label" htmlFor="norm-date-hint">
                Date Format Hint (optional)
              </label>
              <select
                id="norm-date-hint"
                className="select"
                value={dateFormatHint}
                onChange={(e) => setDateFormatHint(e.target.value)}
              >
                <option value="">Auto-detect</option>
                <option value="DD/MM/YYYY">DD/MM/YYYY (DMY)</option>
                <option value="MM/DD/YYYY">MM/DD/YYYY (MDY)</option>
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="norm-currency-hint">
                Default Currency (optional)
              </label>
              <input
                id="norm-currency-hint"
                className="input mono"
                maxLength={8}
                placeholder="e.g. INR or USD"
                value={defaultCurrency}
                onChange={(e) => setDefaultCurrency(e.target.value.toUpperCase())}
              />
            </div>
          </div>

          {uploadReport ? (
            <div className="stack-sm">
              <div style={{ fontWeight: 600, fontSize: 13 }}>
                Latest Upload Outcome ({uploadReport.registeredCount} registered,{" "}
                {uploadReport.duplicateCount} duplicate)
              </div>
              <div className="stack-sm">
                {(uploadReport.files || []).map((file, idx) => (
                  <div
                    key={`${file.originalFileName}-${idx}`}
                    className="row-wrap"
                    style={{
                      justifyContent: "space-between",
                      padding: "6px 10px",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "var(--radius-sm)",
                    }}
                  >
                    <div>
                      <strong style={{ fontSize: 12.5 }}>{file.originalFileName}</strong>
                      <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        {file.message || file.status}
                      </div>
                    </div>
                    <div className="row-wrap">
                      <StatusBadge
                        status={file.status === "duplicate" ? "DUPLICATE_SKIPPED" : "VALID"}
                      />
                      {file.existingStatementId ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() =>
                            setInspectorTarget({
                              id: file.existingStatementId,
                              name: file.originalFileName,
                            })
                          }
                        >
                          Inspect Existing
                        </button>
                      ) : null}
                      {file.existingBatchId ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() =>
                            setFilters((prev) => ({
                              ...prev,
                              batchId: file.existingBatchId,
                              page: 1,
                            }))
                          }
                        >
                          Filter Batch
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
              Hints apply when running Normalize on batches or individual statements. Duplicate
              uploads will appear here with direct links to the existing statement and batch.
            </div>
          )}
        </div>
      </div>

      {/* Recent Batches */}
      <div className="card stack-md">
        <div className="card-header" style={{ marginBottom: 0 }}>
          <h3 className="card-title">Import Batches</h3>
          {filters.batchId ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setFilters((prev) => ({ ...prev, batchId: "", page: 1 }))}
            >
              Clear Batch Filter
            </button>
          ) : null}
        </div>

        {loading && !batchesData ? (
          <LoadingState message="Loading import batches..." rows={3} />
        ) : !batchesData?.batches?.length ? (
          <EmptyState
            title="No upload batches yet"
            description="Upload one or more bank, credit card, or payment statements above to start."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Batch</th>
                  <th>Status</th>
                  <th className="text-right">Files</th>
                  <th className="text-right">Rows (Valid / Err)</th>
                  <th>Created</th>
                  <th>Pipeline Actions</th>
                </tr>
              </thead>
              <tbody>
                {batchesData.batches.map((batch) => (
                  <tr key={batch.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{batch.label || "Untitled Batch"}</div>
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {batch.id}
                      </div>
                    </td>
                    <td>
                      <StatusBadge status={batch.status} />
                    </td>
                    <td className="text-right mono">
                      {batch.processedFiles}/{batch.totalFiles}
                    </td>
                    <td className="text-right mono">
                      {batch.totalRows} ({batch.validRows} / {batch.errorRows})
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {formatDateTime(batch.createdAt)}
                    </td>
                    <td>
                      <div className="row-wrap">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            runAction(
                              `b-ext-${batch.id}`,
                              () => extractBatch(batch.id),
                              `Batch ${batch.label || batch.id} extracted.`
                            )
                          }
                        >
                          <Play size={12} /> Extract
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            runAction(
                              `b-norm-${batch.id}`,
                              () =>
                                normalizeBatch(batch.id, {
                                  dateFormatHint: dateFormatHint || undefined,
                                  defaultCurrency: defaultCurrency || undefined,
                                }),
                              `Batch ${batch.label || batch.id} normalized.`
                            )
                          }
                        >
                          Normalize
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            runAction(
                              `b-cat-${batch.id}`,
                              () => categorizeBatch(batch.id, {}),
                              `Batch ${batch.label || batch.id} categorized.`
                            )
                          }
                        >
                          Categorize
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            runAction(
                              `b-rec-${batch.id}`,
                              () => reconcileBatch(batch.id, { autoConfirm: true }),
                              `Batch ${batch.label || batch.id} reconciled.`
                            )
                          }
                        >
                          Reconcile
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() =>
                            setFilters((prev) => ({
                              ...prev,
                              batchId: batch.id,
                              page: 1,
                            }))
                          }
                        >
                          View Statements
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

      {/* Statements Filter + Table */}
      <div className="card stack-md">
        <div className="card-header" style={{ marginBottom: 0 }}>
          <h3 className="card-title">Statements</h3>
          <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
            Run statement-level steps or inspect raw rows & staging preview
          </span>
        </div>

        <div className="filter-bar">
          <div>
            <label className="field-label" htmlFor="stmt-status-filter">
              Status
            </label>
            <select
              id="stmt-status-filter"
              className="select"
              value={filters.status}
              onChange={(e) =>
                setFilters((prev) => ({ ...prev, status: e.target.value, page: 1 }))
              }
            >
              <option value="">All Statuses</option>
              <option value="PENDING">PENDING (Uploaded)</option>
              <option value="PROCESSING">PROCESSING</option>
              <option value="PREVIEW_READY">PREVIEW_READY (Extracted / Normalized)</option>
              <option value="COMMITTED">COMMITTED</option>
              <option value="FAILED">FAILED</option>
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="stmt-format-filter">
              Format
            </label>
            <select
              id="stmt-format-filter"
              className="select"
              value={filters.fileFormat}
              onChange={(e) =>
                setFilters((prev) => ({ ...prev, fileFormat: e.target.value, page: 1 }))
              }
            >
              <option value="">All Formats</option>
              <option value="CSV">CSV</option>
              <option value="XLS">XLS</option>
              <option value="XLSX">XLSX</option>
              <option value="PDF">PDF</option>
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="stmt-type-filter">
              Statement Type
            </label>
            <select
              id="stmt-type-filter"
              className="select"
              value={filters.statementType}
              onChange={(e) =>
                setFilters((prev) => ({ ...prev, statementType: e.target.value, page: 1 }))
              }
            >
              <option value="">All Types</option>
              <option value="BANK_STATEMENT">BANK_STATEMENT</option>
              <option value="CREDIT_CARD_STATEMENT">CREDIT_CARD_STATEMENT</option>
              <option value="PAYMENT_EXPORT">PAYMENT_EXPORT</option>
              <option value="UNKNOWN">UNKNOWN</option>
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="stmt-account-filter">
              Linked Account
            </label>
            <select
              id="stmt-account-filter"
              className="select"
              value={filters.accountId}
              onChange={(e) =>
                setFilters((prev) => ({ ...prev, accountId: e.target.value, page: 1 }))
              }
            >
              <option value="">All Accounts</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {formatAccountOptionLabel(acc)}
                </option>
              ))}
            </select>
          </div>
        </div>

        {loading && !statementsData ? (
          <LoadingState message="Loading statements..." rows={4} />
        ) : !statementsData?.statements?.length ? (
          <EmptyState
            title="No matching statements"
            description="Adjust statement filters or upload new statement files above."
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>File & Type</th>
                    <th>Account</th>
                    <th>Status</th>
                    <th className="text-right">Raw / Parsed / Err</th>
                    <th className="text-right">Txns</th>
                    <th>Pipeline Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {statementsData.statements.map((stmt) => (
                    <tr key={stmt.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{stmt.originalFileName}</div>
                        <div className="row-wrap" style={{ gap: 6, marginTop: 4 }}>
                          <span className="badge badge-neutral">{stmt.fileFormat}</span>
                          <span className="badge badge-info">{stmt.statementType}</span>
                          {stmt.detectedProfile ? (
                            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {stmt.detectedProfile}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        {stmt.account ? (
                          <div>
                            <div style={{ fontWeight: 500 }}>{stmt.account.name}</div>
                            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                              {stmt.account.accountType}
                              {stmt.account.currency ? ` · ${stmt.account.currency}` : ""}
                            </div>
                          </div>
                        ) : (
                          <span style={{ color: "var(--text-muted)" }}>Unlinked</span>
                        )}
                      </td>
                      <td>
                        <StatusBadge status={stmt.processingStatus} />
                      </td>
                      <td className="text-right mono">
                        {stmt.rawRowCount ?? stmt.totalRows} / {stmt.parsedRows} / {stmt.errorRows}
                      </td>
                      <td className="text-right mono">{stmt.transactionCount ?? 0}</td>
                      <td>
                        <div className="row-wrap">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              runAction(
                                `s-ext-${stmt.id}`,
                                () => extractStatement(stmt.id),
                                `Extracted ${stmt.originalFileName}.`
                              )
                            }
                          >
                            Extract
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              runAction(
                                `s-norm-${stmt.id}`,
                                () =>
                                  normalizeStatement(stmt.id, {
                                    dateFormatHint: dateFormatHint || undefined,
                                    defaultCurrency: defaultCurrency || undefined,
                                  }),
                                `Normalized ${stmt.originalFileName}.`
                              )
                            }
                          >
                            Normalize
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              runAction(
                                `s-cat-${stmt.id}`,
                                () => categorizeStatement(stmt.id, {}),
                                (res) =>
                                  `Categorized ${stmt.originalFileName}: ${res?.categorizedCount ?? 0} tagged.`
                              )
                            }
                          >
                            Categorize
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              runAction(
                                `s-com-${stmt.id}`,
                                () => commitStatement(stmt.id, {}),
                                (res) =>
                                  `Committed ${stmt.originalFileName} (${res?.statementStatus}).`
                              )
                            }
                          >
                            Commit
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              runAction(
                                `s-rec-${stmt.id}`,
                                () => reconcileStatement(stmt.id, { autoConfirm: true }),
                                `Reconciled ${stmt.originalFileName}.`
                              )
                            }
                          >
                            Reconcile
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() =>
                              setInspectorTarget({
                                id: stmt.id,
                                name: stmt.originalFileName,
                              })
                            }
                          >
                            <Search size={12} /> Inspect
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Pagination
              pagination={statementsData.pagination}
              onPageChange={(nextPage) =>
                setFilters((prev) => ({ ...prev, page: nextPage }))
              }
            />
          </>
        )}
      </div>

      <StatementInspectorModal
        statementId={inspectorTarget?.id}
        statementName={inspectorTarget?.name}
        onClose={() => setInspectorTarget(null)}
        onMutated={() => loadAll(filters)}
      />
    </div>
  );
}
