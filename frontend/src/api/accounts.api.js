import { apiRequest } from "./client.js";

export function listAccounts() {
  return apiRequest("/api/accounts");
}

export function createAccount(body) {
  return apiRequest("/api/accounts", {
    method: "POST",
    body,
  });
}

export function updateAccount(accountId, body) {
  return apiRequest(`/api/accounts/${encodeURIComponent(accountId)}`, {
    method: "PATCH",
    body,
  });
}

export function assignStatementToAccount(accountId, body) {
  return apiRequest(
    `/api/accounts/${encodeURIComponent(accountId)}/assign-statement`,
    {
      method: "POST",
      body,
    }
  );
}
