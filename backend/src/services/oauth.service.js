import { OAuth2Client } from "google-auth-library";
import prisma from "../config/db.js";
import { env } from "../config/env.js";
import { AppError } from "../utils/AppError.js";
import {
  generateOpaqueToken,
  generatePkcePair,
  normalizeEmail,
  signOAuthStateToken,
  verifyOAuthStateToken,
} from "../utils/authCrypto.js";
import { issueSessionTokens } from "./auth.service.js";

const VALID_GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);

function sanitizeReturnTo(returnTo) {
  if (typeof returnTo !== "string") return "/dashboard";
  if (!returnTo.startsWith("/") || returnTo.startsWith("//")) return "/dashboard";
  return returnTo;
}

function createGoogleClient() {
  if (!env.googleOAuth.isConfigured) {
    throw new AppError(
      503,
      "GOOGLE_OAUTH_NOT_CONFIGURED",
      "Google OAuth 2.0 credentials are not configured on the server."
    );
  }
  return new OAuth2Client({
    clientId: env.googleOAuth.clientId,
    clientSecret: env.googleOAuth.clientSecret,
    redirectUri: env.googleOAuth.callbackUrl,
  });
}

/**
 * Generates Google OAuth authorization URL with cryptographic state, nonce, and S256 PKCE.
 * State + verifier are sealed inside an HttpOnly SameSite=Lax cookie.
 */
export function createGoogleAuthorizationRequest({ returnTo = "/dashboard" } = {}) {
  const client = createGoogleClient();
  const state = generateOpaqueToken(32);
  const nonce = generateOpaqueToken(24);
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const safeReturnTo = sanitizeReturnTo(returnTo);

  const authorizeUrl = client.generateAuthUrl({
    access_type: "online",
    scope: ["openid", "email", "profile"],
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });

  const signedStateCookie = signOAuthStateToken({
    state,
    codeVerifier,
    nonce,
    provider: "GOOGLE",
    returnTo: safeReturnTo,
  });

  return { authorizeUrl, signedStateCookie };
}

/**
 * Verifies Google OAuth state + PKCE code exchange + ID token claims, and resolves
 * or safely links the authenticated User account without unsafe pre-hijack linking.
 *
 * Accepts optional `oauthAdapter` dependency override for deterministic automated testing
 * of invalid/unverified tokens and safe account linking without live Google calls.
 */
export async function completeGoogleCallback({
  code,
  state,
  oauthError,
  stateCookieToken,
  userAgent = null,
  ipAddress = null,
  oauthAdapter = null,
}) {
  if (oauthError) {
    return {
      ok: false,
      errorCode: oauthError === "access_denied" ? "oauth_cancelled" : "oauth_provider_error",
      returnTo: "/dashboard",
    };
  }

  if (!stateCookieToken || !state) {
    throw new AppError(400, "INVALID_OAUTH_STATE", "Missing OAuth state or verification cookie.");
  }

  let parsedState;
  try {
    parsedState = verifyOAuthStateToken(stateCookieToken);
  } catch {
    throw new AppError(401, "INVALID_OAUTH_STATE", "OAuth state cookie is invalid or expired.");
  }

  if (parsedState.state !== state || parsedState.provider !== "GOOGLE") {
    throw new AppError(401, "OAUTH_STATE_MISMATCH", "OAuth state verification failed.");
  }

  if (!code || typeof code !== "string") {
    throw new AppError(400, "MISSING_AUTHORIZATION_CODE", "Authorization code is missing.");
  }

  let payload;
  if (oauthAdapter?.exchangeAndVerify) {
    payload = await oauthAdapter.exchangeAndVerify({
      code,
      codeVerifier: parsedState.codeVerifier,
      expectedNonce: parsedState.nonce,
    });
  } else {
    const client = createGoogleClient();
    let tokens;
    try {
      const tokenRes = await client.getToken({
        code,
        codeVerifier: parsedState.codeVerifier,
        redirect_uri: env.googleOAuth.callbackUrl,
      });
      tokens = tokenRes.tokens;
    } catch {
      throw new AppError(
        401,
        "OAUTH_TOKEN_EXCHANGE_FAILED",
        "Failed to exchange Google authorization code."
      );
    }

    if (!tokens?.id_token) {
      throw new AppError(401, "MISSING_ID_TOKEN", "Google did not return a verifiable ID token.");
    }

    try {
      const ticket = await client.verifyIdToken({
        idToken: tokens.id_token,
        audience: env.googleOAuth.clientId,
      });
      payload = ticket.getPayload();
    } catch {
      throw new AppError(401, "INVALID_GOOGLE_ID_TOKEN", "Google ID token verification failed.");
    }
  }

  // Strict ID token claims checks (issuer, audience, expiry, nonce, email_verified)
  const expectedAudience = env.googleOAuth.clientId;
  if (
    !expectedAudience ||
    !payload ||
    !VALID_GOOGLE_ISSUERS.has(payload.iss) ||
    payload.aud !== expectedAudience ||
    (payload.exp && payload.exp * 1000 <= Date.now()) ||
    !payload.sub ||
    !payload.email
  ) {
    throw new AppError(401, "INVALID_GOOGLE_CLAIMS", "Google ID token claims failed validation.");
  }

  if (!payload.nonce || payload.nonce !== parsedState.nonce) {
    throw new AppError(401, "OAUTH_NONCE_MISMATCH", "Google ID token nonce mismatch.");
  }

  if (payload.email_verified !== true) {
    throw new AppError(
      403,
      "GOOGLE_EMAIL_NOT_VERIFIED",
      "Google account email address is not verified."
    );
  }

  const normalizedEmail = normalizeEmail(payload.email);
  const providerAccountId = String(payload.sub);
  const profileSnapshot = {
    name: payload.name || null,
    picture: payload.picture || null,
    email: normalizedEmail,
  };

  // Safe account resolution & anti-takeover linking transaction
  const outcome = await prisma.$transaction(async (tx) => {
    const existingIdentity = await tx.oAuthAccount.findUnique({
      where: {
        provider_providerAccountId: {
          provider: "GOOGLE",
          providerAccountId,
        },
      },
      include: { user: true },
    });

    if (existingIdentity) {
      const updatedUser = await tx.user.update({
        where: { id: existingIdentity.userId },
        data: {
          lastLoginAt: new Date(),
          ...(existingIdentity.user.name ? {} : { name: payload.name || null }),
          ...(payload.picture ? { avatarUrl: payload.picture } : {}),
        },
      });
      await tx.oAuthAccount.update({
        where: { id: existingIdentity.id },
        data: {
          providerEmail: normalizedEmail,
          emailVerified: true,
          profile: profileSnapshot,
        },
      });
      const session = await issueSessionTokens(tx, updatedUser, { userAgent, ipAddress });
      return { ok: true, user: updatedUser, session };
    }

    const existingUser = await tx.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (existingUser) {
      // Refuse automatic linking onto an unverified password account to prevent pre-hijacking
      if (!existingUser.emailVerifiedAt) {
        return {
          ok: false,
          errorCode: "oauth_link_conflict",
        };
      }

      await tx.oAuthAccount.create({
        data: {
          userId: existingUser.id,
          provider: "GOOGLE",
          providerAccountId,
          providerEmail: normalizedEmail,
          emailVerified: true,
          profile: profileSnapshot,
        },
      });
      const updatedUser = await tx.user.update({
        where: { id: existingUser.id },
        data: {
          lastLoginAt: new Date(),
          ...(existingUser.name ? {} : { name: payload.name || null }),
          ...(existingUser.avatarUrl ? {} : { avatarUrl: payload.picture || null }),
        },
      });
      const session = await issueSessionTokens(tx, updatedUser, { userAgent, ipAddress });
      return { ok: true, user: updatedUser, session };
    }

    // Create passwordless Google user + OAuthAccount atomically
    const newUser = await tx.user.create({
      data: {
        email: normalizedEmail,
        name: payload.name || null,
        passwordHash: null,
        avatarUrl: payload.picture || null,
        emailVerifiedAt: new Date(),
        lastLoginAt: new Date(),
      },
    });

    await tx.oAuthAccount.create({
      data: {
        userId: newUser.id,
        provider: "GOOGLE",
        providerAccountId,
        providerEmail: normalizedEmail,
        emailVerified: true,
        profile: profileSnapshot,
      },
    });

    const session = await issueSessionTokens(tx, newUser, { userAgent, ipAddress });
    return { ok: true, user: newUser, session };
  });

  if (!outcome.ok) {
    return {
      ok: false,
      errorCode: outcome.errorCode,
      returnTo: parsedState.returnTo || "/dashboard",
    };
  }

  return {
    ok: true,
    user: outcome.user,
    rawRefreshToken: outcome.session.rawRefreshToken,
    refreshExpiresAt: outcome.session.expiresAt,
    returnTo: parsedState.returnTo || "/dashboard",
  };
}
