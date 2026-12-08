import { apiRequest, buildQueryString } from "./client.js";

export function listStatements(params = {}) {
  return apiRequest(`/api/statements${buildQueryString(params)}`);
}

export function getStatement(statementId) {
  return apiRequest(`/api/statements/${encodeURIComponent(statementId)}`);
}

export function getStatementRawRows(statementId, params = {}) {
  return apiRequest(
    `/api/statements/${encodeURIComponent(statementId)}/raw-rows${buildQueryString(params)}`
  );
}

export function extractStatement(statementId) {
  return apiRequest(`/api/statements/${encodeURIComponent(statementId)}/extract`, {
    method: "POST",
  });
}

export function normalizeStatement(statementId, body = {}) {
  return apiRequest(`/api/statements/${encodeURIComponent(statementId)}/normalize`, {
    method: "POST",
    body,
  });
}

export function getStatementPreview(statementId) {
  return apiRequest(`/api/statements/${encodeURIComponent(statementId)}/preview`);
}

export function commitStatement(statementId, body = {}) {
  return apiRequest(`/api/statements/${encodeURIComponent(statementId)}/commit`, {
    method: "POST",
    body,
  });
}

export function categorizeStatement(statementId, body = {}) {
  return apiRequest(`/api/statements/${encodeURIComponent(statementId)}/categorize`, {
    method: "POST",
    body,
  });
}

export function reconcileStatement(statementId, body = {}) {
  return apiRequest(`/api/statements/${encodeURIComponent(statementId)}/reconcile`, {
    method: "POST",
    body,
  });
}
