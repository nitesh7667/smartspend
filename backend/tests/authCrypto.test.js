import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseCorsOrigins, resolveCookiePolicy } from "../src/config/env.js";
import { getRefreshCookieSecurity } from "../src/controllers/auth.controller.js";
import {
  generateOpaqueToken,
  generatePkcePair,
  hashPassword,
  normalizeEmail,
  sha256Hex,
  signAccessToken,
  signOAuthStateToken,
  validatePasswordStrength,
  verifyAccessToken,
  verifyOAuthStateToken,
  verifyPassword,
} from "../src/utils/authCrypto.js";

describe("Phase B Unit Tests: Auth Crypto, Argon2id, JWT & PKCE", () => {
  it("normalizes email and enforces password strength rules", () => {
    assert.equal(normalizeEmail("  Alice.Test@Example.COM "), "alice.test@example.com");

    assert.equal(validatePasswordStrength("short1!A").valid, true);
    assert.equal(validatePasswordStrength("weak").valid, false);
    assert.equal(validatePasswordStrength("alllowercase1!").valid, false);
    assert.equal(validatePasswordStrength("ALLUPPERCASE1!").valid, false);
    assert.equal(validatePasswordStrength("NoDigitsHere!!").valid, false);
    assert.equal(validatePasswordStrength("NoSpecialChar123").valid, false);
  });

  it("hashes and verifies passwords with Argon2id and handles null hashes safely", async () => {
    const hash = await hashPassword("StrongPass#2026");
    assert.match(hash, /^\$argon2id\$/);
    assert.equal(await verifyPassword(hash, "StrongPass#2026"), true);
    assert.equal(await verifyPassword(hash, "WrongPass#2026"), false);
    assert.equal(await verifyPassword(null, "StrongPass#2026"), false);
  });

  it("signs/verifies access JWTs and isolates OAuth state tokens from access JWTs", () => {
    const accessToken = signAccessToken({
      userId: "11111111-1111-4111-8111-111111111111",
      email: "user@example.com",
    });
    const decoded = verifyAccessToken(accessToken);
    assert.equal(decoded.sub, "11111111-1111-4111-8111-111111111111");
    assert.equal(decoded.email, "user@example.com");

    const { codeVerifier, codeChallenge } = generatePkcePair();
    assert.ok(codeVerifier.length >= 43);
    assert.ok(codeChallenge.length >= 43);
    assert.notEqual(codeVerifier, codeChallenge);

    const stateCookie = signOAuthStateToken({
      state: "csrf-state-123",
      codeVerifier,
      nonce: "nonce-456",
    });
    const stateDecoded = verifyOAuthStateToken(stateCookie);
    assert.equal(stateDecoded.state, "csrf-state-123");
    assert.equal(stateDecoded.codeVerifier, codeVerifier);

    // Cross-token replay must fail verification
    assert.throws(() => verifyAccessToken(stateCookie));
    assert.throws(() => verifyOAuthStateToken(accessToken));
  });

  it("produces deterministic SHA-256 hashes for opaque refresh/reset tokens", () => {
    const t1 = generateOpaqueToken(32);
    const t2 = generateOpaqueToken(32);
    assert.notEqual(t1, t2);
    assert.equal(sha256Hex(t1).length, 64);
    assert.equal(sha256Hex(t1), sha256Hex(t1));
  });

  it("enforces cookie SameSite/Secure policy and exact-origin CORS parsing without wildcards", () => {
    // Local HTTP development defaults
    assert.deepEqual(resolveCookiePolicy({ nodeEnv: "development" }), {
      sameSite: "lax",
      secure: false,
    });
    // Production default
    assert.deepEqual(resolveCookiePolicy({ nodeEnv: "production" }), {
      sameSite: "lax",
      secure: true,
    });
    // Cross-origin SameSite=None always enforces Secure=true (even in non-production)
    assert.deepEqual(resolveCookiePolicy({ nodeEnv: "production", cookieSameSite: "none" }), {
      sameSite: "none",
      secure: true,
    });
    assert.deepEqual(resolveCookiePolicy({ nodeEnv: "development", cookieSameSite: "NONE" }), {
      sameSite: "none",
      secure: true,
    });
    assert.deepEqual(getRefreshCookieSecurity({ cookieSameSite: "none", isCookieSecure: false }), {
      sameSite: "none",
      secure: true,
    });

    // CORS origin parsing normalizes trailing slashes, deduplicates, and rejects wildcard "*"
    assert.deepEqual(
      parseCorsOrigins(
        "http://localhost:5173/",
        "*, https://smartspend.vercel.app/, http://localhost:5173 , *"
      ),
      ["http://localhost:5173", "https://smartspend.vercel.app"]
    );
  });
});
