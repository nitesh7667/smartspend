import { apiRequest, buildQueryString } from "./client.js";

export function uploadStatements({ files, label, statementType }) {
  const formData = new FormData();
  Array.from(files || []).forEach((file) => {
    formData.append("files", file);
  });
  if (label) formData.append("label", label);
  if (statementType) formData.append("statementType", statementType);

  return apiRequest("/api/uploads", {
    method: "POST",
    body: formData,
    isFormData: true,
  });
}

export function listUploadBatches(params = {}) {
  return apiRequest(`/api/uploads/batches${buildQueryString(params)}`);
}

export function getUploadBatch(batchId) {
  return apiRequest(`/api/uploads/${encodeURIComponent(batchId)}`);
}

export function extractBatch(batchId) {
  return apiRequest(`/api/uploads/${encodeURIComponent(batchId)}/extract`, {
    method: "POST",
  });
}

export function normalizeBatch(batchId, body = {}) {
  return apiRequest(`/api/uploads/${encodeURIComponent(batchId)}/normalize`, {
    method: "POST",
    body,
  });
}

export function categorizeBatch(batchId, body = {}) {
  return apiRequest(`/api/uploads/${encodeURIComponent(batchId)}/categorize`, {
    method: "POST",
    body,
  });
}

export function reconcileBatch(batchId, body = {}) {
  return apiRequest(`/api/uploads/${encodeURIComponent(batchId)}/reconcile`, {
    method: "POST",
    body,
  });
}
