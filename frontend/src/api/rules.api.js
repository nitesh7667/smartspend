import { apiRequest, buildQueryString } from "./client.js";

export function listCategories() {
  return apiRequest("/api/categories");
}

export function createCategory(body) {
  return apiRequest("/api/categories", {
    method: "POST",
    body,
  });
}

export function listRules(activeOnly) {
  const query = activeOnly === undefined ? "" : buildQueryString({ activeOnly });
  return apiRequest(`/api/rules${query}`);
}

export function createRule(body) {
  return apiRequest("/api/rules", {
    method: "POST",
    body,
  });
}

export function updateRule(ruleId, body) {
  return apiRequest(`/api/rules/${encodeURIComponent(ruleId)}`, {
    method: "PATCH",
    body,
  });
}

export function deleteRule(ruleId) {
  return apiRequest(`/api/rules/${encodeURIComponent(ruleId)}`, {
    method: "DELETE",
  });
}

export function recategorizeByRules(body = {}) {
  return apiRequest("/api/rules/recategorize", {
    method: "POST",
    body,
  });
}
