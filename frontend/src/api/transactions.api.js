import { apiDownload, apiRequest, buildQueryString } from "./client.js";

export function listTransactions(params = {}) {
  return apiRequest(`/api/transactions${buildQueryString(params)}`);
}

export function getTransaction(transactionId) {
  return apiRequest(`/api/transactions/${encodeURIComponent(transactionId)}`);
}

export function updateTransaction(transactionId, body) {
  return apiRequest(`/api/transactions/${encodeURIComponent(transactionId)}`, {
    method: "PATCH",
    body,
  });
}

export function assignTransactionCategory(transactionId, body) {
  return apiRequest(
    `/api/transactions/${encodeURIComponent(transactionId)}/category`,
    {
      method: "PATCH",
      body,
    }
  );
}

export function bulkRecategorizeTransactions(body) {
  return apiRequest("/api/transactions/bulk-recategorize", {
    method: "POST",
    body,
  });
}

export function getTransactionAuditHistory(transactionId) {
  return apiRequest(
    `/api/transactions/${encodeURIComponent(transactionId)}/audit-history`
  );
}

export function exportTransactions(params = {}) {
  const format = params.format === "xlsx" ? "xlsx" : "csv";
  return apiDownload(
    `/api/transactions/export${buildQueryString({ ...params, format })}`,
    `smartspend-transactions.${format}`
  );
}
