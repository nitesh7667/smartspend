import {
  apiRequest,
  buildQueryString,
  extractDashboardAnalyticsParams,
} from "./client.js";

export function getDashboardAnalytics(filters = {}) {
  const params = extractDashboardAnalyticsParams(filters);
  return apiRequest(`/api/analytics/dashboard${buildQueryString(params)}`);
}

export function getAnalyticsTrends(filters = {}) {
  const params = extractDashboardAnalyticsParams(filters);
  return apiRequest(`/api/analytics/trends${buildQueryString(params)}`);
}

export function getAnalyticsBreakdown(dimension, filters = {}) {
  const params = {
    dimension,
    ...extractDashboardAnalyticsParams(filters),
  };
  return apiRequest(`/api/analytics/breakdown${buildQueryString(params)}`);
}

export function getReviewQueueAnalytics(filters = {}) {
  const params = extractDashboardAnalyticsParams(filters);
  return apiRequest(`/api/analytics/review-queue${buildQueryString(params)}`);
}

export function getSystemHealth() {
  return apiRequest("/api/health");
}
