import { env } from "../config/env.js";
import {
  changePassword,
  forgotPassword,
  getCurrentUser,
  loginUser,
  logoutSession,
  refreshSession,
  registerUser,
  resetPassword,
  verifyEmail,
} from "../services/auth.service.js";
import {
  completeGoogleCallback,
  createGoogleAuthorizationRequest,
} from "../services/oauth.service.js";
import { isEmailInfrastructureConfigured } from "../services/email.service.js";

export const REFRESH_COOKIE_NAME = "smartspend_refresh";
export const OAUTH_STATE_COOKIE_NAME = "smartspend_oauth_state";

export function getRefreshCookieSecurity(authConfig = env.auth) {
  const normalized =
    typeof authConfig?.cookieSameSite === "string"
      ? authConfig.cookieSameSite.trim().toLowerCase()
      : "lax";
  const sameSite = ["lax", "strict", "none"].includes(normalized) ? normalized : "lax";
  const secure = sameSite === "none" ? true : Boolean(authConfig?.isCookieSecure);
  return { sameSite, secure };
}

function getRefreshCookieOptions(expiresAt) {
  const { sameSite, secure } = getRefreshCookieSecurity();
  return {
    httpOnly: true,
    secure,
    sameSite,
    path: "/api/auth",
    expires: expiresAt,
    ...(env.auth.cookieDomain ? { domain: env.auth.cookieDomain } : {}),
  };
}

function getClearRefreshCookieOptions() {
  const { sameSite, secure } = getRefreshCookieSecurity();
  return {
    httpOnly: true,
    secure,
    sameSite,
    path: "/api/auth",
    ...(env.auth.cookieDomain ? { domain: env.auth.cookieDomain } : {}),
  };
}

function getOAuthStateCookieOptions() {
  return {
    httpOnly: true,
    secure: env.auth.isCookieSecure,
    sameSite: "lax",
    path: "/api/auth/google",
    maxAge: 10 * 60 * 1000,
    ...(env.auth.cookieDomain ? { domain: env.auth.cookieDomain } : {}),
  };
}

function getClearOAuthStateCookieOptions() {
  return {
    httpOnly: true,
    secure: env.auth.isCookieSecure,
    sameSite: "lax",
    path: "/api/auth/google",
    ...(env.auth.cookieDomain ? { domain: env.auth.cookieDomain } : {}),
  };
}

export async function handleListAuthProviders(_req, res) {
  return res.status(200).json({
    success: true,
    data: {
      emailPassword: true,
      google: env.googleOAuth.isConfigured,
      emailVerification: isEmailInfrastructureConfigured(),
    },
  });
}

export async function handleRegister(req, res) {
  const result = await registerUser({
    ...req.body,
    userAgent: req.get("user-agent") || null,
    ipAddress: req.ip || null,
  });

  res.cookie(
    REFRESH_COOKIE_NAME,
    result.rawRefreshToken,
    getRefreshCookieOptions(result.refreshExpiresAt)
  );

  return res.status(201).json({
    success: true,
    message: "Account registered successfully.",
    data: {
      user: result.user,
      accessToken: result.accessToken,
      emailVerificationRequired: result.emailVerificationRequired,
    },
  });
}

export async function handleLogin(req, res) {
  const result = await loginUser({
    ...req.body,
    userAgent: req.get("user-agent") || null,
    ipAddress: req.ip || null,
  });

  res.cookie(
    REFRESH_COOKIE_NAME,
    result.rawRefreshToken,
    getRefreshCookieOptions(result.refreshExpiresAt)
  );

  return res.status(200).json({
    success: true,
    message: "Signed in successfully.",
    data: {
      user: result.user,
      accessToken: result.accessToken,
    },
  });
}

export async function handleRefresh(req, res) {
  const rawToken = req.cookies?.[REFRESH_COOKIE_NAME];
  try {
    const result = await refreshSession({
      rawRefreshToken: rawToken,
      userAgent: req.get("user-agent") || null,
      ipAddress: req.ip || null,
    });

    res.cookie(
      REFRESH_COOKIE_NAME,
      result.rawRefreshToken,
      getRefreshCookieOptions(result.refreshExpiresAt)
    );

    return res.status(200).json({
      success: true,
      data: {
        user: result.user,
        accessToken: result.accessToken,
      },
    });
  } catch (err) {
    res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions());
    throw err;
  }
}

export async function handleLogout(req, res) {
  const rawToken = req.cookies?.[REFRESH_COOKIE_NAME];
  await logoutSession(rawToken);
  res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions());
  return res.status(200).json({
    success: true,
    message: "Signed out successfully.",
    data: { loggedOut: true },
  });
}

export async function handleGetMe(req, res) {
  const user = await getCurrentUser(req.user.id);
  return res.status(200).json({
    success: true,
    data: { user },
  });
}

export async function handleChangePassword(req, res) {
  await changePassword({
    userId: req.user.id,
    ...req.body,
  });
  res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions());
  return res.status(200).json({
    success: true,
    message: "Password updated successfully. Please sign in again.",
    data: { updated: true },
  });
}

export async function handleForgotPassword(req, res) {
  const result = await forgotPassword(req.body);
  return res.status(200).json({
    success: true,
    message: result.message,
    data: { accepted: result.accepted },
  });
}

export async function handleResetPassword(req, res) {
  const result = await resetPassword(req.body);
  res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions());
  return res.status(200).json({
    success: true,
    message: "Password has been reset successfully.",
    data: result,
  });
}

export async function handleVerifyEmail(req, res) {
  const token = req.body?.token || req.validatedQuery?.token || req.query?.token;
  const result = await verifyEmail({ token });
  return res.status(200).json({
    success: true,
    message: "Email verified successfully.",
    data: result,
  });
}

export async function handleGoogleInitiate(req, res) {
  const { authorizeUrl, signedStateCookie } = createGoogleAuthorizationRequest({
    returnTo: req.validatedQuery?.returnTo || "/dashboard",
  });
  res.cookie(OAUTH_STATE_COOKIE_NAME, signedStateCookie, getOAuthStateCookieOptions());
  return res.redirect(authorizeUrl);
}

export async function handleGoogleCallback(req, res) {
  const stateCookieToken = req.cookies?.[OAUTH_STATE_COOKIE_NAME];
  res.clearCookie(OAUTH_STATE_COOKIE_NAME, getClearOAuthStateCookieOptions());

  try {
    const result = await completeGoogleCallback({
      code: req.query?.code,
      state: req.query?.state,
      oauthError: req.query?.error,
      stateCookieToken,
      userAgent: req.get("user-agent") || null,
      ipAddress: req.ip || null,
    });

    if (!result.ok) {
      return res.redirect(
        `${env.frontendUrl}/oauth/callback?error=${encodeURIComponent(result.errorCode)}`
      );
    }

    res.cookie(
      REFRESH_COOKIE_NAME,
      result.rawRefreshToken,
      getRefreshCookieOptions(result.refreshExpiresAt)
    );
    return res.redirect(
      `${env.frontendUrl}/oauth/callback?status=success&returnTo=${encodeURIComponent(result.returnTo)}`
    );
  } catch (err) {
    const code = err?.code || "oauth_failed";
    return res.redirect(`${env.frontendUrl}/oauth/callback?error=${encodeURIComponent(code)}`);
  }
}
