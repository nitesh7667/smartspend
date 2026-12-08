import { apiRequest, buildQueryString } from "./client.js";

export function getAuthProviders() {
  return apiRequest("/api/auth/providers", { skipAuthRefresh: true });
}

export function registerAccount(payload) {
  return apiRequest("/api/auth/register", {
    method: "POST",
    body: payload,
    skipAuthRefresh: true,
  });
}

export function loginAccount(payload) {
  return apiRequest("/api/auth/login", {
    method: "POST",
    body: payload,
    skipAuthRefresh: true,
  });
}

export function refreshAuthSession() {
  return apiRequest("/api/auth/refresh", {
    method: "POST",
    skipAuthRefresh: true,
  });
}

export function logoutAccount() {
  return apiRequest("/api/auth/logout", {
    method: "POST",
    skipAuthRefresh: true,
  });
}

export function fetchCurrentUser(accessTokenOverride = null) {
  return apiRequest("/api/auth/me", {
    headers: accessTokenOverride
      ? { Authorization: `Bearer ${accessTokenOverride}` }
      : {},
  });
}

export function changeAccountPassword(payload) {
  return apiRequest("/api/auth/change-password", {
    method: "POST",
    body: payload,
    skipAuthRefresh: true,
  });
}

export function requestPasswordReset(payload) {
  return apiRequest("/api/auth/forgot-password", {
    method: "POST",
    body: payload,
    skipAuthRefresh: true,
    unwrapEnvelope: false,
  });
}

export function confirmPasswordReset(payload) {
  return apiRequest("/api/auth/reset-password", {
    method: "POST",
    body: payload,
    skipAuthRefresh: true,
  });
}

export function verifyEmailToken(token) {
  return apiRequest("/api/auth/verify-email", {
    method: "POST",
    body: { token },
    skipAuthRefresh: true,
  });
}

export function buildGoogleOAuthStartUrl(returnTo = "/dashboard") {
  return `/api/auth/google${buildQueryString({ returnTo })}`;
}
