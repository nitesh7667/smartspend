import { useEffect, useState } from "react";
import { Building2, Edit2, Link2, Plus } from "lucide-react";
import {
  assignStatementToAccount,
  createAccount,
  listAccounts,
  updateAccount,
} from "../api/accounts.api.js";
import { listStatements } from "../api/statements.api.js";
import {
  EmptyState,
  ErrorBanner,
  LoadingState,
  NoticeBanner,
} from "../components/common/FeedbackStates.jsx";
import { Modal } from "../components/common/Modal.jsx";
import { StatusBadge } from "../components/common/StatusBadge.jsx";

const EMPTY_FORM = {
  name: "",
  accountType: "BANK_ACCOUNT",
  institution: "",
  maskedIdentifier: "",
  currency: "",
};

export function AccountsPage() {
  const [accounts, setAccounts] = useState([]);
  const [statements, setStatements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");

  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);

  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [selectedStatementId, setSelectedStatementId] = useState("");
  const [conflictModal, setConflictModal] = useState(null);
  const [assignmentDiff, setAssignmentDiff] = useState(null);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [accRes, stmtRes] = await Promise.all([
        listAccounts(),
        listStatements({ page: 1, limit: 100 }),
      ]);
      const accList = accRes?.accounts || [];
      const stmtList = stmtRes?.statements || [];
      setAccounts(accList);
      setStatements(stmtList);
      if (!selectedAccountId && accList.length > 0) {
        setSelectedAccountId(accList[0].id);
      }
      if (!selectedStatementId && stmtList.length > 0) {
        setSelectedStatementId(stmtList[0].id);
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const openCreateModal = () => {
    setEditingAccount(null);
    setForm(EMPTY_FORM);
    setAccountModalOpen(true);
  };

  const openEditModal = (account) => {
    setEditingAccount(account);
    setForm({
      name: account.name || "",
      accountType: account.accountType || "BANK_ACCOUNT",
      institution: account.institution || "",
      maskedIdentifier: account.maskedIdentifier || "",
      currency: account.currency || "",
    });
    setAccountModalOpen(true);
  };

  const handleSaveAccount = async (e) => {
    e.preventDefault();
    if (!form.name.trim()) {
      setError("Account name is required.");
      return;
    }

    setSaving(true);
    setError(null);
    setNotice("");
    try {
      const payload = {
        name: form.name.trim(),
        accountType: form.accountType,
        institution: form.institution.trim() || null,
        maskedIdentifier: form.maskedIdentifier.trim() || null,
        currency: form.currency.trim() ? form.currency.trim().toUpperCase() : null,
      };
      if (editingAccount) {
        await updateAccount(editingAccount.id, payload);
        setNotice(`Updated account "${payload.name}".`);
      } else {
        await createAccount(payload);
        setNotice(`Created account "${payload.name}".`);
      }
      setAccountModalOpen(false);
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const executeAssign = async (overwriteDifferentAccount) => {
    if (!selectedAccountId || !selectedStatementId) {
      setError("Select both a target account and a statement to assign.");
      return;
    }

    setSaving(true);
    setError(null);
    setNotice("");
    try {
      const res = await assignStatementToAccount(selectedAccountId, {
        statementId: selectedStatementId,
        overwriteDifferentAccount,
      });
      setConflictModal(null);
      setAssignmentDiff(res);
      setNotice(
        `Statement assigned atomically: ${res.updatedTransactionCount} transaction(s) updated (${res.overwrittenTransactionCount} overwritten).`
      );
      await loadData();
    } catch (err) {
      if (
        !overwriteDifferentAccount &&
        (err?.code === "STATEMENT_ACCOUNT_CONFLICT" ||
          err?.code === "TRANSACTION_ACCOUNT_CONFLICT" ||
          err?.status === 409)
      ) {
        setConflictModal({
          code: err.code,
          message: err.message,
          details: err.details,
          accountId: selectedAccountId,
          statementId: selectedStatementId,
        });
      } else {
        setError(err);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Accounts & Statement Assignment</h2>
          <p className="page-subtitle">
            Manage bank, credit card, and wallet accounts (currency remains optional/nullable unless
            specified) and atomically assign statements without silent account overwrites.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={openCreateModal}>
          <Plus size={15} /> Create Account
        </button>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <NoticeBanner variant="success" message={notice} onDismiss={() => setNotice("")} />

      {/* Atomic Assignment Panel */}
      <div className="card stack-md">
        <div className="card-header" style={{ marginBottom: 0 }}>
          <h3 className="card-title">Atomic Statement Assignment</h3>
          <span className="badge badge-info">Conflict-checked</span>
        </div>

        {accounts.length === 0 || statements.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
            Create at least one account and upload at least one statement to link statements to
            accounts.
          </div>
        ) : (
          <div className="filter-bar" style={{ gridTemplateColumns: "1fr 1fr auto" }}>
            <div>
              <label className="field-label" htmlFor="assign-statement-select">
                Statement
              </label>
              <select
                id="assign-statement-select"
                className="select"
                value={selectedStatementId}
                onChange={(e) => setSelectedStatementId(e.target.value)}
              >
                {statements.map((stmt) => (
                  <option key={stmt.id} value={stmt.id}>
                    {stmt.originalFileName} ({stmt.statementType}
                    {stmt.account ? ` · linked to ${stmt.account.name}` : " · unlinked"})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="assign-account-select">
                Target Account
              </label>
              <select
                id="assign-account-select"
                className="select"
                value={selectedAccountId}
                onChange={(e) => setSelectedAccountId(e.target.value)}
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name} ({acc.accountType}
                    {acc.currency ? ` · ${acc.currency}` : " · currency unset"})
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving}
              onClick={() => executeAssign(false)}
            >
              <Link2 size={15} /> Assign Statement
            </button>
          </div>
        )}

        {assignmentDiff ? (
          <div className="alert alert-info" style={{ flexDirection: "column", alignItems: "stretch" }}>
            <strong>Latest Assignment Diff Summary</strong>
            <div className="row-wrap" style={{ marginTop: 4 }}>
              <span>
                Statement: <code className="mono">{assignmentDiff.statementId}</code>
              </span>
              <span>
                New Account: <code className="mono">{assignmentDiff.accountId}</code>
              </span>
              <span>
                Prev Account:{" "}
                <code className="mono">{assignmentDiff.previousStatementAccountId || "null"}</code>
              </span>
              <span>Updated Txns: {assignmentDiff.updatedTransactionCount}</span>
              <span>Overwritten Txns: {assignmentDiff.overwrittenTransactionCount}</span>
            </div>
            {assignmentDiff.affectedTransactions?.length > 0 ? (
              <div className="table-wrap" style={{ marginTop: 8 }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Transaction ID</th>
                      <th>Previous Account ID</th>
                      <th>New Account ID</th>
                    </tr>
                  </thead>
                  <tbody>
                    {assignmentDiff.affectedTransactions.slice(0, 25).map((item) => (
                      <tr key={item.transactionId}>
                        <td className="mono">{item.transactionId}</td>
                        <td className="mono">{item.previousAccountId || "null"}</td>
                        <td className="mono">{item.newAccountId}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Accounts Table */}
      {loading ? (
        <LoadingState message="Loading accounts..." rows={3} />
      ) : accounts.length === 0 ? (
        <EmptyState
          title="No accounts configured"
          description="Create bank, credit card, or digital wallet accounts so cross-account transfers can be matched cleanly."
          action={
            <button type="button" className="btn btn-primary" onClick={openCreateModal}>
              <Plus size={15} /> Create First Account
            </button>
          }
        />
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Account</th>
                <th>Type</th>
                <th>Institution / Mask</th>
                <th>Currency</th>
                <th className="text-right">Statements</th>
                <th className="text-right">Transactions</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((acc) => (
                <tr key={acc.id}>
                  <td>
                    <div className="row-wrap" style={{ gap: 8 }}>
                      <Building2 size={15} style={{ color: "var(--accent)" }} />
                      <div>
                        <div style={{ fontWeight: 600 }}>{acc.name}</div>
                        <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {acc.id}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td>
                    <StatusBadge status="CONFIRMED" label={acc.accountType} />
                  </td>
                  <td>
                    <div>{acc.institution || "—"}</div>
                    <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {acc.maskedIdentifier || "—"}
                    </div>
                  </td>
                  <td className="mono">{acc.currency || "Not set (nullable)"}</td>
                  <td className="text-right mono">{acc._count?.statements ?? 0}</td>
                  <td className="text-right mono">{acc._count?.transactions ?? 0}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => openEditModal(acc)}
                    >
                      <Edit2 size={13} /> Edit
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Create / Edit Modal */}
      <Modal
        open={accountModalOpen}
        title={editingAccount ? `Edit Account — ${editingAccount.name}` : "Create Account"}
        onClose={() => setAccountModalOpen(false)}
      >
        <form className="stack-md" onSubmit={handleSaveAccount}>
          <div>
            <label className="field-label" htmlFor="acc-name">
              Account Name *
            </label>
            <input
              id="acc-name"
              className="input"
              required
              placeholder="e.g. HDFC Primary Checking"
              value={form.name}
              onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
            />
          </div>
          <div className="grid-2">
            <div>
              <label className="field-label" htmlFor="acc-type">
                Account Type *
              </label>
              <select
                id="acc-type"
                className="select"
                value={form.accountType}
                onChange={(e) => setForm((p) => ({ ...p, accountType: e.target.value }))}
              >
                <option value="BANK_ACCOUNT">BANK_ACCOUNT</option>
                <option value="CREDIT_CARD">CREDIT_CARD</option>
                <option value="PAYMENT_GATEWAY">PAYMENT_GATEWAY</option>
                <option value="WALLET">WALLET</option>
                <option value="OTHER">OTHER</option>
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="acc-currency">
                Currency (optional, blank = nullable)
              </label>
              <input
                id="acc-currency"
                className="input mono"
                maxLength={8}
                placeholder="Leave blank or e.g. INR"
                value={form.currency}
                onChange={(e) => setForm((p) => ({ ...p, currency: e.target.value.toUpperCase() }))}
              />
            </div>
          </div>
          <div className="grid-2">
            <div>
              <label className="field-label" htmlFor="acc-institution">
                Institution (optional)
              </label>
              <input
                id="acc-institution"
                className="input"
                placeholder="e.g. HDFC Bank"
                value={form.institution}
                onChange={(e) => setForm((p) => ({ ...p, institution: e.target.value }))}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="acc-mask">
                Masked Identifier (optional)
              </label>
              <input
                id="acc-mask"
                className="input mono"
                placeholder="e.g. XX4321"
                value={form.maskedIdentifier}
                onChange={(e) => setForm((p) => ({ ...p, maskedIdentifier: e.target.value }))}
              />
            </div>
          </div>
          <div className="row-wrap" style={{ justifyContent: "flex-end", marginTop: 8 }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setAccountModalOpen(false)}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? "Saving..." : editingAccount ? "Save Changes" : "Create Account"}
            </button>
          </div>
        </form>
      </Modal>

      {/* Account Overwrite Confirmation Modal */}
      <Modal
        open={Boolean(conflictModal)}
        title="Existing Account Assignment Conflict"
        onClose={() => setConflictModal(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConflictModal(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={saving}
              onClick={() => executeAssign(true)}
            >
              {saving ? "Overwriting..." : "Confirm Overwrite Different Account"}
            </button>
          </>
        }
      >
        <div className="stack-md">
          <div className="alert alert-warning">
            <div>
              <strong>{conflictModal?.code}</strong>
              <div style={{ marginTop: 4 }}>{conflictModal?.message}</div>
            </div>
          </div>
          {conflictModal?.details ? (
            <pre
              className="mono"
              style={{
                background: "var(--bg-subtle)",
                padding: 12,
                borderRadius: "var(--radius-sm)",
                overflowX: "auto",
                fontSize: 12,
                margin: 0,
              }}
            >
              {JSON.stringify(conflictModal.details, null, 2)}
            </pre>
          ) : null}
          <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
            Proceeding will set <code className="mono">overwriteDifferentAccount: true</code> and
            report every affected transaction ID along with its previous and new account ID.
          </div>
        </div>
      </Modal>
    </div>
  );
}
