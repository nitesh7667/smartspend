import { useEffect, useState } from "react";
import { Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import {
  createCategory,
  createRule,
  deleteRule,
  listCategories,
  listRules,
  recategorizeByRules,
  updateRule,
} from "../api/rules.api.js";
import { StatusBadge } from "../components/common/StatusBadge.jsx";
import {
  EmptyState,
  ErrorBanner,
  LoadingState,
  NoticeBanner,
} from "../components/common/FeedbackStates.jsx";
import { Modal } from "../components/common/Modal.jsx";

export function CategoriesRulesPage() {
  const [categories, setCategories] = useState([]);
  const [rules, setRules] = useState([]);
  const [activeOnly, setActiveOnly] = useState("all");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");
  const [dryRunResult, setDryRunResult] = useState(null);

  const [catModalOpen, setCatModalOpen] = useState(false);
  const [catForm, setCatForm] = useState({ name: "", description: "", isExpense: true });

  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [ruleForm, setRuleForm] = useState({
    categoryId: "",
    pattern: "",
    matchType: "CONTAINS",
    fieldTarget: "both",
    direction: "",
    priority: 50,
    confidence: 0.9,
    description: "",
  });

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [catRes, ruleRes] = await Promise.all([
        listCategories(),
        listRules(activeOnly === "all" ? undefined : activeOnly),
      ]);
      const catList = catRes?.categories || [];
      setCategories(catList);
      setRules(ruleRes?.rules || []);
      if (!ruleForm.categoryId && catList.length > 0) {
        setRuleForm((p) => ({ ...p, categoryId: catList[0].id }));
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [activeOnly]);

  const handleCreateCategory = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      const res = await createCategory({
        name: catForm.name.trim(),
        description: catForm.description.trim() || undefined,
        isExpense: catForm.isExpense,
      });
      setCatModalOpen(false);
      setCatForm({ name: "", description: "", isExpense: true });
      setNotice(`Created category "${res.category?.name}".`);
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRule = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      const res = await createRule({
        categoryId: ruleForm.categoryId,
        pattern: ruleForm.pattern.trim(),
        matchType: ruleForm.matchType,
        fieldTarget: ruleForm.fieldTarget,
        direction: ruleForm.direction || undefined,
        priority: Number(ruleForm.priority) || 50,
        confidence: Number(ruleForm.confidence) || 0.9,
        description: ruleForm.description.trim() || undefined,
      });
      setRuleModalOpen(false);
      setRuleForm((p) => ({ ...p, pattern: "", description: "" }));
      const conflictCount = res.conflictingRules?.length ?? 0;
      setNotice(
        `Created rule "${res.rule?.pattern}"${
          conflictCount > 0 ? ` (${conflictCount} overlapping rule warning(s))` : ""
        }.`
      );
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleRule = async (rule) => {
    setBusy(true);
    setError(null);
    try {
      await updateRule(rule.id, { isActive: !rule.isActive });
      setNotice(`Rule "${rule.pattern}" ${rule.isActive ? "disabled" : "enabled"}.`);
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRule = async (rule) => {
    setBusy(true);
    setError(null);
    try {
      await deleteRule(rule.id);
      setNotice(`Deleted rule "${rule.pattern}".`);
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRecategorizeAll = async (dryRun) => {
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      const res = await recategorizeByRules({ dryRun, includeApproved: false });
      setDryRunResult({ dryRun, ...res });
      setNotice(
        dryRun
          ? `Dry run evaluated ${res.statementCount ?? 0} statement(s) without modifying database.`
          : `Recategorized ${res.statementCount ?? 0} statement(s) using active deterministic rules.`
      );
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Categories & Categorization Rules</h2>
          <p className="page-subtitle">
            Manage expense/income categories and inspect the 6-level deterministic precedence rules.
            System-seeded rules cannot be deleted (protected by API).
          </p>
        </div>
        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => handleRecategorizeAll(true)}
          >
            Dry-Run Rules
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => handleRecategorizeAll(false)}
          >
            <Play size={14} /> Apply Rules to Unapproved
          </button>
          <button type="button" className="btn btn-secondary" onClick={loadData} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <NoticeBanner variant="success" message={notice} onDismiss={() => setNotice("")} />

      {dryRunResult ? (
        <div className="alert alert-info" style={{ flexDirection: "column", alignItems: "stretch" }}>
          <strong>
            {dryRunResult.dryRun ? "Dry-Run Recategorize Preview" : "Recategorize Results"}
          </strong>
          <pre className="mono" style={{ margin: "6px 0 0", fontSize: 12, overflowX: "auto" }}>
            {JSON.stringify(dryRunResult.results || [], null, 2)}
          </pre>
        </div>
      ) : null}

      <div className="grid-2" style={{ alignItems: "start" }}>
        {/* Categories */}
        <div className="card stack-md">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h3 className="card-title">Categories ({categories.length})</h3>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setCatModalOpen(true)}
            >
              <Plus size={14} /> Add Category
            </button>
          </div>

          {loading ? (
            <LoadingState message="Loading categories..." rows={4} />
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Type</th>
                    <th>Origin</th>
                  </tr>
                </thead>
                <tbody>
                  {categories.map((cat) => (
                    <tr key={cat.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{cat.name}</div>
                        <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {cat.slug}
                        </div>
                      </td>
                      <td>
                        <StatusBadge
                          status={cat.isExpense ? "DEBIT" : "CREDIT"}
                          label={cat.isExpense ? "Expense" : "Income / Non-Spend"}
                        />
                      </td>
                      <td>
                        <span className="badge badge-neutral">
                          {cat.isSystem ? "System" : "Custom"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Rules */}
        <div className="card stack-md">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h3 className="card-title">Rules ({rules.length})</h3>
            <div className="row-wrap">
              <select
                aria-label="Filter rules active state"
                className="select"
                style={{ width: 150 }}
                value={activeOnly}
                onChange={(e) => setActiveOnly(e.target.value)}
              >
                <option value="all">All Rules</option>
                <option value="true">Active Only</option>
                <option value="false">Inactive Only</option>
              </select>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setRuleModalOpen(true)}
              >
                <Plus size={14} /> Add Rule
              </button>
            </div>
          </div>

          {loading ? (
            <LoadingState message="Loading rules..." rows={5} />
          ) : rules.length === 0 ? (
            <EmptyState
              title="No matching rules"
              description="Create a categorization rule or switch the active filter."
            />
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Pattern & Target</th>
                    <th>Category</th>
                    <th className="text-right">Priority / Hits</th>
                    <th>State</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rules.map((rule) => (
                    <tr key={rule.id}>
                      <td>
                        <div className="mono" style={{ fontWeight: 600, fontSize: 12.5 }}>
                          {rule.pattern}
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {rule.matchType} · {rule.fieldTarget}
                          {rule.direction ? ` · ${rule.direction}` : ""} · {rule.source}
                        </div>
                      </td>
                      <td>{rule.category?.name || rule.categoryId}</td>
                      <td className="text-right mono">
                        P{rule.priority} / {rule.hitCount ?? 0}
                      </td>
                      <td>
                        <StatusBadge
                          status={rule.isActive ? "APPROVED" : "REJECTED"}
                          label={rule.isActive ? "Active" : "Paused"}
                        />
                      </td>
                      <td>
                        <div className="row-wrap">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={busy}
                            onClick={() => handleToggleRule(rule)}
                          >
                            {rule.isActive ? "Pause" : "Enable"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={busy || rule.source === "SYSTEM"}
                            title={
                              rule.source === "SYSTEM"
                                ? "System-seeded rules cannot be deleted"
                                : "Delete rule"
                            }
                            onClick={() => handleDeleteRule(rule)}
                          >
                            <Trash2 size={13} />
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
      </div>

      {/* Create Category Modal */}
      <Modal
        open={catModalOpen}
        title="Create Custom Category"
        onClose={() => setCatModalOpen(false)}
      >
        <form className="stack-md" onSubmit={handleCreateCategory}>
          <div>
            <label className="field-label" htmlFor="cat-name">
              Category Name *
            </label>
            <input
              id="cat-name"
              className="input"
              required
              placeholder="e.g. Cloud Hosting"
              value={catForm.name}
              onChange={(e) => setCatForm((p) => ({ ...p, name: e.target.value }))}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="cat-desc">
              Description (optional)
            </label>
            <input
              id="cat-desc"
              className="input"
              value={catForm.description}
              onChange={(e) => setCatForm((p) => ({ ...p, description: e.target.value }))}
            />
          </div>
          <label className="row-wrap" style={{ cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={catForm.isExpense}
              onChange={(e) => setCatForm((p) => ({ ...p, isExpense: e.target.checked }))}
            />
            <span>Counts as Expense Category (`isExpense`)</span>
          </label>
          <div className="row-wrap" style={{ justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setCatModalOpen(false)}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Create Category
            </button>
          </div>
        </form>
      </Modal>

      {/* Create Rule Modal */}
      <Modal open={ruleModalOpen} title="Create Categorization Rule" onClose={() => setRuleModalOpen(false)}>
        <form className="stack-md" onSubmit={handleCreateRule}>
          <div>
            <label className="field-label" htmlFor="rule-cat">
              Target Category *
            </label>
            <select
              id="rule-cat"
              className="select"
              required
              value={ruleForm.categoryId}
              onChange={(e) => setRuleForm((p) => ({ ...p, categoryId: e.target.value }))}
            >
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="field-label" htmlFor="rule-pattern">
              Pattern *
            </label>
            <input
              id="rule-pattern"
              className="input mono"
              required
              placeholder="e.g. SWIGGY or ^(AWS|DIGITALOCEAN)$"
              value={ruleForm.pattern}
              onChange={(e) => setRuleForm((p) => ({ ...p, pattern: e.target.value }))}
            />
          </div>

          <div className="grid-3">
            <div>
              <label className="field-label" htmlFor="rule-match-type">
                Match Type
              </label>
              <select
                id="rule-match-type"
                className="select"
                value={ruleForm.matchType}
                onChange={(e) => setRuleForm((p) => ({ ...p, matchType: e.target.value }))}
              >
                <option value="EXACT">EXACT</option>
                <option value="CONTAINS">CONTAINS</option>
                <option value="STARTS_WITH">STARTS_WITH</option>
                <option value="REGEX">REGEX (safe bounded)</option>
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="rule-target">
                Field Target
              </label>
              <select
                id="rule-target"
                className="select"
                value={ruleForm.fieldTarget}
                onChange={(e) => setRuleForm((p) => ({ ...p, fieldTarget: e.target.value }))}
              >
                <option value="both">both</option>
                <option value="merchant">merchant</option>
                <option value="description">description</option>
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="rule-direction">
                Direction
              </label>
              <select
                id="rule-direction"
                className="select"
                value={ruleForm.direction}
                onChange={(e) => setRuleForm((p) => ({ ...p, direction: e.target.value }))}
              >
                <option value="">Any</option>
                <option value="DEBIT">DEBIT</option>
                <option value="CREDIT">CREDIT</option>
              </select>
            </div>
          </div>

          <div className="grid-2">
            <div>
              <label className="field-label" htmlFor="rule-priority">
                Priority (1-1000)
              </label>
              <input
                id="rule-priority"
                type="number"
                className="input"
                min={1}
                max={1000}
                value={ruleForm.priority}
                onChange={(e) => setRuleForm((p) => ({ ...p, priority: e.target.value }))}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="rule-confidence">
                Confidence (0.1 - 1.0)
              </label>
              <input
                id="rule-confidence"
                type="number"
                step="0.05"
                min="0.1"
                max="1"
                className="input"
                value={ruleForm.confidence}
                onChange={(e) => setRuleForm((p) => ({ ...p, confidence: e.target.value }))}
              />
            </div>
          </div>

          <div className="row-wrap" style={{ justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setRuleModalOpen(false)}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Create Rule
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
