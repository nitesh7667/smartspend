const AUTH_LOOP_PATHS = new Set([
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/oauth/callback",
]);

/**
 * Validates post-auth redirect destinations against open redirects and auth loops.
 * Accepts only same-origin root-relative paths starting with `/` (never `//` or protocols).
 */
export function sanitizeReturnTo(rawTarget, fallback = "/dashboard") {
  if (typeof rawTarget !== "string") return fallback;
  const trimmed = rawTarget.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return fallback;
  }

  try {
    const parsed = new URL(trimmed, "http://smartspend.local");
    if (parsed.origin !== "http://smartspend.local") return fallback;
    if (AUTH_LOOP_PATHS.has(parsed.pathname)) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

/**
 * Client-side pre-check mirroring backend password strength policy (`authCrypto.js`).
 */
export function validatePasswordClient(password) {
  const pwd = String(password || "");
  const errors = [];
  if (pwd.length < 8) errors.push("At least 8 characters");
  if (!/[a-z]/.test(pwd)) errors.push("One lowercase letter");
  if (!/[A-Z]/.test(pwd)) errors.push("One uppercase letter");
  if (!/[0-9]/.test(pwd)) errors.push("One number");
  return {
    valid: errors.length === 0,
    errors,
  };
}

const OAUTH_ERROR_MESSAGES = {
  oauth_cancelled: "Google sign-in was cancelled before completion.",
  oauth_provider_error: "Google sign-in returned an error. Please try again.",
  oauth_link_conflict:
    "An unverified email/password account already uses this email. Sign in with your password and verify your email first before linking Google.",
  GOOGLE_EMAIL_NOT_VERIFIED:
    "Your Google account email is not verified by Google, so sign-in was blocked for security.",
  INVALID_OAUTH_STATE:
    "OAuth verification expired or state cookie was missing. Please start Google sign-in again.",
  OAUTH_STATE_MISMATCH:
    "OAuth state check failed. Please retry Google sign-in from the login page.",
  OAUTH_TOKEN_EXCHANGE_FAILED:
    "Could not exchange authorization code with Google. Please retry.",
  OAUTH_NONCE_MISMATCH:
    "Google ID token verification failed security nonce check. Please retry Google sign-in.",
  INVALID_GOOGLE_ID_TOKEN:
    "Google ID token could not be verified. Please try signing in again.",
  INVALID_GOOGLE_CLAIMS:
    "Google account claims could not be validated. Please try signing in again.",
  MISSING_ID_TOKEN:
    "Google did not return a verifiable identity token. Please retry.",
  MISSING_AUTHORIZATION_CODE:
    "Google authorization code was missing from the callback. Please retry.",
  oauth_failed:
    "Google authentication did not succeed. Please retry or sign in with email and password.",
  GOOGLE_OAUTH_NOT_CONFIGURED:
    "Google OAuth 2.0 is not configured on the backend server.",
};

export function mapOAuthErrorMessage(code) {
  if (!code) return "Google authentication did not complete.";
  return (
    OAUTH_ERROR_MESSAGES[code] ||
    "Google authentication failed. You can retry or sign in with email and password."
  );
}
