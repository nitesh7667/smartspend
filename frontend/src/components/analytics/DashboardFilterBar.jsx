import { formatAccountOptionLabel } from "../../utils/formatters.js";

export function DashboardFilterBar({
  filters,
  onChange,
  onReset,
  accounts = [],
  categories = [],
  statements = [],
  currencies = [],
}) {
  const updateField = (key, value) => {
    onChange({ ...filters, [key]: value });
  };

  return (
    <div className="filter-bar">
      <div>
        <label className="field-label" htmlFor="dash-date-from">
          Date From
        </label>
        <input
          id="dash-date-from"
          type="date"
          className="input"
          value={filters.dateFrom || ""}
          onChange={(e) => updateField("dateFrom", e.target.value)}
        />
      </div>

      <div>
        <label className="field-label" htmlFor="dash-date-to">
          Date To
        </label>
        <input
          id="dash-date-to"
          type="date"
          className="input"
          value={filters.dateTo || ""}
          onChange={(e) => updateField("dateTo", e.target.value)}
        />
      </div>

      <div>
        <label className="field-label" htmlFor="dash-account">
          Account
        </label>
        <select
          id="dash-account"
          className="select"
          value={filters.accountId || ""}
          onChange={(e) => updateField("accountId", e.target.value)}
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
        <label className="field-label" htmlFor="dash-category">
          Category
        </label>
        <select
          id="dash-category"
          className="select"
          value={filters.categoryId || ""}
          onChange={(e) => updateField("categoryId", e.target.value)}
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
        <label className="field-label" htmlFor="dash-statement">
          Statement
        </label>
        <select
          id="dash-statement"
          className="select"
          value={filters.statementId || ""}
          onChange={(e) => updateField("statementId", e.target.value)}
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
        <label className="field-label" htmlFor="dash-payment">
          Payment Method
        </label>
        <select
          id="dash-payment"
          className="select"
          value={filters.paymentMethod || ""}
          onChange={(e) => updateField("paymentMethod", e.target.value)}
        >
          <option value="">All Methods</option>
          <option value="bank_account">bank_account</option>
          <option value="credit_card">credit_card</option>
          <option value="payment_gateway">payment_gateway</option>
        </select>
      </div>

      <div>
        <label className="field-label" htmlFor="dash-currency">
          Currency
        </label>
        <select
          id="dash-currency"
          className="select"
          value={filters.currency || ""}
          onChange={(e) => updateField("currency", e.target.value)}
        >
          <option value="">All Currencies (Separated)</option>
          {currencies.map((cur) => (
            <option key={cur} value={cur}>
              {cur}
            </option>
          ))}
        </select>
      </div>

      <div>
        <label className="field-label" htmlFor="dash-review-scope">
          Review Scope
        </label>
        <select
          id="dash-review-scope"
          className="select"
          value={filters.reviewScope || "staged_and_approved"}
          onChange={(e) => updateField("reviewScope", e.target.value)}
        >
          <option value="approved">Approved Only</option>
          <option value="staged_and_approved">Staging + Approved</option>
          <option value="all">All Eligible Non-Rejected</option>
        </select>
      </div>

      <div>
        <label className="field-label" htmlFor="dash-refund-mode">
          Refund / Attribution Mode
        </label>
        <select
          id="dash-refund-mode"
          className="select"
          value={filters.refundMode || "cash_month"}
          onChange={(e) => updateField("refundMode", e.target.value)}
        >
          <option value="cash_month">cash_month (Actual Cash Flow)</option>
          <option value="purchase_month">purchase_month (Purchase Spend)</option>
        </select>
      </div>

      <div>
        <button type="button" className="btn btn-secondary" style={{ width: "100%" }} onClick={onReset}>
          Reset Filters
        </button>
      </div>
    </div>
  );
}
