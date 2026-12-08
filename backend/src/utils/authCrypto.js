import crypto from "node:crypto";
import argon2 from "argon2";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";

const ACCESS_ISSUER = "smartspend-api";
const ACCESS_AUDIENCE = "smartspend-client";
const OAUTH_STATE_AUDIENCE = "smartspend-oauth-state";

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
};

// Precomputed dummy Argon2id hash used for constant-ish timing when an email doesn't exist
const DUMMY_PASSWORD_HASH = await argon2.hash("SmartSpend#DummyTimingCheck!2026", ARGON2_OPTIONS);

export function normalizeEmail(email) {
  return String(email ?? "").trim().toLowerCase();
}

export function validatePasswordStrength(password) {
  const value = String(password ?? "");
  const errors = [];
  if (value.length < 8) errors.push("Password must be at least 8 characters long.");
  if (value.length > 128) errors.push("Password must not exceed 128 characters.");
  if (!/[a-z]/.test(value)) errors.push("Password must contain at least one lowercase letter.");
  if (!/[A-Z]/.test(value)) errors.push("Password must contain at least one uppercase letter.");
  if (!/[0-9]/.test(value)) errors.push("Password must contain at least one digit.");
  if (!/[^A-Za-z0-9]/.test(value)) {
    errors.push("Password must contain at least one special character.");
  }
  return { valid: errors.length === 0, errors };
}

export async function hashPassword(plainPassword) {
  return argon2.hash(String(plainPassword), ARGON2_OPTIONS);
}

export async function verifyPassword(storedHash, plainPassword) {
  if (!storedHash) {
    // Perform dummy verify to equalize response timing on passwordless / nonexistent accounts
    try {
      await argon2.verify(DUMMY_PASSWORD_HASH, String(plainPassword ?? ""));
    } catch {
      // ignore
    }
    return false;
  }
  try {
    return await argon2.verify(storedHash, String(plainPassword ?? ""));
  } catch {
    return false;
  }
}

export function sha256Hex(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

export function generateOpaqueToken(byteLength = 32) {
  return crypto.randomBytes(byteLength).toString("base64url");
}

export function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function signAccessToken({ userId, email }) {
  return jwt.sign(
    {
      email,
      tokenType: "access",
    },
    env.auth.jwtAccessSecret,
    {
      algorithm: "HS256",
      subject: userId,
      issuer: ACCESS_ISSUER,
      audience: ACCESS_AUDIENCE,
      expiresIn: env.auth.accessTokenTtl,
      jwtid: crypto.randomUUID(),
    }
  );
}

export function verifyAccessToken(token) {
  const decoded = jwt.verify(token, env.auth.jwtAccessSecret, {
    algorithms: ["HS256"],
    issuer: ACCESS_ISSUER,
    audience: ACCESS_AUDIENCE,
  });
  if (!decoded?.sub || decoded.tokenType !== "access") {
    throw new Error("Invalid access token payload.");
  }
  return decoded;
}

export function signOAuthStateToken({ state, codeVerifier, nonce, provider = "GOOGLE", returnTo = "/dashboard" }) {
  return jwt.sign(
    {
      state,
      codeVerifier,
      nonce,
      provider,
      returnTo,
      tokenType: "oauth_state",
    },
    env.auth.oauthStateSecret,
    {
      algorithm: "HS256",
      issuer: ACCESS_ISSUER,
      audience: OAUTH_STATE_AUDIENCE,
      expiresIn: "10m",
    }
  );
}

export function verifyOAuthStateToken(token) {
  const decoded = jwt.verify(token, env.auth.oauthStateSecret, {
    algorithms: ["HS256"],
    issuer: ACCESS_ISSUER,
    audience: OAUTH_STATE_AUDIENCE,
  });
  if (!decoded?.state || !decoded?.codeVerifier || decoded.tokenType !== "oauth_state") {
    throw new Error("Invalid OAuth state cookie.");
  }
  return decoded;
}
