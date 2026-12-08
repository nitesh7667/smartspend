import { useState } from "react";
import { bulkRecategorizeTransactions } from "../../api/transactions.api.js";
import { Modal } from "../common/Modal.jsx";
import { ErrorBanner } from "../common/FeedbackStates.jsx";

export function BulkRecategorizeModal({
  open,
  selectedIds = [],
  categories = [],
  onClose,
  onCompleted,
}) {
  const [mode, setMode] = useState("manual");
  const [categoryId, setCategoryId] = useState("");
  const [allowManualOverride, setAllowManualOverride] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (mode === "manual" && !categoryId) {
      setError("Select a category for manual bulk recategorization.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const payload = {
        transactionIds: selectedIds,
        mode,
        ...(mode === "manual" ? { categoryId } : {}),
        allowManualOverride,
        ...(note.trim() ? { note: note.trim() } : {}),
      };
      const res = await bulkRecategorizeTransactions(payload);
      onCompleted?.(res);
      onClose?.();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      title={`Bulk Recategorize (${selectedIds.length} Selected)`}
      onClose={onClose}
    >
      <form className="stack-md" onSubmit={handleSubmit}>
        <ErrorBanner error={error} onDismiss={() => setError(null)} />

        <div>
          <label className="field-label" htmlFor="bulk-mode">
            Mode
          </label>
          <select
            id="bulk-mode"
            className="select"
            value={mode}
            onChange={(e) => setMode(e.target.value)}
          >
            <option value="manual">Manual Category Assignment</option>
            <option value="rule_rescan">Rule Engine Rescan</option>
          </select>
        </div>

        {mode === "manual" ? (
          <div>
            <label className="field-label" htmlFor="bulk-category">
              Target Category
            </label>
            <select
              id="bulk-category"
              className="select"
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
            >
              <option value="">Choose category...</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <label className="row-wrap" style={{ cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={allowManualOverride}
            onChange={(e) => setAllowManualOverride(e.target.checked)}
          />
          <span>Override manually locked categories (`allowManualOverride`)</span>
        </label>

        <div>
          <label className="field-label" htmlFor="bulk-note">
            Audit Note (optional)
          </label>
          <input
            id="bulk-note"
            className="input"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>

        <div className="row-wrap" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Applying..." : "Run Bulk Recategorize"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
