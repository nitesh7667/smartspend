import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app.js";
import prisma, { disconnectDatabase } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import { setTestEmailObserver } from "../src/services/email.service.js";
import { verifyOAuthStateToken } from "../src/utils/authCrypto.js";
import {
  completeGoogleCallback,
  createGoogleAuthorizationRequest,
} from "../src/services/oauth.service.js";

const runTag = crypto.randomUUID().slice(0, 8);
const createdUserIds = new Set();

function extractCookieValue(setCookieHeaders, cookieName) {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const prefix = `${cookieName}=`;
  const hit = list.find((c) => c.startsWith(prefix));
  if (!hit) return null;
  return hit.slice(prefix.length).split(";")[0];
}

describe("Phase B Integration Tests: Email Auth, Refresh Rotation, Reuse Detection & OAuth Security", () => {
  before(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  after(async () => {
    setTestEmailObserver(null);
    if (createdUserIds.size > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: [...createdUserIds] } },
      });
    }
    await disconnectDatabase();
  });

  it("registers, prevents duplicates, rejects weak passwords/invalid emails, logs in, and handles /me + /logout", async () => {
    const email = `alice-${runTag}@example.com`;
    const strongPass = "SmartSpend#2026";

    // Reject weak password & invalid email
    const badEmailRes = await request(app).post("/api/auth/register").send({
      email: "not-an-email",
      password: strongPass,
    });
    assert.equal(badEmailRes.status, 400);

    const weakPassRes = await request(app).post("/api/auth/register").send({
      email,
      password: "password",
    });
    assert.equal(weakPassRes.status, 400);

    // Register cleanly
    const regRes = await request(app).post("/api/auth/register").send({
      name: "Alice Auth",
      email: `  ${email.toUpperCase()}  `,
      password: strongPass,
    });
    assert.equal(regRes.status, 201);
    assert.equal(regRes.body.data.user.email, email);
    assert.ok(regRes.body.data.accessToken);
    assert.equal(regRes.body.data.user.passwordHash, undefined);
    createdUserIds.add(regRes.body.data.user.id);

    const regCookie = extractCookieValue(regRes.headers["set-cookie"], "smartspend_refresh");
    assert.ok(regCookie);

    // Duplicate email rejected
    const dupRes = await request(app).post("/api/auth/register").send({
      email,
      password: strongPass,
    });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.body.error.code, "EMAIL_ALREADY_IN_USE");

    // Wrong password & unknown email return generic 401
    const wrongPassRes = await request(app).post("/api/auth/login").send({
      email,
      password: "WrongPassword!9",
    });
    assert.equal(wrongPassRes.status, 401);
    assert.equal(wrongPassRes.body.error.message, "Invalid email or password.");

    const unknownRes = await request(app).post("/api/auth/login").send({
      email: `unknown-${runTag}@example.com`,
      password: strongPass,
    });
    assert.equal(unknownRes.status, 401);
    assert.equal(unknownRes.body.error.message, "Invalid email or password.");

    // Login & GET /api/auth/me
    const loginRes = await request(app).post("/api/auth/login").send({
      email,
      password: strongPass,
    });
    assert.equal(loginRes.status, 200);
    const accessToken = loginRes.body.data.accessToken;
    const loginCookie = extractCookieValue(loginRes.headers["set-cookie"], "smartspend_refresh");
    assert.ok(loginCookie);

    const meRes = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.data.user.id, regRes.body.data.user.id);

    // Expired access token rejected cleanly
    const expiredToken = jwt.sign(
      { email, tokenType: "access" },
      env.auth.jwtAccessSecret,
      {
        algorithm: "HS256",
        subject: regRes.body.data.user.id,
        issuer: "smartspend-api",
        audience: "smartspend-client",
        expiresIn: -10,
      }
    );
    const expRes = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${expiredToken}`);
    assert.equal(expRes.status, 401);
    assert.equal(expRes.body.error.code, "TOKEN_EXPIRED");

    // Logout revokes refresh session
    const logoutRes = await request(app)
      .post("/api/auth/logout")
      .set("Cookie", [`smartspend_refresh=${loginCookie}`]);
    assert.equal(logoutRes.status, 200);

    const postLogoutRefresh = await request(app)
      .post("/api/auth/refresh")
      .set("Cookie", [`smartspend_refresh=${loginCookie}`]);
    assert.equal(postLogoutRefresh.status, 401);
  });

  it("rotates refresh tokens and revokes the entire session family on reuse detection", async () => {
    const email = `bob-${runTag}@example.com`;
    const regRes = await request(app).post("/api/auth/register").send({
      name: "Bob Rotation",
      email,
      password: "RotateMe#2026!",
    });
    assert.equal(regRes.status, 201);
    createdUserIds.add(regRes.body.data.user.id);

    const token1 = extractCookieValue(regRes.headers["set-cookie"], "smartspend_refresh");
    assert.ok(token1);

    // Rotation #1 -> token2
    const rot1 = await request(app)
      .post("/api/auth/refresh")
      .set("Cookie", [`smartspend_refresh=${token1}`]);
    assert.equal(rot1.status, 200);
    const token2 = extractCookieValue(rot1.headers["set-cookie"], "smartspend_refresh");
    assert.ok(token2);
    assert.notEqual(token2, token1);

    // Reuse attempt with already-rotated token1 -> revokes family including token2!
    const reuseRes = await request(app)
      .post("/api/auth/refresh")
      .set("Cookie", [`smartspend_refresh=${token1}`]);
    assert.equal(reuseRes.status, 401);
    assert.equal(reuseRes.body.error.code, "REFRESH_TOKEN_REUSE_DETECTED");

    // Subsequent attempt using token2 must ALSO fail because entire family was revoked
    const token2AfterReuse = await request(app)
      .post("/api/auth/refresh")
      .set("Cookie", [`smartspend_refresh=${token2}`]);
    assert.equal(token2AfterReuse.status, 401);
  });

  it("supports password change and single-use forgot/reset password flow", async () => {
    const email = `carol-${runTag}@example.com`;
    let capturedResetToken = null;
    setTestEmailObserver(async ({ type, rawToken }) => {
      if (type === "password_reset") capturedResetToken = rawToken;
    });

    const regRes = await request(app).post("/api/auth/register").send({
      name: "Carol Reset",
      email,
      password: "InitialPass#2026",
    });
    assert.equal(regRes.status, 201);
    createdUserIds.add(regRes.body.data.user.id);
    const accessToken = regRes.body.data.accessToken;

    // Change password
    const chgRes = await request(app)
      .post("/api/auth/change-password")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        currentPassword: "InitialPass#2026",
        newPassword: "ChangedPass#2026",
      });
    assert.equal(chgRes.status, 200);

    // Forgot password issues single-use token
    const forgotRes = await request(app).post("/api/auth/forgot-password").send({ email });
    assert.equal(forgotRes.status, 200);
    assert.ok(capturedResetToken);

    const resetRes = await request(app).post("/api/auth/reset-password").send({
      token: capturedResetToken,
      newPassword: "FinalReset#2026",
    });
    assert.equal(resetRes.status, 200);

    // Single-use enforcement
    const replayReset = await request(app).post("/api/auth/reset-password").send({
      token: capturedResetToken,
      newPassword: "AnotherReset#2026",
    });
    assert.equal(replayReset.status, 400);
    assert.equal(replayReset.body.error.code, "RESET_TOKEN_USED");

    // Login succeeds with reset password
    const loginRes = await request(app).post("/api/auth/login").send({
      email,
      password: "FinalReset#2026",
    });
    assert.equal(loginRes.status, 200);
  });

  it("validates Google OAuth state, blocks unverified pre-hijack linking, and creates/links verified accounts safely", async () => {
    // Callback state mismatch returns safe redirect or 401
    const badStateRes = await request(app)
      .get("/api/auth/google/callback?code=fake&state=tampered");
    assert.equal(badStateRes.status, 302);
    assert.match(badStateRes.headers.location, /error=INVALID_OAUTH_STATE/);

    // Prepare mock-verified Google OAuth service state when GOOGLE_* may be mocked/unconfigured
    const origClientId = env.googleOAuth.clientId;
    const origSecret = env.googleOAuth.clientSecret;
    const origConfigured = env.googleOAuth.isConfigured;
    env.googleOAuth.clientId = "test-google-client-id";
    env.googleOAuth.clientSecret = "test-google-secret";
    env.googleOAuth.isConfigured = true;

    try {
      // 1. New passwordless Google user registration
      const { authorizeUrl, signedStateCookie } = createGoogleAuthorizationRequest({
        returnTo: "/dashboard",
      });
      const authParams = new URL(authorizeUrl).searchParams;
      const oauthState = authParams.get("state");
      const googleEmail = `google-user-${runTag}@example.com`;

      const createdRes = await completeGoogleCallback({
        code: "mock-code-1",
        state: oauthState,
        stateCookieToken: signedStateCookie,
        oauthAdapter: {
          async exchangeAndVerify({ expectedNonce }) {
            return {
              iss: "https://accounts.google.com",
              aud: "test-google-client-id",
              sub: `google-sub-${runTag}`,
              email: googleEmail,
              email_verified: true,
              nonce: expectedNonce,
              name: "Google User",
            };
          },
        },
      });
      assert.equal(createdRes.ok, true);
      assert.equal(createdRes.user.passwordHash, null);
      createdUserIds.add(createdRes.user.id);

      // 2. Reject invalid unverified Google email
      const { authorizeUrl: u2, signedStateCookie: c2 } = createGoogleAuthorizationRequest();
      const s2 = new URL(u2).searchParams.get("state");
      await assert.rejects(
        () =>
          completeGoogleCallback({
            code: "mock-code-2",
            state: s2,
            stateCookieToken: c2,
            oauthAdapter: {
              async exchangeAndVerify({ expectedNonce }) {
                return {
                  iss: "https://accounts.google.com",
                  aud: "test-google-client-id",
                  sub: `google-sub-unverified-${runTag}`,
                  email: `unverified-${runTag}@example.com`,
                  email_verified: false,
                  nonce: expectedNonce,
                };
              },
            },
          }),
        (err) => err.code === "GOOGLE_EMAIL_NOT_VERIFIED"
      );

      // 3. Pre-hijack prevention: existing unverified password account must NOT silently link
      const unverifiedLocalEmail = `local-unverified-${runTag}@example.com`;
      const localReg = await request(app).post("/api/auth/register").send({
        name: "Local Unverified",
        email: unverifiedLocalEmail,
        password: "LocalPass#2026",
      });
      createdUserIds.add(localReg.body.data.user.id);

      const { authorizeUrl: u3, signedStateCookie: c3 } = createGoogleAuthorizationRequest();
      const s3 = new URL(u3).searchParams.get("state");
      const conflictRes = await completeGoogleCallback({
        code: "mock-code-3",
        state: s3,
        stateCookieToken: c3,
        oauthAdapter: {
          async exchangeAndVerify({ expectedNonce }) {
            return {
              iss: "https://accounts.google.com",
              aud: "test-google-client-id",
              sub: `google-sub-hijack-${runTag}`,
              email: unverifiedLocalEmail,
              email_verified: true,
              nonce: expectedNonce,
            };
          },
        },
      });
      assert.equal(conflictRes.ok, false);
      assert.equal(conflictRes.errorCode, "oauth_link_conflict");
    } finally {
      env.googleOAuth.clientId = origClientId;
      env.googleOAuth.clientSecret = origSecret;
      env.googleOAuth.isConfigured = origConfigured;
    }
  });

  it("enforces state mismatch, expired state, strict nonce, claims/audience validation, safe verified linking, returning login, open-redirect blocking, cancellation, and post-OAuth refresh/logout", async () => {
    const origClientId = env.googleOAuth.clientId;
    const origSecret = env.googleOAuth.clientSecret;
    const origConfigured = env.googleOAuth.isConfigured;
    env.googleOAuth.clientId = "test-google-client-id";
    env.googleOAuth.clientSecret = "test-google-secret";
    env.googleOAuth.isConfigured = true;

    try {
      // 1. Open-redirect blocking via HTTP /api/auth/google initiation + PKCE query params
      const initEvil = await request(app).get(
        "/api/auth/google?returnTo=" + encodeURIComponent("https://evil.example/phish")
      );
      assert.equal(initEvil.status, 302);
      const initUrl = new URL(initEvil.headers.location);
      assert.equal(initUrl.origin, "https://accounts.google.com");
      assert.equal(initUrl.searchParams.get("code_challenge_method"), "S256");
      const initCookie = extractCookieValue(initEvil.headers["set-cookie"], "smartspend_oauth_state");
      assert.ok(initCookie);
      assert.equal(verifyOAuthStateToken(initCookie).returnTo, "/dashboard");

      const initProtoRel = await request(app).get(
        "/api/auth/google?returnTo=" + encodeURIComponent("//evil.example/steal")
      );
      assert.equal(initProtoRel.status, 302);
      const protoCookie = extractCookieValue(
        initProtoRel.headers["set-cookie"],
        "smartspend_oauth_state"
      );
      assert.equal(verifyOAuthStateToken(protoCookie).returnTo, "/dashboard");

      // 2. OAuth cancellation redirect
      const cancelRes = await request(app).get(
        "/api/auth/google/callback?error=access_denied&state=any"
      );
      assert.equal(cancelRes.status, 302);
      assert.match(cancelRes.headers.location, /\/oauth\/callback\?error=oauth_cancelled$/);

      // 3. OAuth state mismatch with valid signed state cookie
      const { authorizeUrl: uMismatch, signedStateCookie: cMismatch } =
        createGoogleAuthorizationRequest({ returnTo: "/transactions" });
      const realState = new URL(uMismatch).searchParams.get("state");
      assert.ok(realState);
      const mismatchHttp = await request(app)
        .get("/api/auth/google/callback?code=mock-code&state=wrong-state-value")
        .set("Cookie", [`smartspend_oauth_state=${cMismatch}`]);
      assert.equal(mismatchHttp.status, 302);
      assert.match(mismatchHttp.headers.location, /error=OAUTH_STATE_MISMATCH/);

      // 4. Expired OAuth state cookie rejected cleanly
      const expiredStateCookie = jwt.sign(
        {
          state: "expired-state",
          codeVerifier: "v",
          nonce: "n",
          provider: "GOOGLE",
          returnTo: "/dashboard",
          tokenType: "oauth_state",
        },
        env.auth.oauthStateSecret,
        {
          algorithm: "HS256",
          issuer: "smartspend-api",
          audience: "smartspend-oauth-state",
          expiresIn: -30,
        }
      );
      const expiredHttp = await request(app)
        .get("/api/auth/google/callback?code=mock-code&state=expired-state")
        .set("Cookie", [`smartspend_oauth_state=${expiredStateCookie}`]);
      assert.equal(expiredHttp.status, 302);
      assert.match(expiredHttp.headers.location, /error=INVALID_OAUTH_STATE/);

      // 5. Missing and mismatched ID-token nonce rejected (strict OIDC nonce check)
      for (const badNonce of [undefined, "tampered-nonce"]) {
        const { authorizeUrl, signedStateCookie } = createGoogleAuthorizationRequest();
        const st = new URL(authorizeUrl).searchParams.get("state");
        await assert.rejects(
          () =>
            completeGoogleCallback({
              code: "mock-code-nonce",
              state: st,
              stateCookieToken: signedStateCookie,
              oauthAdapter: {
                async exchangeAndVerify() {
                  return {
                    iss: "https://accounts.google.com",
                    aud: "test-google-client-id",
                    sub: `sub-nonce-${runTag}`,
                    email: `nonce-${runTag}@example.com`,
                    email_verified: true,
                    ...(badNonce !== undefined ? { nonce: badNonce } : {}),
                  };
                },
              },
            }),
          (err) => err.code === "OAUTH_NONCE_MISMATCH"
        );
      }

      // 6. Invalid issuer, wrong audience (enforced even with oauthAdapter), and expired exp rejected
      const badClaimsList = [
        { iss: "https://evil.example.com", aud: "test-google-client-id", expOffsetSec: 300 },
        { iss: "https://accounts.google.com", aud: "other-app-client-id", expOffsetSec: 300 },
        { iss: "https://accounts.google.com", aud: "test-google-client-id", expOffsetSec: -60 },
      ];
      for (const badClaim of badClaimsList) {
        const { authorizeUrl, signedStateCookie } = createGoogleAuthorizationRequest();
        const st = new URL(authorizeUrl).searchParams.get("state");
        await assert.rejects(
          () =>
            completeGoogleCallback({
              code: "mock-code-claims",
              state: st,
              stateCookieToken: signedStateCookie,
              oauthAdapter: {
                async exchangeAndVerify({ expectedNonce }) {
                  return {
                    iss: badClaim.iss,
                    aud: badClaim.aud,
                    sub: `sub-claims-${runTag}`,
                    email: `claims-${runTag}@example.com`,
                    email_verified: true,
                    nonce: expectedNonce,
                    exp: Math.floor(Date.now() / 1000) + badClaim.expOffsetSec,
                  };
                },
              },
            }),
          (err) => err.code === "INVALID_GOOGLE_CLAIMS"
        );
      }

      // 7. Missing optional Google profile fields (name & picture omitted) creates clean null fields
      const { authorizeUrl: uMin, signedStateCookie: cMin } = createGoogleAuthorizationRequest({
        returnTo: "/accounts",
      });
      const minEmail = `google-minimal-${runTag}@example.com`;
      const minSub = `google-min-sub-${runTag}`;
      const minRes = await completeGoogleCallback({
        code: "mock-min",
        state: new URL(uMin).searchParams.get("state"),
        stateCookieToken: cMin,
        oauthAdapter: {
          async exchangeAndVerify({ expectedNonce }) {
            return {
              iss: "accounts.google.com",
              aud: "test-google-client-id",
              sub: minSub,
              email: minEmail,
              email_verified: true,
              nonce: expectedNonce,
            };
          },
        },
      });
      assert.equal(minRes.ok, true);
      assert.equal(minRes.returnTo, "/accounts");
      assert.equal(minRes.user.name, null);
      assert.equal(minRes.user.avatarUrl, null);
      createdUserIds.add(minRes.user.id);

      // 8. Returning existing Google OAuth login reuses exact user without duplicate account
      const { authorizeUrl: uRet, signedStateCookie: cRet } = createGoogleAuthorizationRequest();
      const retRes = await completeGoogleCallback({
        code: "mock-return",
        state: new URL(uRet).searchParams.get("state"),
        stateCookieToken: cRet,
        oauthAdapter: {
          async exchangeAndVerify({ expectedNonce }) {
            return {
              iss: "https://accounts.google.com",
              aud: "test-google-client-id",
              sub: minSub,
              email: minEmail,
              email_verified: true,
              nonce: expectedNonce,
              name: "Updated Google Name",
              picture: "https://lh3.googleusercontent.com/a/mock-avatar",
            };
          },
        },
      });
      assert.equal(retRes.ok, true);
      assert.equal(retRes.user.id, minRes.user.id);

      // 9. Refresh rotation + /api/auth/me + logout revocation using refresh cookie from Google login
      const refreshAfterOAuth = await request(app)
        .post("/api/auth/refresh")
        .set("Cookie", [`smartspend_refresh=${retRes.rawRefreshToken}`]);
      assert.equal(refreshAfterOAuth.status, 200);
      const oauthAccessToken = refreshAfterOAuth.body.data.accessToken;
      const rotatedOAuthRefresh = extractCookieValue(
        refreshAfterOAuth.headers["set-cookie"],
        "smartspend_refresh"
      );
      assert.ok(oauthAccessToken);
      assert.ok(rotatedOAuthRefresh);
      assert.notEqual(rotatedOAuthRefresh, retRes.rawRefreshToken);

      const meAfterOAuth = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${oauthAccessToken}`);
      assert.equal(meAfterOAuth.status, 200);
      assert.equal(meAfterOAuth.body.data.user.email, minEmail);
      assert.deepEqual(meAfterOAuth.body.data.user.providers, ["GOOGLE"]);

      const logoutAfterOAuth = await request(app)
        .post("/api/auth/logout")
        .set("Cookie", [`smartspend_refresh=${rotatedOAuthRefresh}`]);
      assert.equal(logoutAfterOAuth.status, 200);

      const postLogoutRefresh = await request(app)
        .post("/api/auth/refresh")
        .set("Cookie", [`smartspend_refresh=${rotatedOAuthRefresh}`]);
      assert.equal(postLogoutRefresh.status, 401);

      // 10. Verified local password user safely links Google OAuth without creating duplicate user
      const verifiedLocalEmail = `verified-local-${runTag}@example.com`;
      const regVerified = await request(app).post("/api/auth/register").send({
        name: "Verified Local",
        email: verifiedLocalEmail,
        password: "VerifiedPass#2026",
      });
      assert.equal(regVerified.status, 201);
      const verifiedUserId = regVerified.body.data.user.id;
      createdUserIds.add(verifiedUserId);
      await prisma.user.update({
        where: { id: verifiedUserId },
        data: { emailVerifiedAt: new Date() },
      });

      const { authorizeUrl: uLink, signedStateCookie: cLink } = createGoogleAuthorizationRequest();
      const linkedRes = await completeGoogleCallback({
        code: "mock-link-verified",
        state: new URL(uLink).searchParams.get("state"),
        stateCookieToken: cLink,
        oauthAdapter: {
          async exchangeAndVerify({ expectedNonce }) {
            return {
              iss: "https://accounts.google.com",
              aud: "test-google-client-id",
              sub: `google-verified-link-${runTag}`,
              email: verifiedLocalEmail,
              email_verified: true,
              nonce: expectedNonce,
              name: "Verified Local Google",
            };
          },
        },
      });
      assert.equal(linkedRes.ok, true);
      assert.equal(linkedRes.user.id, verifiedUserId);

      const meLinked = await request(app)
        .post("/api/auth/refresh")
        .set("Cookie", [`smartspend_refresh=${linkedRes.rawRefreshToken}`]);
      assert.equal(meLinked.status, 200);
      assert.equal(meLinked.body.data.user.hasPassword, true);
      assert.deepEqual(meLinked.body.data.user.providers, ["GOOGLE"]);
    } finally {
      env.googleOAuth.clientId = origClientId;
      env.googleOAuth.clientSecret = origSecret;
      env.googleOAuth.isConfigured = origConfigured;
    }
  });

  it("enforces exact-origin CORS with credentials and emits configurable SameSite/Secure refresh cookies", async () => {
    // 1. Allowed exact origin receives ACAO + ACAC: true (including preflight OPTIONS)
    const allowedRes = await request(app)
      .get("/api/auth/providers")
      .set("Origin", "http://localhost:5173");
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.equal(allowedRes.headers["access-control-allow-credentials"], "true");

    const preflightRes = await request(app)
      .options("/api/auth/refresh")
      .set("Origin", "http://localhost:5173")
      .set("Access-Control-Request-Method", "POST");
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.equal(preflightRes.headers["access-control-allow-credentials"], "true");

    // 2. Disallowed origin and wildcard origin are strictly rejected (never "*")
    const deniedRes = await request(app)
      .get("/api/auth/providers")
      .set("Origin", "https://evil.example");
    assert.equal(deniedRes.status, 403);
    assert.equal(deniedRes.body.error.code, "CORS_ORIGIN_DENIED");
    assert.equal(deniedRes.headers["access-control-allow-origin"], undefined);

    const wildcardRes = await request(app)
      .get("/api/auth/providers")
      .set("Origin", "*");
    assert.equal(wildcardRes.status, 403);
    assert.equal(wildcardRes.headers["access-control-allow-origin"], undefined);

    // 3. Default cookie attributes in local HTTP dev/test: HttpOnly, SameSite=Lax, no Secure
    const email = `cookie-check-${runTag}@example.com`;
    const regRes = await request(app).post("/api/auth/register").send({
      name: "Cookie Tester",
      email,
      password: "CookiePass#2026!",
    });
    assert.equal(regRes.status, 201);
    createdUserIds.add(regRes.body.data.user.id);

    const defaultCookieHeader = (regRes.headers["set-cookie"] || []).find((c) =>
      c.startsWith("smartspend_refresh=")
    );
    assert.ok(defaultCookieHeader);
    assert.match(defaultCookieHeader, /HttpOnly/i);
    assert.match(defaultCookieHeader, /SameSite=Lax/i);
    assert.match(defaultCookieHeader, /Path=\/api\/auth/i);
    assert.doesNotMatch(defaultCookieHeader, /;\s*Secure\b/i);

    // 4. Cross-origin COOKIE_SAME_SITE=none enforces SameSite=None AND Secure=true
    const origSameSite = env.auth.cookieSameSite;
    const origSecure = env.auth.isCookieSecure;
    env.auth.cookieSameSite = "none";
    env.auth.isCookieSecure = false; // Verify controller still enforces Secure=true when SameSite=None

    try {
      const loginRes = await request(app).post("/api/auth/login").send({
        email,
        password: "CookiePass#2026!",
      });
      assert.equal(loginRes.status, 200);
      const crossSiteCookie = (loginRes.headers["set-cookie"] || []).find((c) =>
        c.startsWith("smartspend_refresh=")
      );
      assert.ok(crossSiteCookie);
      assert.match(crossSiteCookie, /HttpOnly/i);
      assert.match(crossSiteCookie, /SameSite=None/i);
      assert.match(crossSiteCookie, /;\s*Secure\b/i);

      const logoutRes = await request(app).post("/api/auth/logout").send({});
      assert.equal(logoutRes.status, 200);
      const clearCookie = (logoutRes.headers["set-cookie"] || []).find((c) =>
        c.startsWith("smartspend_refresh=")
      );
      assert.ok(clearCookie);
      assert.match(clearCookie, /SameSite=None/i);
      assert.match(clearCookie, /;\s*Secure\b/i);
    } finally {
      env.auth.cookieSameSite = origSameSite;
      env.auth.isCookieSecure = origSecure;
    }
  });
});
