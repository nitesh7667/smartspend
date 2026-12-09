import test from "node:test";
import assert from "node:assert/strict";
import {
  formatAccountOptionLabel,
  formatCurrency,
  formatDate,
  formatExactDecimal,
  toChartNumber,
} from "../src/utils/formatters.js";
import {
  ApiError,
  apiRequest,
  buildQueryString,
  extractDashboardAnalyticsParams,
  resolveApiUrl,
  setApiAuthHeaderProvider,
} from "../src/api/client.js";

test("formatExactDecimal & formatCurrency preserve large exact Decimal strings without float rounding", () => {
  assert.equal(formatExactDecimal("123456789012345.67", 2), "123,456,789,012,345.67");
  assert.equal(formatCurrency("50000.00", "INR"), "₹50,000.00");
  assert.equal(formatCurrency("-1249.5", "USD"), "-$1,249.50");
  assert.equal(formatCurrency("999.99", "EUR"), "€999.99");
  assert.equal(formatCurrency("42.10", "JPY"), "JPY 42.10");
  assert.equal(toChartNumber("1234.50"), 1234.5);
  assert.equal(toChartNumber(null), 0);
});

test("formatDate & formatAccountOptionLabel handle nulls safely", () => {
  assert.equal(formatDate(null), "Undated");
  assert.equal(formatDate("2026-03-15T10:20:00.000Z"), "2026-03-15");
  assert.equal(formatAccountOptionLabel(null), "Unlinked");
  assert.equal(
    formatAccountOptionLabel({
      name: "HDFC Checking",
      maskedIdentifier: "XX4321",
      currency: "INR",
    }),
    "HDFC Checking (XX4321) · INR"
  );
});

test("buildQueryString & extractDashboardAnalyticsParams omit blank values cleanly", () => {
  const qs = buildQueryString({
    dateFrom: "2026-01-01",
    dateTo: "",
    reviewScope: "staged_and_approved",
    empty: null,
  });
  assert.equal(qs, "?dateFrom=2026-01-01&reviewScope=staged_and_approved");

  const analyticsParams = extractDashboardAnalyticsParams({
    dateFrom: "2026-01-01",
    refundMode: "cash_month",
    unusedProp: "ignored",
  });
  assert.deepEqual(analyticsParams, {
    dateFrom: "2026-01-01",
    dateTo: undefined,
    accountId: undefined,
    accountName: undefined,
    paymentMethod: undefined,
    categoryId: undefined,
    currency: undefined,
    statementId: undefined,
    batchId: undefined,
    reviewScope: undefined,
    refundMode: "cash_month",
  });
});

test("apiRequest unwraps data envelopes, applies auth extension headers, and parses structured errors", async () => {
  const originalFetch = globalThis.fetch;
  try {
    setApiAuthHeaderProvider(() => ({ Authorization: "Bearer test-token" }));

    globalThis.fetch = async (url, opts) => {
      assert.equal(url, "/api/health");
      assert.equal(opts.headers.Authorization, "Bearer test-token");
      return new Response(
        JSON.stringify({ success: true, data: { status: "ok" } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const data = await apiRequest("/api/health");
    assert.deepEqual(data, { status: "ok" });

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          success: false,
          code: "DUPLICATE_FILE",
          message: "Duplicate statement detected",
          data: { duplicateCount: 1 },
        }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      );

    await assert.rejects(
      () => apiRequest("/api/uploads", { method: "POST" }),
      (err) =>
        err instanceof ApiError &&
        err.status === 409 &&
        err.code === "DUPLICATE_FILE" &&
        err.data?.duplicateCount === 1
    );
  } finally {
    globalThis.fetch = originalFetch;
    setApiAuthHeaderProvider(() => ({}));
  }
});

test("resolveApiUrl preserves relative paths when base is empty and normalizes trailing slashes or /api", () => {
  assert.equal(resolveApiUrl("/api/auth/refresh"), "/api/auth/refresh");
  assert.equal(resolveApiUrl("/api/auth/refresh", ""), "/api/auth/refresh");
  assert.equal(
    resolveApiUrl("/api/auth/refresh", "https://smartspend-1-3i4t.onrender.com"),
    "https://smartspend-1-3i4t.onrender.com/api/auth/refresh"
  );
  assert.equal(
    resolveApiUrl("/api/auth/providers", "https://smartspend-1-3i4t.onrender.com/"),
    "https://smartspend-1-3i4t.onrender.com/api/auth/providers"
  );
  assert.equal(
    resolveApiUrl("/api/auth/register", "https://smartspend-1-3i4t.onrender.com/api"),
    "https://smartspend-1-3i4t.onrender.com/api/auth/register"
  );
  assert.equal(
    resolveApiUrl("/api/transactions/export?format=csv", "https://smartspend-1-3i4t.onrender.com/api/"),
    "https://smartspend-1-3i4t.onrender.com/api/transactions/export?format=csv"
  );
  assert.equal(
    resolveApiUrl("https://other.example/custom", "https://smartspend-1-3i4t.onrender.com"),
    "https://other.example/custom"
  );
});
