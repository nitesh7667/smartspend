import { apiRequest, buildQueryString } from "./client.js";

export function runReconciliation(body = {}) {
  return apiRequest("/api/reconciliation/run", {
    method: "POST",
    body,
  });
}

export function listReconciliationMatches(params = {}) {
  return apiRequest(`/api/reconciliation/matches${buildQueryString(params)}`);
}

export function createManualReconciliationMatch(body) {
  return apiRequest("/api/reconciliation/matches/manual", {
    method: "POST",
    body,
  });
}

export function confirmReconciliationMatch(matchId, body = {}) {
  return apiRequest(
    `/api/reconciliation/matches/${encodeURIComponent(matchId)}/confirm`,
    {
      method: "POST",
      body,
    }
  );
}

export function dismissReconciliationMatch(matchId, body = {}) {
  return apiRequest(
    `/api/reconciliation/matches/${encodeURIComponent(matchId)}/dismiss`,
    {
      method: "POST",
      body,
    }
  );
}

export function unlinkReconciliationMatch(matchId, body = {}) {
  return apiRequest(
    `/api/reconciliation/matches/${encodeURIComponent(matchId)}/unlink`,
    {
      method: "POST",
      body,
    }
  );
}

export function getReconciliationSummary(params = {}) {
  return apiRequest(`/api/reconciliation/summary${buildQueryString(params)}`);
}
