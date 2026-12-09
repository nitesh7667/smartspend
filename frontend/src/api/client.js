export class ApiError extends Error {
  constructor({ status, code, message, details = null, data = null }) {
    super(message || "Request failed");
    this.name = "ApiError";
    this.status = status;
    this.code = code || "API_ERROR";
    this.details = details;
    this.data = data;
  }
}

const NON_REFRESHABLE_AUTH_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/refresh",
  "/api/auth/logout",
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  "/api/auth/verify-email",
  "/api/auth/providers",
]);

let authHeaderProvider = () => ({});
let refreshTokenHandler = null;
let sessionExpiredHandler = null;
let inFlightRefreshPromise = null;

export function setApiAuthHeaderProvider(provider) {
  authHeaderProvider = typeof provider === "function" ? provider : () => ({});
}

export function setApiAuthLifecycle({ refreshAccessToken, onSessionExpired } = {}) {
  refreshTokenHandler = typeof refreshAccessToken === "function" ? refreshAccessToken : null;
  sessionExpiredHandler = typeof onSessionExpired === "function" ? onSessionExpired : null;
}

export function clearApiRefreshLock() {
  inFlightRefreshPromise = null;
}

function getConfiguredApiBaseUrl() {
  const raw = import.meta.env ? import.meta.env.VITE_API_BASE_URL : "";
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().replace(/\/+$/, "").replace(/\/api$/i, "");
}

export function resolveApiUrl(path, baseUrlOverride = undefined) {
  const rawPath = String(path || "");
  if (/^https?:\/\//i.test(rawPath)) {
    return rawPath;
  }
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const rawBase =
    baseUrlOverride !== undefined ? String(baseUrlOverride || "") : getConfiguredApiBaseUrl();
  const cleanBase = rawBase.trim().replace(/\/+$/, "").replace(/\/api$/i, "");
  return cleanBase ? `${cleanBase}${normalizedPath}` : normalizedPath;
}

function isRefreshEligiblePath(requestPath) {
  const raw = String(requestPath || "").split("?")[0];
  let cleanPath = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      cleanPath = new URL(raw).pathname;
    } catch {
      cleanPath = raw;
    }
  }
  return !NON_REFRESHABLE_AUTH_PATHS.has(cleanPath);
}

async function runSingleFlightRefresh() {
  if (!refreshTokenHandler) return null;
  if (!inFlightRefreshPromise) {
    inFlightRefreshPromise = Promise.resolve()
      .then(() => refreshTokenHandler())
      .finally(() => {
        inFlightRefreshPromise = null;
      });
  }
  return inFlightRefreshPromise;
}

export function buildQueryString(params = {}) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, val]) => {
    if (val === undefined || val === null || val === "") return;
    if (Array.isArray(val)) {
      val.forEach((v) => {
        if (v !== undefined && v !== null && v !== "") {
          search.append(key, String(v));
        }
      });
      return;
    }
    search.set(key, String(val));
  });
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

async function parseErrorResponse(response) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  const errObj = payload?.error || payload;
  const code = errObj?.code || `HTTP_${response.status}`;
  const message =
    errObj?.message ||
    payload?.message ||
    `Request failed with status ${response.status}`;
  const details = errObj?.details ?? null;
  const data = payload?.data ?? null;

  return new ApiError({
    status: response.status,
    code,
    message,
    details,
    data,
  });
}

async function executeFetchWithRefreshRetry(requestPath, buildFetchInit, { skipAuthRefresh = false } = {}) {
  const targetUrl = resolveApiUrl(requestPath);
  let response = await fetch(targetUrl, buildFetchInit(null));

  if (
    response.status === 401 &&
    !skipAuthRefresh &&
    refreshTokenHandler &&
    isRefreshEligiblePath(requestPath)
  ) {
    try {
      const freshAccessToken = await runSingleFlightRefresh();
      if (freshAccessToken) {
        response = await fetch(targetUrl, buildFetchInit(freshAccessToken));
        if (response.status !== 401) {
          return response;
        }
      }
    } catch {
      // Fall through to clean session expiration handling
    }

    if (sessionExpiredHandler) {
      await sessionExpiredHandler();
    }
  }

  return response;
}

export async function apiRequest(path, options = {}) {
  const {
    method = "GET",
    body,
    headers = {},
    isFormData = false,
    signal,
    skipAuthRefresh = false,
    unwrapEnvelope = true,
  } = options;

  const buildFetchInit = (overrideToken) => {
    const providerHeaders = authHeaderProvider();
    const finalHeaders = {
      ...providerHeaders,
      ...headers,
      ...(overrideToken ? { Authorization: `Bearer ${overrideToken}` } : {}),
    };

    let finalBody = body;
    if (body !== undefined && !isFormData && typeof body !== "string") {
      finalHeaders["Content-Type"] = "application/json";
      finalBody = JSON.stringify(body);
    }

    return {
      method,
      headers: finalHeaders,
      body: finalBody,
      credentials: "include",
      signal,
    };
  };

  const response = await executeFetchWithRefreshRetry(path, buildFetchInit, { skipAuthRefresh });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  if (response.status === 204) {
    return null;
  }

  const payload = await response.json();
  if (unwrapEnvelope && payload && typeof payload === "object" && "data" in payload) {
    return payload.data;
  }
  return payload;
}

export async function apiDownload(path, fallbackFilename = "export.bin") {
  const buildFetchInit = (overrideToken) => ({
    method: "GET",
    headers: {
      ...authHeaderProvider(),
      ...(overrideToken ? { Authorization: `Bearer ${overrideToken}` } : {}),
    },
    credentials: "include",
  });

  const response = await executeFetchWithRefreshRetry(path, buildFetchInit);

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="?([^"]+)"?/i);
  const filename = match ? match[1] : fallbackFilename;
  const rowCount = response.headers.get("x-export-row-count");

  return { blob, filename, rowCount };
}

export function extractDashboardAnalyticsParams(filters = {}) {
  return {
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    accountId: filters.accountId,
    accountName: filters.accountName,
    paymentMethod: filters.paymentMethod,
    categoryId: filters.categoryId,
    currency: filters.currency,
    statementId: filters.statementId,
    batchId: filters.batchId,
    reviewScope: filters.reviewScope,
    refundMode: filters.refundMode,
  };
}
